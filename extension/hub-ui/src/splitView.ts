// 분할 보기 화면(아래 영역)과 탭 줄 오른쪽의 프리셋·배치 — 배치 계산은 layout.ts(순수), 여기서는 그리기·끌기·누르기만.
// 탭마다 있는 패널(<section>)은 한 벌뿐이라 칸으로 옮겨 넣어요(복제하지 않아요). 안 보이는 패널은 숨긴 보관함에 둬요.
import { HUB_PRESET_NAME_MAX, HUB_PRESETS_MAX, layoutTabs, type HubLayoutNode, type HubPaneTab, type HubPreset, type HubSharedPrefs } from '@mark42/protocol';
import { clear, confirmButton, el } from './dom.ts';
import { t } from './i18n.ts';
import {
  activePreset,
  layoutStructureKey,
  presetName,
  resizePair,
  setSizesAt,
  type DropZone,
  type LayoutPath,
  type Naming,
  type StepDir,
} from './layout.ts';

/** 화살표 키 한 번에 옮기는 비율 */
const KEY_STEP = 0.05;
/** 이만큼(px) 움직여야 끌기가 시작돼요 — 그냥 누르기(클릭)와 가르려고 */
const DRAG_THRESHOLD = 6;
/** 칸 머리 이름 앞 끌기 손잡이 점 — 가만히 있을 때도 «끌 수 있어요»가 보이게 */
const GRIP_GLYPH = '⠿'; // U+283F BRAILLE PATTERN DOTS-123456
/** 칸 가장자리로 보는 비율(그 안쪽은 가운데 = 자리 바꾸기) */
const EDGE_FRACTION = 0.25;
/** 아래 영역 바깥 가장자리 띠(px) — 여기에 놓으면 전체 폭·높이로 붙어요 */
const ROOT_BAND_PX = 18;

export type ShownView = { kind: 'single'; tab: HubPaneTab } | { kind: 'split'; layout: HubLayoutNode; current: HubPaneTab };

export interface SplitViewDeps {
  panels: Map<HubPaneTab, HTMLElement>;
  label: (tab: HubPaneTab) => string;
  /** 칸을 누르거나 그 안으로 초점이 오면 — 그 탭을 «지금 탭»으로 */
  onPaneFocus: (tab: HubPaneTab) => void;
  onClose: (tab: HubPaneTab) => void;
  /** 끌어 놓았어요 — dragged를 target 칸(또는 'root' = 아래 영역 전체)의 zone 쪽에. 분할에 없던 탭이면 새로 넣어요 */
  onDrop: (dragged: HubPaneTab, target: HubPaneTab | 'root', zone: DropZone) => void;
  /** 칸 머리에서 Alt+방향키 — 그 방향으로 한 칸 */
  onMoveStep: (tab: HubPaneTab, step: StepDir) => void;
  /** 칸막이로 크기를 바꿨어요 — delayMs 뒤에 저장(끄는 중에는 부르지 않아요, 놓을 때·키로 옮길 때) */
  onResize: (layout: HubLayoutNode, delayMs: number) => void;
  /** 끄는 동안 true — 다른 통합 창의 변경을 그동안 다시 읽지 않게 */
  onDragging: (dragging: boolean) => void;
}

function pathKey(path: LayoutPath): string {
  return path.join('.');
}

function bodyOf(panel: HTMLElement): HTMLElement | null {
  return panel.querySelector<HTMLElement>(':scope > .pane-body');
}

export class SplitView {
  readonly element: HTMLElement;
  #deps: SplitViewDeps;
  /** 안 보이는 패널 보관함(문서 안에 두되 숨겨요 — 사용량 보기는 panel.hidden으로 그릴지 정해요) */
  #stash: HTMLElement;
  #key = '';
  /** 지금 그린 배치(크기 포함) — 끄는 중에는 여기만 바꾸고 놓을 때 저장해요 */
  #layout: HubLayoutNode | null = null;
  /** 나눔 길 → 그 나눔의 자식 칸(DOM) */
  #splits = new Map<string, HTMLElement[]>();
  #splitters = new Map<string, HTMLElement[]>();
  #panes = new Map<HubPaneTab, HTMLElement>();
  /** 탭별 마지막 스크롤 위치 — 칸을 옮기거나 숨기면 브라우저가 잊어서 */
  #scroll = new Map<HubPaneTab, number>();
  #dragging = false;
  /** 칸·탭을 끌어 배치하는 중 */
  #arranging = false;

  constructor(deps: SplitViewDeps) {
    this.#deps = deps;
    this.#stash = el('div', { cls: 'panel-stash', attrs: { hidden: true } });
    this.element = el('div', { cls: 'hub-content' });
    for (const p of deps.panels.values()) this.#stash.append(p);
  }

  get stash(): HTMLElement {
    return this.#stash;
  }

  get dragging(): boolean {
    return this.#dragging;
  }

  render(view: ShownView): void {
    // 숨기거나 옮기기 전에 지금 보이는 칸의 스크롤 위치를 남겨요
    this.rememberScroll();
    const shown = view.kind === 'single' ? [view.tab] : layoutTabs(view.layout);
    const key = view.kind === 'single' ? `single:${view.tab}` : `split:${layoutStructureKey(view.layout)}`;
    for (const [tab, panel] of this.#deps.panels) panel.hidden = !shown.includes(tab);
    if (key === this.#key) {
      // 모양이 같으면 크기·지금 칸만(끄는 중이면 크기는 손대지 않아요)
      if (view.kind === 'split' && !this.#dragging) {
        this.#layout = view.layout;
        this.#applySizes(view.layout);
      }
      this.#markCurrent(view.kind === 'split' ? view.current : view.tab);
      return;
    }
    this.#rebuild(key, view, shown);
  }

  #rebuild(key: string, view: ShownView, shown: HubPaneTab[]): void {
    // 옮기기 전에 초점을 기억해요(옮기면 초점이 풀려요). 스크롤은 render 처음에 남겼어요
    const active = document.activeElement instanceof HTMLElement && this.element.contains(document.activeElement) ? document.activeElement : undefined;
    // 끄는 중에 모양이 바뀌면(다른 통합 창이 바꾼 것을 읽음) 칸막이가 사라져 놓기(pointerup)를 못 받아요 — 끌기를 여기서 끝내요
    this.#endDrag();

    this.#key = key;
    this.#splits.clear();
    this.#splitters.clear();
    this.#panes.clear();
    // 패널을 먼저 보관함으로(clear가 패널까지 떼어 내지 않게)
    for (const p of this.#deps.panels.values()) this.#stash.append(p);
    clear(this.element);
    if (view.kind === 'single') {
      this.#layout = null;
      this.element.append(this.#pane(view.tab, false));
      this.element.classList.remove('split');
    } else {
      this.#layout = view.layout;
      this.element.append(this.#node(view.layout, [], view.layout.kind === 'split'));
      this.element.classList.add('split');
      this.#applySizes(view.layout);
    }
    this.#markCurrent(view.kind === 'split' ? view.current : view.tab);
    for (const tab of shown) {
      const panel = this.#deps.panels.get(tab);
      const body = panel ? bodyOf(panel) : null;
      const y = this.#scroll.get(tab);
      if (body && y) body.scrollTop = y;
    }
    if (active && active.isConnected && !this.#stash.contains(active)) active.focus({ preventScroll: true });
    else if (active?.dataset.focusKey) {
      // 칸 머리(자리 바꾸기·✕)는 새로 만들어요 — 같은 칸의 같은 단추로 초점을 옮겨요(문서 처음으로 떨어지지 않게)
      const key2 = active.dataset.focusKey;
      for (const e of this.element.querySelectorAll<HTMLElement>('[data-focus-key]')) {
        if (e.dataset.focusKey === key2) {
          e.focus({ preventScroll: true });
          break;
        }
      }
    }
  }

  /** 칸막이 끌기를 끝내요(놓기를 못 받았을 때도) — 끄는 동안 막아 둔 다른 통합 창 변경 읽기를 풀어요 */
  #endDrag(): void {
    if (!this.#dragging) return;
    this.#dragging = false;
    this.element.classList.remove('resizing');
    for (const s of this.element.querySelectorAll('.splitter.dragging')) s.classList.remove('dragging');
    this.#deps.onDragging(false);
  }

  /** 보이는 칸의 스크롤 위치를 남겨요(숨기거나 옮기면 브라우저가 잊어서) */
  rememberScroll(): void {
    for (const [tab, panel] of this.#deps.panels) {
      if (panel.hidden) continue;
      const body = bodyOf(panel);
      if (body) this.#scroll.set(tab, body.scrollTop);
    }
  }

  #node(node: HubLayoutNode, path: LayoutPath, inSplit: boolean): HTMLElement {
    if (node.kind === 'pane') return this.#pane(node.tab, inSplit);
    const kids = node.children.map((c, i) => this.#node(c, [...path, i], true));
    const splitters: HTMLElement[] = [];
    const box = el('div', { cls: 'split-box', attrs: { 'data-dir': node.dir } });
    const names = node.children.map((c) => layoutTabs(c).map((t2) => this.#deps.label(t2)).join(' + '));
    kids.forEach((k, i) => {
      if (i > 0) {
        const s = this.#splitter(node.dir, path, i - 1, `${names[i - 1]} | ${names[i]}`);
        splitters.push(s);
        box.append(s);
      }
      box.append(k);
    });
    this.#splits.set(pathKey(path), kids);
    this.#splitters.set(pathKey(path), splitters);
    return box;
  }

  #pane(tab: HubPaneTab, inSplit: boolean): HTMLElement {
    const panel = this.#deps.panels.get(tab)!;
    const pane = el('div', { cls: ['pane', inSplit && 'in-split'], attrs: { 'data-tab': tab } });
    pane.addEventListener('focusin', () => this.#deps.onPaneFocus(tab));
    pane.addEventListener('pointerdown', () => this.#deps.onPaneFocus(tab));
    if (inSplit) pane.append(this.#paneHead(tab));
    pane.append(panel);
    this.#panes.set(tab, pane);
    return pane;
  }

  #paneHead(tab: HubPaneTab): HTMLElement {
    const name = this.#deps.label(tab);
    // 칸 이름 = 끌기 손잡이(누르고 움직이면 끌기, 그냥 누르면 그 칸으로). 키보드는 Alt+방향키로 한 칸씩
    // el()은 text를 자식보다 먼저 넣어서 text 대신 자식 둘(⠿·이름)로 넣어요. 둘 다 inline이어야 .pane-title 말줄임이 그대로예요
    const grip = el(
      'span',
      {
        cls: 'pane-title pane-grip',
        attrs: {
          tabindex: 0,
          role: 'button',
          'aria-roledescription': t('pane.gripRole'),
          'aria-label': t('pane.gripLabel', name),
          title: t('pane.gripTitle'),
          'data-focus-key': `pgrip:${tab}`,
        },
        on: {
          keydown: (e) => {
            if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
            const step: StepDir | undefined =
              e.key === 'ArrowLeft' ? 'left' : e.key === 'ArrowRight' ? 'right' : e.key === 'ArrowUp' ? 'up' : e.key === 'ArrowDown' ? 'down' : undefined;
            if (!step) return;
            e.preventDefault();
            this.#deps.onMoveStep(tab, step);
          },
        },
      },
      el('span', { cls: 'pane-grip-dots', attrs: { 'aria-hidden': 'true' }, text: GRIP_GLYPH }),
      el('span', { cls: 'pane-grip-name', text: name }),
    );
    grip.addEventListener('pointerdown', (e) => this.beginDrag(tab, e, grip));
    return el(
      'div',
      { cls: 'pane-head' },
      grip,
      el('button', {
        cls: 'btn small icon pane-close',
        attrs: { type: 'button', title: t('tabs.splitOff'), 'aria-label': `${t('tabs.splitOff')}: ${this.#deps.label(tab)}`, 'data-focus-key': `pclose:${tab}` },
        text: '✕',
        on: { click: () => this.#deps.onClose(tab) },
      }),
    );
  }

  /**
   * 끌어서 배치 — 칸 머리(이 파일)·탭 단추(app.ts)에서 눌렀을 때. DRAG_THRESHOLD만큼 움직여야 끌기가 시작돼요(그냥 누르기는 클릭 그대로).
   * 웹뷰에서 믿을 수 없는 HTML5 끌어 놓기 대신 포인터 이벤트로 해요. 끄는 동안 놓일 자리를 반투명 상자로 미리 보여 주고, Esc면 취소.
   */
  beginDrag(tab: HubPaneTab, e: PointerEvent, source: HTMLElement): void {
    if (e.button !== 0 || this.#arranging) return;
    const id = e.pointerId;
    const sx = e.clientX;
    const sy = e.clientY;
    let started = false;
    let drop: { target: HubPaneTab | 'root'; zone: DropZone } | undefined;
    const overlay = el('div', { cls: 'drop-overlay', attrs: { 'aria-hidden': 'true', hidden: true } });
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return;
      if (!started) {
        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < DRAG_THRESHOLD) return;
        started = true;
        this.#arranging = true;
        try {
          source.setPointerCapture(id);
        } catch {
          // 이미 떨어진 요소 — 창 듣개로 계속 받아요
        }
        document.documentElement.classList.add('m42-arranging');
        source.classList.add('drag-source');
        document.body.append(overlay);
        this.#deps.onDragging(true);
      }
      ev.preventDefault();
      drop = this.#hitTest(tab, ev.clientX, ev.clientY, overlay);
    };
    const finish = (commit: boolean) => {
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', cancel, true);
      window.removeEventListener('keydown', key, true);
      if (!started) return;
      try {
        if (source.hasPointerCapture(id)) source.releasePointerCapture(id);
      } catch {
        // 떨어진 요소
      }
      overlay.remove();
      document.documentElement.classList.remove('m42-arranging');
      source.classList.remove('drag-source');
      this.#arranging = false;
      this.#deps.onDragging(false);
      // 끈 뒤 따라오는 click은 삼켜요(탭 단추·칸이 눌린 것으로 읽히지 않게)
      const swallow = (ce: MouseEvent) => {
        ce.stopPropagation();
        ce.preventDefault();
      };
      window.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener('click', swallow, true), 0);
      if (commit && drop) this.#deps.onDrop(tab, drop.target, drop.zone);
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId === id) finish(true);
    };
    const cancel = (ev: PointerEvent) => {
      if (ev.pointerId === id) finish(false);
    };
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || !started) return;
      ev.preventDefault();
      ev.stopPropagation();
      finish(false);
    };
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', cancel, true);
    window.addEventListener('keydown', key, true);
  }

  /** 놓일 자리 찾기 + 미리보기 상자 — 아래 영역 바깥 가장자리 띠(칸이 둘 이상일 때) → 그 아래 칸의 가장자리(25%)·가운데 */
  #hitTest(dragged: HubPaneTab, x: number, y: number, overlay: HTMLElement): { target: HubPaneTab | 'root'; zone: DropZone } | undefined {
    const show = (r?: { left: number; top: number; width: number; height: number }) => {
      overlay.hidden = !r;
      if (!r) return;
      overlay.style.left = `${r.left}px`;
      overlay.style.top = `${r.top}px`;
      overlay.style.width = `${Math.max(0, r.width)}px`;
      overlay.style.height = `${Math.max(0, r.height)}px`;
    };
    const c = this.element.getBoundingClientRect();
    if (x < c.left || x > c.right || y < c.top || y > c.bottom) {
      show();
      return undefined;
    }
    const inLayout = layoutTabs(this.#layout).includes(dragged);
    const shown = this.#panes.size;
    const after = inLayout ? shown : shown + 1;
    if (shown >= 2) {
      const d: [DropZone, number][] = [
        ['left', x - c.left],
        ['right', c.right - x],
        ['top', y - c.top],
        ['bottom', c.bottom - y],
      ];
      const [edge, dist] = d.reduce((a, b) => (b[1] < a[1] ? b : a));
      if (dist <= ROOT_BAND_PX) {
        const share = 1 / Math.max(2, after);
        show(
          edge === 'left'
            ? { left: c.left, top: c.top, width: c.width * share, height: c.height }
            : edge === 'right'
              ? { left: c.right - c.width * share, top: c.top, width: c.width * share, height: c.height }
              : edge === 'top'
                ? { left: c.left, top: c.top, width: c.width, height: c.height * share }
                : { left: c.left, top: c.bottom - c.height * share, width: c.width, height: c.height * share },
        );
        return { target: 'root', zone: edge };
      }
    }
    const hit = document.elementFromPoint(x, y);
    const paneEl = hit instanceof Element ? hit.closest<HTMLElement>('.pane') : null;
    const target = paneEl && this.element.contains(paneEl) ? (paneEl.dataset.tab as HubPaneTab | undefined) : undefined;
    if (!paneEl || !target || target === dragged) {
      show();
      return undefined;
    }
    const r = paneEl.getBoundingClientRect();
    const fx = (x - r.left) / Math.max(1, r.width);
    const fy = (y - r.top) / Math.max(1, r.height);
    const edges: [DropZone, number][] = [
      ['left', fx],
      ['right', 1 - fx],
      ['top', fy],
      ['bottom', 1 - fy],
    ];
    const [edge, dist] = edges.reduce((a, b) => (b[1] < a[1] ? b : a));
    // 가운데(자리 바꾸기)는 둘 다 분할에 있을 때만 — 새 탭은 늘 가장자리에
    const zone: DropZone = dist < EDGE_FRACTION || !inLayout ? edge : 'center';
    const inset = 6;
    show(
      zone === 'left'
        ? { left: r.left, top: r.top, width: r.width / 2, height: r.height }
        : zone === 'right'
          ? { left: r.left + r.width / 2, top: r.top, width: r.width / 2, height: r.height }
          : zone === 'top'
            ? { left: r.left, top: r.top, width: r.width, height: r.height / 2 }
            : zone === 'bottom'
              ? { left: r.left, top: r.top + r.height / 2, width: r.width, height: r.height / 2 }
              : { left: r.left + inset, top: r.top + inset, width: r.width - 2 * inset, height: r.height - 2 * inset },
    );
    overlay.classList.toggle('swap', zone === 'center');
    return { target, zone };
  }

  #splitter(dir: 'row' | 'column', path: LayoutPath, index: number, between: string): HTMLElement {
    const s = el('div', {
      cls: 'splitter',
      attrs: {
        role: 'separator',
        tabindex: 0,
        'data-dir': dir,
        'aria-orientation': dir === 'row' ? 'vertical' : 'horizontal',
        // 칸막이마다 어느 칸 사이인지 붙여요(2×2에서 셋이 같은 이름이 되지 않게)
        'aria-label': t('pane.splitterBetween', between),
        'aria-valuemin': 0,
        'aria-valuemax': 100,
        title: t('pane.splitter'),
      },
    });
    let start = 0;
    let span = 1;
    let startSizes: number[] = [];
    let startLayout: HubLayoutNode | null = null;
    /** 이 칸막이가 끄는 중인지 — 놓기·잃은 포인터 잡기 어느 쪽이 먼저 와도 한 번만 끝내요 */
    let mine = false;
    const pos = (e: PointerEvent) => (dir === 'row' ? e.clientX : e.clientY);
    s.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const node = this.#nodeAt(path);
      const box = s.parentElement;
      if (!node || node.kind !== 'split' || !box) return;
      e.preventDefault();
      s.setPointerCapture(e.pointerId);
      const r = box.getBoundingClientRect();
      const bars = (this.#splitters.get(pathKey(path)) ?? []).reduce((a, b) => a + (dir === 'row' ? b.offsetWidth : b.offsetHeight), 0);
      span = Math.max(1, (dir === 'row' ? r.width : r.height) - bars);
      start = pos(e);
      startSizes = [...node.sizes];
      startLayout = this.#layout;
      mine = true;
      this.#dragging = true;
      s.classList.add('dragging');
      this.element.classList.add('resizing');
      this.#deps.onDragging(true);
    });
    s.addEventListener('pointermove', (e) => {
      if (!mine || !this.#dragging || !s.hasPointerCapture(e.pointerId) || !startLayout) return;
      const sizes = resizePair(startSizes, index, (pos(e) - start) / span);
      this.#layout = setSizesAt(startLayout, path, sizes);
      if (this.#layout) this.#applySizes(this.#layout);
    });
    // 놓기·취소·포인터 잡기를 잃음(창 밖·다른 요소) 어느 것이든 끝내요 — 잃었을 때는 이미 잡기가 풀려 있어서 hasPointerCapture를 보지 않아요
    const end = (e: PointerEvent) => {
      if (!mine) return;
      mine = false;
      if (s.hasPointerCapture(e.pointerId)) s.releasePointerCapture(e.pointerId);
      s.classList.remove('dragging');
      const moved = this.#dragging && this.#layout && startLayout !== this.#layout ? this.#layout : null;
      startLayout = null;
      this.#endDrag();
      if (moved) this.#deps.onResize(moved, 400);
    };
    s.addEventListener('pointerup', end);
    s.addEventListener('pointercancel', end);
    s.addEventListener('lostpointercapture', end);
    const nudge = (sizes: number[]) => {
      if (!this.#layout) return;
      this.#layout = setSizesAt(this.#layout, path, sizes);
      if (!this.#layout) return;
      this.#applySizes(this.#layout);
      this.#deps.onResize(this.#layout, 400);
    };
    s.addEventListener('keydown', (e) => {
      const node = this.#nodeAt(path);
      if (!node || node.kind !== 'split') return;
      const back = dir === 'row' ? 'ArrowLeft' : 'ArrowUp';
      const fwd = dir === 'row' ? 'ArrowRight' : 'ArrowDown';
      if (e.key !== back && e.key !== fwd) return;
      e.preventDefault();
      nudge(resizePair(node.sizes, index, e.key === fwd ? KEY_STEP : -KEY_STEP));
    });
    // 두 번 누르면 이웃한 두 칸을 같게
    s.addEventListener('dblclick', () => {
      const node = this.#nodeAt(path);
      if (!node || node.kind !== 'split') return;
      const a = node.sizes[index] ?? 0;
      const b = node.sizes[index + 1] ?? 0;
      nudge(resizePair(node.sizes, index, (b - a) / 2));
    });
    return s;
  }

  #nodeAt(path: LayoutPath): HubLayoutNode | undefined {
    let node: HubLayoutNode | undefined = this.#layout ?? undefined;
    for (const i of path) node = node?.kind === 'split' ? node.children[i] : undefined;
    return node;
  }

  /** 크기만 고쳐요(CSSOM — 엄격한 CSP에서도 돼요) */
  #applySizes(layout: HubLayoutNode): void {
    const walk = (node: HubLayoutNode, path: LayoutPath) => {
      if (node.kind !== 'split') return;
      const kids = this.#splits.get(pathKey(path));
      node.sizes.forEach((sz, i) => {
        const k = kids?.[i];
        if (k) k.style.flexGrow = String(Math.round(sz * 10000) / 10000);
      });
      let acc = 0;
      (this.#splitters.get(pathKey(path)) ?? []).forEach((s, i) => {
        acc += node.sizes[i] ?? 0;
        s.setAttribute('aria-valuenow', String(Math.round(acc * 100)));
      });
      node.children.forEach((c, i) => walk(c, [...path, i]));
    };
    walk(layout, []);
  }

  #markCurrent(tab: HubPaneTab): void {
    for (const [t2, p] of this.#panes) p.classList.toggle('current', t2 === tab && this.#panes.size > 1);
  }
}

// ---- 프리셋 칩·배치 메뉴(탭 줄 오른쪽) ----

export interface PresetBarDeps {
  naming: Naming;
  /** undefined = «단일 뷰» */
  onSelect: (id: string | undefined) => void;
  onNew: () => void;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
}

/**
 * <details> 메뉴: Esc면 닫아요(바깥 누르기는 PresetBar가 문서에 한 번만 건 듣개가 닫아요 — 칩을 다시 그릴 때마다 듣개를 걸면 쌓여요).
 * 열 때 창 밖으로 나가면(탭 줄이 두 줄로 꺾여 «배치»가 왼쪽 끝에 오면) 안으로 밀어 넣어요 — CSSOM이라 엄격한 CSP에서도 돼요.
 */
function wireMenu(menu: HTMLDetailsElement, summary: HTMLElement): void {
  menu.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !menu.open) return;
    menu.open = false;
    summary.focus();
  });
  menu.addEventListener('toggle', () => {
    const panel = menu.querySelector<HTMLElement>(':scope > .menu-panel');
    if (!panel) return;
    panel.style.removeProperty('right');
    if (!menu.open) return;
    const r = panel.getBoundingClientRect();
    const room = document.documentElement.clientWidth;
    const pad = 4;
    if (r.left < pad) panel.style.right = `${r.left - pad}px`;
    else if (r.right > room - pad) panel.style.right = `${r.right - (room - pad)}px`;
  });
}

/** 칩 다시 그리기 기준 — 칸 크기(sizes)는 빼요(칩·이름·배치 틀은 모양·이름만 봐요, 칸막이를 놓을 때마다 다시 그리지 않게) */
function presetBarSig(prefs: HubSharedPrefs, splitShown: boolean, renaming: string | undefined): string {
  return JSON.stringify([prefs.activePresetId, prefs.presets.map((p) => [p.id, p.name, p.nameAuto, layoutStructureKey(p.layout)]), splitShown, renaming]);
}

export class PresetBar {
  readonly element: HTMLElement;
  #deps: PresetBarDeps;
  #chips: HTMLElement;
  #sig = '';
  #renaming: string | undefined;
  /** 칩을 지우는 중 — 지우면서 이름 칸의 blur가 와도 저장하지 않아요(다시 그리기 안에서 또 그리면 지우기가 깨져요) */
  #rendering = false;
  #prefs: HubSharedPrefs = { version: 1, presets: [] };
  #splitShown = false;

  constructor(deps: PresetBarDeps) {
    this.#deps = deps;
    this.#chips = el('div', { cls: 'preset-chips' });
    this.element = el('div', { cls: 'view-presets', attrs: { role: 'group', 'aria-label': t('presets.label') } }, this.#chips);
    // 바깥을 누르면 열린 메뉴를 닫아요 — 듣개는 여기 한 번만(칩마다 걸면 다시 그릴 때마다 쌓여요)
    document.addEventListener(
      'pointerdown',
      (e) => {
        for (const menu of this.element.querySelectorAll<HTMLDetailsElement>('details.menu[open]')) {
          if (!(e.target instanceof Node) || !menu.contains(e.target)) menu.open = false;
        }
      },
      true,
    );
  }

  /** splitShown = 분할을 지금 보여 주는지(아니면 지금 프리셋 칩을 흐리게 — 누르면 분할이 돌아와요) */
  render(prefs: HubSharedPrefs, splitShown: boolean): void {
    this.#prefs = prefs;
    this.#splitShown = splitShown;
    const active = activePreset(prefs);
    if (this.#renaming !== undefined) {
      // 이름을 고치는 중이면 칩을 다시 만들지 않아요(다른 통합 창·저장 응답이 와도 적던 글과 초점을 지켜요) — 끝나면 최신 것으로 그려요.
      // 고치던 프리셋이 지워졌으면 그만두고 그려요
      const input = this.#chips.querySelector('input.preset-rename');
      if (input?.isConnected && prefs.presets.some((p) => p.id === this.#renaming)) {
        this.#sig = '';
        return;
      }
      if (input) this.#renaming = undefined;
    }
    const sig = presetBarSig(prefs, splitShown, this.#renaming);
    if (sig === this.#sig) return;
    this.#sig = sig;
    const menuOpen = [...this.#chips.querySelectorAll('details')].find((d) => d.open)?.dataset.presetId;
    this.#rendering = true;
    try {
      clear(this.#chips);
    } finally {
      this.#rendering = false;
    }
    this.#chips.append(
      el('button', {
        cls: ['preset-chip', !active && 'active'],
        attrs: { type: 'button', 'aria-pressed': String(!active), title: t('presets.singleTitle') },
        text: t('presets.single'),
        on: { click: () => this.#deps.onSelect(undefined) },
      }),
    );
    for (const p of prefs.presets) this.#chips.append(this.#chip(p, p.id === active?.id, p.id === menuOpen));
    this.#chips.append(
      el('button', {
        cls: 'preset-chip preset-new',
        attrs: { type: 'button', title: t('presets.new'), 'aria-label': t('presets.new'), disabled: prefs.presets.length >= HUB_PRESETS_MAX },
        text: '+',
        on: { click: () => this.#deps.onNew() },
      }),
    );
  }

  #chip(p: HubPreset, on: boolean, menuOpen: boolean): HTMLElement {
    const name = presetName(p, this.#deps.naming);
    if (this.#renaming === p.id) return el('span', { cls: ['preset-wrap', on && 'active'] }, this.#renameInput(p, name));
    const chip = el('button', {
      cls: ['preset-chip', on && 'active', on && !this.#splitShown && 'dim'],
      attrs: { type: 'button', 'aria-pressed': String(on), title: t('presets.chipTitle', name), 'data-preset-id': p.id },
      text: name,
      on: {
        click: () => this.#deps.onSelect(p.id),
        dblclick: () => this.#startRename(p.id),
      },
    });
    const summary = el('summary', { cls: 'preset-more', attrs: { title: t('presets.menu'), 'aria-label': `${t('presets.menu')}: ${name}` }, text: '▾' });
    const del = confirmButton(t('presets.delete'), t('presets.deleteConfirm'), () => this.#deps.onDelete(p.id), 'small danger');
    const menu = el(
      'details',
      { cls: 'menu preset-menu', attrs: { 'data-preset-id': p.id } },
      summary,
      el(
        'div',
        { cls: 'menu-panel', attrs: { role: 'group', 'aria-label': `${t('presets.menu')}: ${name}` } },
        el('button', {
          cls: 'btn small',
          attrs: { type: 'button' },
          text: `✎ ${t('presets.rename')}`,
          on: {
            click: () => {
              menu.open = false;
              this.#startRename(p.id);
            },
          },
        }),
        del,
      ),
    );
    menu.open = menuOpen;
    wireMenu(menu, summary);
    return el('span', { cls: ['preset-wrap', on && 'active'] }, chip, menu);
  }

  #startRename(id: string): void {
    this.#renaming = id;
    this.#sig = '';
    this.render(this.#prefs, this.#splitShown);
    const input = this.#chips.querySelector<HTMLInputElement>('input.preset-rename');
    input?.focus({ preventScroll: true });
    input?.select();
  }

  #renameInput(p: HubPreset, name: string): HTMLInputElement {
    let done = false;
    /** refocus = Enter·Esc로 끝냈을 때만 칩으로 초점을 돌려요(다른 곳을 눌러 떠났으면 그 자리로 가게 두어요) */
    const finish = (save: boolean, refocus: boolean) => {
      if (done) return;
      done = true;
      // 칩을 지우는 중에 떨어져 나간 거면 저장하지 않아요(고치던 프리셋이 지워졌어요)
      if (this.#rendering) return;
      this.#renaming = undefined;
      this.#sig = '';
      if (save) this.#deps.onRename(p.id, input.value);
      this.render(this.#prefs, this.#splitShown);
      if (refocus) this.#chips.querySelector<HTMLElement>(`button[data-preset-id="${p.id}"]`)?.focus({ preventScroll: true });
    };
    const input = el('input', {
      cls: 'preset-rename',
      attrs: {
        type: 'text',
        value: p.nameAuto ? '' : name,
        placeholder: name,
        maxlength: HUB_PRESET_NAME_MAX,
        'aria-label': t('presets.renameLabel'),
        title: t('presets.renameLabel'),
        spellcheck: 'false',
        autocomplete: 'off',
      },
      on: {
        keydown: (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            finish(true, true);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            finish(false, true);
          }
        },
        // 다른 곳을 눌러 떠나면 저장 — 한 차례 뒤에(눌린 칩·단추가 click을 받기 전에 칩 줄을 다시 만들지 않게)
        blur: () => {
          if (this.#rendering) {
            done = true;
            return;
          }
          setTimeout(() => finish(true, false), 0);
        },
      },
    });
    // 글자 수만큼 넓게(너무 좁거나 넓지 않게) — CSSOM
    input.size = Math.max(8, Math.min(28, name.length + 2));
    return input;
  }
}

// 작은 DOM 빌더. innerHTML·인라인 style을 쓰지 않아서 엄격한 CSP에서도 돌아요.

type Child = Node | string | null | undefined | false;
type Attrs = Record<string, string | number | boolean | null | undefined>;
type Handlers = { [K in keyof HTMLElementEventMap]?: (ev: HTMLElementEventMap[K]) => void };

export interface ElOptions {
  cls?: string | (string | false | null | undefined)[];
  attrs?: Attrs;
  on?: Handlers;
  text?: string;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  opts: ElOptions = {},
  ...children: (Child | Child[])[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (opts.cls) {
    const list = Array.isArray(opts.cls) ? opts.cls : [opts.cls];
    for (const c of list) if (c) e.classList.add(...c.split(/\s+/).filter(Boolean));
  }
  if (opts.text !== undefined) e.textContent = opts.text;
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    e.append(c);
  }
  // select.value는 option이 붙은 뒤에 넣어야 해서 자식 다음에 속성을 넣어요.
  if (opts.attrs) {
    for (const [k, v] of Object.entries(opts.attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k in e && (k === 'value' || k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'selected')) {
        (e as unknown as Record<string, unknown>)[k] = v;
      } else {
        e.setAttribute(k, v === true ? '' : String(v));
      }
    }
  }
  if (opts.on) {
    for (const [k, h] of Object.entries(opts.on)) if (h) e.addEventListener(k, h as EventListener);
  }
  return e;
}

export function clear(node: Element): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}

/** 버튼 두 번 누르기 확인 — 웹뷰에서는 window.confirm이 막혀 있어서 써요. */
export function confirmButton(label: string, confirmLabel: string, onConfirm: () => void, cls = ''): HTMLButtonElement {
  let armed: ReturnType<typeof setTimeout> | undefined;
  const b = el('button', {
    cls: ['btn', cls],
    attrs: { type: 'button' },
    text: label,
    on: {
      click: (ev) => {
        ev.stopPropagation();
        if (armed !== undefined) {
          clearTimeout(armed);
          armed = undefined;
          b.textContent = label;
          b.classList.remove('armed');
          onConfirm();
          return;
        }
        b.textContent = confirmLabel;
        b.classList.add('armed');
        armed = setTimeout(() => {
          armed = undefined;
          b.textContent = label;
          b.classList.remove('armed');
        }, 3000);
      },
    },
  });
  return b;
}

/**
 * 목록을 통째로 다시 그려도 그 칸 본문(.pane-body)의 스크롤 자리를 지켜요 — 지우는 순간 내용이 비어 맨 위로 가고, 다시 그린 뒤
 * focus({preventScroll})로는 돌아오지 않아요(2026-12-07 검토: 카드의 체크·↑↓를 누르면 목록이 맨 위로 튀었어요).
 */
export function keepScroll(inner: Element, render: () => void): void {
  const box = inner.closest('.pane-body');
  if (!box) {
    render();
    return;
  }
  const top = box.scrollTop;
  const left = box.scrollLeft;
  render();
  if (box.scrollTop !== top) box.scrollTop = top;
  if (box.scrollLeft !== left) box.scrollLeft = left;
}

// ---- 글 고르기(앱처럼: 화면 틀은 못 고르고, 폴더·세션 이름·오류 글만 골라요) ----

/** 글을 고를 수 있는 곳 — 이름에 붙이는 .selectable과, 복사해 갈 오류 문구(.error-line·알림 글). CSS(hub-ui.css)와 같은 목록이에요 */
export const SELECTABLE_SELECTOR = '.selectable, .error-line, .toast-text';

/** DOM Selection에서 여기서 쓰는 만큼만 — 테스트에서 가짜를 넣을 수 있게 */
export interface SelLike {
  isCollapsed: boolean;
  anchorNode: unknown;
  focusNode: unknown;
  toString(): string;
}

/** 고른 글이 비어 있지 않아요(접힌 커서·공백만은 아니에요) */
function hasText(sel: SelLike | null | undefined): sel is SelLike {
  return !!sel && !sel.isCollapsed && sel.toString().trim() !== '';
}

/** 고른 글이 이 요소 안에 있으면 true */
export function selectionInside(sel: SelLike | null | undefined, node: { contains(n: unknown): boolean }): boolean {
  return hasText(sel) && (node.contains(sel.anchorNode) || node.contains(sel.focusNode));
}

/** 노드가 요소면 그 요소, 글 노드면 그 부모 요소 — closest를 부를 수 있는 쪽 */
function elementOf(node: unknown): { closest(selector: string): unknown } | null {
  if (!node || typeof node !== 'object') return null;
  const n = node as { closest?: unknown; parentElement?: unknown };
  if (typeof n.closest === 'function') return n as { closest(selector: string): unknown };
  const p = n.parentElement as { closest?: unknown } | null | undefined;
  return p && typeof p.closest === 'function' ? (p as { closest(selector: string): unknown }) : null;
}

/**
 * 고른 동안 목록 다시 그리기를 미루는 곳 — 다시 그리는 목록 안에 있는 이름·오류 줄만. 알림 글(.toast-text)은 목록 밖이라 목록을 다시 그려도
 * 안 지워지고(새 알림만 지워요), 그걸 고른 동안 목록을 멈추면 상태 표시만 늦어져요
 */
export const HOLD_SELECTOR = '.selectable, .error-line';

/** 다시 그리는 목록 안 이름·오류 줄(HOLD_SELECTOR)에서 시작한 고르기가 살아 있으면 true — 이 동안은 목록을 다시 그리지 않아요(고른 게 지워지지 않게) */
export function selectionInSelectable(sel: SelLike | null | undefined): boolean {
  if (!hasText(sel)) return false;
  const e = elementOf(sel.anchorNode);
  return !!e?.closest(HOLD_SELECTOR);
}

/** 누른 자리와 뗀 자리가 이만큼(px) 떨어져야 «글 고르기 끌기»로 봐요 — 손떨림 한두 px로 클릭이 삼켜지지 않게 */
export const SELECT_DRAG_PX = 6;

export function isSelectDrag(down: { x: number; y: number } | undefined, up: { x: number; y: number }): boolean {
  return !!down && Math.hypot(up.x - down.x, up.y - down.y) >= SELECT_DRAG_PX;
}

/** 고른 이름이 있는 동안 다시 그리기를 미루는 가장 긴 시간(처음 본 때부터) — 목록이 멈춰 있지 않게 */
export const SELECTION_HOLD_MS = 15_000;

/** 고르기를 처음 본 때(since, 0 = 없음)부터 아직 미룰 수 있으면 true */
export function selectionHoldActive(since: number, now: number): boolean {
  return since > 0 && now - since <= SELECTION_HOLD_MS;
}

/** SelectionHold의 시계·타이머 — 테스트에서 가짜를 넣어요 */
export interface HoldClock {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(t: unknown): void;
}

const realClock: HoldClock = {
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
};

/**
 * 이름을 고른 채인 동안 목록 다시 그리기를 미룰지 정하는 상태 — app.ts는 이벤트를 이어 주기만 해요.
 * since: 0 = 고른 것 없음, -1 = 사용자가 다른 걸 눌러 이번 고르기는 안 지킴, 그 밖 = 고르기를 처음 본 때.
 * 처음 본 때부터 SELECTION_HOLD_MS가 지나면 onExpire를 불러요(미룬 그리기를 하게 — 목록이 멈춰 있지 않게).
 */
export class SelectionHold {
  #since = 0;
  #timer: unknown;
  readonly #onExpire: () => void;
  readonly #clock: HoldClock;

  constructor(onExpire: () => void, clock: HoldClock = realClock) {
    this.#onExpire = onExpire;
    this.#clock = clock;
  }

  get since(): number {
    return this.#since;
  }

  /** 지금 고르기를 봤어요(inSelectable = 지킬 곳 안에 고른 글이 있어요) — 그리기를 미뤄야 하면 true */
  seen(inSelectable: boolean): boolean {
    if (!inSelectable) {
      this.#reset();
      return false;
    }
    if (this.#since === 0) {
      this.#since = this.#clock.now();
      this.#timer = this.#clock.setTimer(() => {
        this.#timer = undefined;
        this.#onExpire();
      }, SELECTION_HOLD_MS + 50);
    }
    return selectionHoldActive(this.#since, this.#clock.now());
  }

  /** 고를 수 있는 글 안을 눌렀어요 — 새로 고르기 시작일 수 있어서 처음부터 다시 재요 */
  pressInside(): void {
    this.#reset();
  }

  /** 사용자가 다른 일을 했어요(단추 누르기·값 바꾸기) — 지금 고른 게 남아 있어도 더 지키지 않아요. 앞서 본 적이 없어도(selectionchange가 아직 안 왔어도) 그래요 */
  release(): void {
    this.#reset();
    this.#since = -1;
  }

  dispose(): void {
    this.#reset();
  }

  #reset(): void {
    this.#since = 0;
    if (this.#timer !== undefined) this.#clock.clearTimer(this.#timer);
    this.#timer = undefined;
  }
}

/** 닫힌 <select>에서 고른 값을 옮기는 키(Windows Chromium은 이 키마다 change를 바로 내요) */
const SELECT_MOVE_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);

/**
 * <select>에서 고르면 하는 일(onPick) — 마우스·펼친 목록에서 고르면 바로, 닫힌 채 화살표·글자 키로 옮길 때는 Enter나 초점이 떠날 때 한 번만
 * (2026-12-07 검토: 키마다 저장·자리 바꾸기가 일어나 키보드로는 첫 항목만 고를 수 있었어요). Esc는 옮기기 전 값으로 되돌려요.
 * reset이 있으면 고른 뒤 그 값으로 되돌려요(«▾»·«⇄ 자리 바꾸기»처럼 고르기만 하는 목록).
 */
export function wireSelectPick(sel: HTMLSelectElement, onPick: (value: string, option: HTMLOptionElement | undefined) => void, reset?: string): void {
  let keyed = false;
  let before = sel.value;
  const commit = () => {
    keyed = false;
    const option = sel.selectedOptions[0];
    const value = sel.value;
    if (reset !== undefined) sel.value = reset;
    onPick(value, option);
  };
  sel.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === 'Enter') {
      if (!keyed) return;
      e.preventDefault();
      commit();
      return;
    }
    if (e.key === 'Escape') {
      if (!keyed) return;
      e.preventDefault();
      e.stopPropagation();
      keyed = false;
      sel.value = before;
      return;
    }
    if (SELECT_MOVE_KEYS.has(e.key) || (e.key.length === 1 && e.key !== ' ')) {
      if (!keyed) before = sel.value;
      keyed = true;
    }
  });
  sel.addEventListener('change', () => {
    if (!keyed) commit();
  });
  sel.addEventListener('blur', () => {
    if (keyed && sel.value !== before) commit();
    else keyed = false;
  });
}

// ---- <details> 메뉴 ----

/**
 * <details class="menu"> 메뉴(splitView.ts의 프리셋 메뉴와 같은 동작): Esc면 닫고 summary로 초점을 돌려요. 열 때 창 밖으로 나가면(좁은 칸)
 * 패널을 안으로 밀어 넣어요 — CSSOM이라 엄격한 CSP에서도 돼요. 바깥 누르기는 부르는 쪽이 문서에 한 번만 건 듣개로 닫아요(다시 그릴 때마다 걸면 쌓여요)
 */
export function wireDetailsMenu(menu: HTMLDetailsElement, summary: HTMLElement, onClose?: () => void): void {
  menu.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !menu.open) return;
    e.stopPropagation();
    menu.open = false;
    summary.focus();
  });
  // Tab·Shift+Tab으로 초점이 메뉴 밖으로 나가면 닫아요 — 열린 채 남으면 Esc도 안 듣고(듣개가 메뉴에 있어요) 부르는 쪽 그리기를 계속 미뤄요.
  // relatedTarget이 없으면(창 밖으로·초점 잃음) 닫지 않아요 — 다른 창을 보고 돌아와도 열려 있게(바깥 누르기는 따로 닫아요)
  menu.addEventListener('focusout', (e) => {
    const next = e.relatedTarget;
    if (menu.open && next instanceof Node && !menu.contains(next)) menu.open = false;
  });
  menu.addEventListener('toggle', () => {
    const panel = menu.querySelector<HTMLElement>(':scope > .menu-panel');
    if (panel) {
      panel.style.removeProperty('right');
      if (menu.open) {
        const r = panel.getBoundingClientRect();
        const room = document.documentElement.clientWidth;
        const pad = 4;
        if (r.left < pad) panel.style.right = `${r.left - pad}px`;
        else if (r.right > room - pad) panel.style.right = `${r.right - (room - pad)}px`;
      }
    }
    if (!menu.open) onClose?.();
  });
}

/** 바깥을 눌렀으면 root 안의 열린 메뉴를 닫아요 — 캡처 pointerdown 듣개에서 불러요 */
export function closeMenusOutside(root: ParentNode, target: EventTarget | null): void {
  for (const menu of root.querySelectorAll<HTMLDetailsElement>('details.menu[open]')) {
    if (!(target instanceof Node) || !menu.contains(target)) menu.open = false;
  }
}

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

// 분할 보기·프리셋 순수 함수 — 배치 나무(HubLayoutNode)와 프리셋(HubSharedPrefs)을 DOM 없이 바꿔요(시험: test/layout.test.ts).
// 모양 확인·정리는 프로토콜의 sanitizeLayout·parseHubSharedPrefs를 같이 써요(데몬과 같은 규칙).
import {
  HUB_LAYOUT_MAX_DEPTH,
  HUB_PANE_MIN_SIZE,
  HUB_PRESETS_MAX,
  HUB_PRESET_NAME_MAX,
  HUB_SPLIT_MAX_CHILDREN,
  layoutTabs,
  normalizeSizes,
  type HubLayoutNode,
  type HubPaneTab,
  type HubPreset,
  type HubSharedPrefs,
} from '@mark42/protocol';

export type SplitDir = 'row' | 'column';
type Split = Extract<HubLayoutNode, { kind: 'split' }>;

/** 나눔 안에서 칸까지 가는 길(자식 번호들). 빈 배열 = 뿌리 */
export type LayoutPath = number[];

export const EMPTY_HUB_PREFS: HubSharedPrefs = { version: 1, presets: [] };

/** 프리셋 이름 짓기 — 탭 이름(화면 언어)과 칸이 없을 때의 이름 */
export interface Naming {
  label: (tab: HubPaneTab) => string;
  empty: string;
}

export function pane(tab: HubPaneTab): HubLayoutNode {
  return { kind: 'pane', tab };
}

function split(dir: SplitDir, children: HubLayoutNode[], sizes?: number[]): HubLayoutNode {
  if (children.length === 1) return children[0]!;
  return { kind: 'split', dir, children, sizes: normalizeSizes(sizes, children.length) };
}

export function hasPane(layout: HubLayoutNode | null, tab: HubPaneTab): boolean {
  return layoutTabs(layout).includes(tab);
}

export function paneCount(layout: HubLayoutNode | null): number {
  return layoutTabs(layout).length;
}

/** 같은 방향 나눔이 겹쳐 있으면 펴요(크기는 곱해서) — row[a, row[b, c]] → row[a, b, c] */
function flatten(node: HubLayoutNode): HubLayoutNode {
  if (node.kind === 'pane') return node;
  const kids: HubLayoutNode[] = [];
  const sizes: number[] = [];
  node.children.forEach((c0, i) => {
    const c = flatten(c0);
    const s = node.sizes[i] ?? 1 / node.children.length;
    if (c.kind === 'split' && c.dir === node.dir && kids.length + c.children.length + (node.children.length - i - 1) <= HUB_SPLIT_MAX_CHILDREN) {
      c.children.forEach((cc, j) => {
        kids.push(cc);
        sizes.push(s * (c.sizes[j] ?? 1 / c.children.length));
      });
    } else {
      kids.push(c);
      sizes.push(s);
    }
  });
  return split(node.dir, kids, sizes);
}

/**
 * 칸 더하기 — 뒤에 붙여요. 칸 하나면 좌우로 나란히, 이미 나눔이면 그 나눔(같은 방향)에 하나 더(다른 칸은 비율대로 줄여요).
 * 이미 있는 탭이면 그대로.
 */
export function addPane(layout: HubLayoutNode | null, tab: HubPaneTab): HubLayoutNode {
  if (!layout) return pane(tab);
  if (hasPane(layout, tab)) return layout;
  if (layout.kind === 'pane') return split('row', [layout, pane(tab)], [0.5, 0.5]);
  const n = layout.children.length;
  if (n >= HUB_SPLIT_MAX_CHILDREN) return split('row', [layout, pane(tab)], [0.5, 0.5]);
  const sizes = [...layout.sizes.map((s) => (s * n) / (n + 1)), 1 / (n + 1)];
  return split(layout.dir, [...layout.children, pane(tab)], sizes);
}

/** 칸 빼기 — 남은 칸이 하나인 나눔은 그 칸으로 줄이고, 같은 방향 나눔은 펴요. 남는 칸이 없으면 null */
export function removePane(layout: HubLayoutNode | null, tab: HubPaneTab): HubLayoutNode | null {
  const drop = (node: HubLayoutNode): HubLayoutNode | null => {
    if (node.kind === 'pane') return node.tab === tab ? null : node;
    const kids: HubLayoutNode[] = [];
    const sizes: number[] = [];
    node.children.forEach((c, i) => {
      const k = drop(c);
      if (k) {
        kids.push(k);
        sizes.push(node.sizes[i] ?? 1);
      }
    });
    if (kids.length === 0) return null;
    return split(node.dir, kids, sizes);
  };
  if (!layout) return null;
  const out = drop(layout);
  return out ? flatten(out) : null;
}

/** 두 칸 자리 바꾸기(크기·모양은 그대로) */
export function swapPanes(layout: HubLayoutNode | null, a: HubPaneTab, b: HubPaneTab): HubLayoutNode | null {
  if (!layout || a === b || !hasPane(layout, a) || !hasPane(layout, b)) return layout;
  const walk = (node: HubLayoutNode): HubLayoutNode => {
    if (node.kind === 'pane') return node.tab === a ? pane(b) : node.tab === b ? pane(a) : node;
    return { ...node, children: node.children.map(walk), sizes: [...node.sizes] };
  };
  return walk(layout);
}

export function nodeAt(layout: HubLayoutNode | null, path: LayoutPath): HubLayoutNode | undefined {
  let node: HubLayoutNode | undefined = layout ?? undefined;
  for (const i of path) {
    if (!node || node.kind !== 'split') return undefined;
    node = node.children[i];
  }
  return node;
}

/** 이웃한 두 칸(index·index+1) 사이 칸막이를 delta(비율)만큼 옮겨요. 두 칸 다 최소 비율 이상, 나머지 칸은 그대로 */
export function resizePair(sizes: readonly number[], index: number, delta: number, min = HUB_PANE_MIN_SIZE): number[] {
  const out = [...sizes];
  const a = out[index];
  const b = out[index + 1];
  if (a === undefined || b === undefined || !Number.isFinite(delta)) return out;
  const floor = Math.min(min, 1 / sizes.length);
  const total = a + b;
  const na = Math.min(Math.max(a + delta, floor), total - floor);
  out[index] = na;
  out[index + 1] = total - na;
  return out;
}

/**
 * 격자(십자 2×2 등): 뿌리 나눔의 자식이 모두 반대 방향 나눔이고 칸 수가 같고 그 안이 모두 칸이면 true.
 * 격자 안쪽 칸막이는 함께 움직여요(십자가 어긋나지 않게).
 */
export function isGrid(node: HubLayoutNode | undefined): node is Split {
  if (!node || node.kind !== 'split' || node.children.length < 2) return false;
  const first = node.children[0]!;
  if (first.kind !== 'split') return false;
  return node.children.every(
    (c) =>
      c.kind === 'split' &&
      c.dir !== node.dir &&
      c.children.length === first.children.length &&
      c.children.every((cc) => cc.kind === 'pane'),
  );
}

/** path의 나눔 크기를 바꿔요. 그 나눔이 격자 안쪽이면 형제 나눔도 같은 크기로 */
export function setSizesAt(layout: HubLayoutNode | null, path: LayoutPath, sizes: readonly number[]): HubLayoutNode | null {
  if (!layout) return layout;
  const target = nodeAt(layout, path);
  if (!target || target.kind !== 'split') return layout;
  const norm = normalizeSizes([...sizes], target.children.length);
  const parentPath = path.slice(0, -1);
  const mirror = path.length > 0 && isGrid(nodeAt(layout, parentPath));
  const walk = (node: HubLayoutNode, at: LayoutPath): HubLayoutNode => {
    if (node.kind === 'pane') return node;
    const same = at.length === path.length && at.every((v, i) => v === path[i]);
    const sibling = mirror && at.length === path.length && parentPath.every((v, i) => v === at[i]);
    return {
      ...node,
      sizes: same || sibling ? [...norm] : [...node.sizes],
      children: node.children.map((c, i) => walk(c, [...at, i])),
    };
  };
  return walk(layout, []);
}

// ---- 끌어서 배치(칸 머리·탭 단추를 끌어 다른 칸 가장자리·가운데, 아래 영역 바깥 가장자리에 놓기) ----

/** 놓을 자리 — 가장자리는 그쪽으로 나눠 넣고, 가운데는 두 칸 자리 바꾸기 */
export type DropZone = 'left' | 'right' | 'top' | 'bottom' | 'center';
export type StepDir = 'left' | 'right' | 'up' | 'down';

const EDGE: Record<Exclude<DropZone, 'center'>, { dir: SplitDir; before: boolean }> = {
  left: { dir: 'row', before: true },
  right: { dir: 'row', before: false },
  top: { dir: 'column', before: true },
  bottom: { dir: 'column', before: false },
};

/** 나눔이 겹친 깊이(칸 하나 = 0) */
export function layoutDepth(node: HubLayoutNode | null): number {
  if (!node || node.kind === 'pane') return 0;
  return 1 + Math.max(...node.children.map(layoutDepth));
}

/**
 * dragged 칸(분할에 없던 탭이면 새로)을 target 칸의 zone 쪽에 놓아요. target 'root' = 아래 영역 전체의 그 가장자리.
 * - 가장자리: target 칸을 그 방향으로 반씩 나눠 넣어요(같은 방향 나눔 안이면 옆 칸으로 펴져요)
 * - 가운데: 둘 다 분할에 있으면 자리 바꾸기, 새 탭이면 오른쪽에
 * 결과는 늘 정리돼요(칸 하나 나눔은 줄이고, 같은 방향은 펴요). 깊이가 넘거나 놓을 수 없으면 원래 배치 그대로.
 */
export function dropPane(layout: HubLayoutNode | null, dragged: HubPaneTab, target: HubPaneTab | 'root', zone: DropZone): HubLayoutNode | null {
  if (target === dragged) return layout;
  const inLayout = hasPane(layout, dragged);
  let z = zone;
  if (z === 'center') {
    if (target === 'root') return layout;
    if (inLayout) return swapPanes(layout, dragged, target);
    z = 'right';
  }
  const { dir, before } = EDGE[z];
  const rest = inLayout ? removePane(layout, dragged) : layout;
  let out: HubLayoutNode;
  if (!rest) out = pane(dragged);
  else if (target === 'root') {
    const share = 1 / (paneCount(rest) + 1);
    out = before ? split(dir, [pane(dragged), rest], [share, 1 - share]) : split(dir, [rest, pane(dragged)], [1 - share, share]);
  } else {
    if (!hasPane(rest, target)) return layout;
    const put = (node: HubLayoutNode): HubLayoutNode => {
      if (node.kind === 'pane') {
        if (node.tab !== target) return node;
        return split(dir, before ? [pane(dragged), node] : [node, pane(dragged)], [0.5, 0.5]);
      }
      return { ...node, children: node.children.map(put), sizes: [...node.sizes] };
    };
    out = put(rest);
  }
  out = flatten(out);
  return layoutDepth(out) > HUB_LAYOUT_MAX_DEPTH ? layout : out;
}

export interface PaneRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 칸마다 차지하는 자리(아래 영역 전체 = 0~1 정사각형, 칸막이 두께는 빼고 비율로만) */
export function paneRects(layout: HubLayoutNode | null): Map<HubPaneTab, PaneRect> {
  const out = new Map<HubPaneTab, PaneRect>();
  const walk = (node: HubLayoutNode, r: PaneRect) => {
    if (node.kind === 'pane') {
      out.set(node.tab, r);
      return;
    }
    let at = 0;
    node.children.forEach((c, i) => {
      const s = node.sizes[i] ?? 1 / node.children.length;
      walk(c, node.dir === 'row' ? { x: r.x + at * r.w, y: r.y, w: s * r.w, h: r.h } : { x: r.x, y: r.y + at * r.h, w: r.w, h: s * r.h });
      at += s;
    });
  };
  if (layout) walk(layout, { x: 0, y: 0, w: 1, h: 1 });
  return out;
}

const EPS = 1e-6;

/**
 * 키보드로 한 칸 옮기기(칸 머리에서 Alt+방향키): 그 방향에 맞닿은 이웃 칸(겹치는 길이가 가장 긴 것)의 그쪽 가장자리에 놓아요 —
 * 같은 줄의 옆 칸이면 순서가 바뀌고, 다른 줄이면 그 칸과 나눠요. 그 방향에 이웃이 없으면 아래 영역 전체의 그 가장자리로(이미 그 가장자리
 * 전체를 차지하면 그대로).
 */
export function movePaneStep(layout: HubLayoutNode | null, tab: HubPaneTab, step: StepDir): HubLayoutNode | null {
  const rects = paneRects(layout);
  const me = rects.get(tab);
  if (!me || rects.size < 2) return layout;
  let best: { tab: HubPaneTab; gap: number; overlap: number } | undefined;
  for (const [other, r] of rects) {
    if (other === tab) continue;
    const horizontal = step === 'left' || step === 'right';
    const overlap = horizontal ? Math.min(me.y + me.h, r.y + r.h) - Math.max(me.y, r.y) : Math.min(me.x + me.w, r.x + r.w) - Math.max(me.x, r.x);
    if (overlap <= EPS) continue;
    const gap =
      step === 'left' ? me.x - (r.x + r.w) : step === 'right' ? r.x - (me.x + me.w) : step === 'up' ? me.y - (r.y + r.h) : r.y - (me.y + me.h);
    if (gap < -EPS) continue;
    if (!best || gap < best.gap - EPS || (Math.abs(gap - best.gap) <= EPS && overlap > best.overlap)) best = { tab: other, gap, overlap };
  }
  const zone: DropZone = step === 'up' ? 'top' : step === 'down' ? 'bottom' : step;
  if (best) return dropPane(layout, tab, best.tab, zone);
  const spans =
    step === 'left' || step === 'right'
      ? me.h >= 1 - EPS && (step === 'left' ? me.x <= EPS : me.x + me.w >= 1 - EPS)
      : me.w >= 1 - EPS && (step === 'up' ? me.y <= EPS : me.y + me.h >= 1 - EPS);
  return spans ? layout : dropPane(layout, tab, 'root', zone);
}

/** 크기·탭을 뺀 모양 — row(p,column(p,p)) */
export function layoutShape(node: HubLayoutNode | null): string {
  if (!node) return '';
  if (node.kind === 'pane') return 'p';
  return `${node.dir}(${node.children.map(layoutShape).join(',')})`;
}

/** 크기를 뺀 모양 + 탭 — 이게 바뀌면 화면 칸을 다시 짜요(크기만 바뀌면 크기만 고쳐요) */
export function layoutStructureKey(node: HubLayoutNode | null): string {
  if (!node) return '';
  if (node.kind === 'pane') return node.tab;
  return `${node.dir}(${node.children.map(layoutStructureKey).join(',')})`;
}

// ---- 프리셋 ----

/** «A + B» — 칸 탭 이름을 차례로. 칸이 없으면 naming.empty */
export function autoName(layout: HubLayoutNode | null, naming: Naming): string {
  const tabs = layoutTabs(layout);
  if (tabs.length === 0) return naming.empty;
  return tabs.map((t) => naming.label(t)).join(' + ').slice(0, HUB_PRESET_NAME_MAX);
}

/** 보이는 이름 — 자동 이름이면 지금 칸·언어로 다시 지어요 */
export function presetName(p: HubPreset, naming: Naming): string {
  return p.nameAuto ? autoName(p.layout, naming) : p.name;
}

const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** 새 프리셋 id(영숫자 — 프로토콜 규칙 /^[A-Za-z0-9_-]{1,40}$/), 겹치지 않게 */
export function newPresetId(existing: Iterable<string>, rand: () => number = Math.random, now: number = Date.now()): string {
  const used = new Set(existing);
  for (;;) {
    let tail = '';
    for (let i = 0; i < 4; i++) tail += ID_CHARS[Math.floor(rand() * ID_CHARS.length) % ID_CHARS.length];
    const id = `v${now.toString(36)}${tail}`;
    if (!used.has(id)) return id;
  }
}

export function activePreset(prefs: HubSharedPrefs | undefined): HubPreset | undefined {
  if (!prefs?.activePresetId) return undefined;
  return prefs.presets.find((p) => p.id === prefs.activePresetId);
}

export function activeLayout(prefs: HubSharedPrefs | undefined): HubLayoutNode | null {
  return activePreset(prefs)?.layout ?? null;
}

function withPreset(prefs: HubSharedPrefs, id: string, f: (p: HubPreset) => HubPreset): HubSharedPrefs {
  return { ...prefs, presets: prefs.presets.map((p) => (p.id === id ? f(p) : p)) };
}

function named(p: HubPreset, naming: Naming): HubPreset {
  return p.nameAuto ? { ...p, name: autoName(p.layout, naming) } : p;
}

/** 새 프리셋(자동 이름)을 만들고 그것으로 바꿔요. 상한이면 undefined */
export function createPreset(prefs: HubSharedPrefs, layout: HubLayoutNode | null, naming: Naming, id: string): HubSharedPrefs | undefined {
  if (prefs.presets.length >= HUB_PRESETS_MAX) return undefined;
  const p: HubPreset = { id, name: autoName(layout, naming), nameAuto: true, layout };
  return { ...prefs, presets: [...prefs.presets, p], activePresetId: id };
}

/** 지금 프리셋의 배치를 바꿔요(자동 이름이면 이름도). «단일 뷰»면 그대로 */
export function setActiveLayout(prefs: HubSharedPrefs, layout: HubLayoutNode | null, naming: Naming): HubSharedPrefs {
  const a = activePreset(prefs);
  if (!a) return prefs;
  return withPreset(prefs, a.id, (p) => named({ ...p, layout }, naming));
}

/**
 * 탭을 분할 보기에 두거나 빼요. «단일 뷰»에서 두면 그 탭 하나로 새 프리셋(자동 이름)을 만들어 바꿔요.
 * 상한이라 못 만들면 undefined.
 */
/**
 * 탭을 지금 프리셋에 두거나 빼요. «단일 뷰»(지금 프리셋 없음)면 새 프리셋을 만들어요 — seed(보고 있던 탭)가 다른 탭이면
 * 그 탭과 함께 둘로 나눠 시작해요(하나짜리 프리셋은 화면이 그대로라 눌러도 아무 일 없어 보여서, 2026-12-07 검토).
 */
export function togglePane(prefs: HubSharedPrefs, tab: HubPaneTab, naming: Naming, newId: () => string, seed?: HubPaneTab): HubSharedPrefs | undefined {
  const a = activePreset(prefs);
  if (!a) return createPreset(prefs, seed && seed !== tab ? addPane(pane(seed), tab) : pane(tab), naming, newId());
  const layout = hasPane(a.layout, tab) ? removePane(a.layout, tab) : addPane(a.layout, tab);
  return setActiveLayout(prefs, layout, naming);
}

/** 이름 바꾸기 — 빈 이름이면 자동 이름으로 돌아가요 */
export function renamePreset(prefs: HubSharedPrefs, id: string, name: string, naming: Naming): HubSharedPrefs {
  const clean = name.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, HUB_PRESET_NAME_MAX);
  return withPreset(prefs, id, (p) => (clean ? { ...p, name: clean, nameAuto: false } : named({ ...p, nameAuto: true }, naming)));
}

export function deletePreset(prefs: HubSharedPrefs, id: string): HubSharedPrefs {
  const out: HubSharedPrefs = { version: 1, presets: prefs.presets.filter((p) => p.id !== id) };
  if (prefs.activePresetId && prefs.activePresetId !== id) out.activePresetId = prefs.activePresetId;
  return out;
}

/** 프리셋 고르기 — undefined = «단일 뷰» */
export function selectPreset(prefs: HubSharedPrefs, id: string | undefined): HubSharedPrefs {
  const out: HubSharedPrefs = { version: 1, presets: prefs.presets };
  if (id && prefs.presets.some((p) => p.id === id)) out.activePresetId = id;
  return out;
}

/** 자동 이름 프리셋의 저장 이름을 지금 언어·칸으로 맞춰요. 바뀐 것이 없으면 같은 객체 */
export function refreshAutoNames(prefs: HubSharedPrefs, naming: Naming): HubSharedPrefs {
  let changed = false;
  const presets = prefs.presets.map((p) => {
    if (!p.nameAuto) return p;
    const name = autoName(p.layout, naming);
    if (name === p.name) return p;
    changed = true;
    return { ...p, name };
  });
  return changed ? { ...prefs, presets } : prefs;
}

export function samePrefs(a: HubSharedPrefs | undefined, b: HubSharedPrefs | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

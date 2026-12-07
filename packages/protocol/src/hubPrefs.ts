// 통합 창 공용 설정(2026-12-07) — 분할 배치(고정한 탭들을 아래 영역에 나눠 보여 주기)와 핀 프리셋.
// 데몬이 저장하고(hub.prefs.get/set) exe 통합 창과 VS Code 안 통합 창이 함께 써요. 모양 확인은 양쪽이 같은 함수(parseHubSharedPrefs)로 해요.

/** 분할에 둘 수 있는 통합 창 탭(통합 창 HUB_TABS와 같은 목록) */
export const HUB_PANE_TABS = ['pinned', 'folders', 'tasks', 'usage'] as const;
export type HubPaneTab = (typeof HUB_PANE_TABS)[number];

/** 칸 하나 = 탭 하나, 나눔 = 가로(row: 좌우로 나란히)·세로(column: 위아래로 쌓기) 2~4칸. 십자·복합은 나눔을 겹쳐 만들어요 */
export type HubLayoutNode =
  | { kind: 'pane'; tab: HubPaneTab }
  | { kind: 'split'; dir: 'row' | 'column'; children: HubLayoutNode[]; sizes: number[] };

export interface HubPreset {
  /** 통합 창이 만드는 id(영숫자·_- 1~40자) */
  id: string;
  name: string;
  /** 이름을 사용자가 아직 안 바꿨으면 true — 칸이 바뀔 때 이름을 «A + B»로 다시 지어요 */
  nameAuto: boolean;
  /** null = 고정한 탭 없음(단일 뷰처럼 보여요) */
  layout: HubLayoutNode | null;
}

export interface HubSharedPrefs {
  version: 1;
  presets: HubPreset[];
  /** 지금 쓰는 프리셋. 없으면 기본 제공 «단일 뷰»(저장하지 않아요) */
  activePresetId?: string;
}

export const HUB_PRESETS_MAX = 20;
export const HUB_PRESET_NAME_MAX = 60;
/** 나눔을 겹칠 수 있는 깊이 */
export const HUB_LAYOUT_MAX_DEPTH = 4;
export const HUB_SPLIT_MAX_CHILDREN = 4;
/** 칸 하나의 최소 비율(끌어서 줄일 때) */
export const HUB_PANE_MIN_SIZE = 0.1;
export const HUB_PREFS_MAX_BYTES = 64 * 1024;

const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 비율을 0보다 크게, 합 1로 맞춰요(최소 비율 보장). 개수가 안 맞거나 숫자가 아니면 똑같이 나눠요 */
export function normalizeSizes(sizes: unknown, n: number): number[] {
  const even = Array.from({ length: n }, () => 1 / n);
  if (!Array.isArray(sizes) || sizes.length !== n) return even;
  const nums = sizes.map((s) => (typeof s === 'number' && Number.isFinite(s) && s > 0 ? s : NaN));
  if (nums.some((s) => Number.isNaN(s))) return even;
  const floor = Math.min(HUB_PANE_MIN_SIZE, 1 / n);
  const total = nums.reduce((a, b) => a + b, 0);
  const scaled = nums.map((s) => Math.max(floor, s / total));
  const t2 = scaled.reduce((a, b) => a + b, 0);
  return scaled.map((s) => s / t2);
}

/**
 * 배치 나무를 확인·정리해요: 모르는 탭·깊이 초과·잘못된 나눔은 버리고, 같은 탭은 처음 것만, 칸이 하나뿐인 나눔은 그 칸으로 줄여요.
 * 남는 칸이 없으면 null. `seen`은 탭 중복을 막는 데 써요.
 */
export function sanitizeLayout(v: unknown, depth = 0, seen: Set<string> = new Set()): HubLayoutNode | null {
  if (!isRec(v) || depth > HUB_LAYOUT_MAX_DEPTH) return null;
  if (v.kind === 'pane') {
    const tab = v.tab;
    if (typeof tab !== 'string' || !(HUB_PANE_TABS as readonly string[]).includes(tab) || seen.has(tab)) return null;
    seen.add(tab);
    return { kind: 'pane', tab: tab as HubPaneTab };
  }
  if (v.kind === 'split') {
    if (v.dir !== 'row' && v.dir !== 'column') return null;
    if (!Array.isArray(v.children)) return null;
    const rawSizes = Array.isArray(v.sizes) ? v.sizes : [];
    const kids: HubLayoutNode[] = [];
    const sizes: unknown[] = [];
    v.children.slice(0, HUB_SPLIT_MAX_CHILDREN).forEach((c, i) => {
      const k = sanitizeLayout(c, depth + 1, seen);
      if (k) {
        kids.push(k);
        sizes.push(rawSizes[i]);
      }
    });
    if (kids.length === 0) return null;
    if (kids.length === 1) return kids[0]!;
    return { kind: 'split', dir: v.dir, children: kids, sizes: normalizeSizes(sizes, kids.length) };
  }
  return null;
}

/** 배치에 든 탭(왼쪽 위부터 차례로) */
export function layoutTabs(node: HubLayoutNode | null): HubPaneTab[] {
  if (!node) return [];
  if (node.kind === 'pane') return [node.tab];
  return node.children.flatMap((c) => layoutTabs(c));
}

/**
 * 받은 값을 HubSharedPrefs로 확인·정리해요(데몬 hub.prefs.set·통합 창 읽기 모두). 모양이 아예 틀리면 undefined.
 * 잘못된 프리셋은 빼고, 이름은 다듬고(빈 이름은 «프리셋»), id가 겹치면 뒤의 것을 빼고, 없는 activePresetId는 지워요.
 */
export function parseHubSharedPrefs(v: unknown): HubSharedPrefs | undefined {
  if (!isRec(v) || v.version !== 1 || !Array.isArray(v.presets)) return undefined;
  const presets: HubPreset[] = [];
  const ids = new Set<string>();
  for (const p of v.presets) {
    if (presets.length >= HUB_PRESETS_MAX) break;
    if (!isRec(p) || typeof p.id !== 'string' || !ID_RE.test(p.id) || ids.has(p.id)) continue;
    const name = typeof p.name === 'string' ? p.name.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, HUB_PRESET_NAME_MAX) : '';
    ids.add(p.id);
    presets.push({ id: p.id, name: name || 'Preset', nameAuto: p.nameAuto === true, layout: sanitizeLayout(p.layout) });
  }
  const out: HubSharedPrefs = { version: 1, presets };
  if (typeof v.activePresetId === 'string' && ids.has(v.activePresetId)) out.activePresetId = v.activePresetId;
  return out;
}

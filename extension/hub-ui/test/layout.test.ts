import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HUB_PRESETS_MAX, layoutTabs, parseHubSharedPrefs, sanitizeLayout, type HubLayoutNode, type HubPaneTab, type HubSharedPrefs } from '@mark42/protocol';
import {
  activeLayout,
  addPane,
  autoName,
  dropPane,
  createPreset,
  deletePreset,
  EMPTY_HUB_PREFS,
  isGrid,
  layoutDepth,
  layoutShape,
  movePaneStep,
  paneRects,
  layoutStructureKey,
  newPresetId,
  pane,
  presetName,
  refreshAutoNames,
  removePane,
  renamePreset,
  resizePair,
  selectPreset,
  setSizesAt,
  swapPanes,
  togglePane,
  type Naming,
} from '../src/layout.ts';

const LABEL: Record<string, string> = { pinned: '고정 세션', folders: '폴더', tasks: '작업', usage: '사용량' };
const naming: Naming = { label: (t) => LABEL[t]!, empty: '빈 프리셋' };

/** 배치 만들기(시험용) — 나눔은 똑같이 나눠요 */
const S = (dir: 'row' | 'column', ...children: HubLayoutNode[]): HubLayoutNode => ({ kind: 'split', dir, children, sizes: children.map(() => 1 / children.length) });
type Tpl = 'row2' | 'col2' | 'left1right2' | 'top1bottom2' | 'grid';
function buildTemplate(id: Tpl, tabs: readonly HubPaneTab[]): HubLayoutNode {
  const [a, b, c, d] = tabs.map(pane) as [HubLayoutNode, HubLayoutNode, HubLayoutNode, HubLayoutNode];
  switch (id) {
    case 'row2':
      return S('row', a, b);
    case 'col2':
      return S('column', a, b);
    case 'left1right2':
      return S('row', a, S('column', b, c));
    case 'top1bottom2':
      return S('column', a, S('row', b, c));
    case 'grid':
      return S('column', S('row', a, b), S('row', c, d));
  }
}

const close = (a: number[], b: number[]) => a.length === b.length && a.every((x, i) => Math.abs(x - b[i]!) < 1e-9);

test('addPane: 칸 하나 → 좌우, 나눔이면 같은 방향으로 뒤에 붙이고 비율대로 줄여요', () => {
  let l: HubLayoutNode | null = null;
  l = addPane(l, 'pinned');
  assert.deepEqual(l, pane('pinned'));
  l = addPane(l, 'usage');
  assert.equal(layoutShape(l), 'row(p,p)');
  assert.deepEqual(layoutTabs(l), ['pinned', 'usage']);
  l = addPane(l, 'tasks');
  assert.equal(layoutShape(l), 'row(p,p,p)');
  assert.ok(l.kind === 'split' && close(l.sizes, [1 / 3, 1 / 3, 1 / 3]));
  // 이미 있으면 그대로
  assert.equal(addPane(l, 'tasks'), l);
  // 상하 나눔이면 상하로 하나 더
  const col = buildTemplate('col2', ['pinned', 'folders'])!;
  assert.equal(layoutShape(addPane(col, 'usage')), 'column(p,p,p)');
  // 크기 비율 유지
  const uneven: HubLayoutNode = { kind: 'split', dir: 'row', children: [pane('pinned'), pane('folders')], sizes: [0.7, 0.3] };
  const three = addPane(uneven, 'tasks');
  assert.ok(three.kind === 'split' && close(three.sizes, [0.7 * (2 / 3), 0.3 * (2 / 3), 1 / 3]));
});

test('removePane: 칸 하나 남은 나눔은 줄이고, 같은 방향은 펴고, 다 빼면 null', () => {
  const l = buildTemplate('left1right2', ['pinned', 'folders', 'tasks'])!;
  const a = removePane(l, 'folders');
  assert.equal(layoutShape(a), 'row(p,p)');
  assert.deepEqual(layoutTabs(a), ['pinned', 'tasks']);
  const b = removePane(removePane(a, 'tasks'), 'pinned');
  assert.equal(b, null);
  // row[a, column[b, row[c,d]]]에서 b를 빼면 row[a, c, d]
  const nested: HubLayoutNode = {
    kind: 'split',
    dir: 'row',
    sizes: [0.5, 0.5],
    children: [pane('pinned'), { kind: 'split', dir: 'column', sizes: [0.5, 0.5], children: [pane('folders'), buildTemplate('row2', ['tasks', 'usage'])!] }],
  };
  const flat = removePane(nested, 'folders');
  assert.equal(layoutShape(flat), 'row(p,p,p)');
  assert.ok(flat?.kind === 'split' && close(flat.sizes, [0.5, 0.25, 0.25]));
  // 결과는 언제나 프로토콜 확인을 통과해요
  assert.deepEqual(sanitizeLayout(flat), flat);
  assert.equal(removePane(null, 'pinned'), null);
});

test('swapPanes: 탭만 바꾸고 모양·크기는 그대로', () => {
  const l: HubLayoutNode = { kind: 'split', dir: 'row', children: [pane('pinned'), pane('usage')], sizes: [0.7, 0.3] };
  const s = swapPanes(l, 'pinned', 'usage');
  assert.deepEqual(layoutTabs(s), ['usage', 'pinned']);
  assert.ok(s?.kind === 'split' && close(s.sizes, [0.7, 0.3]));
  assert.equal(swapPanes(l, 'pinned', 'tasks'), l, 'not in the layout');
});

test('dropPane: 가장자리는 그쪽으로 나눠 넣고, 가운데는 자리 바꾸기, 바깥 가장자리는 전체 폭·높이로', () => {
  const row = buildTemplate('row2', ['pinned', 'usage']);
  // usage를 pinned 위에 → column[usage, pinned] (원래 row는 칸 하나가 되어 줄어요)
  assert.equal(layoutShape(dropPane(row, 'usage', 'pinned', 'top')), 'column(p,p)');
  assert.deepEqual(layoutTabs(dropPane(row, 'usage', 'pinned', 'top')), ['usage', 'pinned']);
  // 같은 줄의 왼쪽 가장자리 → 순서만 바뀌어요(같은 방향은 펴요)
  const r3 = S('row', pane('pinned'), pane('folders'), pane('tasks'));
  const moved = dropPane(r3, 'tasks', 'pinned', 'left');
  assert.equal(layoutShape(moved), 'row(p,p,p)');
  assert.deepEqual(layoutTabs(moved), ['tasks', 'pinned', 'folders']);
  // 다른 칸 아래 → 그 칸만 나눠요(복합)
  const comp = dropPane(r3, 'tasks', 'folders', 'bottom');
  assert.equal(layoutShape(comp), 'row(p,column(p,p))');
  assert.deepEqual(layoutTabs(comp), ['pinned', 'folders', 'tasks']);
  // 십자: 2×2를 끌어서 만들 수 있어요
  const four = S('row', pane('pinned'), pane('folders'));
  const g1 = dropPane(four, 'tasks', 'pinned', 'bottom');
  const g2 = dropPane(g1, 'usage', 'folders', 'bottom');
  assert.equal(layoutShape(g2), 'row(column(p,p),column(p,p))');
  assert.ok(isGrid(g2 ?? undefined));
  // 가운데 = 자리 바꾸기(모양·크기 그대로)
  const sw = dropPane(comp, 'pinned', 'tasks', 'center');
  assert.equal(layoutShape(sw), layoutShape(comp));
  assert.deepEqual(layoutTabs(sw), ['tasks', 'folders', 'pinned']);
  // 새 탭(분할에 없던 탭)을 가운데에 놓으면 오른쪽에
  assert.deepEqual(layoutTabs(dropPane(row, 'tasks', 'usage', 'center')), ['pinned', 'usage', 'tasks']);
  // 바깥 가장자리: comp 전체 아래에 usage → column[row(...), usage], 새 칸은 1/(칸 수)
  const root = dropPane(comp, 'usage', 'root', 'bottom');
  assert.equal(layoutShape(root), 'column(row(p,column(p,p)),p)');
  assert.ok(root?.kind === 'split' && close(root.sizes, [0.75, 0.25]));
  // 이미 있는 칸을 바깥 왼쪽으로 → 빼고 다시 넣어요
  const left = dropPane(comp, 'tasks', 'root', 'left');
  assert.equal(layoutShape(left), 'row(p,p,p)');
  assert.deepEqual(layoutTabs(left), ['tasks', 'pinned', 'folders']);
  // 자기 자신·가운데 바깥·없는 대상은 그대로
  assert.equal(dropPane(row, 'usage', 'usage', 'left'), row);
  assert.equal(dropPane(row, 'usage', 'root', 'center'), row);
  assert.equal(dropPane(row, 'usage', 'tasks', 'left'), row);
  // 빈 배치에 놓으면 그 칸 하나
  assert.deepEqual(dropPane(null, 'usage', 'root', 'left'), pane('usage'));
  // 결과는 언제나 프로토콜 확인을 통과하고 깊이 상한 안이에요
  for (const x of [moved, comp, g2, sw, root, left]) {
    assert.deepEqual(sanitizeLayout(x), x);
    assert.ok(layoutDepth(x) <= 4);
  }
});

test('paneRects·movePaneStep: Alt+방향키로 이웃 칸 쪽으로 한 칸씩', () => {
  const comp = S('row', pane('pinned'), S('column', pane('folders'), pane('tasks')));
  const rects = paneRects(comp);
  assert.deepEqual(rects.get('pinned'), { x: 0, y: 0, w: 0.5, h: 1 });
  assert.deepEqual(rects.get('tasks'), { x: 0.5, y: 0.5, w: 0.5, h: 0.5 });
  // tasks를 위로 → folders 위에(순서 바뀜)
  assert.deepEqual(layoutTabs(movePaneStep(comp, 'tasks', 'up')), ['pinned', 'tasks', 'folders']);
  // tasks를 왼쪽으로 → pinned 왼쪽에(같은 줄에 펴져요)
  const l = movePaneStep(comp, 'tasks', 'left');
  assert.deepEqual(layoutTabs(l), ['tasks', 'pinned', 'folders']);
  // folders를 오른쪽으로 → 이웃이 없으니 아래 영역 오른쪽 끝 전체로
  const r = movePaneStep(comp, 'folders', 'right');
  assert.equal(layoutShape(r), 'row(p,p,p)');
  assert.deepEqual(layoutTabs(r), ['pinned', 'tasks', 'folders']);
  // pinned는 이미 왼쪽 가장자리 전체 → 그대로
  assert.equal(movePaneStep(comp, 'pinned', 'left'), comp);
  // 칸이 하나면 그대로
  assert.deepEqual(movePaneStep(pane('pinned'), 'pinned', 'up'), pane('pinned'));
});
test('resizePair: 두 칸만 옮기고 최소 비율을 지켜요', () => {
  assert.ok(close(resizePair([0.5, 0.5], 0, 0.2), [0.7, 0.3]));
  assert.ok(close(resizePair([0.5, 0.5], 0, 0.9), [0.9, 0.1]), 'clamped at the minimum');
  assert.ok(close(resizePair([0.5, 0.5], 0, -0.9), [0.1, 0.9]));
  assert.ok(close(resizePair([0.25, 0.25, 0.5], 1, 0.1), [0.25, 0.35, 0.4]));
  assert.ok(close(resizePair([0.5, 0.5], 3, 0.1), [0.5, 0.5]), 'bad index → unchanged');
});

test('setSizesAt: 그 나눔만, 십자(격자)면 형제 나눔도 같이 — 십자가 어긋나지 않게', () => {
  const grid = buildTemplate('grid', ['pinned', 'folders', 'tasks', 'usage'])!;
  assert.ok(isGrid(grid));
  const g2 = setSizesAt(grid, [0], [0.7, 0.3]);
  assert.ok(g2?.kind === 'split');
  const [top, bottom] = g2.children;
  assert.ok(top?.kind === 'split' && close(top.sizes, [0.7, 0.3]));
  assert.ok(bottom?.kind === 'split' && close(bottom.sizes, [0.7, 0.3]), 'mirrored');
  const outer = setSizesAt(grid, [], [0.4, 0.6]);
  assert.ok(outer?.kind === 'split' && close(outer.sizes, [0.4, 0.6]));
  // 격자가 아니면 그 나눔만
  const comp = buildTemplate('top1bottom2', ['pinned', 'folders', 'tasks'])!;
  assert.ok(!isGrid(comp));
  const c2 = setSizesAt(comp, [1], [0.2, 0.8]);
  assert.ok(c2?.kind === 'split' && c2.children[1]?.kind === 'split' && close(c2.children[1].sizes, [0.2, 0.8]));
  // 없는 길은 그대로
  assert.equal(setSizesAt(comp, [0], [0.5, 0.5]), comp);
  // 원본은 그대로(불변)
  assert.ok(grid.kind === 'split' && grid.children[0]?.kind === 'split' && close(grid.children[0].sizes, [0.5, 0.5]));
});

test('autoName·presetName: «A + B», 칸이 없으면 빈 이름, 사용자가 바꾼 이름은 그대로', () => {
  const l = buildTemplate('row2', ['pinned', 'usage'])!;
  assert.equal(autoName(l, naming), '고정 세션 + 사용량');
  assert.equal(autoName(null, naming), '빈 프리셋');
  assert.equal(presetName({ id: 'a', name: 'old', nameAuto: true, layout: l }, naming), '고정 세션 + 사용량');
  assert.equal(presetName({ id: 'a', name: '내 배치', nameAuto: false, layout: l }, naming), '내 배치');
});

test('newPresetId: 프로토콜 id 규칙, 겹치지 않게', () => {
  const id = newPresetId([], () => 0.5, 1_700_000_000_000);
  assert.match(id, /^[A-Za-z0-9_-]{1,40}$/);
  let n = 0;
  const seq = () => [0, 0, 0, 0, 0.5, 0.5, 0.5, 0.5][n++ % 8]!;
  const first = newPresetId([], seq, 1);
  n = 0;
  const second = newPresetId([first], seq, 1);
  assert.notEqual(first, second);
});

test('togglePane: «단일 뷰»에서 두면 새 프리셋(자동 이름)으로, 프리셋이면 그 프리셋을 고치고 이름도 따라가요', () => {
  let prefs: HubSharedPrefs = EMPTY_HUB_PREFS;
  let n = 0;
  const id = () => `p${++n}`;
  prefs = togglePane(prefs, 'pinned', naming, id)!;
  assert.equal(prefs.presets.length, 1);
  assert.equal(prefs.activePresetId, 'p1');
  assert.deepEqual(prefs.presets[0], { id: 'p1', name: '고정 세션', nameAuto: true, layout: pane('pinned') });
  prefs = togglePane(prefs, 'usage', naming, id)!;
  assert.equal(prefs.presets.length, 1, 'edits the active preset');
  assert.equal(prefs.presets[0]!.name, '고정 세션 + 사용량');
  assert.deepEqual(layoutTabs(activeLayout(prefs)), ['pinned', 'usage']);
  prefs = togglePane(prefs, 'pinned', naming, id)!;
  assert.deepEqual(layoutTabs(activeLayout(prefs)), ['usage']);
  assert.equal(prefs.presets[0]!.name, '사용량');
  // 사용자가 지은 이름은 칸이 바뀌어도 그대로
  prefs = renamePreset(prefs, 'p1', '  내 배치 ', naming);
  assert.equal(prefs.presets[0]!.name, '내 배치');
  assert.equal(prefs.presets[0]!.nameAuto, false);
  prefs = togglePane(prefs, 'tasks', naming, id)!;
  assert.equal(prefs.presets[0]!.name, '내 배치');
  // 빈 이름 → 자동 이름으로
  prefs = renamePreset(prefs, 'p1', '   ', naming);
  assert.equal(prefs.presets[0]!.nameAuto, true);
  assert.equal(prefs.presets[0]!.name, '사용량 + 작업');
  // 모두 빼면 빈 프리셋(지우지 않아요)
  prefs = togglePane(togglePane(prefs, 'usage', naming, id)!, 'tasks', naming, id)!;
  assert.equal(activeLayout(prefs), null);
  assert.equal(prefs.presets[0]!.name, '빈 프리셋');
  // 결과는 프로토콜 확인을 그대로 통과해요
  assert.deepEqual(parseHubSharedPrefs(prefs), prefs);
});

test('프리셋: 단일 뷰에서 다시 두면 새 프리셋, 고르기·지우기, 상한', () => {
  let prefs: HubSharedPrefs = EMPTY_HUB_PREFS;
  let n = 0;
  const id = () => `p${++n}`;
  prefs = togglePane(prefs, 'pinned', naming, id)!;
  prefs = selectPreset(prefs, undefined);
  assert.equal(prefs.activePresetId, undefined);
  assert.equal(activeLayout(prefs), null);
  prefs = togglePane(prefs, 'tasks', naming, id)!;
  assert.equal(prefs.presets.length, 2);
  assert.equal(prefs.activePresetId, 'p2');
  prefs = selectPreset(prefs, 'p1');
  assert.deepEqual(layoutTabs(activeLayout(prefs)), ['pinned']);
  assert.equal(selectPreset(prefs, 'nope').activePresetId, undefined, 'unknown id → single view');
  // 쓰던 프리셋을 지우면 단일 뷰
  const d = deletePreset(prefs, 'p1');
  assert.deepEqual(d.presets.map((p) => p.id), ['p2']);
  assert.equal(d.activePresetId, undefined);
  // 다른 것을 지우면 지금 것은 그대로
  assert.equal(deletePreset(prefs, 'p2').activePresetId, 'p1');
  // 상한
  let full: HubSharedPrefs = EMPTY_HUB_PREFS;
  for (let i = 0; i < HUB_PRESETS_MAX; i++) full = createPreset(full, pane('pinned'), naming, `x${i}`)!;
  assert.equal(createPreset(full, null, naming, 'over'), undefined);
  assert.equal(togglePane(selectPreset(full, undefined), 'usage', naming, () => 'over'), undefined);
});

test('togglePane: «단일 뷰»에서 보고 있던 탭(seed)과 다른 탭을 두면 둘로 나눠 시작해요', () => {
  const prefs = togglePane(EMPTY_HUB_PREFS, 'folders', naming, () => 'p1', 'pinned')!;
  assert.deepEqual(layoutTabs(activeLayout(prefs)), ['pinned', 'folders']);
  assert.equal(prefs.presets[0]!.name, '고정 세션 + 폴더');
  // 보고 있던 탭을 두면 그 탭 하나
  assert.deepEqual(layoutTabs(activeLayout(togglePane(EMPTY_HUB_PREFS, 'pinned', naming, () => 'p1', 'pinned')!)), ['pinned']);
  // 지금 프리셋이 있으면 seed는 쓰지 않아요
  assert.deepEqual(layoutTabs(activeLayout(togglePane(prefs, 'usage', naming, () => 'p2', 'tasks')!)), ['pinned', 'folders', 'usage']);
});

test('refreshAutoNames: 자동 이름만 지금 언어로, 바뀐 게 없으면 같은 객체', () => {
  const prefs = createPreset(EMPTY_HUB_PREFS, buildTemplate('row2', ['pinned', 'usage'])!, { label: (t) => t, empty: 'Empty' }, 'a')!;
  assert.equal(prefs.presets[0]!.name, 'pinned + usage');
  const ko = refreshAutoNames(prefs, naming);
  assert.equal(ko.presets[0]!.name, '고정 세션 + 사용량');
  assert.equal(refreshAutoNames(ko, naming), ko);
});

test('layoutStructureKey: 크기는 빼고 모양·탭만 — 크기만 바뀌면 칸을 다시 짜지 않아요', () => {
  const a = buildTemplate('row2', ['pinned', 'usage'])!;
  const b = setSizesAt(a, [], [0.8, 0.2]);
  assert.equal(layoutStructureKey(a), layoutStructureKey(b));
  assert.notEqual(layoutStructureKey(a), layoutStructureKey(swapPanes(a, 'pinned', 'usage')));
});

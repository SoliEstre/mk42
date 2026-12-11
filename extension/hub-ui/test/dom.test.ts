import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  HOLD_SELECTOR,
  type HoldClock,
  isSelectDrag,
  SelectionHold,
  SELECT_DRAG_PX,
  SELECTABLE_SELECTOR,
  SELECTION_HOLD_MS,
  selectionHoldActive,
  selectionInSelectable,
  selectionInside,
  type SelLike,
} from '../src/dom.ts';

const src = join(import.meta.dirname, '..', 'src');

function sel(text: string, anchorNode: unknown, focusNode: unknown = anchorNode, isCollapsed = text === ''): SelLike {
  return { isCollapsed, anchorNode, focusNode, toString: () => text };
}

/** set 안의 노드만 품는 가짜 요소 */
function box(...inside: unknown[]): { contains(n: unknown): boolean } {
  const set = new Set(inside);
  return { contains: (n) => set.has(n) };
}

test('selectionInside: 고른 글이 그 요소 안에 있을 때만', () => {
  const a = {};
  const b = {};
  const out = {};
  assert.equal(selectionInside(null, box(a)), false);
  assert.equal(selectionInside(undefined, box(a)), false);
  assert.equal(selectionInside(sel('', a, a, true), box(a)), false, '접힌 커서');
  assert.equal(selectionInside(sel('   \n', a), box(a)), false, '공백만');
  assert.equal(selectionInside(sel('name', a, out), box(a)), true, 'anchor가 안');
  assert.equal(selectionInside(sel('name', out, b), box(b)), true, 'focus만 안');
  assert.equal(selectionInside(sel('name', out, out), box(a, b)), false, '둘 다 밖');
});

test('isSelectDrag: SELECT_DRAG_PX(6) 넘게 움직였을 때만 끌어 고르기', () => {
  assert.equal(SELECT_DRAG_PX, 6);
  assert.equal(isSelectDrag(undefined, { x: 10, y: 10 }), false);
  assert.equal(isSelectDrag({ x: 10, y: 10 }, { x: 10, y: 10 }), false);
  assert.equal(isSelectDrag({ x: 10, y: 10 }, { x: 15, y: 10 }), false, '5px');
  assert.equal(isSelectDrag({ x: 10, y: 10 }, { x: 16, y: 10 }), true, '딱 6px');
  assert.equal(isSelectDrag({ x: 10, y: 10 }, { x: 10, y: 4 }), true, '위로 6px');
  assert.equal(isSelectDrag({ x: 0, y: 0 }, { x: 5, y: 5 }), true, '대각 5,5 ≈ 7.07px');
  assert.equal(isSelectDrag({ x: 0, y: 0 }, { x: 4, y: 4 }), false, '대각 4,4 ≈ 5.66px');
});

/** closest(selector)가 selector에 matches 클래스가 들어 있으면 자기를 돌려주는 가짜 요소 */
function fakeEl(cls: string): { closest(selector: string): unknown } {
  const me = {
    closest: (selector: string) => (selector.split(',').some((s) => s.trim() === `.${cls}`) ? me : null),
  };
  return me;
}

test('selectionInSelectable: 이름·오류 글 안에서 시작한 고르기만', () => {
  const name = fakeEl('selectable');
  const err = fakeEl('error-line');
  const toast = fakeEl('toast-text');
  const chrome = fakeEl('tab');
  const textIn = (parent: unknown) => ({ parentElement: parent });
  assert.equal(selectionInSelectable(null), false);
  assert.equal(selectionInSelectable(sel('', textIn(name), textIn(name), true)), false, '접힘');
  assert.equal(selectionInSelectable(sel('  ', textIn(name))), false, '공백만');
  assert.equal(selectionInSelectable(sel('abc', textIn(name))), true, '이름 안 글 노드');
  assert.equal(selectionInSelectable(sel('abc', name)), true, '요소 자체가 anchor');
  assert.equal(selectionInSelectable(sel('err', textIn(err))), true, '오류 줄');
  // 알림 글은 고를 수는 있지만(CSS) 목록 밖이라 다시 그리기를 미루지 않아요
  assert.ok(SELECTABLE_SELECTOR.includes('.toast-text'));
  assert.ok(!HOLD_SELECTOR.includes('.toast-text'));
  assert.equal(selectionInSelectable(sel('err', textIn(toast))), false, '알림 글은 안 지켜요');
  assert.equal(selectionInSelectable(sel('Tab', textIn(chrome))), false, '화면 틀');
  assert.equal(selectionInSelectable(sel('x', { parentElement: null })), false, '부모 없음');
  assert.equal(selectionInSelectable(sel('x', null)), false, 'anchor 없음');
});

test('selectionHoldActive: 처음 본 때부터 SELECTION_HOLD_MS까지만', () => {
  assert.equal(SELECTION_HOLD_MS, 15_000);
  assert.equal(selectionHoldActive(0, 1_000_000), false, '고른 것 없음');
  assert.equal(selectionHoldActive(-1, 1_000_000), false, '풀어 둠');
  assert.equal(selectionHoldActive(1_000_000, 1_000_000), true);
  assert.equal(selectionHoldActive(1_000_000, 1_015_000), true, '딱 15초');
  assert.equal(selectionHoldActive(1_000_000, 1_015_001), false, '15초 넘음');
});

/** 손으로 돌리는 시계·타이머 */
function fakeClock(start = 1_000_000): HoldClock & { t: number; advance(ms: number): void; pending(): number } {
  const timers = new Map<number, { at: number; fn: () => void }>();
  let id = 0;
  const c = {
    t: start,
    now: () => c.t,
    setTimer: (fn: () => void, ms: number) => {
      timers.set(++id, { at: c.t + ms, fn });
      return id;
    },
    clearTimer: (t: unknown) => {
      timers.delete(t as number);
    },
    advance(ms: number) {
      c.t += ms;
      for (const [k, v] of [...timers]) {
        if (v.at <= c.t) {
          timers.delete(k);
          v.fn();
        }
      }
    },
    pending: () => timers.size,
  };
  return c;
}

function makeHold() {
  const clock = fakeClock();
  let expired = 0;
  const hold = new SelectionHold(() => expired++, clock);
  return { clock, hold, expired: () => expired };
}

test('SelectionHold: 고르면 미루고, 고른 게 없으면 안 미뤄요', () => {
  const { clock, hold } = makeHold();
  assert.equal(hold.seen(false), false);
  assert.equal(hold.since, 0);
  assert.equal(clock.pending(), 0, '고른 게 없으면 타이머도 없음');
  hold.pressInside();
  assert.equal(hold.seen(true), true, '끌어 골랐어요 → 미룸');
  assert.equal(hold.since, 1_000_000);
  assert.equal(clock.pending(), 1);
  clock.advance(5_000);
  assert.equal(hold.seen(true), true, '처음 본 때부터 재요(다시 봐도 안 늘어요)');
  assert.equal(hold.since, 1_000_000);
  assert.equal(clock.pending(), 1, '타이머는 since가 0일 때만 걸어요');
  assert.equal(hold.seen(false), false, '고르기가 풀림 → 없음으로');
  assert.equal(hold.since, 0);
  assert.equal(clock.pending(), 0);
});

test('SelectionHold: 이름 위 그냥 누르기(손떨림 한 글자) → 풀려서 바로 그려요', () => {
  const { clock, hold } = makeHold();
  // pointerdown이 이름 안 → 새로 재기
  hold.pressInside();
  // 손떨림으로 한 글자 골라짐(selectionchange)
  assert.equal(hold.seen(true), true);
  // 삼키지 않은 click → 풀기. 단추 처리의 다시 그리기는 한 글자가 남아 있어도 안 미뤄요
  hold.release();
  assert.equal(hold.since, -1);
  assert.equal(hold.seen(true), false);
  assert.equal(clock.pending(), 0, '풀면 타이머도 치워요');
});

test('SelectionHold: selectionchange가 오기 전에 풀어도 풀려요(0에서도 -1로)', () => {
  const { hold } = makeHold();
  hold.pressInside();
  hold.release();
  assert.equal(hold.since, -1);
  assert.equal(hold.seen(true), false, '늦게 온 selectionchange가 다시 미루지 않아요');
});

test('SelectionHold: 밖을 눌러 풀고 → 고른 게 접히면 없음으로 → 다음 끌기는 새 15초', () => {
  const { clock, hold } = makeHold();
  hold.pressInside();
  assert.equal(hold.seen(true), true);
  clock.advance(3_000);
  hold.release(); // 고를 수 없는 곳을 눌렀어요
  assert.equal(hold.seen(true), false, '고른 게 남아 있어도 그려요');
  assert.equal(hold.seen(false), false, '고른 게 접힘');
  assert.equal(hold.since, 0);
  clock.advance(1_000);
  hold.pressInside(); // 새 끌기
  assert.equal(hold.seen(true), true);
  assert.equal(hold.since, 1_004_000);
  clock.advance(SELECTION_HOLD_MS);
  assert.equal(hold.seen(true), true, '새 끌기부터 딱 15초');
  clock.advance(1);
  assert.equal(hold.seen(true), false);
});

test('SelectionHold: 15초가 지나면 onExpire로 미룬 그리기를 해요', () => {
  const { clock, hold, expired } = makeHold();
  hold.pressInside();
  assert.equal(hold.seen(true), true);
  clock.advance(SELECTION_HOLD_MS);
  assert.equal(expired(), 0);
  assert.equal(hold.seen(true), true);
  clock.advance(50);
  assert.equal(expired(), 1, '다 미룬 뒤 한 번');
  assert.equal(hold.seen(true), false, '고른 게 남아 있어도 이제 그려요');
  assert.equal(clock.pending(), 0, '다시 걸지 않아요');
  // 고른 채 이름 안을 다시 누르면 새 고르기예요
  hold.pressInside();
  assert.equal(hold.seen(true), true);
  hold.dispose();
  assert.equal(clock.pending(), 0, 'dispose는 타이머를 치워요');
  clock.advance(SELECTION_HOLD_MS * 2);
  assert.equal(expired(), 1);
});

test('CSS·칸 머리 계약: 몸통은 못 고르고 .selectable·오류 글만, 칸 머리에 ⠿', () => {
  const css = readFileSync(join(src, 'hub-ui.css'), 'utf8');
  assert.match(css, /\nbody \{\s*-webkit-user-select: none;\s*user-select: none;\s*\}/);
  // CSS의 고를 수 있는 목록 = dom.ts SELECTABLE_SELECTOR
  const list = SELECTABLE_SELECTOR.split(',').map((s) => s.trim());
  const rule = new RegExp(`${list.map((s) => s.replace('.', '\\.')).join(',\\s*')}\\s*\\{[^}]*user-select: text;`);
  assert.match(css, rule);
  assert.match(css, /\.pane-grip-dots \{/);

  const split = readFileSync(join(src, 'splitView.ts'), 'utf8');
  assert.match(split, /const GRIP_GLYPH = '⠿'/);
  assert.match(split, /cls: 'pane-grip-dots', attrs: \{ 'aria-hidden': 'true' \}, text: GRIP_GLYPH/);
  assert.match(split, /cls: 'pane-grip-name', text: name/);
  // el()은 text를 자식보다 먼저 넣어서, 손잡이에 text: name이 남으면 ⠿·이름 자식과 겹쳐요
  const head = split.slice(split.indexOf('#paneHead(tab: HubPaneTab)'), split.indexOf("grip.addEventListener('pointerdown'"));
  assert.doesNotMatch(head, /^\s*text: name,$/m);
});

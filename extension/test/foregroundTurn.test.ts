import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ErrorCode, RpcError } from '@mark42/protocol';
import { FOREGROUND_TURN_TIMEOUT_MS, ForegroundTurn } from '../src/lib/foregroundTurn.ts';

function fakeApi(answer: (method: string, params: unknown) => Promise<unknown>) {
  const requests: { method: string; params: unknown; timeoutMs: number | undefined }[] = [];
  const notes: { method: string; params: unknown }[] = [];
  const api = {
    request: (method: string, params: unknown, timeoutMs?: number) => {
      requests.push({ method, params, timeoutMs });
      return answer(method, params);
    },
    notify: (method: string, params: unknown) => void notes.push({ method, params }),
  };
  return { api: api as never, requests, notes };
}

test('ensure asks window.foregroundTurn with an explicit 45 s timeout; release notifies once even if called twice', async () => {
  const f = fakeApi(async () => ({ granted: true }));
  const turn = new ForegroundTurn(() => f.api, 'r1');
  assert.equal(await turn.ensure(false), 'granted');
  assert.deepEqual(f.requests, [{ method: 'window.foregroundTurn', params: { requestId: 'r1', focused: false }, timeoutMs: FOREGROUND_TURN_TIMEOUT_MS }]);
  assert.equal(FOREGROUND_TURN_TIMEOUT_MS, 45_000);
  assert.equal(turn.held, true);
  // 같은 묶음 안에서 다시 물어도 새 요청이 없어요(재진입)
  assert.equal(await turn.ensure(true), 'granted');
  assert.equal(f.requests.length, 1);
  turn.release();
  turn.release();
  assert.deepEqual(f.notes, [{ method: 'window.foregroundRelease', params: { requestId: 'r1' } }]);
  assert.equal(turn.held, false);
});

test('ensure after release acquires again', async () => {
  const f = fakeApi(async () => ({ granted: true }));
  const turn = new ForegroundTurn(() => f.api, 'r2');
  await turn.ensure(true);
  turn.release();
  assert.equal(await turn.ensure(true), 'granted');
  assert.equal(f.requests.length, 2);
  turn.release();
  assert.equal(f.notes.length, 2);
});

test('old daemon (MethodNotFound), timeout or no connection → proceed unlocked, nothing to release', async () => {
  const warns: string[] = [];
  for (const err of [new RpcError(ErrorCode.MethodNotFound, 'method not found'), new RpcError(ErrorCode.Timeout, 'timeout: window.foregroundTurn')]) {
    const f = fakeApi(async () => {
      throw err;
    });
    const turn = new ForegroundTurn(() => f.api, 'r3', (m) => warns.push(m));
    assert.equal(await turn.ensure(true), 'proceed-unlocked');
    assert.equal(turn.held, false);
    assert.equal(await turn.ensure(true), 'proceed-unlocked', 'not asked again in the same burst');
    assert.equal(f.requests.length, 1);
    turn.release();
    assert.deepEqual(f.notes, []);
  }
  assert.equal(warns.length, 2);
  const none = new ForegroundTurn(() => undefined, 'r4');
  assert.equal(await none.ensure(true), 'proceed-unlocked');
  none.release();
});

test('a turn granted after release (late answer) is handed back at once', async () => {
  let grant: (v: unknown) => void = () => {};
  const f = fakeApi(() => new Promise((r) => (grant = r)));
  const turn = new ForegroundTurn(() => f.api, 'r5');
  const p = turn.ensure(true);
  turn.release();
  grant({ granted: true });
  await p;
  assert.equal(turn.held, false);
  assert.deepEqual(f.notes, [{ method: 'window.foregroundRelease', params: { requestId: 'r5' } }]);
});

test('daemon answers {granted:false} (its own wait gave up) → proceed unlocked, nothing to release', async () => {
  const warns: string[] = [];
  const f = fakeApi(async () => ({ granted: false }));
  const turn = new ForegroundTurn(() => f.api, 'r6', (m) => warns.push(m));
  assert.equal(await turn.ensure(true), 'proceed-unlocked');
  assert.equal(turn.held, false);
  turn.release();
  assert.deepEqual(f.notes, []);
  assert.equal(warns.length, 1);
  // 결과에 granted가 없는 옛·이상한 답은 받은 것으로 봐요
  const g = fakeApi(async () => undefined);
  const t2 = new ForegroundTurn(() => g.api, 'r7');
  assert.equal(await t2.ensure(true), 'granted');
  t2.release();
  assert.equal(g.notes.length, 1);
});

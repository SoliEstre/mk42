// 재개 열기 파이프라인의 전경 차례(읽기·쓰기 잠금) — 공유 띄우기, 독점 키 입력·앞으로 가져오기, 쓰기 우선, 상한
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ForegroundLane, MAX_SHARED_SPAWN, type LaneRelease } from '../src/foregroundLane.ts';

const tick = () => new Promise((r) => setImmediate(r));

/** 받았는지 들여다볼 수 있는 차례 기다리기 */
function track(p: Promise<LaneRelease>): { got: () => LaneRelease | undefined; promise: Promise<LaneRelease> } {
  let v: LaneRelease | undefined;
  void p.then((r) => (v = r));
  return { got: () => v, promise: p };
}

test('lane: shared holders coexist up to the cap; the next one waits until one is released', async () => {
  const lane = new ForegroundLane();
  assert.equal(MAX_SHARED_SPAWN, 3);
  const a = await lane.acquireShared('spawn', { requestId: 'a' }, 10_000);
  const b = await lane.acquireShared('spawn', { requestId: 'b' }, 10_000);
  const c = await lane.acquireShared('spawn', { requestId: 'c' }, 10_000);
  const d = track(lane.acquireShared('spawn', { requestId: 'd' }, 10_000));
  await tick();
  assert.equal(d.got(), undefined, 'the 4th boot waits');
  b();
  await tick();
  assert.ok(d.got(), 'granted after one boot left');
  a();
  c();
  d.got()!();
  assert.deepEqual(lane.snapshot(), { holds: [], waiting: [] });
});

test('lane: exclusive excludes shared and other exclusives; FIFO among exclusives', async () => {
  const lane = new ForegroundLane();
  const s = await lane.acquireShared('spawn', { requestId: 's' }, 10_000);
  const k1 = track(lane.acquireExclusive('keys', { requestId: 'k1' }, 10_000));
  const k2 = track(lane.acquireExclusive('focus', { requestId: 'k2' }, 10_000));
  await tick();
  assert.equal(k1.got(), undefined, 'waits for the boot');
  s();
  await tick();
  assert.ok(k1.got());
  assert.equal(k2.got(), undefined, 'second exclusive waits for the first');
  const s2 = track(lane.acquireShared('spawn', { requestId: 's2' }, 10_000));
  await tick();
  assert.equal(s2.got(), undefined, 'no shared while an exclusive is held');
  k1.got()!();
  await tick();
  assert.ok(k2.got(), 'FIFO: k2 next');
  assert.equal(s2.got(), undefined);
  k2.got()!();
  await tick();
  assert.ok(s2.got());
  s2.got()!();
});

test('lane: writer preference — a queued exclusive blocks new shared acquisitions', async () => {
  const lane = new ForegroundLane();
  const s1 = await lane.acquireShared('spawn', { requestId: 's1' }, 10_000);
  const k = track(lane.acquireExclusive('keys', { requestId: 'k' }, 10_000));
  const s2 = track(lane.acquireShared('spawn', { requestId: 's2' }, 10_000));
  await tick();
  assert.equal(k.got(), undefined);
  assert.equal(s2.got(), undefined, 'the new boot waits behind the queued key burst');
  s1();
  await tick();
  assert.ok(k.got());
  assert.equal(s2.got(), undefined);
  k.got()!();
  await tick();
  assert.ok(s2.got());
  s2.got()!();
});

test('lane: holds auto-release at maxHold', async () => {
  const lane = new ForegroundLane();
  await lane.acquireExclusive('keys', { requestId: 'k' }, 30);
  const s = track(lane.acquireShared('spawn', { requestId: 's' }, 10_000));
  await tick();
  assert.equal(s.got(), undefined);
  await s.promise;
  assert.deepEqual(lane.snapshot().holds, [{ kind: 'spawn', requestId: 's' }]);
  s.got()!();
});

test('lane: releaseFor / releaseClient free holds and cancel waiters; double release is a no-op', async () => {
  const lane = new ForegroundLane();
  const k = await lane.acquireExclusive('keys', { requestId: 'r1', clientId: 'c1' }, 10_000);
  const w = track(lane.acquireExclusive('keys', { requestId: 'r2', clientId: 'c2' }, 10_000));
  const w3 = track(lane.acquireExclusive('keys', { requestId: 'r3', clientId: 'c3' }, 10_000));
  await tick();
  lane.releaseClient('c2'); // 기다리던 창이 끊겼어요
  await tick();
  assert.equal(w.got()?.cancelled, true, 'a cancelled waiter resolves with cancelled');
  assert.equal(w3.got(), undefined);
  lane.releaseFor('r1');
  await tick();
  assert.equal(w3.got()?.cancelled, false, 'r3 granted after r1 released');
  k(); // 이미 풀린 차례 — 아무 일도 없어요
  k();
  w.got()!();
  assert.deepEqual(lane.snapshot().holds, [{ kind: 'keys', requestId: 'r3', clientId: 'c3' }]);
  w3.got()!();
  w3.got()!();
  assert.deepEqual(lane.snapshot(), { holds: [], waiting: [] });
});

test('lane: re-entrant for the same requestId — a window keeps its own boot hold and still gets its key turn', async () => {
  const lane = new ForegroundLane();
  const owner: { requestId?: string } = {};
  const spawn = await lane.acquireShared('spawn', owner, 10_000);
  const other = await lane.acquireShared('spawn', { requestId: 'other' }, 10_000);
  owner.requestId = 'r1'; // 띄운 뒤에 알게 된 요청
  const keys = track(lane.acquireExclusive('keys', { requestId: 'r1', clientId: 'c1' }, 10_000));
  await tick();
  assert.equal(keys.got(), undefined, 'still waits for the other window boot');
  other();
  await tick();
  assert.ok(keys.got(), 'its own boot hold does not block it');
  const again = await lane.acquireExclusive('keys', { requestId: 'r1' }, 10_000);
  assert.equal(again.cancelled, false, 'a second ask by the same request is granted at once');
  spawn();
  keys.got()!();
  again();
  assert.deepEqual(lane.snapshot(), { holds: [], waiting: [] });
});

test('lane: extend re-arms the auto-release from now; a released hold ignores extend', async () => {
  const lane = new ForegroundLane();
  const k = await lane.acquireExclusive('keys', { requestId: 'k' }, 30);
  k.extend(200); // 상한을 다시 맞춰요
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(lane.snapshot().holds, [{ kind: 'keys', requestId: 'k' }], 'still held past the first cap');
  k.extend(10);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(lane.snapshot().holds, [], 'released at the new cap');
  k.extend(10_000); // 풀린 뒤 — 아무 일도 없어요
  assert.deepEqual(lane.snapshot(), { holds: [], waiting: [] });
});

test('lane: an aborted waiter leaves the queue as cancelled (and unblocks shared waiters behind it); abort after grant does nothing', async () => {
  const lane = new ForegroundLane();
  const s1 = await lane.acquireShared('spawn', { requestId: 's1' }, 10_000);
  const ac = new AbortController();
  const k = track(lane.acquireExclusive('keys', { requestId: 'k', clientId: 'c1' }, 10_000, { signal: ac.signal }));
  const s2 = track(lane.acquireShared('spawn', { requestId: 's2' }, 10_000));
  await tick();
  assert.equal(s2.got(), undefined, 'writer preference holds the new boot');
  ac.abort();
  await tick();
  assert.equal(k.got()?.cancelled, true);
  assert.ok(s2.got() && !s2.got()!.cancelled, 'the boot behind the withdrawn key turn goes');
  const pre = new AbortController();
  pre.abort();
  assert.equal((await lane.acquireExclusive('keys', { requestId: 'x' }, 10_000, { signal: pre.signal })).cancelled, true, 'already aborted');
  s1();
  s2.got()!();
  const ac2 = new AbortController();
  const held = await lane.acquireExclusive('keys', { requestId: 'k2' }, 10_000, { signal: ac2.signal });
  ac2.abort();
  assert.deepEqual(lane.snapshot().holds, [{ kind: 'keys', requestId: 'k2' }], 'abort after the grant keeps the hold');
  held();
  assert.deepEqual(lane.snapshot(), { holds: [], waiting: [] });
});

test('lane: releaseFor scoped to a client drops only that client’s holds and waiters for the request', async () => {
  const lane = new ForegroundLane();
  const spawn = await lane.acquireShared('spawn', { requestId: 'r1' }, 10_000); // 재개 루프의 띄우기 차례(창 연결 없음)
  const mine = await lane.acquireExclusive('keys', { requestId: 'r1', clientId: 'c1' }, 10_000);
  lane.releaseFor('r1', { clientId: 'c2' }); // 다른 창이 같은 requestId를 보냈어요
  assert.equal(lane.snapshot().holds.length, 2, 'nothing dropped');
  lane.releaseFor('r1', { clientId: 'c1' });
  assert.deepEqual(lane.snapshot().holds, [{ kind: 'spawn', requestId: 'r1' }], 'the loop spawn hold stays');
  mine();
  spawn();
  assert.deepEqual(lane.snapshot(), { holds: [], waiting: [] });
});

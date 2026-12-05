// 사용량 저장소(D57) — 더하기 upsert, 스키마 판 바뀜, 잔여량 스냅숏 간격, 한도 기록 합치기, query groupBy·limit, 커서, 센 id 표,
// worker checkpoint(WAL을 이 스레드 밖에서 옮기기·쓰기 세우기)·커서 키 나눠 읽기.
import assert from 'node:assert/strict';
import { renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { AgentQuota, UsageTokens } from '@mark42/protocol';
import { SQLITE_WORKER_TUNING, shutdownSqliteWorker } from '../../src/usage/sqliteWorker.ts';
import { QUOTA_SNAPSHOT_MIN_GAP_MS, USAGE_SCHEMA_VERSION, USAGE_STORE_TUNING, UsageStore } from '../../src/usage/store.ts';
import { cursorKeyPages, type UsageHourRow } from '../../src/usage/types.ts';
import { tempDir } from '../helpers.ts';

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);

function tk(input: number, output = 0, extra: Partial<UsageTokens> = {}): UsageTokens {
  return { input, cacheRead: 0, cacheWrite: 0, output, reasoning: 0, requests: 1, ...extra };
}

function row(p: Partial<UsageHourRow> & { tokens: UsageTokens }): UsageHourRow {
  return { agent: 'claude', at: T0, sessionId: 's1', ...p };
}

function quota(at: number, used: number, extra: Partial<AgentQuota> = {}): AgentQuota {
  return {
    agent: 'codex',
    source: 'codexRollout',
    observedAt: new Date(at).toISOString(),
    windows: [{ kind: 'fiveHour', usedPercent: used, resetsAt: new Date(T0 + 5 * H).toISOString() }],
    stale: false,
    ...extra,
  };
}

test('addUsage adds rows with the same key (agent·hour·session·run·sub·model) and keeps the rest apart', () => {
  const st = UsageStore.open(':memory:');
  try {
    st.addUsage([row({ tokens: tk(10, 5), model: 'm1', cwd: 'C:\\a' })]);
    // 같은 시간 안 다른 분 → 같은 줄에 더해요(cwd 빈 값은 앞 값을 지우지 않아요)
    st.addUsage([row({ at: T0 + 30 * 60_000, tokens: tk(1, 2), model: 'm1' })]);
    st.addUsage([row({ tokens: tk(100), model: 'm1', sub: true })]);
    st.addUsage([row({ at: T0 + H, tokens: tk(1000), model: 'm2' })]);
    st.addUsage([row({ sessionId: '', tokens: tk(5) })]); // 세션 id 없는 줄은 버려요
    const all = st.query({ sinceMs: 0, groupBy: ['hour', 'sub', 'model'] });
    assert.equal(all.length, 3);
    const main = all.find((r) => r.hour === Math.floor(T0 / H) && r.sub === false && r.model === 'm1')!;
    assert.deepEqual(main.tokens, { input: 11, cacheRead: 0, cacheWrite: 0, output: 7, reasoning: 0, requests: 2 });
    assert.equal(main.cwd, 'C:\\a');
    const total = st.query({ sinceMs: 0, groupBy: [] });
    assert.equal(total.length, 1);
    assert.equal(total[0]!.tokens.input, 1111);
    assert.equal(total[0]!.firstHour, Math.floor(T0 / H));
    assert.equal(total[0]!.lastHour, Math.floor(T0 / H) + 1);
    // 음수·NaN은 0으로
    st.addUsage([row({ tokens: tk(-5, Number.NaN), model: 'm3' })]);
    const m3 = st.query({ sinceMs: 0, groupBy: ['model'] }).find((r) => r.model === 'm3')!;
    assert.equal(m3.tokens.input, 0);
    assert.equal(m3.tokens.output, 0);
  } finally {
    st.close();
  }
});

test('query: sinceMs, agent filter, workflowsOnly, limit orders by processed tokens', () => {
  const st = UsageStore.open(':memory:');
  try {
    st.addUsage([
      row({ sessionId: 'a', tokens: tk(10) }),
      row({ sessionId: 'b', tokens: tk(300) }),
      row({ sessionId: 'c', tokens: tk(20), at: T0 - 48 * H }),
      row({ agent: 'codex', sessionId: 'x', tokens: tk(50) }),
      row({ sessionId: 'a', runId: 'wf_1', sub: true, tokens: tk(7) }),
    ]);
    const recent = st.query({ sinceMs: T0 - H, groupBy: ['session_id'] });
    assert.deepEqual(recent.map((r) => `${r.agent}:${r.sessionId}`).sort(), ['claude:a', 'claude:b', 'codex:x']);
    const claude = st.query({ sinceMs: 0, agent: 'claude', groupBy: ['session_id'], limit: 2 });
    assert.deepEqual(
      claude.map((r) => r.sessionId),
      ['b', 'c'],
    );
    const wf = st.query({ sinceMs: 0, groupBy: ['run_id', 'session_id'], workflowsOnly: true });
    assert.equal(wf.length, 1);
    assert.equal(wf[0]!.runId, 'wf_1');
    assert.equal(wf[0]!.sessionId, 'a');
    assert.equal(wf[0]!.tokens.input, 7);
  } finally {
    st.close();
  }
});

test('sessions and workflows meta: non-empty values win, first/last widen', () => {
  const st = UsageStore.open(':memory:');
  try {
    st.upsertSession({ agent: 'claude', sessionId: 's', cwd: 'C:\\p', firstAt: 200, lastAt: 300 });
    st.upsertSession({ agent: 'claude', sessionId: 's', title: 'T', firstAt: 100, lastAt: 250, costUsd: 1.5 });
    st.upsertSession({ agent: 'claude', sessionId: 's', cwd: 'C:\\other', lastAt: 400 });
    const m = st.sessionsMeta('claude', ['s', 'missing']).get('s')!;
    assert.deepEqual(m, { agent: 'claude', sessionId: 's', cwd: 'C:\\p', title: 'T', firstAt: 100, lastAt: 400, costUsd: 1.5 });
    assert.equal(st.sessionsMeta('claude', ['missing']).size, 0);
    st.upsertWorkflow({ agent: 'claude', runId: 'wf', sessionId: 's', status: 'running', startedAt: 10 });
    st.upsertWorkflow({ agent: 'claude', runId: 'wf', sessionId: 's', name: 'review', agentCount: 3, durationMs: 9, status: 'completed', startedAt: 20 });
    assert.deepEqual(st.workflowsMeta('claude', ['wf']).get('wf'), {
      agent: 'claude',
      runId: 'wf',
      sessionId: 's',
      cwd: undefined,
      name: 'review',
      agentCount: 3,
      durationMs: 9,
      startedAt: 10,
      status: 'completed',
    });
  } finally {
    st.close();
  }
});

test('addLimitEvent dedupes the same kind·resetsAt (earliest at wins), per agent filter', () => {
  const st = UsageStore.open(':memory:');
  try {
    const reset = T0 + 3 * H;
    st.addLimitEvent({ agent: 'claude', kind: 'fiveHour', at: T0 + 20_000, resetsAt: reset });
    st.addLimitEvent({ agent: 'claude', kind: 'fiveHour', at: T0, resetsAt: reset + 10_000 }); // 같은 분으로 반올림
    st.addLimitEvent({ agent: 'claude', kind: 'weekly', at: T0, resetsAt: reset });
    st.addLimitEvent({ agent: 'codex', kind: 'other', at: T0 + H });
    const all = st.limitEvents(0);
    assert.equal(all.length, 3);
    const five = all.find((e) => e.kind === 'fiveHour')!;
    assert.equal(five.at, T0);
    assert.equal(st.limitEvents(0, 'codex').length, 1);
    assert.equal(st.limitEvents(0, 'codex')[0]!.resetsAt, undefined);
    assert.equal(st.limitEvents(T0 + 1).length, 1, 'sinceMs filters by at');
  } finally {
    st.close();
  }
});

test('addLimitEvent: an unknown resetsAt is keyed by the hour of at (old hits do not swallow new ones)', () => {
  const st = UsageStore.open(':memory:');
  try {
    const DAY = 24 * H;
    const old = T0 - 60 * DAY;
    st.addLimitEvent({ agent: 'codex', kind: 'other', at: old });
    st.addLimitEvent({ agent: 'codex', kind: 'other', at: T0 + 20 * 60_000 });
    st.addLimitEvent({ agent: 'codex', kind: 'other', at: T0 + 5 * 60_000 }); // 같은 시간 칸 — 가장 이른 시각
    st.addLimitEvent({ agent: 'codex', kind: 'other', at: T0 + H + 1 }); // 다음 시간 칸
    st.addLimitEvent({ agent: 'codex', kind: 'fiveHour', at: T0 + 10 * 60_000 }); // 다른 한도는 따로
    const all = st.limitEvents(0, 'codex');
    assert.deepEqual(
      all.map((e) => [e.kind, e.at, e.resetsAt]),
      [
        ['other', T0 + H + 1, undefined],
        ['fiveHour', T0 + 10 * 60_000, undefined],
        ['other', T0 + 5 * 60_000, undefined],
        ['other', old, undefined],
      ],
    );
    // 7일 창에서 오늘 기록이 보여요(60일 전 기록에 합쳐지지 않아요)
    assert.equal(st.limitEvents(T0 - 7 * DAY, 'codex').length, 3);
    // 아는 시각과 섞이지 않아요
    st.addLimitEvent({ agent: 'codex', kind: 'other', at: T0 + 30 * 60_000, resetsAt: T0 + 3 * H });
    assert.equal(st.limitEvents(0, 'codex').filter((e) => e.resetsAt === T0 + 3 * H).length, 1);
  } finally {
    st.close();
  }
});

test('old limit_events rows with resets_at = 0 move to their hour slot on open', () => {
  const t = tempDir();
  try {
    const file = join(t.dir, 'u.db');
    UsageStore.open(file).close();
    const raw = new DatabaseSync(file);
    raw.prepare('INSERT INTO limit_events(agent, kind, resets_at, at) VALUES (?, ?, 0, ?)').run('codex', 'other', T0 - 60 * 24 * H);
    raw.close();
    const st = UsageStore.open(file);
    st.addLimitEvent({ agent: 'codex', kind: 'other', at: T0 });
    const ev = st.limitEvents(0, 'codex');
    assert.deepEqual(
      ev.map((e) => [e.at, e.resetsAt]),
      [
        [T0, undefined],
        [T0 - 60 * 24 * H, undefined],
      ],
    );
    st.close();
  } finally {
    t.cleanup();
  }
});

test('seen ids: batch insert-or-ignore, membership, per key; deleteCursor and resetAgent drop them; rollback undoes them', () => {
  const st = UsageStore.open(':memory:');
  try {
    const a = 'claude:jsonl:C:\a.jsonl';
    const b = 'claude:jsonl:C:\b.jsonl';
    const big = 2 ** 48 - 1;
    assert.equal(st.hasAnySeenIds(a), false);
    st.addSeenIds(a, [1, 2, big, 2]);
    st.addSeenIds(a, new Set([2, 3]));
    st.addSeenIds(a, []);
    st.addSeenIds(b, [1]);
    st.addSeenIds('codex:x', [7]);
    assert.equal(st.seenIdCount(a), 4);
    assert.equal(st.hasAnySeenIds(a), true);
    assert.equal(st.hasSeenId(a, big), true);
    assert.equal(st.hasSeenId(a, 3), true);
    assert.equal(st.hasSeenId(a, 4), false);
    assert.equal(st.hasSeenId('claude:none', 1), false);
    assert.equal(st.hasSeenId(b, 2), false, 'per key');
    // 되돌리면 같이 되돌아가요
    assert.throws(() =>
      st.transaction(() => {
        st.addSeenIds(a, [99]);
        throw new Error('boom');
      }),
    );
    assert.equal(st.hasSeenId(a, 99), false);
    st.setCursor(a, { size: 1, mtimeMs: 1, offset: 1 });
    st.deleteCursor(a);
    assert.equal(st.hasAnySeenIds(a), false);
    assert.equal(st.seenIdCount(a), 0);
    assert.equal(st.hasSeenId(b, 1), true);
    // 지운 키를 다시 써도 돼요
    st.addSeenIds(a, [5]);
    assert.equal(st.hasSeenId(a, 5), true);
    st.resetAgent('claude');
    assert.equal(st.hasAnySeenIds(a), false);
    assert.equal(st.hasAnySeenIds(b), false);
    assert.equal(st.hasSeenId('codex:x', 7), true, 'other agent stays');
  } finally {
    st.close();
  }
});

test('getCursorStamp reads size·mtime·offset without the state', () => {
  const st = UsageStore.open(':memory:');
  try {
    st.setCursor('k', { size: 10, mtimeMs: 1.5, offset: 8, state: { big: 'x'.repeat(1000) } });
    assert.deepEqual(st.getCursorStamp('k'), { size: 10, mtimeMs: 1.5, offset: 8 });
    assert.equal(st.getCursorStamp('none'), undefined);
  } finally {
    st.close();
  }
});

test('addQuotaSnapshot: same values inside the gap are skipped, changed values or a later gap are kept; error is not stored', () => {
  const st = UsageStore.open(':memory:');
  try {
    assert.equal(st.addQuotaSnapshot(quota(T0, 10, { error: 'x', stale: true })), true);
    assert.equal(st.addQuotaSnapshot(quota(T0, 10)), false, 'not newer');
    assert.equal(st.addQuotaSnapshot(quota(T0 + 60_000, 10.2)), false, 'same rounded value inside the gap');
    assert.equal(st.addQuotaSnapshot(quota(T0 + 120_000, 12)), true, 'value changed');
    assert.equal(st.addQuotaSnapshot(quota(T0 + 120_000 + QUOTA_SNAPSHOT_MIN_GAP_MS, 12)), true, 'gap passed');
    assert.equal(st.addQuotaSnapshot({ ...quota(T0, 1), observedAt: undefined }), false, 'needs observedAt');
    // 다른 출처는 따로 세요
    assert.equal(st.addQuotaSnapshot(quota(T0 + 60_000, 10, { source: 'codexAccount', plan: 'pro' })), true);
    const snaps = st.quotaSnapshots(0, 'codex');
    assert.equal(snaps.length, 4);
    assert.deepEqual(
      snaps.map((s) => s.observedAt),
      [T0, T0 + 60_000, T0 + 120_000, T0 + 120_000 + QUOTA_SNAPSHOT_MIN_GAP_MS],
    );
    assert.equal(snaps[0]!.quota.error, undefined);
    assert.equal(snaps[0]!.quota.stale, false);
    assert.equal(st.latestQuota('codex')!.observedAt, T0 + 120_000 + QUOTA_SNAPSHOT_MIN_GAP_MS);
    assert.equal(st.latestQuota('codex', 'codexAccount')!.plan, 'pro');
    assert.equal(st.latestQuota('claude'), undefined);
  } finally {
    st.close();
  }
});

test('addQuotaSnapshot: older snapshots arriving after a newer one are kept (history scanned after a passive read), judged against the earlier neighbour', () => {
  const st = UsageStore.open(':memory:');
  try {
    const NOW = T0 + 30 * 24 * 3_600_000;
    // 처음 훑기 중에 잔여량을 먼저 읽어 «지금» 값이 먼저 들어가요
    assert.equal(st.addQuotaSnapshot(quota(NOW, 90, { plan: 'pro' })), true);
    // 그 뒤 스캐너가 과거 기록을 오래된 순으로 넣어요
    assert.equal(st.addQuotaSnapshot(quota(T0, 10, { plan: 'plus' })), true, 'older history is kept');
    assert.equal(st.addQuotaSnapshot(quota(T0 + 60_000, 10, { plan: 'plus' })), false, 'same value inside the gap of the earlier neighbour');
    assert.equal(st.addQuotaSnapshot(quota(T0 + 120_000, 20, { plan: 'plus' })), true, 'changed value');
    assert.equal(st.addQuotaSnapshot(quota(T0 + 120_000, 25, { plan: 'plus' })), false, 'same instant');
    assert.equal(st.addQuotaSnapshot(quota(NOW, 90, { plan: 'pro' })), false, 'the newest one again');
    assert.deepEqual(
      st.quotaSnapshots(0, 'codex').map((x) => [x.observedAt, x.plan]),
      [
        [T0, 'plus'],
        [T0 + 120_000, 'plus'],
        [NOW, 'pro'],
      ],
    );
    assert.equal(st.latestQuota('codex')!.observedAt, NOW, 'latest stays the newest');
    // 마지막 것 기준 간격도 그대로예요
    assert.equal(st.addQuotaSnapshot(quota(NOW + 60_000, 90, { plan: 'pro' })), false);
  } finally {
    st.close();
  }
});

test('snapshot gap survives reopening the file (the last snapshot is read back)', () => {
  const t = tempDir();
  try {
    const file = join(t.dir, 'usage', 'usage-index.db');
    const a = UsageStore.open(file);
    assert.equal(a.addQuotaSnapshot(quota(T0, 10)), true);
    a.close();
    const b = UsageStore.open(file);
    assert.equal(b.addQuotaSnapshot(quota(T0 + 60_000, 10)), false);
    assert.equal(b.addQuotaSnapshot(quota(T0 + 60_000, 50)), true);
    b.close();
  } finally {
    t.cleanup();
  }
});

test('cursors round-trip with state; prefix listing; resetAgent clears that agent only', () => {
  const st = UsageStore.open(':memory:');
  try {
    st.setCursor('claude:jsonl:C:\\a.jsonl', { size: 10, mtimeMs: 1.5, offset: 8, state: { ids: ['m1'] } });
    st.setCursor('codex:rollout:C:\\b.jsonl', { size: 1, mtimeMs: 2, offset: 1 });
    assert.deepEqual(st.getCursor('claude:jsonl:C:\\a.jsonl'), { size: 10, mtimeMs: 1.5, offset: 8, state: { ids: ['m1'] } });
    assert.deepEqual(st.cursorKeys('claude:'), ['claude:jsonl:C:\\a.jsonl']);
    st.addUsage([row({ tokens: tk(1) }), row({ agent: 'codex', tokens: tk(2) })]);
    st.addQuotaSnapshot(quota(T0, 1));
    st.resetAgent('claude');
    assert.equal(st.getCursor('claude:jsonl:C:\\a.jsonl'), undefined);
    assert.ok(st.getCursor('codex:rollout:C:\\b.jsonl'));
    assert.deepEqual(
      st.query({ sinceMs: 0, groupBy: [] }).map((r) => r.agent),
      ['codex'],
    );
    st.deleteCursor('codex:rollout:C:\\b.jsonl');
    assert.equal(st.getCursor('codex:rollout:C:\\b.jsonl'), undefined);
  } finally {
    st.close();
  }
});

test('transaction rolls back on throw; nested transactions join the outer one', () => {
  const st = UsageStore.open(':memory:');
  try {
    assert.throws(() =>
      st.transaction(() => {
        st.addUsage([row({ tokens: tk(1) })]); // addUsage도 안에서 transaction — 바깥 것에 합쳐져요
        st.setCursor('claude:x', { size: 1, mtimeMs: 1, offset: 1 });
        throw new Error('boom');
      }),
    );
    assert.equal(st.query({ sinceMs: 0, groupBy: [] }).length, 0);
    assert.equal(st.getCursor('claude:x'), undefined);
  } finally {
    st.close();
  }
});

test('a different schema version empties the tables', () => {
  const t = tempDir();
  try {
    const file = join(t.dir, 'u.db');
    const a = UsageStore.open(file);
    a.addUsage([row({ tokens: tk(1) })]);
    a.setMeta('firstPass:claude', 'x');
    a.addSeenIds('claude:k', [1]);
    a.close();
    // 같은 판이면 그대로
    const b = UsageStore.open(file);
    assert.equal(b.query({ sinceMs: 0, groupBy: [] }).length, 1);
    b.close();
    const raw = new DatabaseSync(file);
    raw.prepare("UPDATE meta SET v = ? WHERE k = 'schema'").run(String(USAGE_SCHEMA_VERSION + 100));
    raw.close();
    const c = UsageStore.open(file);
    assert.equal(c.query({ sinceMs: 0, groupBy: [] }).length, 0);
    assert.equal(c.getMeta('firstPass:claude'), undefined);
    assert.equal(c.hasAnySeenIds('claude:k'), false);
    assert.equal(c.getMeta('schema'), String(USAGE_SCHEMA_VERSION));
    c.close();
  } finally {
    t.cleanup();
  }
});

// ---- WAL checkpoint는 worker에서(commit이 checkpoint 복사·fsync로 멈추지 않게)

function walFrames(file: string): number {
  try {
    return Math.max(0, (statSync(`${file}-wal`).size - 32) / (4096 + 24));
  } catch {
    return 0;
  }
}

function bulk(i: number, n: number, pad: string): UsageHourRow[] {
  return Array.from({ length: n }, (_, j) => row({ at: T0 + (i * n + j) * H, tokens: tk(1), cwd: pad }));
}

test('a file store turns off auto checkpoint and checkpoints in the worker; the WAL restarts after a full checkpoint', async () => {
  const t = tempDir();
  const st = UsageStore.open(join(t.dir, 'u.db'));
  try {
    assert.equal(st.backgroundCheckpoint, true);
    // 자동 checkpoint(1000 frame)를 넘게 써도 commit이 옮기지 않아요 — WAL이 계속 커요
    for (let i = 0; i < 40; i++) st.addUsage(bulk(i, 200, 'x'.repeat(200)));
    const before = walFrames(st.file);
    assert.ok(before > 1000, `WAL grew to ${before} frames without an inline checkpoint`);
    const r = await st.checkpointNow();
    assert.ok(r, 'ran in the worker');
    assert.equal(r.checkpointed, r.log, 'everything moved');
    // 다 옮겼으니 다음 쓰기는 WAL을 처음부터 써요
    st.addUsage([row({ tokens: tk(1) })]);
    const again = await st.checkpointNow();
    assert.ok(again && again.log < 10, `WAL restarted (${again?.log} frames)`);
    assert.equal(st.query({ sinceMs: 0, groupBy: [] })[0]!.tokens.requests, 8001);
  } finally {
    st.close();
    await st.checkpointIdle();
    await shutdownSqliteWorker();
    t.cleanup();
  }
});

test('walBackpressure: a checkpoint held back by a reader leaves pressure on; writers wait for the next full checkpoint', async () => {
  const t = tempDir();
  const saved = { ...USAGE_STORE_TUNING };
  USAGE_STORE_TUNING.walBackpressureFrames = 10;
  const st = UsageStore.open(join(t.dir, 'u.db'));
  const reader = new DatabaseSync(st.file, { readOnly: true });
  try {
    st.addUsage([row({ tokens: tk(1) })]);
    assert.equal(st.walBackpressure(), undefined, 'no pressure before a checkpoint saw a big WAL');
    // 읽기 transaction이 이 시점을 붙잡아요 — 그 뒤의 frame은 checkpoint가 옮기지 못해요
    reader.exec('BEGIN');
    reader.prepare('SELECT COUNT(*) AS n FROM usage_hour').get();
    for (let i = 0; i < 20; i++) st.addUsage(bulk(i, 50, 'y'.repeat(300)));
    const held = await st.checkpointNow();
    assert.ok(held && held.checkpointed < held.log, 'the reader held part of the WAL');
    // transaction 안에서는 세우지 않아요(동기 묶음 한가운데)
    assert.equal(
      st.transaction(() => st.walBackpressure()),
      undefined,
    );
    const wait = st.walBackpressure();
    assert.ok(wait, 'writers should wait at the next yield');
    reader.exec('COMMIT');
    await wait;
    assert.equal(st.walBackpressure(), undefined, 'a full checkpoint cleared the pressure');
    assert.equal(st.lastCheckpoint?.checkpointed, st.lastCheckpoint?.log);
  } finally {
    reader.close();
    Object.assign(USAGE_STORE_TUNING, saved);
    st.close();
    await st.checkpointIdle();
    await shutdownSqliteWorker();
    t.cleanup();
  }
});

test('without a worker (or with backgroundCheckpoint: false) the store falls back to SQLite auto checkpoint', async () => {
  const t = tempDir();
  const saved = { ...SQLITE_WORKER_TUNING };
  try {
    const off = UsageStore.open(join(t.dir, 'a.db'), { backgroundCheckpoint: false });
    assert.equal(off.backgroundCheckpoint, false);
    assert.equal(await off.checkpointNow(), undefined);
    off.close();
    const mem = UsageStore.open(':memory:');
    assert.equal(mem.backgroundCheckpoint, false, 'no WAL for :memory:');
    mem.close();
    SQLITE_WORKER_TUNING.inProcess = true;
    const st = UsageStore.open(join(t.dir, 'b.db'));
    assert.equal(st.backgroundCheckpoint, true);
    st.addUsage([row({ tokens: tk(1) })]);
    assert.equal(await st.checkpointNow(), undefined);
    assert.equal(st.backgroundCheckpoint, false, 'went back to auto checkpoint');
    // 자동 checkpoint가 다시 켜졌어요 — 1000 frame을 넘기면 commit이 옮기고 WAL을 처음부터 써요
    for (let i = 0; i < 40; i++) st.addUsage(bulk(i, 200, 'x'.repeat(200)));
    assert.ok(walFrames(st.file) <= 1200, `WAL stays near the auto checkpoint size (${walFrames(st.file)})`);
    st.close();
  } finally {
    Object.assign(SQLITE_WORKER_TUNING, saved);
    t.cleanup();
  }
});

test('open closes its connection when setting up a damaged file fails (so the file can be moved aside)', () => {
  const t = tempDir();
  try {
    const file = join(t.dir, 'bad.db');
    writeFileSync(file, Buffer.alloc(8192, 0x5a));
    assert.throws(() => UsageStore.open(file), /not a database|malformed/i);
    renameSync(file, `${file}.corrupt`);
  } finally {
    t.cleanup();
  }
});

test('quotaSnapshotAt: the latest snapshot at or before a time, from any source, within the lookback', () => {
  const st = UsageStore.open(':memory:');
  try {
    st.addQuotaSnapshot(quota(T0, 10));
    st.addQuotaSnapshot(quota(T0 + H, 40, { source: 'codexAccount' }));
    st.addQuotaSnapshot(quota(T0 + 3 * H, 70));
    assert.equal(st.quotaSnapshotAt('codex', T0 + 2 * H, 8 * 24 * H)?.quota.windows[0]!.usedPercent, 40);
    assert.equal(st.quotaSnapshotAt('codex', T0 + 3 * H, 8 * 24 * H)?.observedAt, T0 + 3 * H);
    assert.equal(st.quotaSnapshotAt('codex', T0 - 1, 8 * 24 * H), undefined);
    assert.equal(st.quotaSnapshotAt('codex', T0 + 2 * H, 30 * 60_000), undefined, 'older than the lookback');
    assert.equal(st.quotaSnapshotAt('claude', T0 + 3 * H, 8 * 24 * H), undefined);
  } finally {
    st.close();
  }
});

test('cursor keys page in key order; cursorKeyPages survives deleting while it walks', async () => {
  const st = UsageStore.open(':memory:');
  try {
    const keys = Array.from({ length: 23 }, (_, i) => `claude:jsonl:C:/f${String(i).padStart(2, '0')}.jsonl`);
    for (const k of [...keys].reverse()) st.setCursor(k, { size: 1, mtimeMs: 1, offset: 1 });
    st.setCursor('codex:thread:x', { size: 1, mtimeMs: 1, offset: 1 });
    assert.deepEqual(st.cursorKeys('claude:'), keys);
    assert.deepEqual(st.cursorKeys('claude:', undefined, 5), keys.slice(0, 5));
    assert.deepEqual(st.cursorKeys('claude:', keys[4], 5), keys.slice(5, 10));
    assert.deepEqual(st.cursorKeys('claude:', keys[22], 5), []);
    let yields = 0;
    const ctx = {
      store: st,
      yieldNow: async () => {
        yields++;
      },
    };
    const seen: string[] = [];
    for await (const page of cursorKeyPages(ctx, 'claude:', 5)) {
      for (const k of page) {
        seen.push(k);
        // 본 키를 바로 지워도 이어 읽기가 어긋나지 않아요(키 순서로 이어요)
        st.deleteCursor(k);
      }
    }
    assert.deepEqual(seen, keys);
    assert.equal(yields, 4, 'yielded between pages');
    assert.deepEqual(st.cursorKeys('claude:'), []);
    assert.deepEqual(st.cursorKeys('codex:'), ['codex:thread:x']);
  } finally {
    st.close();
  }
});

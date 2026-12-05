// 사용량 수집의 SQLite worker(sqliteWorker.ts) — 읽기 결과·오류 모양이 이 스레드에서 읽을 때와 같고, 느린 질의가 이벤트 루프를 막지 않는지.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  SQLITE_WORKER_TUNING,
  checkpointInWorker,
  isWorkerGone,
  openReadDb,
  shutdownSqliteWorker,
  sqliteWorkerState,
  type ReadDb,
} from '../../src/usage/sqliteWorker.ts';
import { tempDir } from '../helpers.ts';

function seed(file: string, n: number): void {
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE t(a INTEGER PRIMARY KEY, b BLOB, c TEXT)');
  const ins = db.prepare('INSERT INTO t VALUES (?, ?, ?)');
  for (let i = 0; i < n; i++) ins.run(i, Uint8Array.from([i % 256, 7]), `row${i}`);
  db.close();
}

async function collect(db: ReadDb, size: number): Promise<{ batches: number[]; rows: unknown[] }> {
  const batches: number[] = [];
  const rows: unknown[] = [];
  for await (const b of db.batches('SELECT a, b, c FROM t WHERE a >= ? ORDER BY a', [0], size)) {
    batches.push(b.length);
    rows.push(...b.map((r) => ({ ...r, b: Array.from(r.b as Uint8Array) })));
  }
  return { batches, rows };
}

/** 주기 타이머 사이 가장 긴 틈(ms) — 이벤트 루프가 막힌 시간 */
function loopWatch(): { stop(): number } {
  let last = performance.now();
  let max = 0;
  const iv = setInterval(() => {
    const t = performance.now();
    max = Math.max(max, t - last);
    last = t;
  }, 2);
  return {
    stop() {
      clearInterval(iv);
      return max;
    },
  };
}

describe('usage sqlite worker', () => {
  let tmp: { dir: string; cleanup: () => void };
  let file: string;
  const saved = { ...SQLITE_WORKER_TUNING };

  beforeEach(() => {
    tmp = tempDir('m42-sqlw-');
    file = join(tmp.dir, 'a.db');
    seed(file, 10);
  });
  afterEach(async () => {
    Object.assign(SQLITE_WORKER_TUNING, saved);
    await shutdownSqliteWorker();
    tmp.cleanup();
  });

  it('get / all / batches give the same rows as reading on this thread, BLOBs included', async () => {
    const results: unknown[] = [];
    for (const inProcess of [false, true]) {
      SQLITE_WORKER_TUNING.inProcess = inProcess;
      const db = await openReadDb(file, { readOnly: true, timeout: 100 });
      try {
        const one = await db.get('SELECT c FROM t WHERE a = ?', 3);
        const some = await db.all('SELECT a FROM t WHERE a < ? ORDER BY a', 3);
        const none = await db.get('SELECT c FROM t WHERE a = ?', 99);
        const paged = await collect(db, 4);
        results.push({ one: { ...one }, some: some.map((r) => ({ ...r })), none, paged });
      } finally {
        await db.close();
      }
    }
    assert.deepEqual(results[0], results[1]);
    const r = results[0] as { one: unknown; paged: { batches: number[]; rows: { b: number[] }[] } };
    assert.deepEqual(r.one, { c: 'row3' });
    assert.deepEqual(r.paged.batches, [4, 4, 2]);
    assert.deepEqual(r.paged.rows[9]!.b, [9, 7]);
  });

  it('runs in a worker thread and keeps SQLite error codes', async () => {
    const db = await openReadDb(file, { readOnly: true });
    try {
      assert.equal(sqliteWorkerState().alive, true);
      await assert.rejects(db.get('SELECT nope FROM t'), (e: Error & { code?: string; errcode?: number }) => {
        assert.match(e.message, /no such column/);
        assert.equal(e.code, 'ERR_SQLITE_ERROR');
        assert.equal(e.errcode, 1);
        return true;
      });
      // 오류 뒤에도 같은 연결로 계속 읽어요
      assert.deepEqual({ ...(await db.get('SELECT COUNT(*) AS n FROM t')) }, { n: 10 });
    } finally {
      await db.close();
    }
    await assert.rejects(db.get('SELECT 1'), /closed/);
    await assert.rejects(openReadDb(join(tmp.dir, 'missing.db'), { readOnly: true }), (e: Error & { code?: string }) => e.code === 'ERR_SQLITE_ERROR');
    assert.ok(!existsSync(join(tmp.dir, 'missing.db')), 'a read-only open does not create the file');
  });

  it('stopping a batch loop early closes the cursor in the worker; the connection stays usable', async () => {
    const db = await openReadDb(file, { readOnly: true });
    try {
      let seen = 0;
      for await (const b of db.batches('SELECT a FROM t ORDER BY a', [], 3)) {
        seen += b.length;
        break;
      }
      assert.equal(seen, 3);
      const again = await collect(db, 100);
      assert.deepEqual(again.batches, [10]);
    } finally {
      await db.close();
    }
  });

  it('opens immutable file: URLs (Codex DBs) through the worker', async () => {
    const u = pathToFileURL(file);
    u.searchParams.set('immutable', '1');
    const db = await openReadDb(u, { readOnly: true });
    try {
      assert.deepEqual({ ...(await db.get('SELECT COUNT(*) AS n FROM t')) }, { n: 10 });
    } finally {
      await db.close();
    }
  });

  it('a slow query does not block the event loop', async () => {
    const db = await openReadDb(':memory:');
    const watch = loopWatch();
    const t0 = performance.now();
    try {
      const r = await db.get('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 4000000) SELECT SUM(x) AS s FROM c');
      assert.equal(Number(r!.s), (4000000 * 4000001) / 2);
    } finally {
      await db.close();
    }
    const took = performance.now() - t0;
    const gap = watch.stop();
    assert.ok(took > 150, `the query took ${took.toFixed(0)}ms (too fast to tell)`);
    assert.ok(gap < 100, `event loop gap ${gap.toFixed(0)}ms while the query ran ${took.toFixed(0)}ms`);
  });

  it('a worker that goes away fails pending reads with a «worker gone» code; the next open starts a new one', async () => {
    const db = await openReadDb(':memory:');
    const starts = sqliteWorkerState().starts;
    const slow = db.get('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 3000000) SELECT SUM(x) AS s FROM c').then(
      () => undefined,
      (e: unknown) => e,
    );
    await shutdownSqliteWorker();
    assert.ok(isWorkerGone(await slow), 'the pending read failed with the worker-gone code');
    const db2 = await openReadDb(file, { readOnly: true });
    try {
      assert.equal(sqliteWorkerState().starts, starts + 1);
      assert.deepEqual({ ...(await db2.get('SELECT COUNT(*) AS n FROM t')) }, { n: 10 });
    } finally {
      await db2.close();
    }
  });

  it('closes the worker after it has been idle', async () => {
    SQLITE_WORKER_TUNING.idleMs = 30;
    const db = await openReadDb(file, { readOnly: true });
    await db.get('SELECT 1 AS x');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sqliteWorkerState().alive, true, 'kept while a connection is open');
    await db.close();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(sqliteWorkerState().alive, false);
  });

  it('checkpoints a WAL database in the worker; without a worker it says so (undefined)', async () => {
    const wal = join(tmp.dir, 'w.db');
    const w = new DatabaseSync(wal);
    try {
      w.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE x(v)');
      const ins = w.prepare('INSERT INTO x VALUES (?)');
      for (let i = 0; i < 200; i++) ins.run('v'.repeat(500));
      const r = await checkpointInWorker(wal);
      assert.ok(r && r.log > 0, 'frames were in the WAL');
      assert.equal(r.checkpointed, r.log, 'all frames moved');
      assert.equal(r.busy, 0);
      // checkpoint는 읽기와 다른 worker에서(긴 fsync 뒤에 읽기가 줄 서지 않게)
      assert.deepEqual([sqliteWorkerState().alive, sqliteWorkerState().checkpointer.alive], [false, true]);
      SQLITE_WORKER_TUNING.inProcess = true;
      assert.equal(await checkpointInWorker(wal), undefined);
    } finally {
      w.close();
    }
  });
});

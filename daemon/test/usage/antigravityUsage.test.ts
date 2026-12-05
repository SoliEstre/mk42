// Antigravity 사용량 스캐너·잔여량 리더 — 임시 폴더에 실측 모양을 본뜬 대화 DB(steps·gen_metadata)와 대화 색인을 만들어요.
// 실제 ~/.gemini는 건드리지 않아요. 프롬프트 자리에는 «SECRET» 표지를 넣어 저장소에 새지 않는지 봐요.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { normalizePath } from '@mark42/protocol/paths';
import {
  AGY_USAGE_ARGS,
  ANTIGRAVITY_USAGE_TUNING,
  createAntigravityQuotaReader,
  createAntigravityUsageScanner,
  decodeGenModel,
  decodeStepMetadata,
  parseAgyUsage,
  readConversationSteps,
} from '../../src/usage/antigravityUsage.ts';
import { encodeMessage } from '../../src/usage/protowire.ts';
import { SQLITE_WORKER_TUNING, openReadDb, shutdownSqliteWorker, sqliteWorkerState } from '../../src/usage/sqliteWorker.ts';
import { UsageStore } from '../../src/usage/store.ts';
import type { UsageScanContext } from '../../src/usage/types.ts';
import { makeTmp } from '../indexers/helpers.ts';

const ROOT = '0a9e0000-0000-4000-8000-000000000001';
const CHILD = '0a9e0000-0000-4000-8000-000000000002';
const GRAND = '0a9e0000-0000-4000-8000-000000000003';
const LONE = '0a9e0000-0000-4000-8000-000000000004';
const T0 = Date.UTC(2026, 11, 1, 3, 0, 0);
const HOUR = 3_600_000;
const SECRET = 'SECRET-PROMPT-TEXT';

interface Step {
  idx: number;
  at?: number;
  status?: number;
  usage?: { model?: number; input: number; output: number; cacheRead?: number; cacheWrite?: number; thinking?: number };
}

function stepMeta(s: Step): Uint8Array {
  const ts = s.at !== undefined ? encodeMessage([[1, Math.floor(s.at / 1000)], [2, (s.at % 1000) * 1e6]]) : undefined;
  const u = s.usage
    ? encodeMessage([
        [1, s.usage.model],
        [2, s.usage.input],
        [3, s.usage.output],
        [4, s.usage.cacheWrite],
        [5, s.usage.cacheRead],
        [6, 24],
        [7, 'x'.repeat(40)],
        [9, s.usage.thinking],
        [10, s.usage.output - (s.usage.thinking ?? 0)],
        [11, 'respid'],
      ])
    : undefined;
  return encodeMessage([
    [1, ts],
    [3, 2],
    [9, u],
    [12, 'y'.repeat(36)],
  ]);
}

/** gen_metadata.data — ChatModelMetadata 1·2·16에 프롬프트 자리(망가진 protobuf 바이트 포함)를 넣어요 */
function genData(modelEnum: number, name: string): Uint8Array {
  const bad = Uint8Array.from([0xff, 0xff, 0xff, 0x0f, ...new TextEncoder().encode(SECRET)]);
  return encodeMessage([
    [2, 'ab'],
    [4, 'z'.repeat(36)],
    [
      1,
      encodeMessage([
        [1, bad],
        [2, SECRET],
        [3, modelEnum],
        [16, SECRET],
        [19, name],
      ]),
    ],
  ]);
}

function convPath(dir: string, id: string): string {
  return join(dir, 'conversations', `${id}.db`);
}

/** 실측 열 구성을 본뜬 대화 DB를 만들거나 steps를 덧붙여요 */
function writeConv(dir: string, id: string, steps: Step[], gens: [number, string][] = [], bump = 0): void {
  mkdirSync(join(dir, 'conversations'), { recursive: true });
  const p = convPath(dir, id);
  const db = new DatabaseSync(p);
  db.exec(`CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, has_subtrajectory numeric,
    metadata BLOB, error_details BLOB, permissions BLOB, task_details BLOB, render_info BLOB, step_payload BLOB, step_format INTEGER);
    CREATE TABLE IF NOT EXISTS gen_metadata(idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);`);
  const ins = db.prepare('INSERT OR REPLACE INTO steps(idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)');
  for (const s of steps) ins.run(s.idx, s.usage ? 15 : 132, s.status ?? 3, stepMeta(s), new TextEncoder().encode(SECRET));
  const g = db.prepare('INSERT INTO gen_metadata(data, size) VALUES (?, ?)');
  for (const [e, n] of gens) {
    const d = genData(e, n);
    g.run(d, d.length);
  }
  db.close();
  // 같은 ms 안의 다시 쓰기도 바뀐 것으로 보이게
  const t = new Date(Date.now() + bump * 1000);
  utimesSync(p, t, t);
}

function writeSummaries(dir: string, rows: { id: string; parent?: string; depth?: number; title?: string; ws?: string }[]): void {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'conversation_summaries.db'));
  db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER,
    last_modified_time datetime, workspace_uris TEXT, status TEXT, source TEXT, project_id TEXT, agent_name TEXT, parent_conversation_id TEXT,
    nesting_depth INTEGER, not_fully_idle numeric, killed numeric, last_user_input_time datetime, app_data_dir TEXT)`);
  const ins = db.prepare(
    'INSERT OR REPLACE INTO conversation_summaries(conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, app_data_dir) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (const r of rows) {
    ins.run(
      r.id,
      r.title ?? null,
      SECRET,
      '2026-12-01 03:00:00.0000000+00:00',
      r.ws ? JSON.stringify([r.ws]) : null,
      r.parent ?? null,
      r.depth ?? 0,
      'antigravity-cli',
    );
  }
  db.close();
}

function makeCtx(store: UsageStore): UsageScanContext & { logs: string[] } {
  const logs: string[] = [];
  return {
    store,
    now: T0 + 10 * HOUR,
    progress() {},
    yieldNow: () => new Promise<void>((r) => setImmediate(r)),
    aborted: false,
    log: (m: string) => logs.push(m),
    logs,
  };
}

function totals(store: UsageStore) {
  return store.query({ sinceMs: 0, groupBy: ['session_id', 'sub', 'model'] });
}

function dumpStore(store: UsageStore): string {
  const db = new DatabaseSync(store.file, { readOnly: true });
  try {
    const out: unknown[] = [];
    for (const t of ['usage_hour', 'sessions', 'cursors', 'meta']) out.push(db.prepare(`SELECT * FROM ${t}`).all());
    return JSON.stringify(out);
  } finally {
    db.close();
  }
}

describe('antigravity protobuf decode', () => {
  it('maps ModelUsageStats fields to UsageTokens', () => {
    const d = decodeStepMetadata(stepMeta({ idx: 0, at: T0 + 250, usage: { model: 1525, input: 100, output: 30, cacheRead: 400, cacheWrite: 5, thinking: 10 } }));
    assert.equal(d.createdAtMs, T0 + 250);
    assert.equal(d.modelEnum, 1525);
    assert.deepEqual(d.tokens, { input: 100, cacheRead: 400, cacheWrite: 5, output: 30, reasoning: 10, requests: 1 });
    assert.equal(decodeStepMetadata(stepMeta({ idx: 1, at: T0 })).tokens, undefined);
  });

  it('reads only the model enum and name from gen_metadata', () => {
    assert.deepEqual(decodeGenModel(genData(1535, 'gemini-4-neon')), { modelEnum: 1535, model: 'gemini-4-neon' });
  });
});

describe('antigravity usage scanner', () => {
  let tmp: { dir: string; cleanup: () => void };
  let dataDir: string;
  let store: UsageStore;
  const ws = normalizePath('C:\\work\\proj');

  beforeEach(() => {
    tmp = makeTmp('agusage');
    dataDir = join(tmp.dir, 'antigravity-cli');
    store = UsageStore.open(join(tmp.dir, 'usage.db'));
    writeSummaries(dataDir, [
      { id: ROOT, title: 'Root task', ws: pathToFileURL('C:\\work\\proj').href },
      { id: CHILD, parent: ROOT, depth: 1, title: 'child' },
      { id: GRAND, parent: CHILD, depth: 2 },
      { id: LONE, title: 'Lone' },
    ]);
  });
  afterEach(() => {
    store.close();
    tmp.cleanup();
  });

  it('counts finished model steps, maps sub-conversations to the root, names models', async () => {
    writeConv(
      dataDir,
      ROOT,
      [
        { idx: 0, at: T0 },
        { idx: 1, at: T0 + 1000, usage: { model: 1525, input: 100, output: 20, cacheRead: 300, thinking: 5 } },
        { idx: 2, at: T0 + 2000 },
        { idx: 3, at: T0 + HOUR, usage: { model: 1525, input: 50, output: 10, cacheRead: 600, cacheWrite: 7 } },
      ],
      [[1525, 'gemini-4-hydrogen']],
    );
    writeConv(dataDir, GRAND, [{ idx: 0, at: T0 + 5000, usage: { model: 1320, input: 9, output: 1 } }], [[1320, 'gemini-3.8-flash']]);
    writeConv(dataDir, LONE, [{ idx: 0, at: T0, usage: { model: 999, input: 1, output: 1 } }]);
    const scanner = createAntigravityUsageScanner({ dataDirs: [dataDir, join(tmp.dir, 'missing')] });
    await scanner.scan(makeCtx(store));

    const rows = totals(store);
    const rootMain = rows.find((r) => r.sessionId === ROOT && !r.sub)!;
    assert.equal(rootMain.model, 'gemini-4-hydrogen');
    assert.deepEqual(rootMain.tokens, { input: 150, cacheRead: 900, cacheWrite: 7, output: 30, reasoning: 5, requests: 2 });
    assert.equal(rootMain.cwd, ws);
    const rootSub = rows.find((r) => r.sessionId === ROOT && r.sub)!;
    assert.equal(rootSub.model, 'gemini-3.8-flash');
    assert.equal(rootSub.tokens.input, 9);
    // 이름을 못 찾은 enum은 모델 없이 세요
    const lone = rows.find((r) => r.sessionId === LONE)!;
    assert.equal(lone.model, undefined);
    assert.equal(lone.tokens.requests, 1);
    assert.equal(rows.some((r) => r.sessionId === CHILD || r.sessionId === GRAND), false);
    // 두 시간 칸에 나뉘어요
    assert.equal(store.query({ sinceMs: 0, groupBy: ['hour'], agent: 'antigravity' }).length, 2);

    const meta = store.sessionsMeta('antigravity', [ROOT]).get(ROOT)!;
    assert.equal(meta.title, 'Root task');
    assert.equal(meta.cwd, ws);
    assert.equal(meta.firstAt, T0 + 1000);
    assert.equal(meta.lastAt, T0 + HOUR);
    // 프롬프트 자리(steps.step_payload·gen_metadata 1/2/16·preview)는 저장소에 없어요
    assert.equal(dumpStore(store).includes('SECRET'), false);
  });

  it('adds only new steps on rescan and skips unchanged files', async () => {
    writeConv(dataDir, LONE, [{ idx: 0, at: T0, usage: { input: 10, output: 1 } }]);
    const scanner = createAntigravityUsageScanner({ dataDirs: [dataDir] });
    const ctx = makeCtx(store);
    await scanner.scan(ctx);
    await scanner.scan(ctx);
    assert.equal(totals(store)[0]!.tokens.input, 10);
    const fp1 = await scanner.fingerprint();
    writeConv(dataDir, LONE, [{ idx: 1, at: T0 + 1000, usage: { input: 5, output: 1 } }], [], 2);
    assert.notEqual(await scanner.fingerprint(), fp1);
    await scanner.scan(ctx);
    await scanner.scan(ctx);
    const t = totals(store)[0]!.tokens;
    assert.equal(t.input, 15);
    assert.equal(t.requests, 2);
  });

  it('waits for in-progress steps and does not double count steps after them', async () => {
    writeConv(dataDir, LONE, [
      { idx: 0, at: T0, usage: { input: 1, output: 1 } },
      { idx: 1, at: T0 + 1000, status: 1, usage: { input: 999, output: 999 } },
      { idx: 2, at: T0 + 2000, usage: { input: 3, output: 1 } },
    ]);
    const scanner = createAntigravityUsageScanner({ dataDirs: [dataDir] });
    const ctx = makeCtx(store);
    await scanner.scan(ctx);
    assert.equal(totals(store)[0]!.tokens.input, 4);
    // 생성이 끝나 값이 바뀌었어요
    writeConv(dataDir, LONE, [{ idx: 1, at: T0 + 1000, status: 3, usage: { input: 20, output: 2 } }], [], 2);
    await scanner.scan(ctx);
    const t = totals(store)[0]!.tokens;
    assert.equal(t.input, 24);
    assert.equal(t.requests, 3);
  });

  it('after a revert counts only steps newer than what was already counted', async () => {
    writeConv(dataDir, LONE, [
      { idx: 0, at: T0, usage: { input: 1, output: 1 } },
      { idx: 1, at: T0 + 1000, usage: { input: 2, output: 1 } },
      { idx: 2, at: T0 + 2000, usage: { input: 4, output: 1 } },
    ]);
    const scanner = createAntigravityUsageScanner({ dataDirs: [dataDir] });
    const ctx = makeCtx(store);
    await scanner.scan(ctx);
    // idx 2를 지우고(되감기) 새 step 둘을 같은 자리부터
    const db = new DatabaseSync(convPath(dataDir, LONE));
    db.exec('DELETE FROM steps WHERE idx >= 1');
    db.close();
    writeConv(
      dataDir,
      LONE,
      [
        { idx: 1, at: T0 + 5000, usage: { input: 8, output: 1 } },
        { idx: 2, at: T0 + 6000, usage: { input: 16, output: 1 } },
      ],
      [],
      2,
    );
    await scanner.scan(ctx);
    assert.equal(totals(store)[0]!.tokens.input, 1 + 2 + 4 + 8 + 16);
  });

  it('does nothing for data folders without conversation databases', async () => {
    const scanner = createAntigravityUsageScanner({ dataDirs: [join(tmp.dir, 'nothing')] });
    await scanner.scan(makeCtx(store));
    assert.equal(totals(store).length, 0);
    assert.equal(typeof (await scanner.fingerprint()), 'string');
  });

  it('reads conversation DBs in the worker, in batches with yields between them, with the same result as on this thread', async () => {
    const savedTuning = { ...ANTIGRAVITY_USAGE_TUNING };
    const savedWorker = { ...SQLITE_WORKER_TUNING };
    const steps: Step[] = Array.from({ length: 9 }, (_, i) => ({
      idx: i,
      at: T0 + i * 20 * 60_000,
      usage: i % 3 === 2 ? undefined : { model: i < 5 ? 1525 : 1320, input: 10 + i, output: 2, cacheRead: 100 },
    }));
    writeConv(dataDir, ROOT, steps, [
      [1525, 'gemini-4-hydrogen'],
      [1320, 'gemini-3.8-flash'],
      [77, 'gemini-other'],
    ]);
    writeConv(dataDir, CHILD, [{ idx: 0, at: T0 + 5000, usage: { model: 1320, input: 9, output: 1 } }]);
    const run = async (inProcess: boolean) => {
      SQLITE_WORKER_TUNING.inProcess = inProcess;
      const st = UsageStore.open(join(tmp.dir, `cmp-${inProcess}.db`), { backgroundCheckpoint: false });
      try {
        const ctx = makeCtx(st);
        let yields = 0;
        ctx.yieldNow = async () => {
          yields++;
        };
        await createAntigravityUsageScanner({ dataDirs: [dataDir] }).scan(ctx);
        return { rows: totals(st), meta: st.sessionsMeta('antigravity', [ROOT]).get(ROOT), yields, logs: ctx.logs };
      } finally {
        st.close();
      }
    };
    try {
      ANTIGRAVITY_USAGE_TUNING.batchRows = 2;
      const here = await run(true);
      const starts = sqliteWorkerState().starts;
      const off = await run(false);
      assert.ok(sqliteWorkerState().starts > starts || sqliteWorkerState().alive, 'the worker did the reading');
      assert.deepEqual(off.rows, here.rows);
      assert.deepEqual(off.meta, here.meta);
      assert.deepEqual(off.logs, []);
      assert.equal(off.rows.find((r) => r.sessionId === ROOT && !r.sub && r.model === 'gemini-4-hydrogen')!.tokens.requests, 4);
      assert.equal(off.rows.find((r) => r.sessionId === ROOT && !r.sub && r.model === 'gemini-3.8-flash')!.tokens.requests, 2);
      assert.equal(off.rows.find((r) => r.sessionId === ROOT && r.sub)!.tokens.input, 9);
      // 9 step ÷ 2 = 5묶음(대화 하나) + 색인·gen_metadata 묶음 — 묶음마다 양보해요
      assert.ok(off.yields >= 7, `yielded ${off.yields} times`);
    } finally {
      Object.assign(ANTIGRAVITY_USAGE_TUNING, savedTuning);
      Object.assign(SQLITE_WORKER_TUNING, savedWorker);
      await shutdownSqliteWorker();
    }
  });
});

const AGY_OUT = {
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'g5', name: '5h', window: '5h', remaining_fraction: 0.75, reset_time: '2026-12-05T18:00:00Z' },
            { id: 'gw', name: 'weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [{ id: 'cw', name: 'weekly', window: 'weekly', remaining_fraction: 0.125, reset_time: '2026-12-09T00:00:00Z' }],
        },
      ],
    },
  },
};

describe('antigravity quota reader', () => {
  let tmp: { dir: string; cleanup: () => void };
  beforeEach(() => {
    tmp = makeTmp('agquota');
  });
  afterEach(() => tmp.cleanup());

  it('parses agy usage --json output into windows per group', () => {
    const q = parseAgyUsage(AGY_OUT, '2026-12-05T12:00:00.000Z');
    assert.equal(q.agent, 'antigravity');
    assert.equal(q.source, 'agyUsage');
    assert.equal(q.plan, undefined);
    assert.equal(q.resetCredits, undefined);
    assert.deepEqual(q.windows, [
      { kind: 'fiveHour', windowMinutes: 300, usedPercent: 25, scope: 'Gemini Models', resetsAt: '2026-12-05T18:00:00.000Z' },
      { kind: 'weekly', windowMinutes: 10080, usedPercent: 0, scope: 'Gemini Models' },
      { kind: 'weekly', windowMinutes: 10080, usedPercent: 87.5, scope: 'Claude and GPT models', resetsAt: '2026-12-09T00:00:00.000Z' },
    ]);
    assert.throws(() => parseAgyUsage({ status: 'ERROR_NOT_LOGGED_IN' }, 'x'), /status ERROR_NOT_LOGGED_IN/);
    assert.throws(() => parseAgyUsage({ status: 'SUCCESS', command: {} }, 'x'), /no groups/);
  });

  it('runs agy with exactly usage --json and never a prompt', async () => {
    const argsFile = join(tmp.dir, 'args.json');
    const fake = join(tmp.dir, 'fake-agy.mjs');
    writeFileSync(
      fake,
      `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));
process.stdout.write('log line before\\n' + JSON.stringify(${JSON.stringify(AGY_OUT)}) + '\\n');
`,
    );
    const cwd = join(tmp.dir, 'agy-cwd');
    const reader = createAntigravityQuotaReader({ agyBin: fake, agyCwd: cwd, now: () => Date.UTC(2026, 11, 5, 12) });
    assert.equal(await reader.passive(), undefined);
    const q = await reader.refresh!();
    const seen = JSON.parse(readFileSync(argsFile, 'utf8')) as { args: string[]; cwd: string };
    assert.deepEqual(seen.args, ['usage', '--json']);
    assert.deepEqual([...AGY_USAGE_ARGS], ['usage', '--json']);
    assert.equal(Object.isFrozen(AGY_USAGE_ARGS), true);
    assert.equal(seen.args.includes('-p'), false);
    assert.equal(normalizePath(seen.cwd), normalizePath(cwd));
    assert.equal(q.observedAt, '2026-12-05T12:00:00.000Z');
    assert.equal(q.windows.length, 3);
  });

  it('fails with a one-line error on a non-zero exit or a timeout', async () => {
    const bad = join(tmp.dir, 'bad-agy.mjs');
    writeFileSync(bad, `process.stdout.write('account@example.com'); process.exit(3);\n`);
    const r1 = createAntigravityQuotaReader({ agyBin: bad, agyCwd: join(tmp.dir, 'c1') });
    await assert.rejects(r1.refresh!(), (e: Error) => /exited with code 3/.test(e.message) && !e.message.includes('example.com'));
    const slow = join(tmp.dir, 'slow-agy.mjs');
    writeFileSync(slow, `setTimeout(() => {}, 10000);\n`);
    const r2 = createAntigravityQuotaReader({ agyBin: slow, agyCwd: join(tmp.dir, 'c2'), refreshTimeoutMs: 300 });
    await assert.rejects(r2.refresh!(), /timed out/);
  });
});

describe('readConversationSteps', () => {
  it('does not count a step appended between MAX(idx) and the read twice', async () => {
    const tmp = makeTmp('agsteps');
    try {
      const u = { model: 1, input: 10, output: 5 };
      writeConv(tmp.dir, LONE, [0, 1, 2].map((idx) => ({ idx, at: T0 + idx * 1000, usage: u })));
      const raw = await openReadDb(convPath(tmp.dir, LONE), { readOnly: true });
      let appended = false;
      // Antigravity가 MAX(idx)와 steps 읽기 사이에 step 3을 덧붙인 상황
      const db = {
        ...raw,
        get: async (sql: string, ...p: never[]) => {
          const r = await raw.get(sql, ...p);
          if (!appended && sql.includes('MAX(idx)')) {
            appended = true;
            writeConv(tmp.dir, LONE, [{ idx: 3, at: T0 + 3000, usage: u }]);
          }
          return r;
        },
        all: raw.all.bind(raw),
        batches: raw.batches.bind(raw),
        close: raw.close.bind(raw),
      };
      const first = await readConversationSteps(db, undefined);
      assert.deepEqual(first.steps.map((s) => s.idx), [0, 1, 2]);
      assert.equal(first.state.next, 3);
      const second = await readConversationSteps(raw, first.state);
      assert.deepEqual(second.steps.map((s) => s.idx), [3]);
      await raw.close();
    } finally {
      await shutdownSqliteWorker();
      tmp.cleanup();
    }
  });
});

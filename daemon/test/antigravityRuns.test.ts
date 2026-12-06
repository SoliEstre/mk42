// Antigravity «실행»(run_command) 수집 — 합성 conversations/<id>.db(steps 표 + 손으로 만든 protobuf)로 라벨·상태·백그라운드·종료 코드·
// 증분 읽기·되감기·세션 지정/통합 창 규칙·fingerprint를 봐요. 명령 전문·비밀은 결과에 나오지 않아야 해요.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import type { SessionTasks } from '@mark42/protocol';
import {
  agyRunBackground,
  agyRunStatus,
  createAntigravityRunReader,
  decodeRunStep,
  exitCodeOf,
  newConvRunsState,
  readConversationRuns,
  type AgyRunStep,
} from '../src/tasks/antigravityRuns.ts';
import { createAntigravityTaskCollector } from '../src/tasks/antigravityTasks.ts';
import { BG_STALE_MS } from '../src/tasks/claudeRuns.ts';
import { MASK } from '../src/tasks/common.ts';
import { encodeMessage, encodeVarint } from '../src/usage/protowire.ts';
import { openReadDb, shutdownSqliteWorker } from '../src/usage/sqliteWorker.ts';
import { tempDir } from './helpers.ts';

after(async () => {
  await shutdownSqliteWorker();
});

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const NOW = Math.floor(Date.now() / 1000) * 1000;
const ROOT = 'b7000000-0000-4000-8000-000000000001';
const SUB = 'b7000000-0000-4000-8000-000000000002';
const OTHER = 'b7000000-0000-4000-8000-000000000003';
// 가짜 토큰 — 공개판 비밀 검사에 걸리지 않게 조각을 이어 만들어요
const SECRET = ['sk', 'abcdefghijklmnopqrstuvwxyz012345'].join('-');

function ts(ms: number): Uint8Array {
  return encodeMessage([
    [1, Math.floor(ms / 1000)],
    [2, (ms % 1000) * 1e6],
  ]);
}

interface StepSpec {
  idx: number;
  tool?: string;
  callId?: string;
  args?: Record<string, unknown>;
  rawArgs?: string;
  status?: number;
  created: number;
  started?: number;
  ended?: number;
  exit?: number;
  payloadPad?: number;
  stepType?: number;
}

function metadata(s: StepSpec): Uint8Array {
  const call = encodeMessage([
    [1, s.callId ?? `call_${s.idx}`],
    [2, s.tool ?? 'run_command'],
    [3, s.rawArgs ?? JSON.stringify(s.args ?? {})],
  ]);
  return encodeMessage([
    [1, ts(s.created)],
    [4, call],
    [6, ts(s.started ?? s.created)],
    [7, ts(s.started ?? s.created)],
    [8, s.ended !== undefined ? ts(s.ended) : undefined],
  ]);
}

/** step_payload: 출력 같은 글(1) + RunCommand 종료 코드 자리 140.2.3.10.3.3 */
function payload(exit: number | undefined, pad = 0): Uint8Array {
  // 큰 출력: 필드 1(길이 구분)을 손으로 — encodeMessage는 작은 값용이에요
  const body = new Uint8Array(pad || 8).fill(0x78);
  const head = Uint8Array.from([0x0a, ...encodeVarint(body.length)]);
  const out = new Uint8Array(head.length + body.length);
  out.set(head);
  out.set(body, head.length);
  if (exit === undefined) return out;
  const e = encodeMessage([[3, exit]]);
  const d = encodeMessage([[3, e]]);
  const c = encodeMessage([[10, d]]);
  const b = encodeMessage([
    [3, c],
    [6, encodeMessage([[1, 'type.googleapis.com/exa.cortex.core.tools.RunCommand']])],
  ]);
  const tail = encodeMessage([[140, encodeMessage([[2, b]])]]);
  const all = new Uint8Array(out.length + tail.length);
  all.set(out);
  all.set(tail, out.length);
  return all;
}

/** 실측 steps 표 모양의 합성 대화 DB */
function writeConv(dataDir: string, id: string, steps: StepSpec[]): string {
  const dir = join(dataDir, 'conversations');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.db`);
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec(`CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, has_subtrajectory INTEGER,
    metadata BLOB, error_details BLOB, permissions BLOB, task_details BLOB, render_info BLOB, step_payload BLOB, step_format INTEGER)`);
  try {
    const ins = db.prepare('INSERT OR REPLACE INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)');
    for (const s of steps) ins.run(s.idx, s.stepType ?? 132, s.status ?? 3, metadata(s), payload(s.exit, s.payloadPad));
  } finally {
    db.close();
  }
  return file;
}

function stamp(ms: number): string {
  return `${new Date(ms).toISOString().replace('T', ' ').replace('Z', '')}0000+00:00`;
}

interface Conv {
  id: string;
  title?: string;
  parent?: string;
  agentName?: string;
  running?: boolean;
  modified: number;
}

function writeSummaries(dataDir: string, rows: Conv[]): void {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'conversation_summaries.db'));
  db.exec('PRAGMA journal_mode=WAL');
  db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
    last_modified_time TEXT, workspace_uris TEXT, status TEXT, agent_name TEXT, parent_conversation_id TEXT, nesting_depth INTEGER,
    not_fully_idle INTEGER, killed INTEGER, last_user_input_time TEXT, app_data_dir TEXT)`);
  const ins = db.prepare(`INSERT OR REPLACE INTO conversation_summaries (conversation_id, title, preview, last_modified_time, workspace_uris,
    status, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, app_data_dir)
    VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, 0, 0, '0001-01-01 00:00:00+00:00', 'antigravity')`);
  for (const r of rows) {
    ins.run(
      r.id,
      r.title ?? '',
      stamp(r.modified),
      JSON.stringify(['file:///c%3A/Work/Proj']),
      r.running ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
      r.agentName ?? '',
      r.parent ?? '',
      r.parent ? 1 : 0,
    );
  }
  db.close();
}

function run(spec: Partial<AgyRunStep> & { state: AgyRunStep['state'] }): AgyRunStep {
  return { idx: 1, id: 'c', label: 'l', startedMs: NOW - MIN, waitMs: 5000, daemon: false, ...spec };
}

describe('antigravity runs — decoding', () => {
  it('label from toolSummary, masked first command line, status mapping, call id, times', () => {
    const r = decodeRunStep(
      7,
      3,
      metadata({
        idx: 7,
        callId: 'call_3793855',
        created: NOW - 10 * SEC,
        started: NOW - 9 * SEC,
        ended: NOW - 6 * SEC,
        args: { CommandLine: `curl -H "Authorization: Bearer ${SECRET}" https://example.test\nsecond line with body`, toolSummary: 'Fetch status', WaitMsBeforeAsync: 5000, Cwd: 'C:\\Work' },
      }),
    )!;
    assert.equal(r.id, 'call_3793855');
    assert.equal(r.label, 'Fetch status');
    assert.ok(r.command?.startsWith('curl -H'));
    assert.ok(r.command!.includes(MASK));
    const json = JSON.stringify(r);
    assert.ok(!json.includes(SECRET), 'secret masked');
    assert.ok(!json.includes('second line'), 'only the first line');
    assert.equal(r.state, 'done');
    assert.equal(r.startedMs, NOW - 9 * SEC);
    assert.equal(r.endedMs, NOW - 6 * SEC);
    assert.equal(r.waitMs, 5000);

    // toolSummary 없음 → 첫 줄이 제목, command는 같으니 싣지 않아요
    const plain = decodeRunStep(8, 7, metadata({ idx: 8, created: NOW, args: { CommandLine: 'npm test' } }))!;
    assert.equal(plain.label, 'npm test');
    assert.equal(plain.command, undefined);
    assert.equal(plain.state, 'failed');
    assert.equal(decodeRunStep(9, 6, metadata({ idx: 9, created: NOW, args: {} }))!.state, 'failed');
    assert.equal(decodeRunStep(9, 2, metadata({ idx: 9, created: NOW, args: {} }))!.state, 'open');
    assert.equal(decodeRunStep(9, 4, metadata({ idx: 9, created: NOW, rawArgs: '{not json' }))!.label, 'run_command');
    // 다른 도구·깨진 BLOB
    assert.equal(decodeRunStep(10, 3, metadata({ idx: 10, tool: 'write_file', created: NOW, args: { CommandLine: 'x' } })), undefined);
    assert.equal(decodeRunStep(11, 3, Uint8Array.from([0x0a, 0x20, 0x01])), undefined);
    // 에이전트 CLI
    const cli = decodeRunStep(12, 2, metadata({ idx: 12, created: NOW, args: { CommandLine: 'codex exec -m gpt-5 "do the thing"', toolSummary: 'Ask codex' } }))!;
    assert.deepEqual(cli.calls?.map((c) => c.cli), ['codex']);
  });

  it('exit code from the RunCommand payload path only', () => {
    assert.equal(exitCodeOf(payload(1)), 1);
    assert.equal(exitCodeOf(payload(0)), 0);
    assert.equal(exitCodeOf(payload(undefined)), undefined);
    assert.equal(exitCodeOf(Uint8Array.from([0xff])), undefined);
    assert.equal(exitCodeOf(undefined), undefined);
  });

  it('status: foreground follows the conversation, background runs until it ends or 12 hours', () => {
    const t = NOW;
    const fg = run({ state: 'open', startedMs: t - 2 * SEC });
    assert.equal(agyRunBackground(fg, t), false);
    assert.equal(agyRunStatus(fg, t, true), 'running');
    assert.equal(agyRunStatus(fg, t, false), 'stale');
    const async = run({ state: 'open', startedMs: t - 6 * SEC });
    assert.equal(agyRunBackground(async, t), true, 'outlived WaitMsBeforeAsync');
    assert.equal(agyRunStatus(async, t, false), 'running');
    assert.equal(agyRunStatus(run({ state: 'open', daemon: true, startedMs: t - BG_STALE_MS - SEC }), t, true), 'stale');
    assert.equal(agyRunStatus(run({ state: 'open', daemon: true, startedMs: t - SEC }), t, false), 'running');
    assert.equal(agyRunBackground(run({ state: 'done', startedMs: t - 10 * SEC, endedMs: t - 3 * SEC }), t), true, '7 s > 5 s + 1 s');
    assert.equal(agyRunBackground(run({ state: 'done', startedMs: t - 10 * SEC, endedMs: t - 5 * SEC }), t), false);
    assert.equal(agyRunStatus(run({ state: 'done', exitFailed: true }), t, true), 'failed');
  });

  it('incremental read re-reads open rows, adds new ones and resets on revert', async () => {
    const tmp = tempDir('m42d-agy-runs-inc-');
    try {
      const file = writeConv(tmp.dir, ROOT, [
        { idx: 0, created: NOW - 5 * MIN, args: { CommandLine: 'a', toolSummary: 'A' } },
        { idx: 1, tool: 'view_file', created: NOW - 4 * MIN, args: {} },
        { idx: 2, status: 2, created: NOW - 3 * MIN, args: { CommandLine: 'b', toolSummary: 'B', IsDaemon: true } },
        { idx: 3, stepType: 15, created: NOW - 2 * MIN, rawArgs: 'run_command' },
      ]);
      const st = newConvRunsState();
      const read = async () => {
        const db = await openReadDb(file, { readOnly: true });
        try {
          await readConversationRuns(db, st);
        } finally {
          await db.close();
        }
      };
      await read();
      assert.deepEqual([...st.runs.keys()].sort(), [0, 2]);
      assert.equal(st.next, 4);
      assert.equal(st.runs.get(2)!.state, 'open');
      // 백그라운드 명령이 끝나 같은 행이 바뀌고, 새 명령이 붙어요
      writeConv(tmp.dir, ROOT, [
        { idx: 2, status: 6, created: NOW - 3 * MIN, ended: NOW - MIN, args: { CommandLine: 'b', toolSummary: 'B', IsDaemon: true } },
        { idx: 4, created: NOW - 30 * SEC, args: { CommandLine: 'c', toolSummary: 'C' } },
      ]);
      await read();
      assert.equal(st.runs.get(2)!.state, 'failed');
      assert.equal(st.runs.get(2)!.endedMs, NOW - MIN);
      assert.equal(st.runs.get(4)!.label, 'C');
      // 되감기: 마지막 step이 지워지고 다른 step이 같은 idx로
      const db = new DatabaseSync(file);
      db.exec('DELETE FROM steps WHERE idx >= 2');
      db.close();
      writeConv(tmp.dir, ROOT, [{ idx: 2, created: NOW - 10 * SEC, args: { CommandLine: 'd', toolSummary: 'D' } }]);
      await read();
      assert.deepEqual([...st.runs.values()].map((r) => r.label).sort(), ['A', 'D']);
    } finally {
      tmp.cleanup();
    }
  });
});

describe('antigravity runs — collector', () => {
  function build(dir: string): string {
    const dataDir = join(dir, 'antigravity');
    writeSummaries(dataDir, [
      { id: ROOT, title: 'Main', running: true, modified: NOW - MIN },
      { id: SUB, title: 'helper', agentName: 'research', parent: ROOT, modified: NOW - 2 * MIN },
      { id: OTHER, title: 'Old', modified: NOW - 20 * HOUR },
    ]);
    writeConv(dataDir, ROOT, [
      { idx: 1, created: NOW - 3 * HOUR, ended: NOW - 3 * HOUR + 2 * SEC, args: { CommandLine: 'npm run build', toolSummary: 'Build' } },
      { idx: 2, created: NOW - 50 * MIN, ended: NOW - 49 * MIN, exit: 2, args: { CommandLine: 'npm test', toolSummary: 'Run tests' } },
      { idx: 3, created: NOW - 40 * MIN, ended: NOW - 40 * MIN + SEC, exit: 0, args: { CommandLine: `set API_KEY=${SECRET} && node x.js`, toolSummary: 'Run script' } },
      { idx: 4, status: 7, created: NOW - 30 * MIN, args: { CommandLine: 'rm -rf build', toolSummary: 'Clean' } },
      { idx: 5, status: 2, created: NOW - 20 * MIN, args: { CommandLine: 'npm run dev', toolSummary: 'Dev server', IsDaemon: true } },
      { idx: 6, status: 2, created: NOW - 2 * SEC, args: { CommandLine: 'git status', WaitMsBeforeAsync: 10000 } },
      { idx: 7, created: NOW - 10 * MIN, ended: NOW - 8 * MIN, args: { CommandLine: 'codex exec -m gpt-5 "review"', toolSummary: 'Ask codex' } },
      { idx: 8, created: NOW - 13 * HOUR, ended: NOW - 13 * HOUR + SEC, args: { CommandLine: 'echo old', toolSummary: 'Old one' } },
      { idx: 9, created: NOW - 5 * MIN, payloadPad: 300 * 1024, exit: 1, ended: NOW - 5 * MIN + SEC, args: { CommandLine: 'cat big.log', toolSummary: 'Big output' } },
    ]);
    writeConv(dataDir, SUB, [
      { idx: 1, created: NOW - 3 * MIN, args: { CommandLine: 'ls', toolSummary: 'List' } },
      { idx: 2, status: 2, created: NOW - 60 * SEC, args: { CommandLine: 'claude -p "summarize" --model opus', toolSummary: 'Ask claude' } },
    ]);
    writeConv(dataDir, OTHER, [{ idx: 1, created: NOW - 20 * HOUR, args: { CommandLine: 'agy -p hi', toolSummary: 'Old agy' } }]);
    return dataDir;
  }

  const one = (list: SessionTasks[], id: string) => list.find((s) => s.sessionId === id);

  it('session-scoped list carries every root command (running first), hides secrets, counts agents only', async () => {
    const tmp = tempDir('m42d-agy-runs-col-');
    try {
      const c = createAntigravityTaskCollector({ dataDir: build(tmp.dir), now: () => NOW });
      const list = await c.collect({ sessionId: ROOT });
      assert.equal(list.length, 1);
      const s = list[0]!;
      assert.equal(s.running, 0, 'the subagent is done; commands are not counted');
      const runs = s.runs!;
      const by = new Map(runs.map((r) => [r.label, r] as const));
      assert.deepEqual(
        runs.slice(0, 2).map((r) => [r.label, r.status]),
        [
          ['git status', 'running'],
          ['Dev server', 'running'],
        ],
      );
      assert.equal(by.get('git status')!.background, false);
      assert.equal(by.get('Dev server')!.background, true);
      assert.equal(by.get('Dev server')!.taskId, 'task-5');
      assert.equal(by.get('Run tests')!.status, 'failed', 'exit code 2');
      assert.equal(by.get('Run script')!.status, 'done');
      assert.equal(by.get('Clean')!.status, 'failed', 'status 7');
      assert.equal(by.get('Big output')!.status, 'done', 'payload too big to read → unknown exit code');
      assert.equal(by.get('Build')!.status, 'done');
      assert.equal(by.get('Build')!.command, 'npm run build');
      assert.equal(by.get('Build')!.tool, 'run_command');
      assert.equal(by.get('Ask codex')!.calls?.[0]?.cli, 'codex', 'without cliRuns the block stays a plain run');
      assert.ok(!by.has('Old one'), 'ended before the window');
      assert.ok(!JSON.stringify(list).includes(SECRET));
      assert.ok(!runs.some((r) => r.label === 'List' || r.label === 'Ask claude'), 'subagent commands are not runs');
      assert.equal(s.cliRunning, undefined);
    } finally {
      tmp.cleanup();
    }
  });

  it('a root with only commands still makes a session; the plain hub list carries no runs', async () => {
    const tmp = tempDir('m42d-agy-runs-only-');
    try {
      const dataDir = join(tmp.dir, 'antigravity');
      writeSummaries(dataDir, [{ id: ROOT, title: 'Solo', modified: NOW - MIN }]);
      writeConv(dataDir, ROOT, [{ idx: 0, created: NOW - MIN, ended: NOW - MIN + SEC, args: { CommandLine: 'npm ci', toolSummary: 'Install' } }]);
      const c = createAntigravityTaskCollector({ dataDir, now: () => NOW });
      const scoped = await c.collect({ sessionId: ROOT });
      assert.deepEqual(scoped.map((s) => [s.sessionId, s.title, s.runs?.map((r) => r.label)]), [[ROOT, 'Solo', ['Install']]]);
      assert.deepEqual(scoped[0]!.subagents, []);
      assert.equal(scoped[0]!.updatedAt, new Date(NOW - MIN + SEC).toISOString());
      assert.deepEqual(await c.collect({}), []);
      assert.deepEqual(await c.collect({ cliRuns: true }), [], 'no agent CLI block');
    } finally {
      tmp.cleanup();
    }
  });

  it('hub list with cliRuns carries agent CLI blocks only — subagent blocks with origin, stale when the subagent ended', async () => {
    const tmp = tempDir('m42d-agy-runs-cli-');
    try {
      const c = createAntigravityTaskCollector({ dataDir: build(tmp.dir), now: () => NOW });
      const list = await c.collect({ cliRuns: true });
      assert.deepEqual(list.map((s) => s.sessionId), [ROOT], 'OTHER is outside the window');
      const s = one(list, ROOT)!;
      assert.deepEqual(s.runs!.map((r) => [r.label, r.status, r.origin?.agentId]), [
        ['Ask claude', 'stale', SUB],
        ['Ask codex', 'done', undefined],
      ]);
      assert.equal(s.runs![0]!.origin?.label, 'research · helper');
      assert.equal(s.cliRunning, 0);
      // 세션 지정 + cliRuns: 보통 명령 + 블록(서브에이전트 것 포함)
      const scoped = one(await c.collect({ sessionId: ROOT, cliRuns: true }), ROOT)!;
      assert.ok(scoped.runs!.some((r) => r.label === 'Ask claude' && r.origin?.agentId === SUB));
      assert.ok(scoped.runs!.some((r) => r.label === 'Dev server'));
      assert.ok(!scoped.runs!.some((r) => r.label === 'List'), 'plain subagent commands never show');
      assert.equal(scoped.runs!.filter((r) => r.label === 'Ask codex').length, 1, 'the root block once');
      // 서브에이전트가 실행 중이면 블록도 실행 중
      writeSummaries(join(tmp.dir, 'antigravity'), [{ id: SUB, title: 'helper', agentName: 'research', parent: ROOT, running: true, modified: NOW - 30 * SEC }]);
      const live = one(await c.collect({ cliRuns: true }), ROOT)!;
      assert.equal(live.running, 1);
      assert.equal(live.cliRunning, 1);
      assert.equal(live.runs![0]!.status, 'running');
    } finally {
      tmp.cleanup();
    }
  });

  it('a subagent conversation opened in an agent window is not read as a root — hub and that window take turns without flipping the fingerprint', async () => {
    const tmp = tempDir('m42d-agy-runs-subwin-');
    try {
      const c = createAntigravityTaskCollector({ dataDir: build(tmp.dir), now: () => NOW });
      const hub = one(await c.collect({ cliRuns: true }), ROOT)!;
      assert.ok(hub.runs!.some((r) => r.label === 'Ask claude' && r.origin?.agentId === SUB));
      const f0 = await c.fingerprint();
      for (let i = 0; i < 3; i++) {
        const sub = await c.collect({ sessionId: SUB, cliRuns: true });
        assert.ok(!sub.some((s) => s.sessionId === SUB), 'no root session made of the subagent');
        assert.ok(!sub.flatMap((s) => s.runs ?? []).some((r) => r.label === 'List'), 'plain subagent commands never show');
        assert.equal(await c.fingerprint(), f0, `after the subagent window's read #${i}`);
        await c.collect({ cliRuns: true });
        assert.equal(await c.fingerprint(), f0, `after the hub read #${i}`);
      }
    } finally {
      tmp.cleanup();
    }
  });

  it('reader: re-making an entry for another shape keeps the agent-window mark (fingerprint keeps watching it)', async () => {
    const tmp = tempDir('m42d-agy-runs-keep-');
    try {
      const dataDir = join(tmp.dir, 'antigravity');
      const path = writeConv(dataDir, ROOT, [{ idx: 0, created: NOW - MIN, ended: NOW - MIN + SEC, args: { CommandLine: 'ls', toolSummary: 'List' } }]);
      const reader = createAntigravityRunReader();
      const req = { id: ROOT, path, t: NOW, cutoffMs: NOW - HOUR, active: false };
      assert.equal((await reader.runs({ ...req, kind: 'plain', scoped: true })).length, 1);
      assert.deepEqual(reader.watched().map((e) => e.id), [ROOT]);
      await reader.runs({ ...req, kind: 'cli', onlyCli: true });
      assert.deepEqual(reader.watched().map((e) => e.id), [ROOT], 'still watched after an onlyCli read');
    } finally {
      tmp.cleanup();
    }
  });

  it('fingerprint notices a new command, an ending command and running → stale by time', async () => {
    const tmp = tempDir('m42d-agy-runs-fp-');
    try {
      const dataDir = join(tmp.dir, 'antigravity');
      writeSummaries(dataDir, [{ id: ROOT, title: 'Main', modified: NOW - MIN }]);
      writeConv(dataDir, ROOT, [{ idx: 0, status: 2, created: NOW - SEC, args: { CommandLine: 'make', toolSummary: 'Make', WaitMsBeforeAsync: 5000 } }]);
      let now = NOW;
      const c = createAntigravityTaskCollector({ dataDir, now: () => now });
      const first = one(await c.collect({ sessionId: ROOT }), ROOT)!;
      // 대화가 실행 중 표시가 없어 포그라운드 명령은 stale
      assert.equal(first.runs![0]!.status, 'stale');
      const f0 = await c.fingerprint();
      assert.equal(await c.fingerprint(), f0);
      // WaitMsBeforeAsync를 넘기면 백그라운드 → 실행 중(파일은 그대로여도 서명이 바뀌어요)
      now = NOW + 10 * SEC;
      const f1 = await c.fingerprint();
      assert.notEqual(f1, f0);
      assert.equal(one(await c.collect({ sessionId: ROOT }), ROOT)!.runs![0]!.status, 'running');
      // 새 명령
      writeConv(dataDir, ROOT, [{ idx: 1, created: now - SEC, ended: now, args: { CommandLine: 'ls', toolSummary: 'List' } }]);
      const f2 = await c.fingerprint();
      assert.notEqual(f2, f1);
      // 끝남(같은 행 UPDATE)
      writeConv(dataDir, ROOT, [{ idx: 0, status: 3, created: NOW - SEC, ended: now, args: { CommandLine: 'make', toolSummary: 'Make', WaitMsBeforeAsync: 5000 } }]);
      assert.notEqual(await c.fingerprint(), f2);
      const s = one(await c.collect({ sessionId: ROOT }), ROOT)!;
      assert.deepEqual(s.runs!.map((r) => [r.label, r.status]).sort(), [
        ['List', 'done'],
        ['Make', 'done'],
      ]);
      // 오래 안 쓰인 캐시는 버려져 서명도 원래대로 줄어요
      now = NOW + 2 * HOUR;
      await c.collect({});
      const f3 = await c.fingerprint();
      assert.equal(await c.fingerprint(), f3);
    } finally {
      tmp.cleanup();
    }
  });
});

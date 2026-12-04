// Antigravity 작업 수집기 — 임시 데이터 폴더의 실제 SQLite conversation_summaries.db로 서브에이전트 묶기를 봐요.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { normalizePath } from '@mark42/protocol/paths';
import { antigravityRoot, createAntigravityTaskCollector } from '../src/tasks/antigravityTasks.ts';
import { createTaskMonitor } from '../src/tasks/taskMonitor.ts';
import { tempDir } from './helpers.ts';

const P = 'a9000000-0000-4000-8000-000000000001';
const P2 = 'a9000000-0000-4000-8000-000000000002';
const S_RUN = 'a9000000-0000-4000-8000-000000000011';
const S_DONE = 'a9000000-0000-4000-8000-000000000012';
const S_KILL = 'a9000000-0000-4000-8000-000000000013';
const G1 = 'a9000000-0000-4000-8000-000000000014';
const S_OLD = 'a9000000-0000-4000-8000-000000000015';
const S_STALE = 'a9000000-0000-4000-8000-000000000016';
const ORPHAN = 'a9000000-0000-4000-8000-000000000017';
const GONE = 'a9000000-0000-4000-8000-000000000018';
const D1 = 'a9000000-0000-4000-8000-000000000021';
const D2 = 'a9000000-0000-4000-8000-000000000022';
const D3 = 'a9000000-0000-4000-8000-000000000023';
const D4 = 'a9000000-0000-4000-8000-000000000024';
const CLI_SUB = 'a9000000-0000-4000-8000-000000000031';
const ZERO = '0001-01-01 00:00:00+00:00';
const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.now();
const PROJ = normalizePath('C:\\Work\\Proj');

function stamp(ms: number): string {
  return `${new Date(ms).toISOString().replace('T', ' ').replace('Z', '')}0000+00:00`;
}

interface Conv {
  id: string;
  title?: string;
  preview?: string;
  ws?: string[];
  modified?: string;
  status?: string;
  agentName?: string;
  parent?: string;
  depth?: number;
  killed?: number;
  appDataDir?: string;
}

/** 실측한 conversation_summaries 열 구성을 본뜬 합성 DB */
function makeDb(dir: string, rows: Conv[]): void {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'conversation_summaries.db'));
  db.exec('PRAGMA journal_mode=WAL');
  db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT,
    workspace_uris TEXT, status TEXT, source TEXT, project_id TEXT, agent_name TEXT, parent_conversation_id TEXT,
    nesting_depth INTEGER, battle_id TEXT, winning_conversation_id TEXT, not_fully_idle INTEGER, killed INTEGER,
    last_user_input_time TEXT, last_user_input_step_index INTEGER, app_data_dir TEXT, raw_summary BLOB, group_id TEXT
  )`);
  const ins = db.prepare(`INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time, workspace_uris,
    status, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, app_data_dir)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`);
  for (const r of rows) {
    ins.run(
      r.id,
      r.title ?? '',
      r.preview ?? '',
      r.modified ?? ZERO,
      JSON.stringify(r.ws ?? ['file:///c%3A/Work/Proj']),
      r.status ?? 'CASCADE_RUN_STATUS_IDLE',
      r.agentName ?? '',
      r.parent ?? '',
      r.depth ?? (r.parent ? 1 : 0),
      r.killed ?? 0,
      ZERO,
      r.appDataDir ?? 'antigravity',
    );
  }
  db.close();
  // 확장 hub가 쓴 대화처럼 루트(최상위·부모로 가리킨 대화)마다 conversations/<id>.db를 둬요 — 수집기는 그것만 봐요
  const roots = new Set(rows.flatMap((r) => (r.parent ? [r.parent] : [r.id])));
  for (const id of roots) {
    const file = join(dir, 'conversations', `${id}.db`);
    mkdirSync(join(dir, 'conversations'), { recursive: true });
    if (!existsSync(file)) writeFileSync(file, '');
  }
}

function touch(file: string, ms: number): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, '');
  utimesSync(file, ms / 1000, ms / 1000);
}

function build(dir: string): string {
  const dataDir = join(dir, 'antigravity');
  makeDb(dataDir, [
    { id: P, title: 'Main task', modified: stamp(NOW - 2 * MIN) },
    { id: P2, preview: 'Second main\nmore', ws: ['file:///C:/Other'], modified: stamp(NOW - 3 * MIN) },
    // 실행 중: 기록 전(0001년) — conversations/<id>.db 시각이 움직임
    { id: S_RUN, preview: 'look things up', agentName: 'research', parent: P, status: 'CASCADE_RUN_STATUS_RUNNING' },
    { id: S_DONE, title: 'Read the spec', agentName: 'spec-reader', parent: P, modified: stamp(NOW - 5 * MIN) },
    { id: S_KILL, title: 'Audit', agentName: 'code-auditor', parent: P, killed: 1, status: 'CASCADE_RUN_STATUS_RUNNING', modified: stamp(NOW - 6 * MIN) },
    // 손주(깊이 2) — 맨 위 P 아래로
    { id: G1, title: 'Nested', agentName: 'self', parent: S_RUN, depth: 2, modified: stamp(NOW - 4 * MIN) },
    // 창 밖(13시간 전)
    { id: S_OLD, title: 'Long ago', agentName: 'research', parent: P, modified: stamp(NOW - 13 * HOUR) },
    // RUNNING인데 오래 안 움직임 → stale
    { id: S_STALE, title: 'Hung', agentName: 'research', parent: P2, status: 'CASCADE_RUN_STATUS_RUNNING', ws: [] },
    // 부모 행이 지워진 서브에이전트 — 부모 id를 맨 위로, cwd는 자기 작업 폴더
    { id: ORPHAN, title: 'Orphan', agentName: 'self', parent: GONE, ws: ['file:///c%3A/Lost'], modified: stamp(NOW - 7 * MIN) },
    // 4단계 사슬 D1 ← D2 ← D3 ← D4: D4는 깊이 3을 넘어 빠져요
    { id: D1, title: 'Deep root', modified: stamp(NOW - 8 * MIN) },
    { id: D2, title: 'd2', parent: D1, modified: stamp(NOW - 8 * MIN) },
    { id: D3, title: 'd3', parent: D2, depth: 2, modified: stamp(NOW - 8 * MIN) },
    { id: 'a9000000-0000-4000-8000-0000000000d4', title: 'd3b', parent: D3, depth: 3, modified: stamp(NOW - 8 * MIN) },
    { id: D4, title: 'd4', parent: 'a9000000-0000-4000-8000-0000000000d4', depth: 4, modified: stamp(NOW - 8 * MIN) },
    // 다른 데이터 폴더(agy CLI) 행
    { id: CLI_SUB, title: 'cli sub', parent: P, appDataDir: 'antigravity-cli', modified: stamp(NOW - MIN) },
  ]);
  touch(join(dataDir, 'conversations', `${S_RUN}.db`), NOW - 30_000);
  touch(join(dataDir, 'conversations', `${S_STALE}.db`), NOW - 2 * HOUR);
  return dataDir;
}

describe('antigravity task collector', () => {
  it('antigravityRoot walks up at most 3 levels and refuses rings', () => {
    const parentOf = new Map([
      ['b', 'a'],
      ['c', 'b'],
      ['d', 'c'],
      ['e', 'd'],
      ['x', 'y'],
      ['y', 'x'],
    ]);
    assert.equal(antigravityRoot('a', parentOf), undefined, 'top-level is not a subagent');
    assert.equal(antigravityRoot('b', parentOf), 'a');
    assert.equal(antigravityRoot('d', parentOf), 'a');
    assert.equal(antigravityRoot('e', parentOf), undefined, 'deeper than 3');
    assert.equal(antigravityRoot('x', parentOf), undefined, 'ring');
  });

  it('groups subagents under the top conversation with status, kind, label and cwd', async () => {
    const t = tempDir('m42d-agy-tasks-');
    try {
      const c = createAntigravityTaskCollector({ dataDir: build(t.dir), now: () => NOW });
      const list = await c.collect({});
      const by = new Map(list.map((s) => [s.sessionId, s] as const));
      assert.deepEqual([...by.keys()].sort(), [P, P2, D1, GONE].sort());

      const p = by.get(P)!;
      assert.equal(p.agent, 'antigravity');
      assert.equal(p.cwd, PROJ);
      assert.equal(p.title, 'Main task');
      assert.deepEqual(p.workflows, []);
      assert.equal(p.running, 1);
      assert.deepEqual(
        p.subagents.map((a) => [a.id, a.status]),
        [
          [S_RUN, 'running'],
          [G1, 'done'],
          [S_DONE, 'done'],
          [S_KILL, 'failed'],
        ],
      );
      const run = p.subagents[0]!;
      assert.equal(run.label, 'research · look things up');
      assert.equal(run.kind, 'research');
      assert.equal(run.updatedAt, new Date(NOW - 30_000).toISOString());
      assert.equal(run.endedAt, undefined);
      const done = p.subagents.find((a) => a.id === S_DONE)!;
      assert.equal(done.label, 'spec-reader · Read the spec');
      assert.equal(done.endedAt, done.updatedAt);
      assert.equal(p.updatedAt, run.updatedAt);
      assert.deepEqual(p.tokens, { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 });

      const p2 = by.get(P2)!;
      assert.equal(p2.title, 'Second main');
      assert.equal(p2.cwd, normalizePath('C:\\Other'), 'cwd from the parent row');
      assert.deepEqual(p2.subagents.map((a) => a.status), ['stale']);
      assert.equal(p2.running, 0);

      const orphan = by.get(GONE)!;
      assert.equal(orphan.cwd, normalizePath('C:\\Lost'));
      assert.equal(orphan.title, undefined);

      assert.deepEqual(by.get(D1)!.subagents.map((a) => a.id).sort(), [D2, D3, 'a9000000-0000-4000-8000-0000000000d4'].sort());
      assert.ok(!list.some((s) => s.subagents.some((a) => a.id === D4 || a.id === CLI_SUB || a.id === S_OLD)));

      // 창을 넓히면 오래된 것도
      const wide = await c.collect({ sinceMs: 24 * HOUR });
      assert.ok(wide.find((s) => s.sessionId === P)!.subagents.some((a) => a.id === S_OLD));
      // 세션 하나만
      assert.deepEqual((await c.collect({ sessionId: P2 })).map((s) => s.sessionId), [P2]);
      assert.deepEqual(await c.collect({ sessionId: 'a9000000-0000-4000-8000-0000000000ee' }), []);
    } finally {
      t.cleanup();
    }
  });

  it('running/stale and updatedAt follow the latest activity (stamp or conversation file), 10-minute window', async () => {
    const t = tempDir('m42d-agy-tasks-act-');
    try {
      const dataDir = join(t.dir, 'antigravity');
      const FILE_NEWER = 'a9000000-0000-4000-8000-000000000041';
      const STAMP_NEWER = 'a9000000-0000-4000-8000-000000000042';
      const OLD11 = 'a9000000-0000-4000-8000-000000000043';
      const IDLE_FILE = 'a9000000-0000-4000-8000-000000000044';
      makeDb(dataDir, [
        { id: P, title: 'Main', modified: stamp(NOW - MIN) },
        // 표의 시각은 30분 전, 대화 파일이 2분 전 → running, 갱신 시각 = 파일
        { id: FILE_NEWER, title: 'file newer', parent: P, status: 'CASCADE_RUN_STATUS_RUNNING', modified: stamp(NOW - 30 * MIN) },
        // 표의 시각이 3분 전, 파일은 1시간 전 → running, 갱신 시각 = 표
        { id: STAMP_NEWER, title: 'stamp newer', parent: P, status: 'CASCADE_RUN_STATUS_RUNNING', modified: stamp(NOW - 3 * MIN) },
        // 마지막 활동 11분 전 → stale(실행 중 표시가 남았을 뿐)
        { id: OLD11, title: 'eleven', parent: P, status: 'CASCADE_RUN_STATUS_RUNNING', modified: stamp(NOW - 11 * MIN) },
        // 끝난 행: 표의 시각을 그대로(파일이 더 새로워도)
        { id: IDLE_FILE, title: 'idle', parent: P, modified: stamp(NOW - 20 * MIN) },
      ]);
      touch(join(dataDir, 'conversations', `${FILE_NEWER}.db`), NOW - 2 * MIN);
      touch(join(dataDir, 'conversations', `${STAMP_NEWER}.db`), NOW - HOUR);
      touch(join(dataDir, 'conversations', `${OLD11}.db`), NOW - 15 * MIN);
      touch(join(dataDir, 'conversations', `${IDLE_FILE}.db`), NOW - MIN);
      const c = createAntigravityTaskCollector({ dataDir, now: () => NOW });
      const p = (await c.collect({})).find((s) => s.sessionId === P)!;
      const by = new Map(p.subagents.map((a) => [a.id, a] as const));
      assert.deepEqual([by.get(FILE_NEWER)!.status, by.get(FILE_NEWER)!.updatedAt], ['running', new Date(NOW - 2 * MIN).toISOString()]);
      assert.deepEqual([by.get(STAMP_NEWER)!.status, by.get(STAMP_NEWER)!.updatedAt], ['running', new Date(NOW - 3 * MIN).toISOString()]);
      assert.deepEqual([by.get(OLD11)!.status, by.get(OLD11)!.updatedAt], ['stale', new Date(NOW - 11 * MIN).toISOString()]);
      assert.deepEqual([by.get(IDLE_FILE)!.status, by.get(IDLE_FILE)!.updatedAt], ['done', new Date(NOW - 20 * MIN).toISOString()]);
      assert.equal(p.running, 2);

      // 시간이 흘러 11분이 지나면 fingerprint가 바뀌고(running→stale) 다시 모으면 stale
      let now = NOW;
      const c2 = createAntigravityTaskCollector({ dataDir, now: () => now });
      await c2.collect({});
      const f0 = await c2.fingerprint();
      now = NOW + 9 * MIN;
      const f1 = await c2.fingerprint();
      assert.notEqual(f1, f0, 'STAMP_NEWER crossed the window (3 + 9 > 10 minutes)');
      const later = (await c2.collect({})).find((s) => s.sessionId === P)!;
      assert.equal(later.subagents.find((a) => a.id === STAMP_NEWER)!.status, 'stale');
      assert.equal(later.subagents.find((a) => a.id === FILE_NEWER)!.status, 'stale', '2 + 9 > 10 minutes');
    } finally {
      t.cleanup();
    }
  });

  it('missing data dir or db → empty list and a stable fingerprint', async () => {
    const t = tempDir('m42d-agy-tasks-none-');
    try {
      const c = createAntigravityTaskCollector({ dataDir: join(t.dir, 'nope'), now: () => NOW });
      assert.deepEqual(await c.collect({}), []);
      assert.equal(await c.fingerprint(), await c.fingerprint());
    } finally {
      t.cleanup();
    }
  });

  it('fingerprint changes when the db changes or a running subagent writes', async () => {
    const t = tempDir('m42d-agy-tasks-fp-');
    try {
      const dataDir = build(t.dir);
      const c = createAntigravityTaskCollector({ dataDir, now: () => NOW });
      await c.collect({});
      const f0 = await c.fingerprint();
      assert.equal(await c.fingerprint(), f0);
      touch(join(dataDir, 'conversations', `${S_RUN}.db`), NOW - 1000);
      const f1 = await c.fingerprint();
      assert.notEqual(f1, f0, 'hot conversation file moved');
      const db = new DatabaseSync(join(dataDir, 'conversation_summaries.db'));
      db.prepare('UPDATE conversation_summaries SET status = ? WHERE conversation_id = ?').run('CASCADE_RUN_STATUS_IDLE', S_RUN);
      db.close();
      assert.notEqual(await c.fingerprint(), f1);
      const p = (await c.collect({})).find((s) => s.sessionId === P)!;
      assert.equal(p.running, 0);
      assert.equal(p.subagents.find((a) => a.id === S_RUN)!.status, 'done');
    } finally {
      t.cleanup();
    }
  });

  it('the task monitor merges antigravity sessions and filters by agent', async () => {
    const t = tempDir('m42d-agy-tasks-mon-');
    try {
      const m = createTaskMonitor({
        claudeDir: join(t.dir, 'no-claude'),
        codexHome: join(t.dir, 'no-codex'),
        antigravityDataDir: build(t.dir),
      });
      const all = await m.list({});
      assert.ok(all.length > 0 && all.every((s) => s.agent === 'antigravity'));
      assert.equal(all[0]!.sessionId, P, 'running first');
      assert.deepEqual(await m.list({ agent: 'claude' }), []);
      assert.deepEqual((await m.list({ agent: 'antigravity', sessionId: P2 })).map((s) => s.sessionId), [P2]);
    } finally {
      t.cleanup();
    }
  });

  it('skips subagents of old Antigravity IDE conversations (no conversations/<id>.db)', async () => {
    const t = tempDir('m42d-agy-tasks-ide-');
    try {
      const dataDir = join(t.dir, 'antigravity');
      const IDE_ROOT = 'a9000000-0000-4000-8000-000000000041';
      const IDE_SUB = 'a9000000-0000-4000-8000-000000000042';
      makeDb(dataDir, [
        { id: IDE_ROOT, title: 'ide', modified: stamp(NOW - MIN) },
        { id: IDE_SUB, parent: IDE_ROOT, agentName: 'research', modified: stamp(NOW - MIN) },
      ]);
      const { rmSync } = await import('node:fs');
      rmSync(join(dataDir, 'conversations', `${IDE_ROOT}.db`));
      const c = createAntigravityTaskCollector({ dataDir, now: () => NOW });
      assert.deepEqual(await c.collect({}), []);
    } finally {
      t.cleanup();
    }
  });
});

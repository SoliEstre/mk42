// Antigravity 대화 인덱서 — 임시 데이터 폴더에 실제 SQLite conversation_summaries.db를 만들어요(실제 ~/.gemini는 건드리지 않아요).
import assert from 'node:assert/strict';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { normalizePath } from '@mark42/protocol/paths';
import {
  ANTIGRAVITY_TUNING,
  createAntigravityIndexer,
  parseAntigravityTime,
  parseWorkspaceUris,
  readAntigravityConversations,
  workspaceUriToPath,
} from '../../src/indexers/antigravity.ts';
import { makeTmp, waitFor } from './helpers.ts';

const TOP1 = '0b1e0000-0000-4000-8000-000000000001';
const TOP2 = '0b1e0000-0000-4000-8000-000000000002';
const IDE = '0b1e0000-0000-4000-8000-000000000003';
const CLI = '0b1e0000-0000-4000-8000-000000000004';
const SUB = '0b1e0000-0000-4000-8000-000000000005';
const KILLED = '0b1e0000-0000-4000-8000-000000000006';
const NOWS = '0b1e0000-0000-4000-8000-000000000007';
const NFI = '0b1e0000-0000-4000-8000-000000000008';
const USERIN = '0b1e0000-0000-4000-8000-000000000009';
const STALE = '0b1e0000-0000-4000-8000-00000000000a';
const FRESHDB = '0b1e0000-0000-4000-8000-00000000000b';
const RUN11 = '0b1e0000-0000-4000-8000-00000000000c';
const NODB = '0b1e0000-0000-4000-8000-00000000000d';
const ZERO = '0001-01-01 00:00:00+00:00';
const MIN = 60_000;

/** agy 시각 문자열 모양('YYYY-MM-DD HH:MM:SS.fffffff+00:00') */
function stamp(ms: number): string {
  return `${new Date(ms).toISOString().replace('T', ' ').replace('Z', '')}0000+00:00`;
}

interface Conv {
  id: string;
  title?: string;
  preview?: string;
  ws?: string[] | string;
  modified?: string;
  userInput?: string;
  status?: string;
  agentName?: string;
  parent?: string;
  depth?: number;
  notFullyIdle?: number;
  killed?: number;
  appDataDir?: string;
  raw?: Uint8Array | null;
}

/** 실측한 conversation_summaries 열 구성(agy 확장 hub, 2026-12)을 본뜬 합성 DB */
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
  const ins = db.prepare(`INSERT INTO conversation_summaries (conversation_id, title, preview, step_count, last_modified_time,
    workspace_uris, status, source, project_id, agent_name, parent_conversation_id, nesting_depth, battle_id, winning_conversation_id,
    not_fully_idle, killed, last_user_input_time, last_user_input_step_index, app_data_dir, raw_summary, group_id)
    VALUES (?, ?, ?, 3, ?, ?, ?, '', '', ?, ?, ?, '', '', ?, ?, ?, 0, ?, ?, '')`);
  for (const r of rows) {
    ins.run(
      r.id,
      r.title ?? '',
      r.preview ?? '',
      r.modified ?? ZERO,
      typeof r.ws === 'string' ? r.ws : JSON.stringify(r.ws ?? ['file:///c%3A/Work/Proj']),
      r.status ?? 'CASCADE_RUN_STATUS_IDLE',
      r.agentName ?? '',
      r.parent ?? '',
      r.depth ?? 0,
      r.notFullyIdle ?? 0,
      r.killed ?? 0,
      r.userInput ?? ZERO,
      r.appDataDir ?? 'antigravity',
      r.raw === undefined ? new Uint8Array([1, 2]) : r.raw,
    );
  }
  db.close();
}

function touch(file: string, ms: number): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, '');
  utimesSync(file, ms / 1000, ms / 1000);
}

const PROJ = normalizePath('C:\\Work\\Proj');
const OTHER = normalizePath('C:\\Other');

describe('antigravity helpers', () => {
  it('parses agy time stamps (7-digit fraction, offsets) and drops year 0001', () => {
    assert.equal(parseAntigravityTime('2026-12-03 11:42:06.8370000+00:00'), Date.parse('2026-12-03T11:42:06.837Z'));
    assert.equal(parseAntigravityTime('2026-12-03 11:42:06.837+00:00'), Date.parse('2026-12-03T11:42:06.837Z'));
    assert.equal(parseAntigravityTime('2026-12-03 20:42:06+09:00'), Date.parse('2026-12-03T11:42:06Z'));
    assert.equal(parseAntigravityTime('2026-12-03T11:42:06Z'), Date.parse('2026-12-03T11:42:06Z'));
    assert.equal(parseAntigravityTime('2026-12-03 11:42:06'), Date.parse('2026-12-03T11:42:06Z'));
    assert.equal(parseAntigravityTime(ZERO), undefined);
    assert.equal(parseAntigravityTime('0001-01-01 00:00:00.0000000+00:00'), undefined);
    assert.equal(parseAntigravityTime(''), undefined);
    assert.equal(parseAntigravityTime('soon'), undefined);
    // 숫자 시각: 초·밀리초는 받고, Date 범위를 넘는 값(마이크로·나노초 등)은 버려요 — toISOString이 던지지 않게
    assert.equal(parseAntigravityTime(1_764_800_000), 1_764_800_000_000);
    assert.equal(parseAntigravityTime(1_764_800_000_000), 1_764_800_000_000);
    assert.equal(parseAntigravityTime(1.7e18), undefined);
    assert.equal(parseAntigravityTime(null), undefined);
    assert.equal(parseAntigravityTime(1_792_000_000), 1_792_000_000_000);
    assert.equal(parseAntigravityTime(1_792_000_000_000), 1_792_000_000_000);
  });

  it('turns workspace URIs (incl. %3A drive) into normalised paths', () => {
    assert.equal(workspaceUriToPath('file:///c%3A/Work/Proj'), PROJ);
    assert.equal(workspaceUriToPath('file:///C:/Work/Proj/'), PROJ);
    assert.equal(workspaceUriToPath('file:///c%3A/My%20Dir'), normalizePath('C:\\My Dir'));
    assert.equal(workspaceUriToPath('vscode-remote://ssh-remote+x/home/u'), undefined);
    assert.equal(workspaceUriToPath(''), undefined);
    assert.deepEqual(parseWorkspaceUris(JSON.stringify(['file:///c%3A/Work/Proj', 'file:///C:/work/proj', 'file:///C:/Other'])), [PROJ, OTHER]);
    assert.deepEqual(parseWorkspaceUris('not json'), []);
    assert.deepEqual(parseWorkspaceUris(null), []);
  });
});

describe('antigravity indexer', () => {
  let tmp: ReturnType<typeof makeTmp>;
  let dataDir: string;
  const now = Date.now();
  const savedPoll = ANTIGRAVITY_TUNING.pollMs;

  beforeEach(() => {
    tmp = makeTmp('agy');
    dataDir = join(tmp.dir, 'antigravity');
  });
  afterEach(() => {
    ANTIGRAVITY_TUNING.pollMs = savedPoll;
    tmp.cleanup();
  });

  /** conversations/<id>.db — 확장 hub가 쓰는 대화 파일(있어야 목록에 올라요) */
  const convFile = (id: string, ms: number) => touch(join(dataDir, 'conversations', `${id}.db`), ms);

  function fixture(): void {
    makeDb(dataDir, [
      { id: TOP1, title: 'Named one', preview: 'first prompt\nsecond line', modified: stamp(now - 5 * MIN) },
      {
        id: TOP2,
        preview: '\n  Fix the bug  \nmore detail',
        ws: ['file:///C:/Other', 'file:///c%3A/Work/Proj'],
        status: 'CASCADE_RUN_STATUS_RUNNING',
        notFullyIdle: 1,
      },
      // 옛 Antigravity IDE에서 들어온 행: 상태 빈칸, raw_summary NULL
      { id: IDE, title: 'From the IDE', status: '', raw: null, modified: stamp(now - 300 * MIN) },
      // agy CLI 행은 이 데이터 폴더 것이 아니에요
      { id: CLI, title: 'cli', appDataDir: 'antigravity-cli', modified: stamp(now - MIN) },
      { id: SUB, title: 'Research it', agentName: 'research', parent: TOP1, depth: 1, modified: stamp(now - 4 * MIN) },
      { id: KILLED, title: 'Killed one', agentName: 'self', parent: TOP1, depth: 1, killed: 1, notFullyIdle: 1, status: 'CASCADE_RUN_STATUS_RUNNING', modified: stamp(now - 3 * MIN) },
      { id: NOWS, title: 'no folder', ws: [], modified: stamp(now - 2 * MIN) },
      { id: 'bad id!', title: 'bad', modified: stamp(now - 2 * MIN) },
      { id: NFI, title: 'not fully idle', notFullyIdle: 1, modified: stamp(now - 6 * MIN) },
      { id: USERIN, title: 'user input only', userInput: stamp(now - 7 * MIN) },
      // 지난 부팅에 RUNNING으로 남은 행
      { id: STALE, title: 'left running', status: 'CASCADE_RUN_STATUS_RUNNING', modified: stamp(now - 48 * 60 * MIN) },
      // RUNNING인데 표의 시각은 오래됐고 대화 파일이 방금 움직였어요 → 실행 중, 갱신 시각은 파일 시각
      { id: FRESHDB, title: 'fresh file', status: 'CASCADE_RUN_STATUS_RUNNING', modified: stamp(now - 30 * MIN), userInput: stamp(now - 40 * MIN) },
      // RUNNING인데 마지막 활동이 11분 전 → 실행 중 아님(창이 닫히며 남은 표시)
      { id: RUN11, title: 'eleven minutes', status: 'CASCADE_RUN_STATUS_RUNNING', notFullyIdle: 1, modified: stamp(now - 11 * MIN) },
      // RUNNING·최근인데 대화 파일이 없어요 → 목록·live 모두 빠져요
      { id: NODB, title: 'no conversation file', status: 'CASCADE_RUN_STATUS_RUNNING', modified: stamp(now - MIN) },
    ]);
    // 기록 전(0001년) 행의 시각은 conversations/<id>.db 시각으로
    convFile(TOP2, now - 10_000);
    convFile(FRESHDB, now - MIN);
    convFile(RUN11, now - 12 * MIN);
    convFile(STALE, now - 48 * 60 * MIN);
    // 실행 중 표시가 없는 행의 파일 시각은 갱신 시각에 안 섞여요(표의 시각이 있으면)
    for (const id of [TOP1, CLI, SUB, KILLED, NOWS, NFI, USERIN]) convFile(id, now - 120 * MIN);
    // IDE 행은 대화 파일이 없어요(옛 IDE는 암호화된 <id>.pb) → 목록에서 빠져요
    touch(join(dataDir, 'conversations', `${IDE}.pb`), now - 300 * MIN);
  }

  const idx = (bootTime = now - 60 * MIN) => createAntigravityIndexer({ dataDir, bootTime: () => bootTime, now: () => now });

  it('maps rows: title/preview, %3A URIs, 0001 stamps, IDE rows, running, subagents, filters', async () => {
    fixture();
    const list = await idx().list({});
    const ids = list.map((s) => s.id);
    assert.deepEqual(
      ids,
      [TOP2, FRESHDB, TOP1, NFI, USERIN, RUN11, STALE],
      'recent first; CLI, no-folder, bad-id, subagents and rows without a conversation file (IDE, NODB) left out',
    );

    const top1 = list.find((s) => s.id === TOP1)!;
    assert.deepEqual(top1, {
      agent: 'antigravity',
      id: TOP1,
      cwd: PROJ,
      updatedAt: new Date(Date.parse(new Date(now - 5 * MIN).toISOString())).toISOString(),
      title: 'Named one',
      lastPrompt: 'first prompt second line',
    });
    const top2 = list.find((s) => s.id === TOP2)!;
    assert.equal(top2.title, 'Fix the bug', 'first non-empty line of the preview');
    assert.equal(top2.lastPrompt, 'Fix the bug more detail');
    assert.equal(top2.cwd, OTHER, 'first workspace without a cwd filter');
    assert.equal(top2.status, 'busy');
    assert.equal(top2.updatedAt, new Date(now - 10_000).toISOString(), 'conversation file mtime for a 0001 stamp');
    assert.equal(list.find((s) => s.id === NFI)!.status, 'busy', 'not_fully_idle counts as running');
    assert.equal(list.find((s) => s.id === NFI)!.updatedAt, new Date(now - 6 * MIN).toISOString(), 'stamp newer than the file');
    assert.equal(list.find((s) => s.id === USERIN)!.updatedAt, new Date(Date.parse(new Date(now - 7 * MIN).toISOString())).toISOString());
    const fresh = list.find((s) => s.id === FRESHDB)!;
    assert.equal(fresh.status, 'busy', 'RUNNING with a fresh conversation file');
    assert.equal(fresh.updatedAt, new Date(now - MIN).toISOString(), 'latest activity = conversation file mtime');
    const r11 = list.find((s) => s.id === RUN11)!;
    assert.equal(r11.status, undefined, 'RUNNING but the last activity is 11 minutes old');
    assert.equal(r11.updatedAt, new Date(now - 11 * MIN).toISOString(), 'latest of the stamp and the older file');
    assert.equal(list.find((s) => s.id === STALE)!.status, undefined, 'a RUNNING row from before this boot is not running');
    assert.ok(!ids.includes(IDE), 'an old IDE conversation (no <id>.db) cannot be opened by the hub');
  });

  it('activity window: a RUNNING row turns idle once its latest activity is older than activeWindowMs', async () => {
    fixture();
    const at = (t: number) => createAntigravityIndexer({ dataDir, bootTime: () => now - 120 * MIN, now: () => t });
    assert.equal(ANTIGRAVITY_TUNING.activeWindowMs, 10 * MIN);
    assert.equal((await at(now + 8 * MIN).list({})).find((s) => s.id === FRESHDB)!.status, 'busy', '9 minutes after the file moved');
    assert.equal((await at(now + 10 * MIN).list({})).find((s) => s.id === FRESHDB)!.status, undefined, '11 minutes after');
    assert.equal((await at(now + 10 * MIN).live()).some((l) => l.sessionId === FRESHDB), false);
    // 파일이 다시 움직이면 다시 실행 중(표는 그대로 — 실행 중 행의 파일 시각은 매번 새로 재요)
    const a = at(now + 10 * MIN);
    assert.equal((await a.list({})).find((s) => s.id === FRESHDB)!.status, undefined);
    convFile(FRESHDB, now + 9 * MIN);
    assert.equal((await a.list({})).find((s) => s.id === FRESHDB)!.status, 'busy');
    assert.equal((await a.live()).find((l) => l.sessionId === FRESHDB)?.status, 'busy');
  });

  it('filters by cwd (case/URI-form insensitive) and picks the matching workspace', async () => {
    fixture();
    const list = await idx().list({ cwd: 'c:\\work\\proj\\' });
    assert.deepEqual(list.map((s) => s.id), [TOP2, FRESHDB, TOP1, NFI, USERIN, RUN11, STALE]);
    assert.equal(list.find((s) => s.id === TOP2)!.cwd, PROJ);
    assert.deepEqual((await idx().list({ cwd: 'C:\\Other' })).map((s) => s.id), [TOP2]);
    assert.deepEqual(await idx().list({ cwd: 'C:\\Nowhere' }), []);
    assert.deepEqual((await idx().list({ limit: 2 })).map((s) => s.id), [TOP2, FRESHDB]);
  });

  it('lists subagents with parent links when asked; killed ones are never running', async () => {
    fixture();
    const list = await idx().list({ includeSubagents: true });
    const sub = list.find((s) => s.id === SUB)!;
    assert.equal(sub.isSubagent, true);
    assert.equal(sub.parentId, TOP1);
    assert.equal(sub.title, 'Research it');
    const killed = list.find((s) => s.id === KILLED)!;
    assert.equal(killed.isSubagent, true);
    assert.equal(killed.status, undefined);
  });

  it('missing data dir / missing db / missing table → empty, no throw', async () => {
    const a = idx();
    assert.deepEqual(await a.list({}), []);
    assert.deepEqual(await a.live(), []);
    mkdirSync(dataDir, { recursive: true });
    assert.deepEqual(await a.list({}), []);
    assert.deepEqual(await a.live(), []);
    const db = new DatabaseSync(join(dataDir, 'conversation_summaries.db'));
    db.exec('CREATE TABLE other (x INTEGER)');
    db.close();
    assert.deepEqual(await a.list({}), []);
    assert.deepEqual(readAntigravityConversations(join(dataDir, 'nope.db')), []);
  });

  it('degrades when columns are missing (no app_data_dir filter, no status columns)', async () => {
    mkdirSync(dataDir, { recursive: true });
    const db = new DatabaseSync(join(dataDir, 'conversation_summaries.db'));
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT, last_modified_time TEXT)');
    const ins = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)');
    ins.run(TOP1, '', 'only preview', JSON.stringify(['file:///c%3A/Work/Proj']), stamp(now - MIN));
    ins.run(CLI, 'any app dir', '', JSON.stringify(['file:///C:/Work/Proj']), stamp(now - 2 * MIN));
    db.close();
    convFile(TOP1, now - 60 * MIN);
    convFile(CLI, now - 60 * MIN);
    const list = await idx().list({});
    assert.deepEqual(list.map((s) => [s.id, s.title, s.status]), [
      [TOP1, 'only preview', undefined],
      [CLI, 'any app dir', undefined],
    ]);
    // 핵심 열이 없으면 빈 목록
    const db2 = new DatabaseSync(join(dataDir, 'conversation_summaries.db'));
    db2.exec('ALTER TABLE conversation_summaries RENAME COLUMN workspace_uris TO folders');
    db2.close();
    assert.deepEqual(await idx().list({}), []);
    const db3 = new DatabaseSync(join(dataDir, 'conversation_summaries.db'));
    db3.exec('ALTER TABLE conversation_summaries RENAME COLUMN conversation_id TO cid');
    db3.close();
    assert.deepEqual(await idx().list({}), []);
  });

  it('live(): recently active running rows are busy; a presence lock alone never makes a conversation live', async () => {
    fixture();
    // presence/<id>.lock은 대화를 시작할 때 생기고 지워지지 않아요 — 근거로 쓰지 않아요
    for (const id of [TOP1, IDE, KILLED, RUN11]) touch(join(dataDir, 'presence', `${id}.lock`), now - MIN);
    const live = await idx().live();
    const byId = new Map(live.map((l) => [l.sessionId, l] as const));
    assert.deepEqual(byId.get(TOP2), { agent: 'antigravity', sessionId: TOP2, cwd: OTHER, status: 'busy' });
    assert.equal(byId.get(NFI)?.status, 'busy');
    assert.equal(byId.get(FRESHDB)?.status, 'busy');
    assert.deepEqual([...byId.keys()].sort(), [TOP2, NFI, FRESHDB].sort(), 'only running rows with recent activity');
    assert.equal(byId.has(TOP1), false, 'presence lock alone');
    assert.equal(byId.has(RUN11), false, 'activity 11 minutes old');
    assert.equal(byId.has(KILLED), false);
    assert.equal(byId.has(STALE), false, 'RUNNING left from a previous boot');
    assert.equal(byId.has(NODB), false, 'no conversation file');
    // 부팅이 마지막 활동보다 늦으면(재부팅 전 흔적) 실행 중 아님
    // (부팅 시각에는 BOOT_SLACK_MS 여유가 있어서 1분 전 활동은 남고 6분 전 NFI는 빠져요)
    const late = await idx(now - 30_000).live();
    assert.deepEqual(late.map((l) => l.sessionId).sort(), [TOP2, FRESHDB].sort());
  });

  it('a conversation file that appears later lists the row without a summaries db change (folder mtime in the cache key)', async () => {
    fixture();
    const a = idx();
    assert.ok(!(await a.list({})).some((s) => s.id === NODB));
    convFile(NODB, now - 20_000);
    const list = await a.list({});
    const row = list.find((s) => s.id === NODB)!;
    assert.equal(row.status, 'busy');
    assert.equal(row.updatedAt, new Date(now - 20_000).toISOString());
  });

  it('rereads only when the db changes', async () => {
    fixture();
    const a = idx();
    assert.equal((await a.list({})).length, 7);
    convFile('0b1e0000-0000-4000-8000-0000000000ff', now - 120 * MIN);
    const db = new DatabaseSync(join(dataDir, 'conversation_summaries.db'));
    db.prepare(
      "INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, last_modified_time, app_data_dir) VALUES (?, 'new', ?, ?, 'antigravity')",
    ).run('0b1e0000-0000-4000-8000-0000000000ff', JSON.stringify(['file:///c%3A/Work/Proj']), stamp(now));
    db.close();
    const list = await a.list({});
    assert.equal(list.length, 8);
    assert.equal(list[0]!.id, '0b1e0000-0000-4000-8000-0000000000ff');
  });

  it('start(): notices a db change, and a data dir that appears later', async () => {
    ANTIGRAVITY_TUNING.pollMs = 50;
    const a = idx();
    let changes = 0;
    await a.start(() => changes++);
    try {
      await new Promise((r) => setTimeout(r, 120));
      fixture();
      await waitFor(() => changes > 0, 5000);
      const base = changes;
      const db = new DatabaseSync(join(dataDir, 'conversation_summaries.db'));
      db.prepare("UPDATE conversation_summaries SET title = 'renamed' WHERE conversation_id = ?").run(TOP1);
      db.close();
      await waitFor(() => changes > base, 5000);
    } finally {
      await a.stop();
    }
    const stoppedAt = changes;
    const db = new DatabaseSync(join(dataDir, 'conversation_summaries.db'));
    db.prepare("UPDATE conversation_summaries SET title = 'again' WHERE conversation_id = ?").run(TOP1);
    db.close();
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(changes, stoppedAt);
  });
});

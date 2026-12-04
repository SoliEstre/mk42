// Antigravity(Gemini) 대화 인덱서 — 확장이 띄우는 hub(`agy --hub --app_data_dir=antigravity`)가 쓰는
// `<데이터 폴더>/conversation_summaries.db`(SQLite, WAL)를 읽기 전용으로 읽어요(D56).
// hub RPC·확장이 내보내는 토큰은 쓰지 않아요(AGENTS.md §5.11). ~/.gemini의 계정·토큰 파일은 열지 않아요 — 이 파일은
// conversation_summaries.db와 conversations/ 폴더(<id>.db가 있는지·그 시각)만 봐요.
// 스키마는 agy 판마다 바뀔 수 있어서 열을 런타임에 확인해요(codex-sqlite.ts와 같은 방식) — 없는 열은 기본값으로 버텨요.
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type { SessionSummary } from '@mark42/protocol';
import { antigravityDataDir, normalizePath, pathKey } from '@mark42/protocol/paths';
import { beforeThisBoot, bootTimeMs } from './boot.ts';
import { clipTitle } from './codex-sqlite.ts';
import type { ListOptions, LiveSession, SessionIndexer } from './types.ts';
import { coalesce, pollSignature, type Coalescer, type Poller } from './watch.ts';

export interface AntigravityIndexerOptions {
  /** 기본 antigravityDataDir() (MARK42_ANTIGRAVITY_DATA_DIR 또는 ~/.gemini/antigravity) */
  dataDir?: string;
  /** 색인 행의 app_data_dir 값 — 기본 'antigravity'(확장 hub). 시험 데이터 폴더(`--app_data_dir=<이름>`)를 읽을 때만 바꿔요 */
  appDataDir?: string;
  log?: (m: string) => void;
  /** OS 부팅 시각(epoch ms) — 테스트용 */
  bootTime?: () => number;
  now?: () => number;
}

/** 테스트에서 조절할 수 있는 내부 값 */
export const ANTIGRAVITY_TUNING = {
  pollMs: 5000,
  debounceMs: 300,
  /**
   * 실행 중 표시(RUNNING·not_fully_idle)가 있어도 마지막 활동(last_modified_time·last_user_input_time·conversations/<id>.db 시각 중
   * 가장 늦은 것)이 이보다 오래되면 실행 중으로 보지 않아요(hub가 죽거나 창이 닫히며 남긴 표시 — Codex activeWindowMs와 같은 생각)
   */
  activeWindowMs: 10 * 60_000,
  /** 대화 표 읽기가 이만큼 이어서 실패하면 방금 목록으로 답하기를 그만둬요 */
  staleListFailures: 3,
};

export const ANTIGRAVITY_DB = 'conversation_summaries.db';
export const ANTIGRAVITY_DB_FILES = [ANTIGRAVITY_DB, `${ANTIGRAVITY_DB}-wal`];
/** 이 데이터 폴더(확장 hub)의 행만 — 같은 DB에 옛 Antigravity IDE 대화도 'antigravity'로 들어 있어요 —
 * 그 대화는 암호화된 <id>.pb라 확장 hub로 못 열어서, 인덱서가 conversations/<id>.db가 있는 것만 목록에 올려요 */
export const APP_DATA_DIR = 'antigravity';
const TABLE = 'conversation_summaries';
const RUNNING = 'CASCADE_RUN_STATUS_RUNNING';
/** 세션 id 모양(UUID는 맞아요) — 확장 명령·파일 이름에 그대로 넘기니 다른 건 버려요 */
export const ANTIGRAVITY_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** conversations/<id>.db — 확장 hub가 쓰는 대화 파일(옛 Antigravity IDE는 암호화된 <id>.pb라 hub로 못 열어요) */
const CONV_FILE = /^([A-Za-z0-9_-]{1,128})\.db$/;
/** 제목·미리보기는 앞부분만 읽어요(프롬프트 전문이 들어 있을 수 있어요) */
const TEXT_PREFIX = 800;
const TEXT_COLS = new Set(['title', 'preview']);
/** 읽기 전용 연결 — hub가 쓰는 동안 몇 ms 잠길 수 있어 짧게 기다려요(codex-sqlite.ts CODEX_DB_READ와 같은 값) */
export const ANTIGRAVITY_DB_READ = { readOnly: true, timeout: 100 } as const;

type Row = Record<string, unknown>;

/** DB 한 행을 다듬은 것 — 인덱서와 작업 수집기(tasks/antigravityTasks.ts)가 같이 써요 */
export interface AntigravityConversation {
  id: string;
  title?: string;
  preview?: string;
  /** 정규화 경로(작업 폴더 URI를 푼 것, 순서 그대로) */
  workspaces: string[];
  /** last_modified_time(epoch ms). 0001년(아직 기록 전)·못 읽으면 없음 */
  modifiedMs?: number;
  /** last_user_input_time(epoch ms) */
  userInputMs?: number;
  /** RUNNING이거나 not_fully_idle=1 (killed면 false) */
  running: boolean;
  killed: boolean;
  agentName?: string;
  parentId?: string;
  nestingDepth: number;
  isSubagent: boolean;
}

function s(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function n(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return Number(v.trim());
  return undefined;
}

const STAMP = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\s*(Z|[+-]\d{2}:?\d{2})?$/i;

/**
 * agy 시각 → epoch ms. 문자열 'YYYY-MM-DD HH:MM:SS.fffffff+00:00'(소수 7자리까지), 숫자면 초·ms.
 * 1970년 이전(실행 중인 행이 기록 전에 갖는 '0001-01-01 …')·못 읽는 값은 undefined.
 */
export function parseAntigravityTime(v: unknown): number | undefined {
  const num = typeof v === 'string' ? undefined : n(v);
  if (num !== undefined) {
    if (num <= 0) return undefined;
    const ms = num > 1e12 ? num : num * 1000;
    // 마이크로·나노초 같은 엉뚱한 값은 버려요 — Date 범위를 넘으면 toISOString이 던져 목록 전체를 잃어요
    return ms < 8.64e15 ? ms : undefined;
  }
  if (typeof v !== 'string') return undefined;
  const m = STAMP.exec(v.trim());
  if (!m) return undefined;
  const frac = (m[7] ?? '').padEnd(3, '0').slice(0, 3);
  let tz = m[8] ?? 'Z';
  if (/^[+-]\d{4}$/.test(tz)) tz = `${tz.slice(0, 3)}:${tz.slice(3)}`;
  const ms = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${frac}${tz.toUpperCase()}`);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/**
 * 작업 폴더 URI 하나 → 정규화 경로. 'file:///C:/…'와 'file:///c%3A/…'(퍼센트 인코딩된 드라이브) 둘 다 받아요.
 * file: 아닌 스킴(원격 등)은 undefined.
 */
export function workspaceUriToPath(u: string): string | undefined {
  const t = u.trim();
  if (!t) return undefined;
  if (/^file:/i.test(t)) {
    let p: string | undefined;
    try {
      p = fileURLToPath(t);
    } catch {
      // 모양이 조금 다른 URI — 손으로 풀어요
      try {
        p = decodeURIComponent(t.replace(/^file:\/\//i, ''));
        if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
      } catch {
        return undefined;
      }
    }
    return p ? normalizePath(p) : undefined;
  }
  // 스킴 없는 절대 경로(만약을 위해)
  if (/^[A-Za-z]:[\\/]/.test(t) || t.startsWith('\\\\') || t.startsWith('/')) return normalizePath(t);
  return undefined;
}

/** workspace_uris 열(JSON 배열) → 정규화 경로들(중복 제거, 순서 유지) */
export function parseWorkspaceUris(v: unknown): string[] {
  const raw = s(v);
  if (!raw) return [];
  let list: unknown[];
  try {
    const j: unknown = JSON.parse(raw);
    list = Array.isArray(j) ? j : [j];
  } catch {
    list = [raw];
  }
  const out: string[] = [];
  const keys = new Set<string>();
  for (const x of list) {
    if (typeof x !== 'string') continue;
    const p = workspaceUriToPath(x);
    if (!p) continue;
    const k = pathKey(p);
    if (keys.has(k)) continue;
    keys.add(k);
    out.push(p);
  }
  return out;
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
}

function rowToConversation(r: Row): AntigravityConversation | undefined {
  const id = s(r.conversation_id);
  if (!id || !ANTIGRAVITY_SESSION_ID.test(id)) return undefined;
  const killed = n(r.killed) === 1;
  const running = !killed && (s(r.status) === RUNNING || n(r.not_fully_idle) === 1);
  const parentId = s(r.parent_conversation_id);
  const nestingDepth = Math.max(0, n(r.nesting_depth) ?? 0);
  const c: AntigravityConversation = {
    id,
    workspaces: parseWorkspaceUris(r.workspace_uris),
    running,
    killed,
    nestingDepth,
    isSubagent: nestingDepth > 0 || parentId !== undefined,
  };
  const title = s(r.title);
  if (title) c.title = title;
  const preview = s(r.preview);
  if (preview) c.preview = preview;
  const m = parseAntigravityTime(r.last_modified_time);
  if (m !== undefined) c.modifiedMs = m;
  const u = parseAntigravityTime(r.last_user_input_time);
  if (u !== undefined) c.userInputMs = u;
  const agentName = s(r.agent_name);
  if (agentName) c.agentName = agentName;
  if (parentId && ANTIGRAVITY_SESSION_ID.test(parentId)) c.parentId = parentId;
  return c;
}

/**
 * 이 데이터 폴더의 모든 대화(서브에이전트 포함). DB 파일이 없으면 빈 목록, 표가 아직 없어도(hub가 막 만든 DB) 빈 목록.
 * 열기·질의 실패(잠김 등)는 던져요 — 부른 쪽이 직전 목록으로 버텨요.
 */
export function readAntigravityConversations(dbPath: string, appDataDir: string = APP_DATA_DIR): AntigravityConversation[] {
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, ANTIGRAVITY_DB_READ);
  try {
    if (!hasTable(db, TABLE)) return [];
    const cols = new Set((db.prepare(`PRAGMA table_info(${TABLE})`).all() as Row[]).map((c) => String(c.name)));
    if (!cols.has('conversation_id')) return [];
    const want = [
      'conversation_id',
      'title',
      'preview',
      'workspace_uris',
      'last_modified_time',
      'last_user_input_time',
      'status',
      'not_fully_idle',
      'killed',
      'agent_name',
      'parent_conversation_id',
      'nesting_depth',
    ];
    const pick = want
      .filter((c) => cols.has(c))
      .map((c) => (TEXT_COLS.has(c) ? `substr("${c}", 1, ${TEXT_PREFIX}) AS "${c}"` : `"${c}"`))
      .join(', ');
    const where = cols.has('app_data_dir') ? 'WHERE "app_data_dir" = ?' : '';
    const q = db.prepare(`SELECT ${pick} FROM ${TABLE} ${where}`);
    const rows = (where ? q.all(appDataDir) : q.all()) as Row[];
    const out: AntigravityConversation[] = [];
    for (const r of rows) {
      const c = rowToConversation(r);
      if (c) out.push(c);
    }
    return out;
  } finally {
    db.close();
  }
}

/** 제목: title, 없으면 미리보기(첫 프롬프트)의 첫 줄 */
export function antigravityTitle(c: Pick<AntigravityConversation, 'title' | 'preview'>): string | undefined {
  const t = c.title?.trim();
  if (t) return clipTitle(t);
  const first = c.preview?.split(/\r?\n/).find((l) => l.trim().length > 0);
  return first ? clipTitle(first) : undefined;
}

/** DB 파일 서명(크기·시각) — 바뀔 때만 다시 읽어요. 작업 수집기 fingerprint도 같은 값을 써요 */
export async function antigravityDbSignature(dataDir: string): Promise<string> {
  const parts: string[] = [];
  for (const f of ANTIGRAVITY_DB_FILES) {
    try {
      const st = await stat(join(dataDir, f));
      parts.push(`${f}:${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push(`${f}:none`);
    }
  }
  return parts.join('|');
}

/** 기록 전(0001년) 행의 시각 대신 — conversations/<id>.db의 수정 시각 */
export async function conversationFileMtime(dataDir: string, id: string): Promise<number | undefined> {
  try {
    return (await stat(join(dataDir, 'conversations', `${id}.db`))).mtimeMs;
  } catch {
    return undefined;
  }
}

/** 마지막 활동: last_modified_time·last_user_input_time·conversations/<id>.db 시각 중 가장 늦은 것. 다 없으면 undefined */
export function latestActivity(c: Pick<AntigravityConversation, 'modifiedMs' | 'userInputMs'>, fileMtimeMs: number | undefined): number | undefined {
  let at: number | undefined;
  for (const v of [c.modifiedMs, c.userInputMs, fileMtimeMs]) if (v !== undefined && (at === undefined || v > at)) at = v;
  return at;
}

/** 마지막 활동이 ANTIGRAVITY_TUNING.activeWindowMs 안인지 */
export function recentlyActive(activityMs: number | undefined, now: number): boolean {
  return activityMs !== undefined && now - activityMs <= ANTIGRAVITY_TUNING.activeWindowMs;
}

export interface ConversationActivity {
  /** 갱신 시각(epoch ms). 다 없으면 undefined */
  updatedMs: number | undefined;
  /** 실행 중 표시가 있고(killed 아님) 마지막 활동이 최근 */
  active: boolean;
}

/**
 * 대화 하나의 갱신 시각·실행 중 여부 — 인덱서와 작업 수집기가 같은 규칙을 써요.
 * 실행 중 표시가 있으면 conversations/<id>.db 시각을 새로 재서 마지막 활동(셋 중 가장 늦은 것)을 갱신 시각으로 쓰고, 최근이면 active.
 * 표시가 없으면 last_modified_time → last_user_input_time → 파일 시각(fileMtime — 부른 쪽이 캐시를 줄 수 있어요).
 */
export async function conversationActivity(
  dataDir: string,
  c: AntigravityConversation,
  now: number,
  fileMtime: () => Promise<number | undefined> = () => conversationFileMtime(dataDir, c.id),
): Promise<ConversationActivity> {
  if (c.running) {
    const at = latestActivity(c, await conversationFileMtime(dataDir, c.id));
    return { updatedMs: at, active: recentlyActive(at, now) };
  }
  return { updatedMs: c.modifiedMs ?? c.userInputMs ?? (await fileMtime()), active: false };
}

export function createAntigravityIndexer(opts: AntigravityIndexerOptions = {}): SessionIndexer {
  const dataDir = opts.dataDir ?? antigravityDataDir();
  const dbPath = join(dataDir, ANTIGRAVITY_DB);
  const convDir = join(dataDir, 'conversations');
  const log = opts.log ?? (() => {});
  const bootTime = opts.bootTime ?? (() => bootTimeMs());
  const now = opts.now ?? Date.now;
  let watcher: FSWatcher | undefined;
  let poller: Poller | undefined;
  let notify: Coalescer | undefined;

  /** DB가 바뀔 때만 다시 읽어요(서명 = conversation_summaries.db·-wal의 크기·시각) */
  let cache: { sig: string; all: AntigravityConversation[] } | undefined;
  let readFailures = 0;
  async function conversations(): Promise<AntigravityConversation[]> {
    if (!existsSync(dbPath)) {
      // 확장을 아직 안 썼어요 — 오류 없이 빈 목록
      cache = undefined;
      readFailures = 0;
      return [];
    }
    const sg = await antigravityDbSignature(dataDir);
    if (!cache || cache.sig !== sg) {
      try {
        cache = { sig: sg, all: readAntigravityConversations(dbPath, opts.appDataDir) };
        readFailures = 0;
      } catch (e) {
        // hub가 쓰는 중이면 잠깐 잠겨요 — 방금 목록으로 답하고(서명이 다르니 다음 요청이 다시 읽어요), 이어서 실패하면 버리고 올려요
        readFailures++;
        if (!cache || readFailures >= ANTIGRAVITY_TUNING.staleListFailures || !existsSync(dbPath)) {
          cache = undefined;
          throw e;
        }
        log(`antigravity: conversation list not refreshed, using the last one: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return cache.all;
  }

  /**
   * conversations/ 안의 <id>.db 목록 — 이 파일이 있는 대화만 확장 hub로 열 수 있어요(옛 IDE 대화는 <id>.pb).
   * 대화 표 서명 + 폴더 시각(파일이 생기거나 지워지면 바뀌어요)이 같으면 다시 훑지 않아요. 파일 시각은 필요할 때만 재서 같이 둬요.
   */
  interface FileIndex {
    key: string;
    ids: Set<string>;
    mtimes: Map<string, Promise<number | undefined>>;
  }
  let files: FileIndex | undefined;
  async function conversationFiles(): Promise<FileIndex> {
    let dirMs = 'none';
    try {
      dirMs = String((await stat(convDir)).mtimeMs);
    } catch {
      // 폴더 없음 — 열 수 있는 대화 없음
    }
    const key = `${cache?.sig ?? ''}|${dirMs}`;
    if (files?.key === key) return files;
    const ids = new Set<string>();
    if (dirMs !== 'none') {
      try {
        for (const name of await readdir(convDir)) {
          const m = CONV_FILE.exec(name);
          if (m) ids.add(m[1]!);
        }
      } catch {
        // 사라진 폴더
      }
    }
    files = { key, ids, mtimes: new Map() };
    return files;
  }

  /** 대화 하나의 갱신 시각·실행 중 여부(실행 중 표시가 없으면 파일 시각은 캐시를 써요) */
  function activityOf(c: AntigravityConversation, f: FileIndex, t: number): Promise<ConversationActivity> {
    return conversationActivity(dataDir, c, t, () => {
      let p = f.mtimes.get(c.id);
      if (!p) {
        p = conversationFileMtime(dataDir, c.id);
        f.mtimes.set(c.id, p);
      }
      return p;
    });
  }

  /** 실행 중: 표시 + 최근 활동, 그리고 이번 부팅 뒤(hub가 죽으며 남긴 RUNNING은 믿지 않아요) */
  function runningNow(a: ConversationActivity): boolean {
    return a.active && !(a.updatedMs !== undefined && beforeThisBoot(a.updatedMs, bootTime()));
  }

  async function signature(): Promise<string> {
    ensureWatch();
    const parts = [await antigravityDbSignature(dataDir)];
    try {
      // 대화 파일이 생기고 지워지는 것(목록에 드는 조건) — 폴더 시각
      parts.push(`conversations:${(await stat(convDir)).mtimeMs}`);
    } catch {
      parts.push('conversations:none');
    }
    // 실행 중 표시가 있는 대화가 10분 규칙으로 busy ↔ idle 바뀌는 것 — 아무 파일도 안 바뀌어도(hub가 죽어도) 알리게
    const flagged = cache?.all.filter((c) => c.running) ?? [];
    if (flagged.length > 0) {
      const t = now();
      const f = await conversationFiles();
      const busy: string[] = [];
      for (const c of flagged) if (runningNow(await activityOf(c, f, t))) busy.push(c.id);
      parts.push(`busy:${busy.sort().join(',')}`);
    }
    return parts.join('|');
  }

  function relevant(filename: string | Buffer | null): boolean {
    if (filename === null) return true;
    const f = String(filename);
    // -shm은 읽기만 해도(우리 자신도) 바뀌어서 빼요
    return f === ANTIGRAVITY_DB || f === `${ANTIGRAVITY_DB}-wal` || f === 'conversations';
  }

  /** 데이터 폴더가 생기면 감시를 붙여요(확장을 처음 쓰기 전에는 폴더가 없어요 — 그동안은 폴링만) */
  function ensureWatch(): void {
    const n = notify;
    if (!n || watcher || !existsSync(dataDir)) return;
    try {
      const w = watch(dataDir, { persistent: false }, (_ev, filename) => {
        if (relevant(filename)) n.trigger();
      });
      w.on('error', (e) => {
        log(`antigravity: watch failed, polling only: ${e.message}`);
        w.close();
        if (watcher === w) watcher = undefined;
      });
      watcher = w;
    } catch (e) {
      log(`antigravity: watch unavailable, polling only: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return {
    agent: 'antigravity',

    async list(o: ListOptions): Promise<SessionSummary[]> {
      const all = await conversations();
      if (all.length === 0) return [];
      const f = await conversationFiles();
      const t = now();
      const key = o.cwd ? pathKey(o.cwd) : undefined;
      const out: SessionSummary[] = [];
      for (const c of all) {
        if (c.isSubagent && !o.includeSubagents) continue;
        // 대화 파일(<id>.db)이 없으면 확장 hub로 못 열어요(옛 IDE 대화) — 빼요
        if (!f.ids.has(c.id)) continue;
        // 작업 폴더가 없는 대화는 어느 폴더에도 못 붙여요
        if (c.workspaces.length === 0) continue;
        const cwd = key !== undefined ? c.workspaces.find((p) => pathKey(p) === key) : c.workspaces[0];
        if (!cwd) continue;
        const a = await activityOf(c, f, t);
        const sum: SessionSummary = { agent: 'antigravity', id: c.id, cwd, updatedAt: new Date(a.updatedMs ?? 0).toISOString() };
        const title = antigravityTitle(c);
        if (title) sum.title = title;
        if (c.preview) sum.lastPrompt = clipTitle(c.preview);
        // 확실히 도는 것만 busy — 대기 중(idle)은 알 길이 없어요(presence lock은 지워지지 않아 근거가 못 돼요)
        if (runningNow(a)) sum.status = 'busy';
        if (c.isSubagent) {
          sum.isSubagent = true;
          if (c.parentId) sum.parentId = c.parentId;
        }
        out.push(sum);
      }
      out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
      return o.limit !== undefined && o.limit >= 0 ? out.slice(0, o.limit) : out;
    },

    async live(): Promise<LiveSession[]> {
      if (!existsSync(dataDir)) return [];
      const all = await conversations();
      if (all.length === 0) return [];
      const f = await conversationFiles();
      const t = now();
      const out: LiveSession[] = [];
      for (const c of all) {
        // 실행 중 표시가 없으면 볼 것 없어요(파일 시각도 안 재요)
        if (!c.running || !f.ids.has(c.id)) continue;
        const cwd = c.workspaces[0];
        if (!cwd) continue;
        if (runningNow(await activityOf(c, f, t))) out.push({ agent: 'antigravity', sessionId: c.id, cwd, status: 'busy' });
      }
      return out;
    },

    async start(onChange: () => void): Promise<void> {
      if (notify) return;
      notify = coalesce(onChange, ANTIGRAVITY_TUNING.debounceMs);
      const n = notify;
      ensureWatch();
      // 폴더가 아직 없거나 감시 이벤트를 놓쳐도 폴링이 잡아요(폴더가 생기면 signature()가 감시를 붙여요)
      poller = pollSignature(signature, ANTIGRAVITY_TUNING.pollMs, () => n.trigger(), log);
    },

    async stop(): Promise<void> {
      watcher?.close();
      watcher = undefined;
      poller?.stop();
      poller = undefined;
      notify?.cancel();
      notify = undefined;
    },
  };
}

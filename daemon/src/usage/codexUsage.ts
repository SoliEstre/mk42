// Codex 사용량 스캐너·잔여량 리더(D57).
// 스캐너: state_N.sqlite의 threads로 rollout 파일 목록을 얻고(하위 스레드는 뿌리 스레드 몫), rollout의 token_count 누계 차이를 시간 단위로 더해요.
//   끝난 rollout은 .jsonl.zst(압축)라 풀면서 한 번만 읽고, 진행 중인 .jsonl은 덧붙은 부분만 읽어요. 커서 offset은 언제나 «푼» 바이트 기준이라
//   .jsonl을 읽다가 Codex가 .jsonl.zst로 바꿔도 이어 읽어요.
// 잔여량: passive = 최근 rollout 꼬리의 마지막 rate_limits, refresh = `codex app-server`의 account/rateLimits/read(Codex 자체 로그인, 사용자 허용 2단계).
// 리셋권은 보여 주기만 해요 — account/rateLimitResetCredit/consume는 app-server 클라이언트가 늘 거절해요(codex-app-server.ts isDeniedMethod).
// 대화 본문은 읽어 넘기기만 하고 남기지 않아요: token_count·turn_context 줄만 파싱하고, 저장소에는 수·id·경로·모델·제목 앞 120자만 써요. auth.json은 열지 않아요.
import { createReadStream, existsSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createZstdDecompress } from 'node:zlib';
import type { AgentQuota, UsageResetCredits, UsageTokens, UsageWindow, UsageWindowKind } from '@mark42/protocol';
import { codexHome as defaultCodexHome, normalizePath } from '@mark42/protocol/paths';
import { AppServerClient, AppServerError } from '../indexers/codex-app-server.ts';
import { findCodexBinary } from '../indexers/codex-bin.ts';
import { CODEX_DB_READ, parseSource } from '../indexers/codex-sqlite.ts';
import { rootThread } from '../tasks/codexTasks.ts';
import { clipText, isRec, num, str, type Rec } from '../tasks/common.ts';
import { openReadDb, type ReadDb } from './sqliteWorker.ts';
import { QUOTA_SNAPSHOT_MIN_GAP_MS } from './store.ts';
import { cleanModel, cursorKeyPages, type QuotaReader, type UsageCursor, type UsageHourRow, type UsageScanContext, type UsageScanner } from './types.ts';

export interface CodexUsageOptions {
  /** CODEX_HOME 또는 ~/.codex */
  codexHome?: string;
  /** codex 실행 파일(없으면 codex-bin.ts로 찾기) — 2단계 서버 조회용 */
  codexBin?: string;
  /** codex 실행 파일을 찾을 확장 폴더(Mk42 확장 폴더 포함) — 기본 [~/.vscode/extensions, ~/.mk42/extensions] */
  extensionsDirs?: string[];
  now?: () => number;
  log?: (m: string) => void;
}

/** 시험에서 조절할 수 있는 내부 값 */
export const CODEX_USAGE_TUNING = {
  /** 한 번에 읽는 크기(.jsonl) */
  chunkBytes: 1024 * 1024,
  /** 이보다 긴 줄은 건너뛰어요(큰 도구 결과) */
  maxLineBytes: 8 * 1024 * 1024,
  /** 이만큼 처리할 때마다 이벤트 루프를 놓아줘요 */
  yieldBytes: 2 * 1024 * 1024,
  /** passive: 최근 rollout 꼬리 크기(못 찾으면 tailMaxBytes까지 넓혀요) */
  tailBytes: 256 * 1024,
  tailMaxBytes: 2 * 1024 * 1024,
  /** passive: 이보다 큰 .zst는 풀지 않아요 */
  passiveZstMaxBytes: 32 * 1024 * 1024,
  /** refresh 전체 한도 */
  refreshTimeoutMs: 25_000,
  /** 스레드 하나의 한도 스냅숏을 이만큼씩 나눠 써요(사이마다 이벤트 루프를 놓아줘요) */
  snapshotBatch: 64,
  /** threads 표를 이만큼씩 나눠 읽어요(사이마다 이벤트 루프를 놓아줘요) */
  threadPageRows: 200,
  /** 사라진 스레드의 커서 정리 간격 */
  pruneEveryMs: 30 * 60 * 1000,
};

/** 사용량 리더가 app-server에 보낼 수 있는 메서드 — 이것만 */
export const CODEX_USAGE_METHODS = ['initialize', 'account/rateLimits/read'] as const;

const TITLE_MAX = 120;
const STALE_MS = 6 * 60 * 60 * 1000;
const TOKEN_COUNT = Buffer.from('"token_count"');
/** rollout 커서 키 접두사 — 스레드 id로 둬요(보관하면 rollout 경로가 archived_sessions로 바뀌어도 이어 세요) */
const CURSOR_THREAD = 'codex:thread:';
/** 옛 커서 키(rollout 경로) — 보이면 스레드 id 키로 옮겨요 */
const CURSOR_ROLLOUT_OLD = 'codex:rollout:';
const TURN_CONTEXT = Buffer.from('"turn_context"');

// ---- 토큰 누계

/** [input, cached_input, cache_write_input, output, reasoning_output] */
export type CodexTotals = [number, number, number, number, number];

/** total_token_usage·last_token_usage(snake/camel) → 누계 배열. 수가 하나도 없으면 undefined */
export function readCodexTotals(v: unknown): CodexTotals | undefined {
  if (!isRec(v)) return undefined;
  const f = (a: string, b: string) => num(v[a]) ?? num(v[b]);
  const input = f('input_tokens', 'inputTokens');
  const output = f('output_tokens', 'outputTokens');
  if (input === undefined && output === undefined) return undefined;
  return [
    Math.max(0, input ?? 0),
    Math.max(0, f('cached_input_tokens', 'cachedInputTokens') ?? 0),
    Math.max(0, f('cache_write_input_tokens', 'cacheWriteInputTokens') ?? 0),
    Math.max(0, output ?? 0),
    Math.max(0, f('reasoning_output_tokens', 'reasoningOutputTokens') ?? 0),
  ];
}

/**
 * 직전 누계(prev)와 이번 누계(total)로 이번 몫을 구해요.
 * - prev가 없거나 어느 값이 줄었으면(새로 시작) 기준을 모르니 last_token_usage(있고 total 안이면) 아니면 total 전체.
 *   포크·이어 하기로 누계가 다른 파일에서 넘어온 경우 total 전체를 세면 두 번 세져서 last를 먼저 써요.
 */
export function codexDelta(prev: CodexTotals | undefined, total: CodexTotals, last: CodexTotals | undefined): CodexTotals {
  const restart = !prev || total.some((v, i) => v < prev[i]!);
  if (!restart) return total.map((v, i) => v - prev[i]!) as CodexTotals;
  if (last && last.every((v, i) => v <= total[i]!)) return last;
  return total;
}

/** 누계 차이 → UsageTokens(input은 캐시 읽기를 뺀 값) */
export function codexTokens(d: CodexTotals): UsageTokens {
  const [input, cached, cacheWrite, output, reasoning] = d;
  const any = d.some((v) => v > 0);
  return { input: Math.max(0, input - cached), cacheRead: cached, cacheWrite, output, reasoning, requests: any ? 1 : 0 };
}

// ---- 한도 스냅숏 해석(rollout rate_limits·app-server RateLimitSnapshot 공용)

function windowKind(minutes: number | undefined): UsageWindowKind {
  if (minutes === 300) return 'fiveHour';
  if (minutes !== undefined && minutes >= 1440) return 'weekly';
  return 'other';
}

/** 초(또는 ms)·ISO → ISO. 0·이상한 값은 undefined */
function isoFromEpoch(v: unknown): string | undefined {
  if (typeof v === 'string') {
    if (/^\d+(\.\d+)?$/.test(v)) return isoFromEpoch(Number(v));
    const ms = Date.parse(v);
    return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined;
  }
  const n = num(v);
  if (n === undefined || n <= 0) return undefined;
  const ms = n > 1e12 ? n : n * 1000;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function parseWindow(v: unknown): UsageWindow | undefined {
  if (!isRec(v)) return undefined;
  const used = num(v.used_percent) ?? num(v.usedPercent);
  if (used === undefined) return undefined;
  const minutes = num(v.window_minutes) ?? num(v.windowMinutes) ?? num(v.windowDurationMins) ?? num(v.window_duration_mins);
  const w: UsageWindow = { kind: windowKind(minutes), usedPercent: used };
  const resets = isoFromEpoch(v.resets_at ?? v.resetsAt);
  if (resets) w.resetsAt = resets;
  if (minutes !== undefined) w.windowMinutes = minutes;
  return w;
}

/** 한도 창 중 하나라도 resetsAt이 지났거나 확인한 지 6시간이 넘었으면 stale */
export function quotaIsStale(q: Pick<AgentQuota, 'windows' | 'observedAt'>, now: number): boolean {
  const at = q.observedAt ? Date.parse(q.observedAt) : NaN;
  if (!Number.isFinite(at) || now - at > STALE_MS) return true;
  return q.windows.some((w) => w.resetsAt !== undefined && Date.parse(w.resetsAt) < now);
}

/**
 * RateLimitSnapshot(rollout의 snake_case·app-server의 camelCase) → AgentQuota.
 * limit_id가 'codex'가 아니면(예: 'premium') undefined — 없으면 codex로 봐요. 창이 하나도 없어도 undefined.
 */
export function parseCodexRateLimits(v: unknown, source: AgentQuota['source'], observedAt: string, now: number): AgentQuota | undefined {
  if (!isRec(v)) return undefined;
  const limitId = str(v.limit_id) ?? str(v.limitId);
  if (limitId !== undefined && limitId !== 'codex') return undefined;
  const windows: UsageWindow[] = [];
  for (const k of ['primary', 'secondary'] as const) {
    const w = parseWindow(v[k]);
    if (w) windows.push(w);
  }
  if (windows.length === 0) return undefined;
  const q: AgentQuota = { agent: 'codex', source, observedAt, windows, stale: false };
  const plan = str(v.plan_type) ?? str(v.planType);
  if (plan) q.plan = clipText(plan, 60);
  const credits = v.credits;
  if (isRec(credits)) {
    const has = credits.has_credits ?? credits.hasCredits;
    const unlimited = credits.unlimited === true;
    const balance = unlimited ? 'unlimited' : (str(credits.balance) ?? (num(credits.balance) !== undefined ? String(num(credits.balance)) : undefined));
    q.extra = { kind: 'credits', ...(typeof has === 'boolean' || unlimited ? { enabled: has === true || unlimited } : {}), ...(balance ? { balance: clipText(balance, 40) } : {}) };
  }
  q.stale = quotaIsStale(q, now);
  return q;
}

/**
 * app-server account/rateLimits/read 응답 → AgentQuota(source codexAccount).
 * rateLimitsByLimitId.codex(없으면 rateLimits)를 쓰고, 리셋권은 개수·가장 빠른 만료·제목만 꺼내요. accountId 등 계정 값은 버려요.
 */
export function parseAccountRateLimits(res: unknown, now: number): AgentQuota {
  if (!isRec(res)) throw new Error('account/rateLimits/read: unexpected response');
  const byId = isRec(res.rateLimitsByLimitId) ? res.rateLimitsByLimitId : undefined;
  const snap = byId && isRec(byId.codex) ? byId.codex : res.rateLimits;
  const observedAt = new Date(now).toISOString();
  let q = parseCodexRateLimits(isRec(snap) ? { ...snap, limitId: undefined, limit_id: undefined } : snap, 'codexAccount', observedAt, now);
  if (!q) q = { agent: 'codex', source: 'codexAccount', observedAt, windows: [], stale: false };
  const rc = res.rateLimitResetCredits;
  if (isRec(rc)) {
    const credits: UsageResetCredits = { available: Math.max(0, Math.floor(num(rc.availableCount) ?? num(rc.available_count) ?? 0)) };
    const list = Array.isArray(rc.credits) ? rc.credits.filter(isRec) : [];
    let next: number | undefined;
    const titles: string[] = [];
    for (const c of list) {
      if (str(c.status) !== 'available') continue;
      const exp = isoFromEpoch(c.expiresAt ?? c.expires_at);
      if (exp) {
        const ms = Date.parse(exp);
        if (next === undefined || ms < next) next = ms;
      }
      const t = str(c.title);
      if (t) {
        const tt = clipText(t, 80);
        if (!titles.includes(tt) && titles.length < 5) titles.push(tt);
      }
    }
    if (next !== undefined) credits.nextExpiresAt = new Date(next).toISOString();
    if (titles.length > 0) credits.titles = titles;
    q.resetCredits = credits;
  }
  return q;
}

function quotaSig(q: AgentQuota): string {
  return JSON.stringify([q.plan, q.windows.map((w) => [w.kind, Math.round(w.usedPercent), w.resetsAt])]);
}

// ---- 파일 찾기

/** `<home>/<prefix>_<N>.sqlite` 중 번호가 가장 높은 것 */
async function highestDb(home: string, prefix: string): Promise<string | undefined> {
  let names: string[];
  try {
    names = await readdir(home);
  } catch {
    return undefined;
  }
  const re = new RegExp(`^${prefix}_(\\d+)\\.sqlite$`);
  let best: { n: number; name: string } | undefined;
  for (const name of names) {
    const m = re.exec(name);
    if (m && (!best || Number(m[1]) > best.n)) best = { n: Number(m[1]), name };
  }
  return best ? join(home, best.name) : undefined;
}

/**
 * Codex DB를 읽기 전용으로 열어요. 읽기 전용 연결도 WAL DB에 -wal·-shm이 없으면 만들어 남겨요(SQLite 3.22+) —
 * 에이전트 홈에 쓰지 않으려고 -wal이 없으면(Codex가 열고 있지 않음) immutable로 열어요. 있으면 Codex가 쓰는 중이라 보통처럼.
 */
export function openCodexDbRead(path: string): DatabaseSync {
  if (existsSync(`${path}-wal`)) return new DatabaseSync(path, CODEX_DB_READ);
  const u = pathToFileURL(path);
  u.searchParams.set('immutable', '1');
  return new DatabaseSync(u, CODEX_DB_READ);
}

/**
 * openCodexDbRead와 같은 규칙(-wal이 없으면 immutable)으로, 열기·읽기는 worker에서(sqliteWorker.ts) — state·thread_history DB는
 * 수십 MB라 차가운 디스크에서 동기로 열고 훑으면 데몬이 멈춰요.
 */
export async function openCodexReadDb(path: string): Promise<ReadDb> {
  if (existsSync(`${path}-wal`)) return openReadDb(path, CODEX_DB_READ);
  const u = pathToFileURL(path);
  u.searchParams.set('immutable', '1');
  return openReadDb(u, CODEX_DB_READ);
}

async function hasTable(db: ReadDb, name: string): Promise<boolean> {
  return (await db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)) !== undefined;
}

async function columns(db: ReadDb, table: string): Promise<Set<string>> {
  return new Set((await db.all(`PRAGMA table_info(${table})`)).map((c) => String(c.name)));
}

interface ThreadInfo {
  id: string;
  /** 정규화 경로, .zst 꼬리 없이 */
  rollout: string;
  cwd?: string;
  model?: string;
  title?: string;
  createdMs?: number;
  updatedMs?: number;
  /** source가 서브에이전트(부모 링크가 없어도 — 예: `{"subagent":{"other":"guardian"}}`) */
  sub?: boolean;
}

function msCol(r: Rec, ms: string, sec: string): number | undefined {
  const a = num(r[ms]);
  if (a !== undefined) return a;
  const b = num(r[sec]);
  return b !== undefined ? b * 1000 : undefined;
}

/**
 * threads 표(열은 런타임 확인) + 부모 링크(source JSON·thread_spawn_edges).
 * 읽기는 worker에서 해요. 받은 줄을 다듬는 일(source JSON 등)은 이 스레드라 rowid 순으로 나눠 받고 사이마다 yieldNow를 불러요.
 */
export async function readCodexUsageThreads(dbPath: string, yieldNow?: () => Promise<void>): Promise<{ threads: ThreadInfo[]; parentOf: Map<string, string> }> {
  const db = await openCodexReadDb(dbPath);
  try {
    if (!(await hasTable(db, 'threads'))) return { threads: [], parentOf: new Map() };
    const cols = await columns(db, 'threads');
    if (!cols.has('id') || !cols.has('rollout_path')) return { threads: [], parentOf: new Map() };
    const want = ['id', 'rollout_path', 'cwd', 'model', 'source', 'created_at_ms', 'created_at', 'updated_at_ms', 'updated_at'].filter((c) => cols.has(c));
    // 제목은 앞부분만 — exec 스레드는 프롬프트 전문이 title에 들어 있어요(codex-sqlite.ts TEXT_PREFIX 참고)
    const text = ['name', 'title'].filter((c) => cols.has(c)).map((c) => `substr("${c}", 1, 400) AS "${c}"`);
    const sel = [...want.map((c) => `"${c}"`), ...text].join(', ');
    // 간선이 source JSON보다 먼저예요
    const parentOf = new Map<string, string>();
    if (await hasTable(db, 'thread_spawn_edges')) {
      const ecols = await columns(db, 'thread_spawn_edges');
      if (ecols.has('parent_thread_id') && ecols.has('child_thread_id')) {
        for (const e of await db.all('SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges')) {
          const c = str(e.child_thread_id);
          const p = str(e.parent_thread_id);
          if (c && p && c !== p) parentOf.set(c, p);
        }
      }
    }
    const threads: ThreadInfo[] = [];
    const sourceParent: [string, string][] = [];
    const take = (rows: Rec[]) => {
      for (const r of rows) {
        const id = str(r.id);
        const rp = str(r.rollout_path);
        if (!id || !rp) continue;
        const t: ThreadInfo = { id, rollout: normalizePath(rp).replace(/\.zst$/i, '') };
        const cwd = str(r.cwd);
        if (cwd) t.cwd = normalizePath(cwd);
        const model = cleanModel(str(r.model));
        if (model) t.model = model;
        const title = str(r.name) ?? str(r.title);
        if (title) {
          const c = clipText(title, TITLE_MAX);
          if (c) t.title = c;
        }
        const cr = msCol(r, 'created_at_ms', 'created_at');
        if (cr !== undefined) t.createdMs = cr;
        const up = msCol(r, 'updated_at_ms', 'updated_at');
        if (up !== undefined) t.updatedMs = up;
        const src = parseSource(r.source);
        if (src.isSubagent) t.sub = true;
        if (src.parentId && src.parentId !== id) sourceParent.push([id, src.parentId]);
        threads.push(t);
      }
    };
    let paged = true;
    try {
      await db.get('SELECT rowid FROM threads LIMIT 1');
    } catch {
      paged = false; // WITHOUT ROWID 표 — 한 번에
    }
    if (!paged) take(await db.all(`SELECT ${sel} FROM threads`));
    else {
      const page = `SELECT rowid AS "__r", ${sel} FROM threads WHERE rowid > ? ORDER BY rowid LIMIT ?`;
      let after: number | undefined = Number.MIN_SAFE_INTEGER;
      while (after !== undefined) {
        const rows = await db.all(page, after, CODEX_USAGE_TUNING.threadPageRows);
        take(rows);
        if (rows.length < CODEX_USAGE_TUNING.threadPageRows) break;
        after = num(rows[rows.length - 1]!.__r);
        if (yieldNow) await yieldNow();
      }
    }
    for (const [id, p] of sourceParent) if (!parentOf.has(id)) parentOf.set(id, p);
    return { threads, parentOf };
  } finally {
    await db.close();
  }
}

// ---- 줄 읽기(.jsonl 덧붙은 부분·.zst 전체 공용)

interface LineReadResult {
  /** 다 읽은 줄 경계(푼 바이트 기준) */
  offset: number;
  /** 긴 줄을 건너뛰는 중 */
  skipping: boolean;
  /** 원본에서 받은 끝 위치 */
  end: number;
}

/**
 * chunks(위치 startPos부터 이어지는 바이트)를 줄로 나눠 onLine을 불러요. skipUntil 앞 바이트는 버려요(줄 경계여야 해요).
 * eofIsLineEnd면 끝의 개행 없는 줄도 줄로 봐요(끝난 .zst). 멈춰야 하면(ctx.aborted) undefined.
 */
async function readLines(
  chunks: AsyncIterable<Buffer>,
  startPos: number,
  skipUntil: number,
  skipping0: boolean,
  eofIsLineEnd: boolean,
  onLine: (line: Buffer) => void,
  ctx: Pick<UsageScanContext, 'yieldNow' | 'aborted'> | undefined,
): Promise<LineReadResult | undefined> {
  let pos = startPos;
  let consumed = Math.max(startPos, skipUntil);
  let skipping = skipping0;
  let carry: Buffer[] = [];
  let carryLen = 0;
  let sinceYield = 0;
  for await (const raw of chunks) {
    let chunk: Buffer = raw;
    if (pos + chunk.length <= skipUntil) {
      pos += chunk.length;
      continue;
    }
    if (pos < skipUntil) {
      chunk = chunk.subarray(skipUntil - pos);
      pos = skipUntil;
    }
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(0x0a, start);
      if (nl < 0) break;
      if (skipping) skipping = false;
      else {
        const piece = chunk.subarray(start, nl);
        onLine(carryLen > 0 ? Buffer.concat([...carry, piece]) : piece);
      }
      carry = [];
      carryLen = 0;
      start = nl + 1;
      consumed = pos + start;
    }
    if (start < chunk.length && !skipping) {
      const rest = Buffer.from(chunk.subarray(start));
      carry.push(rest);
      carryLen += rest.length;
      if (carryLen > CODEX_USAGE_TUNING.maxLineBytes) {
        carry = [];
        carryLen = 0;
        skipping = true;
      }
    }
    pos += chunk.length;
    if (skipping) consumed = pos;
    sinceYield += chunk.length;
    if (ctx && sinceYield >= CODEX_USAGE_TUNING.yieldBytes) {
      sinceYield = 0;
      await ctx.yieldNow();
      if (ctx.aborted) return undefined;
    }
  }
  if (eofIsLineEnd) {
    if (carryLen > 0 && !skipping) onLine(Buffer.concat(carry));
    consumed = pos;
    skipping = false;
  }
  return { offset: consumed, skipping, end: pos };
}

async function* fileChunks(file: string, from: number, to: number): AsyncGenerator<Buffer> {
  const fh = await open(file, 'r');
  try {
    let pos = from;
    while (pos < to) {
      const len = Math.min(CODEX_USAGE_TUNING.chunkBytes, to - pos);
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await fh.read(buf, 0, len, pos);
      if (bytesRead === 0) break;
      pos += bytesRead;
      yield buf.subarray(0, bytesRead);
    }
  } finally {
    await fh.close();
  }
}

async function* zstChunks(file: string): AsyncGenerator<Buffer> {
  const rs = createReadStream(file, { highWaterMark: 1024 * 1024 });
  const dec = createZstdDecompress({ chunkSize: 256 * 1024 });
  rs.on('error', (e) => dec.destroy(e));
  rs.pipe(dec);
  try {
    for await (const c of dec) yield c as Buffer;
  } finally {
    rs.destroy();
    dec.destroy();
  }
}

function parseIf(line: Buffer): Rec | undefined {
  const t = line.toString('utf8').trim();
  if (!t.startsWith('{')) return undefined;
  try {
    const v: unknown = JSON.parse(t);
    return isRec(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

// ---- 스캐너

/** 커서 state — 작게(직전 누계·모델·cwd 정도) */
interface RolloutState {
  /** 직전 total_token_usage */
  t?: CodexTotals;
  /** 마지막 turn_context 모델·cwd */
  m?: string;
  c?: string;
  /** 긴 줄 건너뛰는 중 */
  sk?: boolean;
  /** 이 커서가 .zst(끝난 파일)를 다 읽은 것 */
  z?: boolean;
  /** 읽을 때의 threads.updated_at(ms) — 끝난 파일은 이게 같으면 stat도 안 해요 */
  u?: number;
  /** 마지막으로 읽은 rollout 경로(정규화, .zst 꼬리 없이) — 사라진 스레드 정리 때 파일이 남았는지 봐요 */
  p?: string;
  /** 풀다 깨진 .zst의 size·mtime — 이 값이 그대로면 다시 풀지 않아요 */
  bad?: { s: number; mt: number };
}

interface HistoryState {
  /** 이미 본 가장 늦은 턴 시각(ms) */
  at?: number;
}

function rolloutState(v: unknown): RolloutState {
  if (!isRec(v)) return {};
  const o: RolloutState = {};
  if (Array.isArray(v.t) && v.t.length === 5 && v.t.every((x) => typeof x === 'number')) o.t = v.t as CodexTotals;
  if (typeof v.m === 'string') o.m = v.m;
  if (typeof v.c === 'string') o.c = v.c;
  if (v.sk === true) o.sk = true;
  if (v.z === true) o.z = true;
  if (typeof v.u === 'number') o.u = v.u;
  if (typeof v.p === 'string') o.p = v.p;
  if (isRec(v.bad) && typeof v.bad.s === 'number' && typeof v.bad.mt === 'number') o.bad = { s: v.bad.s, mt: v.bad.mt };
  return o;
}

/** zstd 풀기 오류(잘렸거나 깨진 프레임) — 파일 시스템 오류(잠김·사라짐)는 아니에요 */
function isDecodeError(e: unknown): boolean {
  const code = isRec(e) ? e.code : undefined;
  return typeof code === 'string' && /^(Z_|ZSTD_)/.test(code);
}

async function rolloutExists(p: string): Promise<boolean> {
  return (await statOrUndef(p)) !== undefined || (await statOrUndef(`${p}.zst`)) !== undefined;
}

function msOfTimestamp(v: unknown): number | undefined {
  if (typeof v !== 'string') return undefined;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : undefined;
}

/** rollout 한 덩어리를 읽어 모은 것 */
class RolloutAccumulator {
  readonly rows = new Map<string, UsageHourRow>();
  readonly snaps: AgentQuota[] = [];
  firstAt: number | undefined;
  lastAt: number | undefined;
  readonly sessionId: string;
  readonly sub: boolean;
  /** 이어 가는 상태(직전 누계·모델·cwd) — 읽으면서 바뀌어요 */
  readonly state: RolloutState;
  readonly fallback: { model?: string; cwd?: string };
  readonly now: number;
  #lastSnap: { at: number; sig: string } | undefined;
  #lastAt: number;

  constructor(sessionId: string, sub: boolean, state: RolloutState, fallback: { model?: string; cwd?: string }, fallbackAt: number, now: number) {
    this.sessionId = sessionId;
    this.sub = sub;
    this.state = state;
    this.fallback = fallback;
    this.now = now;
    this.#lastAt = fallbackAt;
  }

  line(buf: Buffer): void {
    if (buf.indexOf(TOKEN_COUNT) >= 0) {
      const r = parseIf(buf);
      if (r && r.type === 'event_msg' && isRec(r.payload) && r.payload.type === 'token_count') this.#tokenCount(r, r.payload);
    } else if (buf.indexOf(TURN_CONTEXT) >= 0) {
      const r = parseIf(buf);
      if (r && r.type === 'turn_context' && isRec(r.payload)) {
        const m = cleanModel(str(r.payload.model));
        if (m) this.state.m = m;
        const c = str(r.payload.cwd);
        if (c) this.state.c = normalizePath(c);
      }
    }
  }

  #tokenCount(r: Rec, p: Rec): void {
    const at = msOfTimestamp(r.timestamp) ?? this.#lastAt;
    this.#lastAt = at;
    const info = p.info;
    if (isRec(info)) {
      const total = readCodexTotals(info.total_token_usage ?? info.totalTokenUsage);
      if (total) {
        const d = codexDelta(this.state.t, total, readCodexTotals(info.last_token_usage ?? info.lastTokenUsage));
        this.state.t = total;
        const tokens = codexTokens(d);
        if (tokens.requests > 0) this.#add(at, tokens);
      }
    }
    const q = parseCodexRateLimits(p.rate_limits ?? p.rateLimits, 'codexRollout', new Date(at).toISOString(), this.now);
    if (q) {
      // 저장소도 10분·같은 값이면 건너뛰지만, 응답마다 있어서 여기서 먼저 걸러요
      const sig = quotaSig(q);
      const last = this.#lastSnap;
      if (!last || (at > last.at && (sig !== last.sig || at - last.at >= QUOTA_SNAPSHOT_MIN_GAP_MS))) {
        this.snaps.push(q);
        this.#lastSnap = { at, sig };
      }
    }
  }

  #add(at: number, t: UsageTokens): void {
    const model = this.state.m ?? this.fallback.model;
    const cwd = this.state.c ?? this.fallback.cwd;
    const hour = Math.floor(at / 3_600_000);
    const key = `${hour}|${model ?? ''}|${cwd ?? ''}`;
    let row = this.rows.get(key);
    if (!row) {
      row = {
        agent: 'codex',
        at: hour * 3_600_000,
        sessionId: this.sessionId,
        ...(this.sub ? { sub: true } : {}),
        ...(model ? { model } : {}),
        ...(cwd ? { cwd } : {}),
        tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, requests: 0 },
      };
      this.rows.set(key, row);
    }
    const x = row.tokens;
    x.input += t.input;
    x.cacheRead += t.cacheRead;
    x.cacheWrite += t.cacheWrite;
    x.output += t.output;
    x.reasoning += t.reasoning;
    x.requests += t.requests;
    if (this.firstAt === undefined || at < this.firstAt) this.firstAt = at;
    if (this.lastAt === undefined || at > this.lastAt) this.lastAt = at;
  }
}

async function statOrUndef(p: string): Promise<{ size: number; mtimeMs: number } | undefined> {
  try {
    const s = await stat(p);
    return s.isFile() ? { size: s.size, mtimeMs: s.mtimeMs } : undefined;
  } catch {
    return undefined;
  }
}

/** usageLimitExceeded로 실패한 턴인지 — error_json의 codexErrorInfo만 봐요(메시지 문장은 남기지 않아요) */
function isUsageLimitError(json: unknown): boolean {
  if (typeof json !== 'string' || !json.includes('usageLimitExceeded')) return false;
  try {
    const o: unknown = JSON.parse(json);
    if (!isRec(o)) return false;
    const info = o.codexErrorInfo ?? o.codex_error_info;
    if (info === 'usageLimitExceeded') return true;
    return isRec(info) && 'usageLimitExceeded' in info;
  } catch {
    return false;
  }
}

function epochMs(v: unknown): number | undefined {
  const n = num(v);
  if (n === undefined || n <= 0) return undefined;
  return n > 1e12 ? n : n * 1000;
}

export function createCodexUsageScanner(opts: CodexUsageOptions = {}): UsageScanner {
  const home = opts.codexHome ?? defaultCodexHome();
  const log = opts.log ?? (() => {});
  /** 읽기 오류(스레드 id·'state'·'history' → 마지막 문장) — 같은 오류는 한 번만 남겨요 */
  const readErrors = new Map<string, string>();
  let lastPruneAt = -Infinity;

  function readFailed(key: string, what: string, e: unknown): void {
    const m = e instanceof Error ? e.message : String(e);
    if (readErrors.get(key) === m) return;
    readErrors.set(key, m);
    log(`codex usage: ${what}: ${m}`);
  }

  // 저장소(UsageStore) 오류는 잡지 않아요 — 스캐너 밖(service runScan)으로 나가야 indexing.errors에 보이고, 커서 없이 매번 다시 푸는 일이 없어요.
  // 잡는 건 Codex 쪽 파일·DB를 읽다 난 오류뿐이에요.
  async function scanRollouts(ctx: UsageScanContext): Promise<void> {
    const dbPath = await highestDb(home, 'state');
    if (!dbPath) return;
    let list: Awaited<ReturnType<typeof readCodexUsageThreads>>;
    try {
      list = await readCodexUsageThreads(dbPath, () => ctx.yieldNow());
    } catch (e) {
      readFailed('state', `cannot read ${dbPath}`, e);
      return;
    }
    readErrors.delete('state');
    const byId = new Map(list.threads.map((t) => [t.id, t]));
    // 마지막으로 움직인 순서대로 — 한도 스냅숏이 대체로 시간순으로 들어가게(저장소는 같은 출처의 직전보다 이른 스냅숏을 버려요).
    // 여러 스레드가 겹쳐 돈 시간대의 스냅숏 일부는 버려지지만, 같은 계정 한도라 서로 겹치는 값이에요
    const threads = [...list.threads].sort((a, b) => (a.updatedMs ?? a.createdMs ?? 0) - (b.updatedMs ?? b.createdMs ?? 0));
    const total = threads.length;
    let done = 0;
    ctx.progress({ filesDone: 0, filesTotal: total });
    for (const th of threads) {
      if (ctx.aborted) return;
      await scanThread(ctx, th, byId, list.parentOf);
      done++;
      if (done % 25 === 0 || done === total) ctx.progress({ filesDone: done, filesTotal: total });
      // 스레드마다 불러요 — 안 바뀐 스레드는 커서만 보고 바로 넘어가 25개를 몰아도 길지 않지만, 색인이 캐시 밖이면 달라요(서비스가 8ms로 잘라요)
      await ctx.yieldNow();
    }
    if (total > 0 && ctx.now - lastPruneAt >= CODEX_USAGE_TUNING.pruneEveryMs) {
      lastPruneAt = ctx.now;
      await pruneCursors(ctx, list.threads);
    }
  }

  /**
   * 사라진 스레드의 커서를 지워요. 목록에 없어도 rollout 파일이 남아 있으면 그대로 둬요
   * (state DB가 바뀌는 중이라 잠깐 덜 보였을 수 있어요 — 그때 지우면 다시 나타날 때 두 번 세요).
   */
  async function pruneCursors(ctx: UsageScanContext, threads: readonly ThreadInfo[]): Promise<void> {
    const ids = new Set(threads.map((t) => t.id));
    const gone: string[] = [];
    for await (const keys of cursorKeyPages(ctx, CURSOR_THREAD)) {
      for (const k of keys) {
        if (ids.has(k.slice(CURSOR_THREAD.length))) continue;
        const p = rolloutState(ctx.store.getCursor(k)?.state).p;
        if (p && (await rolloutExists(p))) continue;
        gone.push(k);
      }
    }
    // 옛 경로 키 — 지금 스레드 몫은 scanThread가 이미 옮겼으니, 남은 건 옮겨진(보관된) 파일이나 지운 스레드 몫이에요
    for await (const keys of cursorKeyPages(ctx, CURSOR_ROLLOUT_OLD)) {
      for (const k of keys) {
        if (await rolloutExists(k.slice(CURSOR_ROLLOUT_OLD.length))) continue;
        gone.push(k);
      }
    }
    if (gone.length === 0 || ctx.aborted) return;
    ctx.store.transaction(() => {
      for (const k of gone) ctx.store.deleteCursor(k);
    });
  }

  /** 스레드 id 키가 없으면 옛 경로 키(codex:rollout:<경로>)를 찾아 옮겨요 */
  function migrateCursor(ctx: UsageScanContext, th: ThreadInfo, key: string): UsageCursor | undefined {
    const oldKey = `${CURSOR_ROLLOUT_OLD}${th.rollout}`;
    const old = ctx.store.getCursor(oldKey);
    if (!old) return undefined;
    const moved: UsageCursor = { ...old, state: { ...rolloutState(old.state), p: th.rollout } };
    ctx.store.transaction(() => {
      ctx.store.setCursor(key, moved);
      ctx.store.deleteCursor(oldKey);
    });
    return moved;
  }

  async function scanThread(ctx: UsageScanContext, th: ThreadInfo, byId: ReadonlyMap<string, ThreadInfo>, parentOf: ReadonlyMap<string, string>): Promise<void> {
    const key = `${CURSOR_THREAD}${th.id}`;
    const cur = ctx.store.getCursor(key) ?? migrateCursor(ctx, th, key);
    const st0 = rolloutState(cur?.state);
    // 끝난(.zst) 파일을 다 읽었고 스레드가 그 뒤로 안 바뀌었으면 stat도 안 해요
    if (cur && st0.z && th.updatedMs !== undefined && st0.u === th.updatedMs) {
      if (st0.p !== th.rollout) ctx.store.setCursor(key, { ...cur, state: { ...st0, p: th.rollout } });
      return;
    }
    const plain = await statOrUndef(th.rollout);
    const zst = plain ? undefined : await statOrUndef(`${th.rollout}.zst`);
    const fst = plain ?? zst;
    if (!fst) return;
    const isZst = !plain;
    // 풀다 깨졌던 .zst — 파일이 바뀌기 전에는 다시 풀지 않아요
    if (isZst && st0.bad && st0.bad.s === fst.size && st0.bad.mt === fst.mtimeMs) return;
    if (cur && cur.size === fst.size && cur.mtimeMs === fst.mtimeMs && !!st0.z === isZst) {
      const u = isZst && th.updatedMs !== undefined ? th.updatedMs : st0.u;
      if (u !== st0.u || st0.p !== th.rollout) ctx.store.setCursor(key, { ...cur, state: { ...st0, ...(u !== undefined ? { u } : {}), p: th.rollout } });
      return;
    }
    let offset = cur?.offset ?? 0;
    let state: RolloutState = { ...st0 };
    delete state.bad;
    // .jsonl이 줄었거나 mtime이 거꾸로면 처음부터(새로 쓴 파일)
    if (cur && !isZst && !st0.z && (fst.size < cur.offset || fst.mtimeMs < cur.mtimeMs)) {
      offset = 0;
      state = {};
    }
    const sessionId = rootThread(th.id, parentOf);
    const root = byId.get(sessionId);
    const acc = new RolloutAccumulator(
      sessionId,
      // 부모 링크가 없는 서브에이전트(guardian 등)는 자기 id가 뿌리지만 서브에이전트 몫이에요
      th.sub === true || sessionId !== th.id,
      { m: state.m, c: state.c, t: state.t },
      { model: th.model, cwd: th.cwd },
      th.updatedMs ?? fst.mtimeMs,
      ctx.now,
    );
    const onLine = (b: Buffer) => acc.line(b);
    let res: LineReadResult | undefined;
    try {
      if (isZst) {
        // 끝난 파일 — 처음부터 풀되 이미 읽은(.jsonl 시절 포함) offset 앞은 버려요
        res = await readLines(zstChunks(`${th.rollout}.zst`), 0, offset, !st0.z && st0.sk === true && offset > 0, true, onLine, ctx);
        if (res && res.end < offset) log(`codex usage: ${th.rollout}.zst is shorter than the cursor; kept the cursor`);
      } else {
        if (fst.size <= offset) {
          ctx.store.setCursor(key, { size: fst.size, mtimeMs: fst.mtimeMs, offset, state: { ...state, p: th.rollout } });
          return;
        }
        res = await readLines(fileChunks(th.rollout, offset, fst.size), offset, offset, state.sk === true, false, onLine, ctx);
      }
    } catch (e) {
      if (isZst && isDecodeError(e)) {
        // 잘렸거나 깨진 .zst — size·mtime을 적어 두고 바뀔 때까지 건너뛰어요(로그도 이때 한 번). 읽던 offset·누계는 그대로 둬요
        log(`codex usage: ${th.rollout}.zst cannot be decompressed (${String((e as { code?: unknown }).code)}); skipped until the file changes`);
        const mark: RolloutState = { ...st0, bad: { s: fst.size, mt: fst.mtimeMs }, p: th.rollout };
        ctx.store.setCursor(key, cur ? { ...cur, state: mark } : { size: 0, mtimeMs: 0, offset: 0, state: mark });
        readErrors.delete(th.id);
        return;
      }
      // 읽는 중 사라졌거나 잠김 — 커서는 그대로, 다음 번에(같은 오류는 한 번만 로그)
      readFailed(th.id, th.rollout, e);
      return;
    }
    readErrors.delete(th.id);
    if (!res) return; // 멈춤 — 이 파일 몫은 쓰지 않았어요(다음에 같은 자리부터)
    const next: RolloutState = {};
    if (acc.state.t) next.t = acc.state.t;
    if (acc.state.m) next.m = acc.state.m;
    if (acc.state.c) next.c = acc.state.c;
    if (!isZst && res.skipping) next.sk = true;
    if (isZst) next.z = true;
    if (th.updatedMs !== undefined) next.u = th.updatedMs;
    next.p = th.rollout;
    const newOffset = isZst ? Math.max(res.offset, offset) : res.offset;
    // 한도 스냅숏은 먼저 묶음마다 따로 써요 — 긴 스레드는 수백 개라 한 transaction이면 수십 ms 멈춰요.
    // 같은 (출처, 시각)은 덮어써서 여기서 멈췄다 다시 읽어도 두 번 들어가지 않아요(합계는 아래 커서와 같은 transaction이에요)
    const snapBatch = Math.max(1, CODEX_USAGE_TUNING.snapshotBatch);
    for (let i = 0; i < acc.snaps.length; i += snapBatch) {
      if (ctx.aborted) return;
      const part = acc.snaps.slice(i, i + snapBatch);
      ctx.store.transaction(() => {
        for (const q of part) ctx.store.addQuotaSnapshot(q);
      });
      await ctx.yieldNow();
    }
    ctx.store.transaction(() => {
      ctx.store.addUsage([...acc.rows.values()]);
      if (acc.rows.size > 0 || !cur) {
        const meta = root ?? th;
        ctx.store.upsertSession({
          agent: 'codex',
          sessionId,
          ...(meta.cwd ? { cwd: meta.cwd } : {}),
          ...(root?.title ? { title: root.title } : {}),
          ...(acc.firstAt !== undefined || root?.createdMs !== undefined ? { firstAt: Math.min(acc.firstAt ?? Infinity, root?.createdMs ?? Infinity) } : {}),
          ...(acc.lastAt !== undefined ? { lastAt: acc.lastAt } : {}),
        });
      }
      ctx.store.setCursor(key, { size: fst.size, mtimeMs: fst.mtimeMs, offset: newOffset, state: next });
    });
  }

  async function scanLimitEvents(ctx: UsageScanContext): Promise<void> {
    const dbPath = await highestDb(home, 'thread_history');
    if (!dbPath) return;
    const a = await statOrUndef(dbPath);
    if (!a) return;
    const w = await statOrUndef(`${dbPath}-wal`);
    const key = `codex:history:${normalizePath(dbPath)}`;
    const cur = ctx.store.getCursor(key);
    const size = a.size + (w?.size ?? 0);
    const mtimeMs = Math.max(a.mtimeMs, w?.mtimeMs ?? 0);
    if (cur && cur.size === size && cur.mtimeMs === mtimeMs) return;
    const since = isRec(cur?.state) ? (num((cur.state as HistoryState).at) ?? 0) : 0;
    const hits: number[] = [];
    let maxAt = since;
    // Codex DB 읽기만 잡아요(잠김·모양 바뀜) — 아래 저장소 쓰기 오류는 밖으로 나가요
    try {
      const db = await openCodexReadDb(dbPath);
      try {
        if (!(await hasTable(db, 'thread_turns'))) return;
        const cols = await columns(db, 'thread_turns');
        if (!cols.has('status') || !cols.has('error_json')) return;
        const tcols = ['completed_at', 'started_at'].filter((c) => cols.has(c));
        if (tcols.length === 0) return;
        // 표 전체를 훑는 질의(LIKE) — worker에서 돌아요
        const rows = await db.all(`SELECT ${tcols.join(', ')}, error_json FROM thread_turns WHERE status = 'failed' AND error_json LIKE '%usageLimitExceeded%'`);
        for (const r of rows) {
          const at = epochMs(r.completed_at) ?? epochMs(r.started_at);
          if (at === undefined || at <= since) continue;
          if (!isUsageLimitError(r.error_json)) continue;
          hits.push(at);
          if (at > maxAt) maxAt = at;
        }
      } finally {
        await db.close();
      }
    } catch (e) {
      readFailed('history', 'limit events', e);
      return;
    }
    readErrors.delete('history');
    hits.sort((x, y) => x - y);
    // 그 시점의 한도 스냅숏(가장 가까운 앞의 것)에서 사용률이 가장 높은 창을 걸린 한도로 봐요
    // 걸린 시각마다 바로 앞(1분 여유, 8일 안)의 스냅숏 하나만 물어요 — 기간 전체 스냅숏을 읽어 풀면 수십 ms 멈춰요
    const snapAt = new Map<number, AgentQuota | undefined>();
    for (const at of hits) {
      snapAt.set(at, ctx.store.quotaSnapshotAt('codex', at + 60_000, 8 * 24 * 3_600_000)?.quota);
      await ctx.yieldNow();
    }
    ctx.store.transaction(() => {
      for (const at of hits) {
        const snap = snapAt.get(at);
        let best: UsageWindow | undefined;
        for (const wnd of snap?.windows ?? []) if (!best || wnd.usedPercent > best.usedPercent) best = wnd;
        const resetsAt = best?.resetsAt ? Date.parse(best.resetsAt) : undefined;
        ctx.store.addLimitEvent({
          agent: 'codex',
          kind: best?.kind ?? 'other',
          at,
          ...(resetsAt !== undefined && Number.isFinite(resetsAt) ? { resetsAt } : {}),
        });
      }
      ctx.store.setCursor(key, { size, mtimeMs, offset: 0, state: { at: maxAt } satisfies HistoryState });
    });
  }

  return {
    agent: 'codex',
    async scan(ctx) {
      await scanRollouts(ctx);
      if (ctx.aborted) return;
      await scanLimitEvents(ctx);
    },
    async fingerprint() {
      // DB 두 개(+WAL)와 최근 7일 폴더의 진행 중 .jsonl만 stat — 전체 재귀 stat은 하지 않아요
      const parts: string[] = [];
      for (const prefix of ['state', 'thread_history']) {
        const db = await highestDb(home, prefix);
        if (!db) continue;
        for (const f of [db, `${db}-wal`]) {
          const s = await statOrUndef(f);
          if (s) parts.push(`${f}:${s.size}:${s.mtimeMs}`);
        }
      }
      const now = (opts.now ?? Date.now)();
      for (let d = 0; d < 7; d++) {
        const t = new Date(now - d * 86_400_000);
        const dir = join(home, 'sessions', String(t.getFullYear()), String(t.getMonth() + 1).padStart(2, '0'), String(t.getDate()).padStart(2, '0'));
        let names: string[];
        try {
          names = await readdir(dir);
        } catch {
          continue;
        }
        parts.push(`${dir}:${names.length}`);
        for (const n of names) {
          if (!n.endsWith('.jsonl')) continue;
          const s = await statOrUndef(join(dir, n));
          if (s) parts.push(`${n}:${s.size}:${s.mtimeMs}`);
        }
      }
      return parts.join('|');
    },
  };
}

// ---- 잔여량 리더

function defaultExtensionsDirs(): string[] {
  return [join(homedir(), '.vscode', 'extensions'), join(homedir(), '.mk42', 'extensions')];
}

/** 오류 한 줄에서 경로·이메일 모양을 지워요(서비스가 화면에 보여요) */
function scrub(m: string): string {
  return clipText(
    m
      .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '<redacted>')
      .replace(/[A-Za-z]:[\\/][^\s'"]*/g, '<path>')
      .replace(/(^|\s)\/[^\s'"]+/g, '$1<path>'),
    160,
  );
}

/** 최근 rollout 꼬리에서 마지막 rate_limits */
async function lastRateLimits(file: string, isZst: boolean, size: number, now: number): Promise<AgentQuota | undefined> {
  let found: AgentQuota | undefined;
  const onLine = (b: Buffer) => {
    if (b.indexOf(TOKEN_COUNT) < 0) return;
    const r = parseIf(b);
    if (!r || r.type !== 'event_msg' || !isRec(r.payload) || r.payload.type !== 'token_count') return;
    const at = msOfTimestamp(r.timestamp);
    if (at === undefined) return;
    const q = parseCodexRateLimits(r.payload.rate_limits ?? r.payload.rateLimits, 'codexRollout', new Date(at).toISOString(), now);
    if (q) found = q;
  };
  if (isZst) {
    if (size > CODEX_USAGE_TUNING.passiveZstMaxBytes) return undefined;
    await readLines(zstChunks(file), 0, 0, false, true, onLine, undefined);
    return found;
  }
  for (const win of [CODEX_USAGE_TUNING.tailBytes, CODEX_USAGE_TUNING.tailMaxBytes]) {
    const from = Math.max(0, size - win);
    // 앞이 잘린 첫 줄은 버려요(from이 0이면 첫 줄부터)
    let first = from > 0;
    found = undefined;
    await readLines(
      fileChunks(file, from, size),
      from,
      from,
      false,
      false,
      (b) => {
        if (first) {
          first = false;
          return;
        }
        onLine(b);
      },
      undefined,
    );
    if (found || from === 0) return found;
  }
  return found;
}

export function createCodexQuotaReader(opts: CodexUsageOptions = {}): QuotaReader {
  const home = opts.codexHome ?? defaultCodexHome();
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  /** 파일(경로·크기·mtime) → 마지막 rate_limits — 안 바뀐 파일은 다시 읽지 않아요 */
  const cache = new Map<string, { sig: string; q: AgentQuota | undefined }>();

  return {
    agent: 'codex',
    async passive() {
      const dbPath = await highestDb(home, 'state');
      if (!dbPath) return undefined;
      let recent: { rollout: string }[];
      try {
        const db = await openCodexReadDb(dbPath);
        try {
          if (!(await hasTable(db, 'threads'))) return undefined;
          const cols = await columns(db, 'threads');
          if (!cols.has('rollout_path')) return undefined;
          const order = cols.has('updated_at_ms') ? 'updated_at_ms' : cols.has('updated_at') ? 'updated_at' : 'rowid';
          recent = (await db.all(`SELECT rollout_path FROM threads ORDER BY "${order}" DESC LIMIT 5`))
            .map((r) => str(r.rollout_path))
            .filter((p): p is string => p !== undefined)
            .map((p) => ({ rollout: normalizePath(p).replace(/\.zst$/i, '') }));
        } finally {
          await db.close();
        }
      } catch (e) {
        log(`codex quota: cannot read ${dbPath}: ${(e as Error).message}`);
        return undefined;
      }
      const t = now();
      let best: AgentQuota | undefined;
      const keep = new Set<string>();
      for (const r of recent) {
        const plain = await statOrUndef(r.rollout);
        const zst = plain ? undefined : await statOrUndef(`${r.rollout}.zst`);
        const s = plain ?? zst;
        if (!s) continue;
        const file = plain ? r.rollout : `${r.rollout}.zst`;
        keep.add(file);
        const sig = `${s.size}:${s.mtimeMs}`;
        let c = cache.get(file);
        if (!c || c.sig !== sig) {
          let q: AgentQuota | undefined;
          try {
            q = await lastRateLimits(file, !plain, s.size, t);
          } catch {
            q = undefined;
          }
          c = { sig, q };
          cache.set(file, c);
        }
        if (c.q && (!best || Date.parse(c.q.observedAt!) > Date.parse(best.observedAt!))) best = c.q;
      }
      for (const k of [...cache.keys()]) if (!keep.has(k)) cache.delete(k);
      if (!best) return undefined;
      return { ...best, windows: best.windows.map((w) => ({ ...w })), stale: quotaIsStale(best, t) };
    },
    async refresh() {
      const bin = opts.codexBin ?? findCodexBinary({ extensionsDirs: opts.extensionsDirs ?? defaultExtensionsDirs() });
      if (!bin) throw new Error('codex executable not found');
      const client = new AppServerClient({
        bin,
        ...(opts.codexHome ? { codexHome: opts.codexHome } : {}),
        allowMethods: CODEX_USAGE_METHODS,
        handshakeTimeoutMs: 15_000,
        log,
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('codex app-server timed out')), CODEX_USAGE_TUNING.refreshTimeoutMs);
      });
      try {
        const res = await Promise.race([
          (async () => {
            await client.start();
            try {
              return await client.request('account/rateLimits/read', {}, CODEX_USAGE_TUNING.refreshTimeoutMs);
            } catch (e) {
              // 매개변수 모양이 안 맞으면(-32602) null로 한 번 더
              if (e instanceof AppServerError && e.code === -32602) return await client.request('account/rateLimits/read', null, CODEX_USAGE_TUNING.refreshTimeoutMs);
              throw e;
            }
          })(),
          timeout,
        ]);
        return parseAccountRateLimits(res, now());
      } catch (e) {
        throw new Error(scrub(e instanceof Error ? e.message : String(e)));
      } finally {
        clearTimeout(timer);
        // stdin을 닫으면 끝나요 — 2초 안에 안 끝나면 클라이언트가 강제로 끝내요
        await client.close().catch(() => {});
      }
    },
  };
}

// 사용량 색인 저장소(D57) — <MARK42_HOME>/usage/usage-index.db(node:sqlite). 에이전트 기록(수 GB)을 다시 훑지 않게
// 시간 단위 합계·세션·워크플로우·한도 기록·잔여량 스냅숏·파일 커서를 남겨요. 수·id·경로·모델 이름만 — 본문·자격 증명은 없어요.
// node:sqlite는 동기라 데몬을 막을 수 있어요: 쓰기는 스캐너가 파일 하나씩 transaction으로 묶고, 그 사이에 이벤트 루프를 놓아줘요.
// WAL checkpoint(파일 복사 + fsync — 차가운 디스크에서 수백 ms~수 초)는 commit에서 돌지 않게 자동을 끄고 worker(sqliteWorker.ts)에서 돌려요.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { AgentKind, AgentQuota, UsageTokens, UsageWindowKind } from '@mark42/protocol';
import { checkpointInWorker, isWorkerGone, type CheckpointResult } from './sqliteWorker.ts';
import { hourOf, type UsageCursor, type UsageHourRow, type UsageLimitHit, type UsageSessionMeta, type UsageWorkflowMeta } from './types.ts';

/**
 * 스키마를 바꾸면 올려요 — 다르면 표를 지우고 처음부터 다시 훑어요.
 * 2: Codex 커서 키를 스레드 id로 바꿨어요. 1판 색인(개발 PC에만 있음)은 옮기지 않고 다시 만들어요 —
 * 옮기기 전에 보관된 스레드는 옛 키를 찾지 못해 두 번 세져요(저장소는 더하기만 해요)
 */
export const USAGE_SCHEMA_VERSION = 2;

/** 잔여량 스냅숏은 같은 출처에서 이 간격 안이면 값이 달라졌을 때만 남겨요(Codex 기록에는 응답마다 있어요) */
export const QUOTA_SNAPSHOT_MIN_GAP_MS = 10 * 60_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS usage_hour(
  agent TEXT NOT NULL, hour INTEGER NOT NULL, session_id TEXT NOT NULL, run_id TEXT NOT NULL DEFAULT '',
  sub INTEGER NOT NULL DEFAULT 0, model TEXT NOT NULL DEFAULT '', cwd TEXT NOT NULL DEFAULT '',
  input INTEGER NOT NULL DEFAULT 0, cache_read INTEGER NOT NULL DEFAULT 0, cache_write INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0, reasoning INTEGER NOT NULL DEFAULT 0, requests INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(agent, hour, session_id, run_id, sub, model)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS usage_hour_by_hour ON usage_hour(hour);
CREATE TABLE IF NOT EXISTS sessions(
  agent TEXT NOT NULL, session_id TEXT NOT NULL, cwd TEXT, title TEXT, first_at INTEGER, last_at INTEGER, cost_usd REAL,
  PRIMARY KEY(agent, session_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS workflows(
  agent TEXT NOT NULL, run_id TEXT NOT NULL, session_id TEXT NOT NULL, cwd TEXT, name TEXT, agent_count INTEGER,
  duration_ms INTEGER, started_at INTEGER, status TEXT,
  PRIMARY KEY(agent, run_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS limit_events(
  agent TEXT NOT NULL, kind TEXT NOT NULL, resets_at INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL,
  PRIMARY KEY(agent, kind, resets_at)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS quota_snapshots(
  agent TEXT NOT NULL, source TEXT NOT NULL, observed_at INTEGER NOT NULL, plan TEXT, body TEXT NOT NULL,
  PRIMARY KEY(agent, source, observed_at)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS quota_snapshots_by_time ON quota_snapshots(agent, observed_at);
CREATE TABLE IF NOT EXISTS cursors(
  k TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime REAL NOT NULL, off INTEGER NOT NULL, state TEXT
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS seen_keys(id INTEGER PRIMARY KEY, k TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS seen_ids(kid INTEGER NOT NULL, h INTEGER NOT NULL, PRIMARY KEY(kid, h)) WITHOUT ROWID;
`;

// seen_keys·seen_ids: 커서 키별로 이미 센 id의 해시(스캐너가 정해요 — Claude는 message id의 48비트 해시).
// 커서 state(JSON)에 두면 긴 세션은 수백 KB가 되어 덧붙을 때마다 통째로 읽고 다시 써요 — 표로 빼서 새로 센 것만 넣고,
// 덧붙은 줄의 id만 하나씩 물어봐요. 경로 문자열을 줄마다 되풀이하지 않게 키는 정수 id로 바꿔 둬요.
// 표만 늘어난 거라 판(USAGE_SCHEMA_VERSION)은 그대로 — 옛 커서 state의 seen은 스캐너가 다음에 그 파일을 읽을 때 옮겨요.

const HOUR_MS = 3_600_000;

/** 시험에서 조절할 수 있는 내부 값 */
export const USAGE_STORE_TUNING = {
  /** 바뀐 게 있으면 이 간격으로 worker에서 checkpoint */
  checkpointEveryMs: 2_000,
  /** checkpoint 뒤에도 WAL이 이만큼(frame, 보통 4KB) 넘게 남아 있으면 쓰기를 잠깐 세우고(walBackpressure) 다 옮겨요 */
  walBackpressureFrames: 4_096,
  /** worker checkpoint가 이만큼 잇달아 실패하면 SQLite 자동 checkpoint로 돌아가요 */
  checkpointFailMax: 3,
  /** WAL을 비운 뒤 이 크기로 잘라요 */
  journalSizeLimit: 64 * 1024 * 1024,
};

export interface UsageStoreOptions {
  /** WAL checkpoint를 worker에서(기본 true — 파일 저장소만). false면 SQLite 자동 checkpoint(commit 때 이 스레드에서) */
  backgroundCheckpoint?: boolean;
}

const TABLES = ['usage_hour', 'sessions', 'workflows', 'limit_events', 'quota_snapshots', 'cursors', 'seen_ids', 'seen_keys'] as const;

type Row = Record<string, unknown>;

function n(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'bigint') return Number(v);
  return 0;
}
function s(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}
function int(v: number): number {
  return Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
}

function tokensOf(r: Row): UsageTokens {
  return {
    input: n(r.input),
    cacheRead: n(r.cache_read),
    cacheWrite: n(r.cache_write),
    output: n(r.output),
    reasoning: n(r.reasoning),
    requests: n(r.requests),
  };
}

/** 시간 묶음 조회 결과 한 줄(group by에 따라 일부 키만 채워져요) */
export interface UsageAggRow {
  agent: AgentKind;
  hour?: number;
  sessionId?: string;
  runId?: string;
  sub?: boolean;
  model?: string;
  cwd?: string;
  firstHour: number;
  lastHour: number;
  tokens: UsageTokens;
}

export type UsageGroupKey = 'agent' | 'hour' | 'session_id' | 'run_id' | 'sub' | 'model' | 'cwd';

export interface UsageQuery {
  /** 이 시각(epoch ms) 이후 — 정시로 내려 포함 */
  sinceMs: number;
  agent?: AgentKind;
  groupBy: UsageGroupKey[];
  /** 처리 토큰 많은 순으로 자르기 */
  limit?: number;
  /** run_id가 있는 것만 */
  workflowsOnly?: boolean;
}

export interface StoredQuota {
  agent: AgentKind;
  source: string;
  observedAt: number;
  plan?: string;
  quota: AgentQuota;
}

export class UsageStore {
  readonly file: string;
  #db: DatabaseSync;
  #stmts = new Map<string, StatementSync>();
  #inTx = 0;
  /** (agent|source) → 마지막으로 남긴 스냅숏(간격 판단용) */
  #lastSnap = new Map<string, { at: number; sig: string }>();
  #closed = false;
  // ---- worker checkpoint 상태
  #ckptTimer: ReturnType<typeof setInterval> | undefined;
  #ckptRunning: Promise<CheckpointResult | undefined> | undefined;
  #ckptChanges = -1;
  #ckptFails = 0;
  /** 지난 checkpoint가 WAL을 다 옮기지 못했고 WAL이 커요 — 다음 양보 때 쓰기를 세우고 옮겨요 */
  #walPressure = false;
  /** 마지막 checkpoint 결과(시험·진단용) */
  lastCheckpoint: CheckpointResult | undefined;

  private constructor(file: string, db: DatabaseSync) {
    this.file = file;
    this.#db = db;
  }

  /** 파일을 열고(없으면 만들고) 스키마를 맞춰요. ':memory:'도 돼요(시험) */
  static open(file: string, opts: UsageStoreOptions = {}): UsageStore {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    const store = new UsageStore(file, db);
    try {
      store.#init(file !== ':memory:' && opts.backgroundCheckpoint !== false);
    } catch (e) {
      // 스키마를 맞추다 실패하면(깨진 파일 등) 연결을 닫아요 — 열어 둔 채면 Windows에서 파일을 옮기지 못해요
      store.close();
      throw e;
    }
    return store;
  }

  #init(background: boolean): void {
    const db = this.#db;
    if (this.file !== ':memory:') db.exec(`PRAGMA journal_mode=WAL; PRAGMA journal_size_limit=${Math.floor(USAGE_STORE_TUNING.journalSizeLimit)};`);
    db.exec('PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=2000;');
    if (background) {
      db.exec('PRAGMA wal_autocheckpoint=0;');
      this.#ckptTimer = setInterval(() => void this.#tick(), USAGE_STORE_TUNING.checkpointEveryMs);
      this.#ckptTimer.unref?.();
    }
    db.exec('CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);');
    const v = (db.prepare('SELECT v FROM meta WHERE k = ?').get('schema') as Row | undefined)?.v;
    if (v !== undefined && v !== String(USAGE_SCHEMA_VERSION)) {
      for (const t of TABLES) db.exec(`DROP TABLE IF EXISTS ${t};`);
      db.exec('DELETE FROM meta;');
    }
    db.exec(SCHEMA);
    // 풀리는 시각을 모르는 한도 기록은 예전엔 resets_at = 0 한 줄로 합쳐졌어요 — 걸린 시각의 정시 칸(음수 키)으로 옮겨요
    db.exec(`UPDATE OR IGNORE limit_events SET resets_at = -((at / ${HOUR_MS}) * ${HOUR_MS}) WHERE resets_at = 0 AND at >= ${HOUR_MS};`);
    db.prepare('INSERT OR REPLACE INTO meta(k, v) VALUES (?, ?)').run('schema', String(USAGE_SCHEMA_VERSION));
  }

  close(): void {
    this.#closed = true;
    if (this.#ckptTimer) clearInterval(this.#ckptTimer);
    this.#ckptTimer = undefined;
    this.#walPressure = false;
    this.#stmts.clear();
    try {
      this.#db.close();
    } catch {
      // 이미 닫힘
    }
  }

  // ---- WAL checkpoint(worker)

  /** worker checkpoint를 쓰는 중인지(자동 checkpoint로 돌아갔으면 false) */
  get backgroundCheckpoint(): boolean {
    return this.#ckptTimer !== undefined;
  }

  async #tick(): Promise<void> {
    if (this.#closed || this.#ckptRunning) return;
    let changes: number;
    try {
      changes = n((this.#stmt('SELECT total_changes() AS c').get() as Row | undefined)?.c);
    } catch {
      return;
    }
    if (changes === this.#ckptChanges && !this.#walPressure) return;
    this.#ckptChanges = changes;
    await this.checkpointNow();
  }

  /** 지금 worker에서 checkpoint(PASSIVE) — 돌고 있으면 그걸 기다려요. worker를 못 쓰면 자동 checkpoint로 돌아가요 */
  checkpointNow(): Promise<CheckpointResult | undefined> {
    if (this.#ckptRunning) return this.#ckptRunning;
    if (this.#closed || !this.#ckptTimer) return Promise.resolve(undefined);
    const run = (async (): Promise<CheckpointResult | undefined> => {
      try {
        const r = await checkpointInWorker(this.file);
        if (!r) {
          this.#fallBack();
          return undefined;
        }
        this.#ckptFails = 0;
        this.lastCheckpoint = r;
        // 다 옮겼으면 다음 쓰기가 WAL을 처음부터 다시 써요. 못 옮긴 채(그새 덧붙음) 크면 다음 양보 때 쓰기를 세우고 마저 옮겨요
        this.#walPressure = r.checkpointed < r.log && r.log >= USAGE_STORE_TUNING.walBackpressureFrames;
        return r;
      } catch (e) {
        if (!isWorkerGone(e) && ++this.#ckptFails >= USAGE_STORE_TUNING.checkpointFailMax) this.#fallBack();
        return undefined;
      } finally {
        this.#ckptRunning = undefined;
      }
    })();
    this.#ckptRunning = run;
    return run;
  }

  /** worker checkpoint를 그만두고 SQLite 자동 checkpoint로(commit 때 이 스레드에서) */
  #fallBack(): void {
    if (this.#ckptTimer) clearInterval(this.#ckptTimer);
    this.#ckptTimer = undefined;
    this.#walPressure = false;
    if (this.#closed) return;
    try {
      this.#db.exec('PRAGMA wal_autocheckpoint=1000;');
    } catch {
      // 닫히는 중
    }
  }

  /**
   * WAL이 커져 쓰기를 잠깐 세워야 하면 그 checkpoint의 promise, 아니면 undefined — 스캐너 양보(yieldNow)에서 기다려요.
   * 쓰기가 멈춘 동안 다 옮기면 다음 쓰기가 WAL을 처음부터 써서 파일이 끝없이 크지 않아요.
   */
  walBackpressure(): Promise<void> | undefined {
    if (!this.#walPressure || this.#closed || this.#inTx > 0) return undefined;
    return this.checkpointNow().then(() => undefined);
  }

  /** 돌고 있는 checkpoint가 끝날 때까지(닫은 뒤 파일을 옮기기 전에 — worker 연결이 파일을 잡고 있어요) */
  async checkpointIdle(): Promise<void> {
    while (this.#ckptRunning) await this.#ckptRunning.catch(() => undefined);
  }

  #stmt(sql: string): StatementSync {
    let st = this.#stmts.get(sql);
    if (!st) {
      st = this.#db.prepare(sql);
      this.#stmts.set(sql, st);
    }
    return st;
  }

  /** fn을 한 transaction으로(겹쳐 부르면 바깥 것 하나로). 던지면 되돌려요 */
  transaction<T>(fn: () => T): T {
    if (this.#inTx > 0) {
      this.#inTx++;
      try {
        return fn();
      } finally {
        this.#inTx--;
      }
    }
    this.#db.exec('BEGIN');
    this.#inTx = 1;
    try {
      const r = fn();
      this.#db.exec('COMMIT');
      return r;
    } catch (e) {
      try {
        this.#db.exec('ROLLBACK');
      } catch {
        // 이미 끝남
      }
      throw e;
    } finally {
      this.#inTx = 0;
    }
  }

  // ---- 쓰기

  addUsage(rows: readonly UsageHourRow[]): void {
    if (rows.length === 0) return;
    const st = this.#stmt(
      `INSERT INTO usage_hour(agent, hour, session_id, run_id, sub, model, cwd, input, cache_read, cache_write, output, reasoning, requests)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent, hour, session_id, run_id, sub, model) DO UPDATE SET
         cwd = CASE WHEN excluded.cwd <> '' THEN excluded.cwd ELSE usage_hour.cwd END,
         input = usage_hour.input + excluded.input, cache_read = usage_hour.cache_read + excluded.cache_read,
         cache_write = usage_hour.cache_write + excluded.cache_write, output = usage_hour.output + excluded.output,
         reasoning = usage_hour.reasoning + excluded.reasoning, requests = usage_hour.requests + excluded.requests`,
    );
    this.transaction(() => {
      for (const r of rows) {
        if (!r.sessionId) continue;
        const t = r.tokens;
        st.run(
          r.agent,
          hourOf(r.at),
          r.sessionId,
          r.runId ?? '',
          r.sub ? 1 : 0,
          r.model ?? '',
          r.cwd ?? '',
          int(t.input),
          int(t.cacheRead),
          int(t.cacheWrite),
          int(t.output),
          int(t.reasoning),
          int(t.requests),
        );
      }
    });
  }

  /** 세션 메타 — 비어 있지 않은 값만 덮어요. first/last는 더 이른·늦은 쪽으로 */
  upsertSession(m: UsageSessionMeta): void {
    if (!m.sessionId) return;
    this.#stmt(
      `INSERT INTO sessions(agent, session_id, cwd, title, first_at, last_at, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent, session_id) DO UPDATE SET
         cwd = COALESCE(sessions.cwd, excluded.cwd),
         title = COALESCE(excluded.title, sessions.title),
         first_at = CASE WHEN sessions.first_at IS NULL OR (excluded.first_at IS NOT NULL AND excluded.first_at < sessions.first_at) THEN excluded.first_at ELSE sessions.first_at END,
         last_at = CASE WHEN sessions.last_at IS NULL OR (excluded.last_at IS NOT NULL AND excluded.last_at > sessions.last_at) THEN excluded.last_at ELSE sessions.last_at END,
         cost_usd = COALESCE(excluded.cost_usd, sessions.cost_usd)`,
    ).run(m.agent, m.sessionId, m.cwd ?? null, m.title ?? null, m.firstAt ?? null, m.lastAt ?? null, m.costUsd ?? null);
  }

  upsertWorkflow(m: UsageWorkflowMeta): void {
    if (!m.runId) return;
    this.#stmt(
      `INSERT INTO workflows(agent, run_id, session_id, cwd, name, agent_count, duration_ms, started_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent, run_id) DO UPDATE SET
         session_id = excluded.session_id, cwd = COALESCE(excluded.cwd, workflows.cwd), name = COALESCE(excluded.name, workflows.name),
         agent_count = COALESCE(excluded.agent_count, workflows.agent_count), duration_ms = COALESCE(excluded.duration_ms, workflows.duration_ms),
         started_at = COALESCE(workflows.started_at, excluded.started_at), status = COALESCE(excluded.status, workflows.status)`,
    ).run(
      m.agent,
      m.runId,
      m.sessionId,
      m.cwd ?? null,
      m.name ?? null,
      m.agentCount ?? null,
      m.durationMs ?? null,
      m.startedAt ?? null,
      m.status ?? null,
    );
  }

  /**
   * 같은 한도(kind)·같은 풀리는 시각은 한 번만 — 걸린 시각은 가장 이른 것으로.
   * 풀리는 시각을 모르면 걸린 시각의 정시(한 시간 칸)로 묶어요 — resets_at 칸에 음수(-정시 epoch ms)로 둬서 아는 시각과 섞이지 않아요.
   * (예전처럼 0 한 줄로 합치면 60일 전 기록과 오늘 기록이 «60일 전» 한 줄이 되어 최근 기간에서 사라져요)
   */
  addLimitEvent(e: UsageLimitHit): void {
    const at = Math.round(e.at);
    const known = e.resetsAt !== undefined && Number.isFinite(e.resetsAt) && e.resetsAt > 0 ? Math.round(e.resetsAt / 60_000) * 60_000 : 0;
    this.#stmt(
      `INSERT INTO limit_events(agent, kind, resets_at, at) VALUES (?, ?, ?, ?)
       ON CONFLICT(agent, kind, resets_at) DO UPDATE SET at = MIN(limit_events.at, excluded.at)`,
    ).run(e.agent, e.kind, known > 0 ? known : -(hourOf(at) * HOUR_MS) || -1, at);
  }

  /**
   * 잔여량 스냅숏을 남겨요(observedAt 필요). 같은 출처의 직전 것과 간격이 짧고 값(플랜·창·리셋권)이 같으면 건너뛰어요.
   * 남겼으면 true.
   */
  addQuotaSnapshot(q: AgentQuota): boolean {
    const at = q.observedAt ? Date.parse(q.observedAt) : NaN;
    if (!Number.isFinite(at)) return false;
    const key = `${q.agent}|${q.source}`;
    const sig = quotaSig(q);
    let latest = this.#lastSnap.get(key);
    if (!latest) {
      latest = this.#snapAtOrBefore(q.agent, q.source, Number.MAX_SAFE_INTEGER);
      if (latest) this.#lastSnap.set(key, latest);
    }
    // 이웃은 바로 앞 스냅숏이에요 — 보통은 마지막 것, 순서가 거꾸로 오면(처음 훑기 중에 잔여량을 먼저 읽어 «지금» 값이 먼저 들어간 경우)
    // 그 시각 바로 앞의 것과 견줘요. 마지막 것만 보면 과거 기록이 모두 버려져 플랜 이력·소진 시계열이 비어요
    const prev = latest && at <= latest.at ? this.#snapAtOrBefore(q.agent, q.source, at) : latest;
    if (prev && prev.at === at) return false;
    if (prev && at - prev.at < QUOTA_SNAPSHOT_MIN_GAP_MS && prev.sig === sig) return false;
    const body: AgentQuota = { ...q, stale: false };
    delete body.error;
    this.#stmt('INSERT OR REPLACE INTO quota_snapshots(agent, source, observed_at, plan, body) VALUES (?, ?, ?, ?, ?)').run(
      q.agent,
      q.source,
      at,
      q.plan ?? null,
      JSON.stringify(body),
    );
    if (!latest || at > latest.at) this.#lastSnap.set(key, { at, sig });
    return true;
  }

  /** (agent, source)의 이 시각 이전(같은 시각 포함) 마지막 스냅숏 — 간격 판단용 */
  #snapAtOrBefore(agent: AgentKind, source: string, at: number): { at: number; sig: string } | undefined {
    const r = this.#stmt(
      'SELECT observed_at, body FROM quota_snapshots WHERE agent = ? AND source = ? AND observed_at <= ? ORDER BY observed_at DESC LIMIT 1',
    ).get(agent, source, at) as Row | undefined;
    if (!r) return undefined;
    const prev = safeQuota(r.body);
    return { at: n(r.observed_at), sig: prev ? quotaSig(prev) : '' };
  }

  getCursor(key: string): UsageCursor | undefined {
    const r = this.#stmt('SELECT size, mtime, off, state FROM cursors WHERE k = ?').get(key) as Row | undefined;
    if (!r) return undefined;
    let state: unknown;
    if (typeof r.state === 'string') {
      try {
        state = JSON.parse(r.state);
      } catch {
        state = undefined;
      }
    }
    return { size: n(r.size), mtimeMs: n(r.mtime), offset: n(r.off), state };
  }

  /** size·mtime·offset만(state를 읽지 않아요) — 파일이 바뀌었는지 견줄 때 */
  getCursorStamp(key: string): Omit<UsageCursor, 'state'> | undefined {
    const r = this.#stmt('SELECT size, mtime, off FROM cursors WHERE k = ?').get(key) as Row | undefined;
    if (!r) return undefined;
    return { size: n(r.size), mtimeMs: n(r.mtime), offset: n(r.off) };
  }

  setCursor(key: string, c: UsageCursor): void {
    this.#stmt('INSERT OR REPLACE INTO cursors(k, size, mtime, off, state) VALUES (?, ?, ?, ?, ?)').run(
      key,
      Math.round(c.size),
      c.mtimeMs,
      Math.round(c.offset),
      c.state === undefined ? null : JSON.stringify(c.state),
    );
  }

  /**
   * 접두사가 같은 커서 키 목록(사라진 파일 정리용), 키 순서. after를 주면 그 뒤부터 limit개 — 수천 개를 한 번에 읽지 않게 나눠 읽어요
   * (cursorKeyPages). 키 순서로 이어 읽어서 사이에 지워도 건너뛰지 않아요
   */
  cursorKeys(prefix: string, after?: string, limit?: number): string[] {
    const from = after !== undefined && after >= prefix ? after : undefined;
    const rows = (
      limit === undefined
        ? from === undefined
          ? this.#stmt('SELECT k FROM cursors WHERE k >= ? AND k < ? ORDER BY k').all(prefix, `${prefix}￿`)
          : this.#stmt('SELECT k FROM cursors WHERE k > ? AND k < ? ORDER BY k').all(from, `${prefix}￿`)
        : from === undefined
          ? this.#stmt('SELECT k FROM cursors WHERE k >= ? AND k < ? ORDER BY k LIMIT ?').all(prefix, `${prefix}￿`, Math.max(1, Math.floor(limit)))
          : this.#stmt('SELECT k FROM cursors WHERE k > ? AND k < ? ORDER BY k LIMIT ?').all(from, `${prefix}￿`, Math.max(1, Math.floor(limit)))
    ) as Row[];
    return rows.map((r) => String(r.k));
  }

  /** 커서와 그 키의 센 id(seen_ids)를 함께 지워요 */
  deleteCursor(key: string): void {
    this.transaction(() => {
      this.#stmt('DELETE FROM cursors WHERE k = ?').run(key);
      const id = this.#seenKey(key, false);
      if (id !== undefined) {
        this.#stmt('DELETE FROM seen_ids WHERE kid = ?').run(id);
        this.#stmt('DELETE FROM seen_keys WHERE id = ?').run(id);
      }
    });
  }

  // ---- 커서 키별 «이미 센 id» 해시(정수, 2^53 미만)

  #seenKey(key: string, create: boolean): number | undefined {
    const r = this.#stmt('SELECT id FROM seen_keys WHERE k = ?').get(key) as Row | undefined;
    if (r) return n(r.id);
    if (!create) return undefined;
    return n(this.#stmt('INSERT INTO seen_keys(k) VALUES (?)').run(key).lastInsertRowid);
  }

  /** 해시들을 넣어요(이미 있으면 그대로) — 커서와 같은 transaction에서 부르세요 */
  addSeenIds(key: string, hashes: Iterable<number>): void {
    const it = hashes[Symbol.iterator]();
    let first = it.next();
    if (first.done) return;
    this.transaction(() => {
      const id = this.#seenKey(key, true)!;
      const st = this.#stmt('INSERT OR IGNORE INTO seen_ids(kid, h) VALUES (?, ?)');
      for (; !first.done; first = it.next()) {
        const h = first.value;
        if (Number.isSafeInteger(h) && h >= 0) st.run(id, h);
      }
    });
  }

  hasSeenId(key: string, h: number): boolean {
    return this.#stmt('SELECT 1 FROM seen_ids WHERE kid = (SELECT id FROM seen_keys WHERE k = ?) AND h = ?').get(key, h) !== undefined;
  }

  /** 이 키에 센 id가 하나라도 있는지 — 없으면(새 파일) 줄마다 묻지 않아도 돼요 */
  hasAnySeenIds(key: string): boolean {
    return this.#stmt('SELECT 1 FROM seen_ids WHERE kid = (SELECT id FROM seen_keys WHERE k = ?) LIMIT 1').get(key) !== undefined;
  }

  seenIdCount(key: string): number {
    return n((this.#stmt('SELECT COUNT(*) AS c FROM seen_ids WHERE kid = (SELECT id FROM seen_keys WHERE k = ?)').get(key) as Row | undefined)?.c);
  }

  /** 에이전트 하나의 색인을 지워요(다시 처음부터 훑기) — 커서는 접두사 `<agent>:`로 지워요 */
  resetAgent(agent: AgentKind): void {
    this.transaction(() => {
      for (const t of ['usage_hour', 'sessions', 'workflows', 'limit_events', 'quota_snapshots'] as const) this.#db.prepare(`DELETE FROM ${t} WHERE agent = ?`).run(agent);
      this.#db.prepare('DELETE FROM cursors WHERE k >= ? AND k < ?').run(`${agent}:`, `${agent}:￿`);
      this.#db.prepare('DELETE FROM seen_ids WHERE kid IN (SELECT id FROM seen_keys WHERE k >= ? AND k < ?)').run(`${agent}:`, `${agent}:￿`);
      this.#db.prepare('DELETE FROM seen_keys WHERE k >= ? AND k < ?').run(`${agent}:`, `${agent}:￿`);
    });
    for (const k of [...this.#lastSnap.keys()]) if (k.startsWith(`${agent}|`)) this.#lastSnap.delete(k);
  }

  getMeta(k: string): string | undefined {
    return s((this.#stmt('SELECT v FROM meta WHERE k = ?').get(k) as Row | undefined)?.v);
  }

  setMeta(k: string, v: string): void {
    this.#stmt('INSERT OR REPLACE INTO meta(k, v) VALUES (?, ?)').run(k, v);
  }

  // ---- 읽기

  query(q: UsageQuery): UsageAggRow[] {
    const cols = [...new Set<UsageGroupKey>(['agent', ...q.groupBy])];
    const where = ['hour >= ?'];
    const args: (string | number)[] = [hourOf(q.sinceMs)];
    if (q.agent) {
      where.push('agent = ?');
      args.push(q.agent);
    }
    if (q.workflowsOnly) where.push("run_id <> ''");
    const sumCols =
      'SUM(input) AS input, SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write, SUM(output) AS output, SUM(reasoning) AS reasoning, SUM(requests) AS requests, MIN(hour) AS first_hour, MAX(hour) AS last_hour';
    // cwd로 묶지 않을 때도 대표 cwd 하나(가장 큰 값 — 세션·워크플로우 표시용)
    const extra = cols.includes('cwd') ? '' : ', MAX(cwd) AS cwd';
    let sql = `SELECT ${cols.join(', ')}, ${sumCols}${extra} FROM usage_hour WHERE ${where.join(' AND ')} GROUP BY ${cols.join(', ')}`;
    if (q.limit !== undefined) {
      sql += ' ORDER BY (SUM(input) + SUM(cache_read) + SUM(cache_write) + SUM(output)) DESC LIMIT ?';
      args.push(Math.max(1, Math.floor(q.limit)));
    }
    const rows = this.#db.prepare(sql).all(...args) as Row[];
    return rows.map((r) => ({
      agent: String(r.agent) as AgentKind,
      hour: cols.includes('hour') ? n(r.hour) : undefined,
      sessionId: cols.includes('session_id') ? String(r.session_id) : undefined,
      runId: cols.includes('run_id') ? s(r.run_id) : undefined,
      sub: cols.includes('sub') ? n(r.sub) === 1 : undefined,
      model: cols.includes('model') ? s(r.model) : undefined,
      cwd: s(r.cwd),
      firstHour: n(r.first_hour),
      lastHour: n(r.last_hour),
      tokens: tokensOf(r),
    }));
  }

  sessionsMeta(agent: AgentKind, ids: readonly string[]): Map<string, UsageSessionMeta> {
    const out = new Map<string, UsageSessionMeta>();
    const st = this.#stmt('SELECT cwd, title, first_at, last_at, cost_usd FROM sessions WHERE agent = ? AND session_id = ?');
    for (const id of ids) {
      const r = st.get(agent, id) as Row | undefined;
      if (!r) continue;
      out.set(id, {
        agent,
        sessionId: id,
        cwd: s(r.cwd),
        title: s(r.title),
        firstAt: r.first_at === null ? undefined : n(r.first_at),
        lastAt: r.last_at === null ? undefined : n(r.last_at),
        costUsd: r.cost_usd === null ? undefined : n(r.cost_usd),
      });
    }
    return out;
  }

  workflowsMeta(agent: AgentKind, runIds: readonly string[]): Map<string, UsageWorkflowMeta> {
    const out = new Map<string, UsageWorkflowMeta>();
    const st = this.#stmt('SELECT session_id, cwd, name, agent_count, duration_ms, started_at, status FROM workflows WHERE agent = ? AND run_id = ?');
    for (const id of runIds) {
      const r = st.get(agent, id) as Row | undefined;
      if (!r) continue;
      const status = s(r.status);
      out.set(id, {
        agent,
        runId: id,
        sessionId: String(r.session_id),
        cwd: s(r.cwd),
        name: s(r.name),
        agentCount: r.agent_count === null ? undefined : n(r.agent_count),
        durationMs: r.duration_ms === null ? undefined : n(r.duration_ms),
        startedAt: r.started_at === null ? undefined : n(r.started_at),
        status: status === 'completed' || status === 'killed' || status === 'failed' || status === 'running' ? status : undefined,
      });
    }
    return out;
  }

  limitEvents(sinceMs: number, agent?: AgentKind): UsageLimitHit[] {
    const rows = (
      agent
        ? this.#stmt('SELECT agent, kind, resets_at, at FROM limit_events WHERE at >= ? AND agent = ? ORDER BY at DESC').all(sinceMs, agent)
        : this.#stmt('SELECT agent, kind, resets_at, at FROM limit_events WHERE at >= ? ORDER BY at DESC').all(sinceMs)
    ) as Row[];
    return rows.map((r) => ({
      agent: String(r.agent) as AgentKind,
      kind: String(r.kind) as UsageWindowKind,
      at: n(r.at),
      resetsAt: n(r.resets_at) > 0 ? n(r.resets_at) : undefined,
    }));
  }

  /** 시간순 스냅숏(sinceMs 이후) */
  quotaSnapshots(sinceMs: number, agent?: AgentKind): StoredQuota[] {
    const rows = (
      agent
        ? this.#stmt('SELECT agent, source, observed_at, plan, body FROM quota_snapshots WHERE observed_at >= ? AND agent = ? ORDER BY observed_at').all(sinceMs, agent)
        : this.#stmt('SELECT agent, source, observed_at, plan, body FROM quota_snapshots WHERE observed_at >= ? ORDER BY observed_at').all(sinceMs)
    ) as Row[];
    const out: StoredQuota[] = [];
    for (const r of rows) {
      const quota = safeQuota(r.body);
      if (!quota) continue;
      out.push({ agent: String(r.agent) as AgentKind, source: String(r.source), observedAt: n(r.observed_at), plan: s(r.plan), quota });
    }
    return out;
  }

  /** atMs 이전(포함) 가장 늦은 스냅숏 하나 — lookbackMs보다 오래된 것은 빼요(출처 상관없이) */
  quotaSnapshotAt(agent: AgentKind, atMs: number, lookbackMs: number): StoredQuota | undefined {
    const r = this.#stmt(
      'SELECT agent, source, observed_at, plan, body FROM quota_snapshots WHERE agent = ? AND observed_at <= ? AND observed_at >= ? ORDER BY observed_at DESC LIMIT 1',
    ).get(agent, atMs, atMs - lookbackMs) as Row | undefined;
    if (!r) return undefined;
    const quota = safeQuota(r.body);
    if (!quota) return undefined;
    return { agent, source: String(r.source), observedAt: n(r.observed_at), plan: s(r.plan), quota };
  }

  /** 출처 상관없이 에이전트의 가장 최근 스냅숏 */
  latestQuota(agent: AgentKind, source?: string): StoredQuota | undefined {
    const r = (
      source
        ? this.#stmt('SELECT agent, source, observed_at, plan, body FROM quota_snapshots WHERE agent = ? AND source = ? ORDER BY observed_at DESC LIMIT 1').get(agent, source)
        : this.#stmt('SELECT agent, source, observed_at, plan, body FROM quota_snapshots WHERE agent = ? ORDER BY observed_at DESC LIMIT 1').get(agent)
    ) as Row | undefined;
    if (!r) return undefined;
    const quota = safeQuota(r.body);
    if (!quota) return undefined;
    return { agent, source: String(r.source), observedAt: n(r.observed_at), plan: s(r.plan), quota };
  }
}

/** 스냅숏 비교용 서명 — 플랜·창(사용률은 반올림)·리셋권 수 */
function quotaSig(q: AgentQuota): string {
  return JSON.stringify([q.plan, q.windows.map((w) => [w.kind, w.scope, Math.round(w.usedPercent), w.resetsAt]), q.resetCredits?.available]);
}

function safeQuota(v: unknown): AgentQuota | undefined {
  if (typeof v !== 'string') return undefined;
  try {
    const o = JSON.parse(v) as AgentQuota;
    return o && typeof o === 'object' && Array.isArray(o.windows) ? o : undefined;
  } catch {
    return undefined;
  }
}

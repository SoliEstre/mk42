// 사용량 수집(D57)의 SQLite 동기 I/O를 데몬 이벤트 루프 밖(worker thread 하나)으로 빼요.
// node:sqlite는 동기라 에이전트 DB(Antigravity 대화 DB 수백 개, Codex state·thread_history)를 열고 읽는 동안,
// 그리고 우리 색인의 WAL checkpoint(파일 복사 + fsync)가 도는 동안 데몬이 창 IPC(hello·window.open·sessions.list)에 답하지 못해요.
// 디스크가 차갑거나(캐시 밖) 백신이 여는 파일을 검사하면 한 번에 수백 ms~수 초 멈춰요 — 그 일을 worker에서 해요.
// worker는 처음 쓸 때 띄우고, 할 일이 없으면 잠깐 뒤 닫아요. 띄울 수 없으면 같은 모양으로 이 스레드에서 해요(예전과 같은 동작).
// 읽기 전용 연결은 부른 쪽이 준 옵션(readOnly·timeout·immutable URL) 그대로 열어요 — 에이전트 홈에 쓰지 않는 규칙은 부른 쪽 몫 그대로예요.
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';

export type SqlRow = Record<string, unknown>;

/** worker가 죽었거나 닫혀 요청이 끝나지 못했을 때의 code — DB 탓이 아니라 다음 차례에 다시 하면 돼요 */
export const WORKER_GONE = 'ERR_USAGE_SQLITE_WORKER_GONE';

export function isWorkerGone(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: unknown }).code === WORKER_GONE;
}

export interface ReadDbOptions {
  readOnly?: boolean;
  /** busy timeout(ms) — worker 안에서 기다려요 */
  timeout?: number;
}

/** 비동기 읽기 연결 — 문장마다 worker에 다녀와요 */
export interface ReadDb {
  get(sql: string, ...params: SQLInputValue[]): Promise<SqlRow | undefined>;
  all(sql: string, ...params: SQLInputValue[]): Promise<SqlRow[]>;
  /** 결과를 size줄씩 — 중간에 break하면 worker 쪽 커서도 닫혀요 */
  batches(sql: string, params: readonly SQLInputValue[], size: number): AsyncGenerator<SqlRow[], void, undefined>;
  close(): Promise<void>;
}

export interface CheckpointResult {
  busy: number;
  /** WAL에 있는 frame 수 */
  log: number;
  /** DB 파일로 옮긴 frame 수 */
  checkpointed: number;
}

/** 시험에서 조절할 수 있는 내부 값 */
export const SQLITE_WORKER_TUNING = {
  /** 할 일이 없으면 이만큼 뒤 worker를 닫아요 */
  idleMs: 30_000,
  /** true면 worker 없이 이 스레드에서(시험·worker를 띄울 수 없는 환경) */
  inProcess: false,
  /** 답 없이 연속으로 이만큼 죽으면 worker를 포기해요 */
  maxDeadStarts: 3,
};

// worker 쪽 코드 — 번들(esbuild 한 파일)에서도 따로 파일이 없게 문자열로 띄워요(CommonJS)
const WORKER_CODE = `
const { parentPort } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const dbs = new Map();
const its = new Map();
let nextH = 1;
function conn(h) {
  const d = dbs.get(h);
  if (!d) throw new Error('database is closed');
  return d;
}
function stmt(m) {
  const d = conn(m.h);
  let st = d.stmts.get(m.sql);
  if (!st) {
    st = d.db.prepare(m.sql);
    d.stmts.set(m.sql, st);
  }
  return st;
}
function more(id, size) {
  const c = its.get(id);
  if (!c) return { rows: [], done: true };
  const rows = [];
  while (rows.length < size) {
    const n = c.it.next();
    if (n.done) {
      its.delete(id);
      return { rows, done: true };
    }
    rows.push(n.value);
  }
  return { rows, done: false };
}
function stop(id) {
  const c = its.get(id);
  if (!c) return;
  its.delete(id);
  try { c.it.return && c.it.return(); } catch {}
}
function closeH(h) {
  for (const [id, c] of its) if (c.h === h) stop(id);
  const d = dbs.get(h);
  if (!d) return;
  dbs.delete(h);
  d.stmts.clear();
  d.db.close();
}
function run(m) {
  switch (m.op) {
    case 'open': {
      const db = new DatabaseSync(m.url ? new URL(m.path) : m.path, m.opts);
      const h = nextH++;
      dbs.set(h, { db, stmts: new Map() });
      return h;
    }
    case 'get': return stmt(m).get(...m.params);
    case 'all': return stmt(m).all(...m.params);
    case 'iter': {
      const d = conn(m.h);
      its.set(m.it, { h: m.h, it: d.db.prepare(m.sql).iterate(...m.params) });
      return more(m.it, m.size);
    }
    case 'more': return more(m.it, m.size);
    case 'stop': stop(m.it); return true;
    case 'close': closeH(m.h); return true;
    case 'checkpoint': {
      const db = new DatabaseSync(m.path);
      try {
        db.exec('PRAGMA busy_timeout=0;');
        return db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
      } finally {
        db.close();
      }
    }
  }
  throw new Error('unknown op ' + m.op);
}
parentPort.on('message', (m) => {
  try {
    parentPort.postMessage({ id: m.id, ok: run(m) });
  } catch (e) {
    parentPort.postMessage({ id: m.id, err: { message: String((e && e.message) || e), code: e && e.code, errcode: e && e.errcode, errstr: e && e.errstr } });
  }
});
`;

interface WireError {
  message: string;
  code?: string;
  errcode?: number;
  errstr?: string;
}

interface Pending {
  resolve(v: unknown): void;
  reject(e: Error): void;
}

/** worker가 보낸 오류를 SQLite 오류 모양(code·errcode·errstr)으로 되살려요 — 부른 쪽의 잠김·손상 판단이 그대로 돼요 */
function revive(w: WireError): Error {
  const e = new Error(w.message) as Error & { code?: string; errcode?: number; errstr?: string };
  if (w.code !== undefined) e.code = w.code;
  if (w.errcode !== undefined) e.errcode = w.errcode;
  if (w.errstr !== undefined) e.errstr = w.errstr;
  return e;
}

class SqliteWorker {
  #worker: Worker | undefined;
  #pending = new Map<number, Pending>();
  #nextId = 1;
  /** 열린 연결·커서 수 — 0이고 할 일도 없으면 idleMs 뒤 닫아요 */
  #open = 0;
  #idle: ReturnType<typeof setTimeout> | undefined;
  /** worker를 띄우지 못했어요 — 이 프로세스에서는 이 스레드에서 해요 */
  failed = false;
  starts = 0;
  /** 답 한 번 없이 죽은 횟수(연속) — 띄울 수는 있는데 곧 죽는 환경(worker 안 require 실패·메모리 부족)이면 failed로 넘겨요 */
  #deadStarts = 0;
  readonly #name: string;

  constructor(name: string) {
    this.#name = name;
  }

  get alive(): boolean {
    return this.#worker !== undefined;
  }

  #ensure(): Worker {
    if (this.#worker) return this.#worker;
    const w = new Worker(WORKER_CODE, { eval: true, name: this.#name });
    this.starts++;
    w.unref();
    let answered = false;
    w.on('message', (m: { id: number; ok?: unknown; err?: WireError }) => {
      if (!answered) {
        answered = true;
        this.#deadStarts = 0;
      }
      const p = this.#pending.get(m.id);
      if (!p) return;
      this.#pending.delete(m.id);
      if (m.err) p.reject(revive(m.err));
      else p.resolve(m.ok);
      this.#settle();
    });
    const gone = (why: string) => {
      if (this.#worker !== w) return;
      this.#worker = undefined;
      this.#open = 0;
      // 한 번도 답하지 못하고 죽기를 거듭하면 이 프로세스에서는 worker를 포기해요 — 부르는 쪽이 이 스레드(읽기)·자동 checkpoint(색인)로 넘어가요
      if (!answered && ++this.#deadStarts >= SQLITE_WORKER_TUNING.maxDeadStarts) this.failed = true;
      const err = Object.assign(new Error(`usage sqlite worker ${why}`), { code: WORKER_GONE });
      for (const p of this.#pending.values()) p.reject(err);
      this.#pending.clear();
      if (this.#idle) clearTimeout(this.#idle);
      this.#idle = undefined;
    };
    w.on('error', (e) => gone(`failed: ${e instanceof Error ? e.message : String(e)}`));
    w.on('exit', (code) => gone(`exited (${code})`));
    this.#worker = w;
    return w;
  }

  /** 할 일이 남았으면 프로세스를 붙잡고(답을 기다리는 시험·종료 직전), 없으면 놓아요 */
  #settle(): void {
    const w = this.#worker;
    if (!w) return;
    if (this.#pending.size > 0) {
      w.ref();
      if (this.#idle) clearTimeout(this.#idle);
      this.#idle = undefined;
      return;
    }
    w.unref();
    if (this.#open > 0 || this.#idle) return;
    this.#idle = setTimeout(() => {
      this.#idle = undefined;
      if (this.#pending.size === 0 && this.#open === 0) void this.shutdown();
    }, SQLITE_WORKER_TUNING.idleMs);
    this.#idle.unref?.();
  }

  call<T>(msg: Record<string, unknown>): Promise<T> {
    let w: Worker;
    try {
      w = this.#ensure();
    } catch (e) {
      this.failed = true;
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.#settle();
      w.postMessage({ ...msg, id });
    });
  }

  retain(): void {
    this.#open++;
    if (this.#idle) clearTimeout(this.#idle);
    this.#idle = undefined;
  }

  release(): void {
    this.#open = Math.max(0, this.#open - 1);
    this.#settle();
  }

  async shutdown(): Promise<void> {
    const w = this.#worker;
    if (!w) return;
    this.#worker = undefined;
    this.#open = 0;
    if (this.#idle) clearTimeout(this.#idle);
    this.#idle = undefined;
    const err = Object.assign(new Error('usage sqlite worker closed'), { code: WORKER_GONE });
    for (const p of this.#pending.values()) p.reject(err);
    this.#pending.clear();
    await w.terminate();
  }
}

/** 에이전트 DB 읽기 */
const shared = new SqliteWorker('mk42d-usage-sqlite');
/** 우리 색인의 checkpoint — 따로 둬요: 차가운 디스크의 fsync가 길어도 읽기가 그 뒤에 줄 서지 않아요(쓰는 동안만 살아 있어요) */
const checkpointer = new SqliteWorker('mk42d-usage-checkpoint');
let nextIter = 1;

function useWorker(w: SqliteWorker = shared): boolean {
  return !SQLITE_WORKER_TUNING.inProcess && !w.failed;
}

/** 이 스레드에서 여는 연결(worker를 못 쓸 때) — 같은 모양이지만 동기로 돌아요 */
function inProcessDb(path: string | URL, opts: ReadDbOptions): ReadDb {
  const db = new DatabaseSync(path, opts);
  const stmts = new Map<string, StatementSync>();
  const stmt = (sql: string) => {
    let st = stmts.get(sql);
    if (!st) {
      st = db.prepare(sql);
      stmts.set(sql, st);
    }
    return st;
  };
  return {
    async get(sql, ...params) {
      return stmt(sql).get(...params) as SqlRow | undefined;
    },
    async all(sql, ...params) {
      return stmt(sql).all(...params) as SqlRow[];
    },
    async *batches(sql, params, size) {
      let rows: SqlRow[] = [];
      for (const r of db.prepare(sql).iterate(...params) as Iterable<SqlRow>) {
        rows.push(r);
        if (rows.length >= size) {
          yield rows;
          rows = [];
        }
      }
      if (rows.length > 0) yield rows;
    },
    async close() {
      stmts.clear();
      db.close();
    },
  };
}

/**
 * 에이전트 DB를 읽기 연결로 열어요(worker에서). path가 URL이면(immutable=1 등) 그대로 넘겨요.
 * 여는 데 실패하면(없음·잠김·깨짐) SQLite 오류 모양 그대로 던져요.
 */
export async function openReadDb(path: string | URL, opts: ReadDbOptions = {}): Promise<ReadDb> {
  if (!useWorker()) return inProcessDb(path, opts);
  const isUrl = path instanceof URL;
  let h: number;
  try {
    h = await shared.call<number>({ op: 'open', path: isUrl ? path.href : path, url: isUrl, opts: { ...opts } });
  } catch (e) {
    // worker를 띄우지 못했으면(환경) 이 스레드에서 — SQLite 오류는 그대로 던져요
    if (shared.failed) return inProcessDb(path, opts);
    throw e;
  }
  shared.retain();
  let closed = false;
  const live = () => {
    if (closed) throw new Error('database is closed');
  };
  return {
    async get(sql, ...params) {
      live();
      return shared.call<SqlRow | undefined>({ op: 'get', h, sql, params });
    },
    async all(sql, ...params) {
      live();
      return shared.call<SqlRow[]>({ op: 'all', h, sql, params });
    },
    async *batches(sql, params, size) {
      live();
      const it = nextIter++;
      const n = Math.max(1, Math.floor(size));
      let r = await shared.call<{ rows: SqlRow[]; done: boolean }>({ op: 'iter', h, it, sql, params: [...params], size: n });
      try {
        while (true) {
          if (r.rows.length > 0) yield r.rows;
          if (r.done) return;
          r = await shared.call<{ rows: SqlRow[]; done: boolean }>({ op: 'more', it, size: n });
        }
      } finally {
        if (!r.done) await shared.call({ op: 'stop', it }).catch(() => {});
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      try {
        await shared.call({ op: 'close', h });
      } finally {
        shared.release();
      }
    },
  };
}

/**
 * WAL checkpoint(PASSIVE)를 worker의 짧은 연결로 — 복사와 fsync가 이 스레드를 막지 않아요.
 * worker를 쓸 수 없으면 undefined(부른 쪽이 자동 checkpoint로 돌아가요).
 */
export async function checkpointInWorker(file: string): Promise<CheckpointResult | undefined> {
  if (!useWorker(checkpointer)) return undefined;
  let r: SqlRow | undefined;
  try {
    r = await checkpointer.call<SqlRow | undefined>({ op: 'checkpoint', path: file });
  } catch (e) {
    if (checkpointer.failed) return undefined;
    throw e;
  }
  const n = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : 0);
  return { busy: n(r?.busy), log: n(r?.log), checkpointed: n(r?.checkpointed) };
}

/** 읽기 worker 상태(시험·진단용) — checkpointer는 checkpoint 쪽 */
export function sqliteWorkerState(): { alive: boolean; starts: number; failed: boolean; checkpointer: { alive: boolean; starts: number } } {
  return { alive: shared.alive, starts: shared.starts, failed: shared.failed, checkpointer: { alive: checkpointer.alive, starts: checkpointer.starts } };
}

/** worker들을 바로 닫아요(시험 정리·데몬 종료) — 기다리던 요청은 실패로 끝나요 */
export async function shutdownSqliteWorker(): Promise<void> {
  await Promise.all([shared.shutdown(), checkpointer.shutdown()]);
}

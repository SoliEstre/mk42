// 사용량 서비스(D57) — 스캐너(claudeUsage·codexUsage·antigravityUsage)를 하나씩 차례로 백그라운드에서 돌려 저장소(store.ts)를 채우고,
// usage.summary·usage.refreshQuota에 답해요. 처음 훑기가 끝나면 스캐너 서명(fingerprint)을 폴링해 바뀐 것만 다시 훑어요.
// 에이전트 홈은 읽기만 해요. 대화 본문·자격 증명·계정 식별자는 저장소·로그·답 어디에도 넣지 않아요(오류 줄의 경로·이메일도 지워요).
// 저장소를 못 열어도 데몬은 그대로 돌아요 — 빈 요약에 indexing.errors 한 줄.
// 저장소 파일이 깨졌으면(SQLITE_CORRUPT·SQLITE_NOTADB) 프로세스마다 한 번, 옆으로 치우고(*.corrupt-<시각>) 새로 만들어 처음부터 다시 훑어요 —
// 저장소는 에이전트 홈에서 다시 만들 수 있는 캐시예요.
import { existsSync, renameSync } from 'node:fs';
import { join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AGENT_KINDS,
  addUsageTokens,
  processedTokens,
  USAGE_DEFAULT_LIMIT,
  USAGE_DEFAULT_SINCE_MS,
  USAGE_MAX_LIMIT,
  USAGE_MAX_SINCE_MS,
  zeroUsageTokens,
  type AgentKind,
  type AgentQuota,
  type Folder,
  type QuotaSource,
  type UsageBucket,
  type UsageIndexing,
  type UsagePlanPeriod,
  type UsageProjectBucket,
  type UsageQuotaSeries,
  type UsageRefreshParams,
  type UsageRefreshResult,
  type UsageSessionBucket,
  type UsageSummary,
  type UsageSummaryParams,
  type UsageTokens,
  type UsageWorkflowBucket,
} from '@mark42/protocol';
import { pathKey } from '@mark42/protocol/paths';
import { UsageStore, type StoredQuota, type UsageAggRow } from './store.ts';
import type { QuotaReader, UsageScanContext, UsageScanner, UsageScanProgress } from './types.ts';

/** 저장소 파일 — `<home>/usage/usage-index.db` */
export const USAGE_INDEX_FILE = join('usage', 'usage-index.db');
/** 확인한 지 이만큼 지난 잔여량은 stale */
export const QUOTA_STALE_MS = 6 * 60 * 60_000;
/** 서버 조회 최소 간격 — 지난 성공한 조회를 시작한 시각 기준(force면 짧게) */
export const REFRESH_MIN_GAP_MS = 10 * 60_000;
/** 에이전트별 force가 아닌 최소 간격 — Claude는 기록 파일로 값이 앞서 가지 않아 통합 창이 보이는 동안 5분마다 물어요 */
export const REFRESH_MIN_GAP_MS_BY_AGENT: Partial<Record<AgentKind, number>> = { claude: 5 * 60_000 };
/** force가 아닌 간격의 여유 — 통합 창이 같은 5분마다 물어도 몇 초 차이로 한 번씩 건너뛰지 않게(간격은 조회를 시작한 시각 기준) */
export const REFRESH_GAP_SLACK_MS = 15_000;
export const REFRESH_FORCE_MIN_GAP_MS = 30_000;
/** force가 아닌 조회가 실패한 뒤 다시 묻기까지(탭을 열 때마다 실패를 되풀이하지 않게) */
export const REFRESH_FAIL_BACKOFF_MS = 2 * 60_000;
/** 리더 자체 한도(25·30초)보다 길게 — 리더가 멈춰도 single-flight가 풀리게 */
const REFRESH_TIMEOUT_MS = 45_000;
const SUMMARY_CACHE_MS = 2_000;
const PASSIVE_CACHE_MS = 10_000;
const TITLE_TIMEOUT_MS = 1_500;
const TITLE_MISS_TTL_MS = 10 * 60_000;
/** 제목 조회가 1.5초 안에 안 끝났으면 이만큼 뒤에 다시 물어요(늦게 온 제목은 그대로 받아 둬요) */
const TITLE_RETRY_MS = 15_000;
/** 스캐너가 실패한 뒤 다시 훑기까지 — 실패할 때마다 두 배, 30분까지 */
export const SCAN_RETRY_BASE_MS = 60_000;
export const SCAN_RETRY_MAX_MS = 30 * 60_000;
/** quotaSeries가 보는 기간(주간 창 하나 + 여유) */
const SERIES_LOOKBACK_MS = 8 * 24 * 60 * 60_000;
const SERIES_MAX_POINTS = 200;
/** 같은 창인지 볼 때 resetsAt 허용 오차(출처마다 초 단위가 조금 달라요) */
const SERIES_RESET_TOLERANCE_MS = 5 * 60_000;

export interface UsageServiceOptions {
  /** MARK42_HOME — 저장소는 `<home>/usage/usage-index.db` */
  home: string;
  scanners: readonly UsageScanner[];
  quotaReaders: readonly QuotaReader[];
  /** 등록된 Mark42 폴더(프로젝트 묶기) */
  folders: () => readonly Folder[];
  /** 저장소에 제목이 없는 세션의 화면용 제목(세션 색인기) — 저장하지 않고 답에만 써요 */
  sessionTitle?: (agent: AgentKind, sessionId: string) => Promise<string | undefined>;
  now?: () => number;
  log?: (m: string) => void;
  /** 처음 훑기 뒤 서명 폴링 간격(기본 15초) */
  pollMs?: number;
  /** 바뀜 알림 최소 간격(기본 2초 — 처음 훑기 중에는 5초 이상) */
  notifyGapMs?: number;
  /** 이 시간(ms)마다 이벤트 루프를 놓아줘요(기본 8ms) */
  sliceMs?: number;
  /** 저장소 파일 바꾸기(시험: ':memory:') */
  dbFile?: string;
  /** 저장소 열기 바꾸기(시험: 실패 흉내). 기본은 파일 머리를 먼저 읽어 보고(probeUsageIndex) UsageStore.open */
  openStore?: (file: string) => UsageStore;
}

export interface UsageService {
  summary(p?: UsageSummaryParams): Promise<UsageSummary>;
  refreshQuota(p?: UsageRefreshParams): Promise<UsageRefreshResult>;
  /** 처음 훑기를 백그라운드로 시작해요. 저장소에 쓴 게 있으면 onChange(묶어서) */
  start(onChange: () => void): void;
  stop(): void;
  /** 지금 도는 훑기(처음 훑기 포함)가 끝날 때까지(시험용) */
  whenIdle(): Promise<void>;
}

/** 스캐너가 저장소에 실제로 쓴 게 있는지 세는 메서드(커서만 옮긴 건 바뀜이 아니에요) */
const WRITE_METHODS = new Set<string>(['addUsage', 'upsertSession', 'upsertWorkflow', 'addLimitEvent', 'addQuotaSnapshot', 'resetAgent']);

/** 서버 조회가 실패했는데 남은 값이 없을 때 오류를 실을 빈 항목의 출처 */
const DEFAULT_SOURCE: Record<AgentKind, QuotaSource> = { claude: 'claudeCache', codex: 'codexAccount', antigravity: 'agyUsage' };

/**
 * 서버 조회로만 오는 값(리셋권·한도 밖 결제·플랜)의 출처 — 기록 파일 스냅숏(codexRollout)이 더 새로워도 이 값들은 여기서 이어 받아요.
 * Antigravity는 passive·조회가 같은 출처(agyUsage)라 없어요. Claude는 거꾸로 리셋권·플랜이 passive(~/.claude.json)에만 있어서
 * 리더 refresh()가 passive에서 이어 받아요 — claudeAccount를 여기 두면 그 값이 뽑힐 때 이어 받기를 건너뛰어 리셋권이 빠져요
 */
const ACCOUNT_SOURCE: Partial<Record<AgentKind, QuotaSource>> = { codex: 'codexAccount' };

/** node:sqlite 오류인지(파일 시스템·스캐너 자체 오류와 가려요) */
export function isSqliteError(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const x = e as { code?: unknown; errcode?: unknown };
  return x.code === 'ERR_SQLITE_ERROR' || typeof x.errcode === 'number';
}

/** 저장소 파일이 깨졌다는 오류인지 — SQLITE_CORRUPT(11)·SQLITE_NOTADB(26)(확장 코드 포함) */
export function isCorruptDbError(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const code = (e as { errcode?: unknown }).errcode;
  if (typeof code === 'number') {
    const primary = code & 0xff;
    return primary === 11 || primary === 26;
  }
  const msg = e instanceof Error ? e.message : '';
  return isSqliteError(e) && /file is not a database|database disk image is malformed/i.test(msg);
}

/**
 * 깨진 저장소 파일을 옆으로 치워요 — `<file>-wal`·`<file>-shm`·`<file>`을 `*.corrupt-<stamp>`로(지우지 않아요).
 * WAL을 먼저 옮겨요: 본 파일만 바뀌고 옛 WAL이 남으면 새 파일에 옛 페이지가 덮일 수 있어요. 하나라도 못 옮기면 던져요
 */
export function moveAsideCorrupt(file: string, stamp: string): void {
  for (const f of [`${file}-wal`, `${file}-shm`, file]) {
    if (existsSync(f)) renameSync(f, `${f}.corrupt-${stamp}`);
  }
}

/**
 * 열기 전에 파일 머리를 읽기 전용으로 읽어 봐요(바로 닫아요) — 저장소 열기가 #init에서 던지면 연결이 열린 채 남아 Windows에서 파일을 옮길 수 없어요.
 * 깨졌다는 오류만 던지고, 그 밖의 오류(잠김 등)는 저장소 열기가 판단하게 둬요. 없는 파일은 건드리지 않아요(만들지 않게)
 */
export function probeUsageIndex(file: string): void {
  if (file === ':memory:' || !existsSync(file)) return;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.prepare('SELECT count(*) AS n FROM sqlite_master').get();
  } catch (e) {
    if (isCorruptDbError(e)) throw e;
  } finally {
    try {
      db?.close();
    } catch {
      // 이미 닫힘
    }
  }
}

/** 로컬 날짜 YYYY-MM-DD */
export function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 오류 한 줄 — 화면·로그용. 첫 줄만, 경로·이메일은 지우고 200자까지.
 * (자격 증명은 처음부터 읽지 않지만, 혹시 섞여 들어온 계정 값·경로가 밖으로 나가지 않게)
 */
export function errorLine(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  let s = (raw.split(/\r?\n/)[0] ?? '').trim();
  s = s
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '<email>')
    .replace(/(?:\\\\\?\\)?[A-Za-z]:[\\/][^\s'"`<>|]*/g, '<path>')
    .replace(/(?:^|(?<=[\s'"`(=]))\/(?:[^\s/'"`]+\/)+[^\s'"`]*/g, '<path>')
    .replace(/(?:^|(?<=[\s'"`(=]))~[\\/][^\s'"`]*/g, '<path>');
  if (!s) s = 'unknown error';
  return s.length > 200 ? `${s.slice(0, 199)}…` : s;
}

/** 잔여량을 지금 믿어도 되는지 — 창 하나라도 리셋 시각이 지났거나, 확인한 지 6시간이 넘었으면(또는 모르면) stale */
export function quotaIsStale(q: Pick<AgentQuota, 'observedAt' | 'windows'>, now: number): boolean {
  const at = q.observedAt ? Date.parse(q.observedAt) : NaN;
  if (!Number.isFinite(at) || now - at > QUOTA_STALE_MS) return true;
  return q.windows.some((w) => {
    const r = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    return Number.isFinite(r) && r < now;
  });
}

/** cwd가 등록 폴더(그 폴더 또는 그 아래)면 그 폴더 — 가장 긴(안쪽) 폴더가 이겨요 */
export function folderForCwd(cwd: string, folders: readonly { folder: Folder; key: string }[]): Folder | undefined {
  if (!cwd) return undefined;
  const k = pathKey(cwd);
  for (const f of folders) {
    if (k === f.key || k.startsWith(f.key.endsWith(sep) ? f.key : f.key + sep)) return f.folder;
  }
  return undefined;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function iso(ms: number | undefined): string | undefined {
  return ms !== undefined && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function hourIso(h: number): string {
  return new Date(h * 3_600_000).toISOString();
}

/** 마지막 시각은 그 시간의 끝 쪽이 아니라 시작 — 화면은 상대 시각(«3시간 전»)이라 정시면 충분해요 */
function spanOf(rows: readonly { firstHour: number; lastHour: number }[]): { first?: number; last?: number } {
  let first: number | undefined;
  let last: number | undefined;
  for (const r of rows) {
    if (first === undefined || r.firstHour < first) first = r.firstHour;
    if (last === undefined || r.lastHour > last) last = r.lastHour;
  }
  return { first, last };
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms);
    timer.unref?.();
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

function emptyTokensBucket(key: string, agent?: AgentKind): UsageBucket {
  const b: UsageBucket = { key, tokens: zeroUsageTokens() };
  if (agent) b.agent = agent;
  return b;
}

/** 확인 시각(ms) — 모르면 -Infinity */
function quotaAt(q: AgentQuota): number {
  const t = q.observedAt ? Date.parse(q.observedAt) : NaN;
  return Number.isFinite(t) ? t : -Infinity;
}

function cloneJson<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function cloneQuota(q: AgentQuota): AgentQuota {
  return cloneJson(q);
}

function sameReset(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return !a && !b;
  const x = Date.parse(a);
  const y = Date.parse(b);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return a === b;
  return Math.abs(x - y) <= SERIES_RESET_TOLERANCE_MS;
}

/** 요약을 만드는 사이 저장소가 바뀌었다는 표지(오류로 남기지 않아요) */
const STORE_SWAPPED: unique symbol = Symbol('usage store swapped');

export function createUsageService(opts: UsageServiceOptions): UsageService {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => undefined);
  const pollMs = opts.pollMs ?? 15_000;
  const notifyGapMs = opts.notifyGapMs ?? 2_000;
  const sliceMs = opts.sliceMs ?? 8;
  const scanners = [...opts.scanners];
  const readers = new Map<AgentKind, QuotaReader>(opts.quotaReaders.map((r) => [r.agent, r] as const));

  const dbFile = opts.dbFile ?? join(opts.home, USAGE_INDEX_FILE);
  const openStoreFn =
    opts.openStore ??
    ((f: string) => {
      probeUsageIndex(f);
      return UsageStore.open(f);
    });
  let store: UsageStore | undefined;
  let storeError: string | undefined;
  /** 깨진 저장소를 치운 적이 있는지 — 프로세스마다 한 번만(되풀이 고리 막기) */
  let corruptHandled = false;
  /** 깨진 저장소를 치우고 새로 여는 중 */
  let recovering: Promise<void> | undefined;
  /** 저장소 세대 — 바꿔 끼우면 늘어요. 옛 세대의 훑기는 aborted를 보고 멈춰요 */
  let gen = 0;

  /** 저장소를 열어요 — 실패하면 오류를 돌려줘요 */
  function tryOpen(): unknown {
    try {
      store = openStoreFn(dbFile);
      storeError = undefined;
      return undefined;
    } catch (e) {
      store = undefined;
      return e;
    }
  }

  /** 깨진 저장소 파일을 한 번만 옆으로 치워요(로그 한 줄). 옮겼으면(또는 옮길 파일이 없으면) true */
  function moveAsideOnce(reason: string): boolean {
    if (corruptHandled) return false;
    corruptHandled = true;
    const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
    try {
      if (dbFile !== ':memory:') moveAsideCorrupt(dbFile, stamp);
    } catch (e) {
      log(`usage index is damaged (${reason}) and could not be moved aside: ${errorLine(e)}`);
      return false;
    }
    log(`usage index was damaged (${reason}); moved it aside as *.corrupt-${stamp} and rebuilding it`);
    return true;
  }

  {
    let err = tryOpen();
    if (err !== undefined && isCorruptDbError(err) && moveAsideOnce(errorLine(err))) err = tryOpen();
    if (err !== undefined) {
      storeError = `usage index could not be opened: ${errorLine(err)}`;
      log(storeError);
    }
  }

  // ---- 훑기 상태
  let onChange: (() => void) | undefined;
  let started = false;
  let stopped = false;
  let firstPassDone = false;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let busy: Promise<void> | undefined;
  const progress = new Map<AgentKind, UsageScanProgress>();
  const scanErrors = new Map<AgentKind, string>();
  const lastFp = new Map<AgentKind, string>();
  /** 실패한 스캐너 — 이 시각 전에는 폴링이 다시 훑지 않아요 */
  const scanFailures = new Map<AgentKind, { count: number; until: number }>();
  let lastYield = performance.now();

  // ---- 알림·캐시
  let notifyTimer: ReturnType<typeof setTimeout> | undefined;
  let lastNotify = 0;
  let summaryCache: { key: string; at: number; value: UsageSummary } | undefined;
  const passiveCache = new Map<AgentKind, { at: number; value: AgentQuota | undefined }>();
  /** 세션 제목 — 찾았으면 계속, 없으면 until까지(없음 10분, 시간 초과·조회 오류 15초) */
  const titleCache = new Map<string, { title?: string; until: number }>();

  // ---- 잔여량 새로고침 상태
  const refreshInFlight = new Map<AgentKind, Promise<boolean>>();
  const lastRefreshOk = new Map<AgentKind, number>();
  const lastRefreshFail = new Map<AgentKind, number>();
  const refreshErrors = new Map<AgentKind, string>();
  /** 마지막으로 서버에서 받은 값 — 저장소가 같은 값이라 건너뛰어도 확인 시각은 이걸로 보여요 */
  const lastRefreshValue = new Map<AgentKind, AgentQuota>();

  /** invalidate마다 늘어요 — 만들던 요약이 그 사이 쓰기를 놓쳤는지 봐요 */
  let cacheEpoch = 0;

  function invalidate(): void {
    summaryCache = undefined;
    cacheEpoch++;
  }

  function requestNotify(): void {
    if (!onChange || stopped || notifyTimer) return;
    const gap = firstPassDone ? notifyGapMs : Math.max(notifyGapMs, 5_000);
    const wait = Math.max(0, lastNotify + gap - Date.now());
    notifyTimer = setTimeout(() => {
      notifyTimer = undefined;
      if (stopped) return;
      lastNotify = Date.now();
      try {
        onChange?.();
      } catch (e) {
        log(`usage change notify failed: ${errorLine(e)}`);
      }
    }, wait);
    notifyTimer.unref?.();
  }

  async function yieldNow(): Promise<void> {
    // WAL이 커졌으면 worker checkpoint가 다 옮길 때까지 쓰기를 세워요(이 스레드는 막지 않아요) — 다음 쓰기가 WAL을 처음부터 써요
    const wal = store?.walBackpressure();
    if (wal) {
      await wal;
      lastYield = performance.now();
      return;
    }
    if (performance.now() - lastYield < sliceMs) return;
    await new Promise<void>((r) => setImmediate(r));
    lastYield = performance.now();
  }

  /**
   * 쓰기 메서드를 센 저장소(스캐너에 넘겨요) — 비공개 필드 때문에 this는 원래 저장소로 묶어요.
   * 저장소가 던진 SQLite 오류는 onError로도 알려요: 스캐너가 파일마다 잡아 삼켜도 이번 훑기는 실패로 쳐요.
   * transaction은 콜백(스캐너 코드) 오류가 섞이니 따로(onTxError) — 안의 저장소 호출은 각자 onError로 와요
   */
  function countingStore(target: UsageStore, onWrite: () => void, onError: (e: unknown) => void, onTxError: (e: unknown) => void): UsageStore {
    return new Proxy(target, {
      get(t, prop) {
        const v: unknown = Reflect.get(t, prop, t);
        if (typeof v !== 'function') return v;
        const fn = v as (...a: unknown[]) => unknown;
        const counts = typeof prop === 'string' && WRITE_METHODS.has(prop);
        const fail = prop === 'transaction' ? onTxError : onError;
        return (...a: unknown[]) => {
          let r: unknown;
          try {
            r = fn.apply(t, a);
          } catch (e) {
            if (isSqliteError(e)) fail(e);
            throw e;
          }
          if (counts && (prop !== 'addQuotaSnapshot' || r === true)) onWrite();
          return r;
        };
      },
    });
  }

  /** 우리 저장소가 깨졌다는 오류면 옆으로 치우고 새로 만들어요(프로세스마다 한 번) */
  function noteStoreError(e: unknown): void {
    if (stopped || recovering || corruptHandled || !store || !isCorruptDbError(e)) return;
    const reason = errorLine(e);
    recovering = recoverStore(reason).finally(() => {
      recovering = undefined;
      if (store && started && !stopped) startFirstPass();
    });
  }

  async function recoverStore(reason: string): Promise<void> {
    gen++;
    const old = store;
    store = undefined;
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = undefined;
    invalidate();
    // 도는 훑기는 세대가 바뀐 걸(aborted) 보고 곧 멈춰요 — 그 뒤에 닫고 옮겨요(Windows는 열린 파일을 못 옮겨요)
    while (busy) await busy;
    old?.close();
    // worker가 checkpoint로 파일을 열고 있으면 끝날 때까지(Windows는 열린 파일을 못 옮겨요)
    await old?.checkpointIdle();
    progress.clear();
    scanErrors.clear();
    scanFailures.clear();
    lastFp.clear();
    passiveCache.clear();
    // 스캐너 메모리 상태는 옛 저장소 기준이에요 — 그대로 두면 새 저장소에서 안 바뀐 파일을 건너뛰어요
    for (const sc of scanners) {
      try {
        sc.reset?.();
      } catch (e) {
        log(`usage scanner reset failed (${sc.agent}): ${errorLine(e)}`);
      }
    }
    firstPassDone = false;
    if (stopped) return;
    if (!moveAsideOnce(reason)) {
      storeError = `usage index is damaged: ${reason}`;
    } else {
      const err = tryOpen();
      if (err !== undefined) {
        storeError = `usage index could not be opened: ${errorLine(err)}`;
        log(storeError);
      }
      // 여는 동안 멈췄으면 새 저장소도 닫아요(tryOpen이 바꾼 store — 좁혀진 타입을 풀어요)
      const fresh = store as UsageStore | undefined;
      if (stopped && fresh) {
        fresh.close();
        store = undefined;
      }
    }
    invalidate();
    requestNotify();
  }

  function startFirstPass(): void {
    busy = firstPass(gen)
      .catch((e) => log(`usage first pass failed: ${errorLine(e)}`))
      .finally(() => {
        busy = undefined;
      });
  }

  async function runScan(sc: UsageScanner): Promise<boolean> {
    const st = store;
    if (!st || stopped) return false;
    const myGen = gen;
    let writes = 0;
    /** 이번 훑기에서 저장소가 던진 첫 오류(스캐너가 삼켰어도) */
    let storeFail: unknown;
    let txFail: unknown;
    const ctx: UsageScanContext = {
      store: countingStore(
        st,
        () => {
          writes++;
        },
        (e) => {
          storeFail ??= e;
        },
        (e) => {
          txFail ??= e;
        },
      ),
      now: now(),
      progress(p) {
        progress.set(sc.agent, { filesDone: Math.max(0, p.filesDone), filesTotal: Math.max(0, p.filesTotal) });
        if (!firstPassDone) requestNotify();
      },
      yieldNow,
      get aborted() {
        return stopped || gen !== myGen;
      },
      log: (m) => log(`${sc.agent}: ${m}`),
    };
    try {
      await sc.scan(ctx);
      if (gen !== myGen) return false; // 저장소를 바꿔 끼웠어요 — 이 훑기는 버려요
      // 스캐너가 파일마다 잡아 삼킨 저장소 오류(디스크 가득·깨짐 등)도 이번 훑기의 실패예요 — 다 된 걸로 치지 않아요
      const swallowed = storeFail ?? txFail;
      if (swallowed !== undefined) throw swallowed;
      if (!stopped) {
        const p = progress.get(sc.agent);
        if (p) progress.set(sc.agent, { filesDone: Math.max(p.filesDone, p.filesTotal), filesTotal: p.filesTotal });
        try {
          if (!st.getMeta(`firstPass:${sc.agent}`)) st.setMeta(`firstPass:${sc.agent}`, new Date(now()).toISOString());
        } catch (e) {
          if (isSqliteError(e)) storeFail ??= e;
          throw e;
        }
      }
      scanFailures.delete(sc.agent);
      if (scanErrors.delete(sc.agent)) requestNotify();
      return true;
    } catch (e) {
      if (gen !== myGen) return false;
      const line = errorLine(e);
      if (scanErrors.get(sc.agent) !== line) log(`${sc.agent} usage scan failed: ${line}`);
      scanErrors.set(sc.agent, line);
      const count = (scanFailures.get(sc.agent)?.count ?? 0) + 1;
      scanFailures.set(sc.agent, { count, until: now() + Math.min(SCAN_RETRY_MAX_MS, SCAN_RETRY_BASE_MS * 2 ** (count - 1)) });
      requestNotify();
      // 우리 저장소가 깨졌으면 치우고 새로(다른 DB — Codex state_5.sqlite 등 — 의 오류로는 치우지 않아요)
      if (storeFail !== undefined) noteStoreError(storeFail);
      return false;
    } finally {
      if (writes > 0) {
        invalidate();
        requestNotify();
      }
    }
  }

  async function fingerprintOf(sc: UsageScanner): Promise<string> {
    try {
      return await sc.fingerprint();
    } catch (e) {
      return `error:${errorLine(e)}`;
    }
  }

  async function firstPass(myGen: number): Promise<void> {
    for (const sc of scanners) {
      if (stopped || gen !== myGen) return;
      // 훑기 전에 서명을 잡아요 — 훑는 동안 바뀐 것은 다음 폴링이 알아채요
      const fp = await fingerprintOf(sc);
      if (await runScan(sc)) lastFp.set(sc.agent, fp);
    }
    if (stopped || gen !== myGen) return;
    firstPassDone = true;
    invalidate();
    requestNotify();
    pollTimer = setInterval(() => void poll(), pollMs);
    pollTimer.unref?.();
  }

  async function pollOnce(): Promise<void> {
    const myGen = gen;
    for (const sc of scanners) {
      if (stopped || gen !== myGen) return;
      // 실패한 스캐너는 기다렸다가(1분부터 두 배씩, 30분까지) 다시 — 폴링마다 같은 실패를 되풀이하지 않게
      const failed = scanFailures.get(sc.agent);
      if (failed && now() < failed.until) continue;
      const fp = await fingerprintOf(sc);
      if (fp === lastFp.get(sc.agent)) continue;
      if (await runScan(sc)) lastFp.set(sc.agent, fp);
    }
  }

  function poll(): void {
    if (busy || recovering || stopped || !store) return;
    busy = pollOnce().finally(() => {
      busy = undefined;
    });
  }

  // ---- 잔여량

  async function passiveOf(agent: AgentKind): Promise<AgentQuota | undefined> {
    const r = readers.get(agent);
    if (!r) return undefined;
    const c = passiveCache.get(agent);
    if (c && now() - c.at < PASSIVE_CACHE_MS) return c.value;
    let value: AgentQuota | undefined;
    try {
      value = await r.passive();
    } catch (e) {
      log(`${agent} quota read failed: ${errorLine(e)}`);
      value = undefined;
    }
    passiveCache.set(agent, { at: now(), value });
    if (value && store) {
      try {
        // 이력(quotaSeries·플랜 이력)용 — 같은 값이면 저장소가 건너뛰어요. 저장소의 마지막 것보다 오래된 passive는 이미 지난 값이라 남기지 않아요
        // (저장소는 순서가 거꾸로 온 과거 기록도 받아요 — 스캐너가 처음 훑기에서 오래된 것부터 넣으니까요)
        const at = value.observedAt ? Date.parse(value.observedAt) : NaN;
        const latest = store.latestQuota(agent);
        if (Number.isFinite(at) && (!latest || at > latest.observedAt) && store.addQuotaSnapshot(value)) invalidate();
      } catch (e) {
        log(`${agent} quota snapshot not saved: ${errorLine(e)}`);
        noteStoreError(e);
      }
    }
    return value;
  }

  /** 서버 조회로 받은 가장 최근 값(메모리·저장소) — 리셋권·결제·플랜을 이어 받을 데 */
  function accountQuotaOf(agent: AgentKind): AgentQuota | undefined {
    const src = ACCOUNT_SOURCE[agent];
    if (!src) return undefined;
    const mem = lastRefreshValue.get(agent);
    let best = mem?.source === src ? mem : undefined;
    try {
      const s = store?.latestQuota(agent, src);
      if (s && (!best || s.observedAt > quotaAt(best))) best = s.quota;
    } catch (e) {
      noteStoreError(e);
    }
    return best;
  }

  /** 에이전트 하나의 지금 잔여량 — 저장소의 가장 최근 것·passive·방금 서버에서 받은 것 중 확인 시각이 가장 늦은 쪽 */
  async function quotaOf(agent: AgentKind): Promise<AgentQuota | undefined> {
    const passive = await passiveOf(agent);
    let stored: StoredQuota | undefined;
    try {
      stored = store?.latestQuota(agent);
    } catch (e) {
      stored = undefined;
      noteStoreError(e);
    }
    const atOf = quotaAt;
    // 같은 시각이면 앞쪽(서버 조회 → passive → 저장소)이 이겨요
    const candidates = [lastRefreshValue.get(agent), passive, stored?.quota].filter((q): q is AgentQuota => q !== undefined);
    let pick: AgentQuota | undefined;
    for (const c of candidates) if (!pick || atOf(c) > atOf(pick)) pick = c;
    const err = refreshErrors.get(agent);
    if (!pick) {
      if (!err) return undefined;
      return { agent, source: DEFAULT_SOURCE[agent], windows: [], stale: true, error: err };
    }
    const q = cloneQuota(pick);
    q.agent = agent;
    // 기록 파일 스냅숏에는 리셋권·결제·플랜이 없어요 — 6시간 안에 서버에서 받은 값이 있으면 이어 받아요(더 새 스냅숏이 와도, 데몬이 다시 떠도)
    const src = ACCOUNT_SOURCE[agent];
    if (src && q.source !== src && (q.resetCredits === undefined || q.extra === undefined || q.plan === undefined)) {
      const acc = accountQuotaOf(agent);
      if (acc && now() - quotaAt(acc) <= QUOTA_STALE_MS) {
        if (q.resetCredits === undefined && acc.resetCredits) q.resetCredits = cloneJson(acc.resetCredits);
        if (q.extra === undefined && acc.extra) q.extra = cloneJson(acc.extra);
        if (q.plan === undefined && acc.plan) q.plan = acc.plan;
      }
    }
    q.stale = quotaIsStale(q, now());
    if (err) q.error = err;
    else delete q.error;
    return q;
  }

  async function quotasFor(agents: readonly AgentKind[]): Promise<AgentQuota[]> {
    const out = await Promise.all(agents.map((a) => quotaOf(a)));
    return out.filter((q): q is AgentQuota => q !== undefined);
  }

  async function refreshOne(agent: AgentKind, force: boolean): Promise<boolean> {
    const r = readers.get(agent);
    if (!r?.refresh) return false;
    const running = refreshInFlight.get(agent);
    if (running) return running;
    const t = now();
    const ok = lastRefreshOk.get(agent);
    if (ok !== undefined && t - ok < (force ? REFRESH_FORCE_MIN_GAP_MS : (REFRESH_MIN_GAP_MS_BY_AGENT[agent] ?? REFRESH_MIN_GAP_MS) - REFRESH_GAP_SLACK_MS)) return false;
    const fail = lastRefreshFail.get(agent);
    if (!force && fail !== undefined && t - fail < REFRESH_FAIL_BACKOFF_MS) return false;
    const refresh = r.refresh.bind(r);
    const p = (async () => {
      try {
        const q = await withTimeout(refresh(), REFRESH_TIMEOUT_MS, `${agent} quota refresh`);
        const value: AgentQuota = { ...q, agent, observedAt: q.observedAt ?? new Date(now()).toISOString() };
        lastRefreshOk.set(agent, t);
        lastRefreshFail.delete(agent);
        refreshErrors.delete(agent);
        lastRefreshValue.set(agent, { ...value, stale: false });
        if (store) {
          try {
            store.addQuotaSnapshot(value);
          } catch (e) {
            log(`${agent} quota snapshot not saved: ${errorLine(e)}`);
            noteStoreError(e);
          }
        }
        return true;
      } catch (e) {
        lastRefreshFail.set(agent, now());
        const line = errorLine(e);
        refreshErrors.set(agent, line);
        log(`${agent} quota refresh failed: ${line}`);
        return true;
      } finally {
        refreshInFlight.delete(agent);
        invalidate();
      }
    })();
    refreshInFlight.set(agent, p);
    return p;
  }

  // ---- 요약

  function emptySummary(sinceMs: number): UsageSummary {
    return {
      generatedAt: new Date(now()).toISOString(),
      sinceMs,
      indexing: indexing(),
      agents: [],
      quotas: [],
      daily: [],
      hourOfDay: [],
      projects: [],
      sessions: [],
      workflows: [],
      models: [],
      limitEvents: [],
      planHistory: [],
      quotaSeries: [],
    };
  }

  function indexing(): UsageIndexing {
    let filesDone = 0;
    let filesTotal = 0;
    for (const p of progress.values()) {
      filesDone += p.filesDone;
      filesTotal += p.filesTotal;
    }
    let done = !recovering && (firstPassDone || !store);
    if (!done && store) {
      // 지난 실행에서 처음 훑기를 마쳤으면 지금은 덧붙은 부분만 따라잡는 중이에요(합계가 모자라지 않아요)
      try {
        done = scanners.length === 0 || scanners.every((sc) => store!.getMeta(`firstPass:${sc.agent}`) !== undefined);
      } catch (e) {
        done = false;
        noteStoreError(e);
      }
    }
    const out: UsageIndexing = { done, filesDone, filesTotal: Math.max(filesTotal, filesDone) };
    const errors: Partial<Record<AgentKind, string>> = {};
    if (storeError) for (const sc of scanners) errors[sc.agent] = storeError;
    for (const [a, m] of scanErrors) errors[a] = m;
    if (Object.keys(errors).length > 0) out.errors = errors;
    return out;
  }

  async function titleOf(agent: AgentKind, id: string): Promise<string | undefined> {
    if (!opts.sessionTitle) return undefined;
    const key = `${agent}:${id}`;
    const c = titleCache.get(key);
    if (c && (c.title !== undefined || now() < c.until)) return c.title;
    const clean = (t: string | undefined): string | undefined => {
      const v = t?.trim() || undefined;
      return v && v.length > 120 ? v.slice(0, 120) : v;
    };
    // 조회 오류는 시간 초과처럼 짧게만 기억해요(색인기가 잠깐 바쁠 수 있어요)
    const lookup = opts.sessionTitle(agent, id).then(
      (t) => ({ ok: true as const, title: clean(t) }),
      () => ({ ok: false as const }),
    );
    let r: { ok: true; title: string | undefined } | { ok: false };
    try {
      r = await withTimeout(lookup, TITLE_TIMEOUT_MS, 'session title');
    } catch {
      // 시간 초과 — «없음»으로 10분 묶어 두지 않아요. 늦게 오면 받아 두고(다음 요약에 보여요) 아니면 15초 뒤 다시 물어요
      titleCache.set(key, { until: now() + TITLE_RETRY_MS });
      void lookup.then((late) => {
        if (!late.ok || stopped) return;
        titleCache.set(key, { title: late.title, until: now() + TITLE_MISS_TTL_MS });
        if (late.title) {
          invalidate();
          requestNotify();
        }
      });
      return undefined;
    }
    titleCache.set(key, r.ok ? { title: r.title, until: now() + TITLE_MISS_TTL_MS } : { until: now() + TITLE_RETRY_MS });
    return r.ok ? r.title : undefined;
  }

  function buildSessions(st: UsageStore, rows: UsageAggRow[], limit: number): UsageSessionBucket[] {
    const by = new Map<string, UsageSessionBucket & { first: number; last: number }>();
    for (const r of rows) {
      if (!r.sessionId) continue;
      const key = `${r.agent}:${r.sessionId}`;
      let b = by.get(key);
      if (!b) {
        b = { key, agent: r.agent, sessionId: r.sessionId, tokens: zeroUsageTokens(), first: r.firstHour, last: r.lastHour };
        by.set(key, b);
      }
      addUsageTokens(b.tokens, r.tokens);
      if (r.sub) b.subagentTokens = addUsageTokens(b.subagentTokens ?? zeroUsageTokens(), r.tokens);
      if (r.cwd && (!b.cwd || !r.sub)) b.cwd = r.cwd;
      b.first = Math.min(b.first, r.firstHour);
      b.last = Math.max(b.last, r.lastHour);
    }
    const top = [...by.values()].sort((a, b) => processedTokens(b.tokens) - processedTokens(a.tokens)).slice(0, limit);
    const byAgent = new Map<AgentKind, string[]>();
    for (const b of top) byAgent.set(b.agent, [...(byAgent.get(b.agent) ?? []), b.sessionId]);
    const metas = new Map<AgentKind, ReturnType<UsageStore['sessionsMeta']>>();
    for (const [agent, ids] of byAgent) metas.set(agent, st.sessionsMeta(agent, ids));
    return top.map(({ first, last, ...b }) => {
      const m = metas.get(b.agent)?.get(b.sessionId);
      const out: UsageSessionBucket = { ...b };
      if (m?.title) out.label = m.title;
      if (m?.cwd) out.cwd = m.cwd;
      if (m?.costUsd !== undefined) out.estimatedCostUsd = m.costUsd;
      out.firstAt = iso(m?.firstAt) ?? hourIso(first);
      out.lastAt = iso(m?.lastAt) ?? hourIso(last);
      return out;
    });
  }

  function buildProjects(rows: UsageAggRow[], limit: number): UsageProjectBucket[] {
    const folders = opts
      .folders()
      .map((folder) => ({ folder, key: pathKey(folder.path) }))
      .sort((a, b) => b.key.length - a.key.length);
    const by = new Map<string, UsageProjectBucket & { agents: Set<AgentKind>; first: number; last: number }>();
    for (const r of rows) {
      const cwd = r.cwd ?? '';
      const f = folderForCwd(cwd, folders);
      const key = f ? f.path : cwd;
      const mapKey = f ? `f:${f.id}` : `c:${cwd ? pathKey(cwd) : ''}`;
      let b = by.get(mapKey);
      if (!b) {
        b = { key, cwd: key, tokens: zeroUsageTokens(), agents: new Set(), first: r.firstHour, last: r.lastHour };
        if (f) {
          b.folderId = f.id;
          b.label = f.label;
        }
        by.set(mapKey, b);
      }
      addUsageTokens(b.tokens, r.tokens);
      b.agents.add(r.agent);
      b.first = Math.min(b.first, r.firstHour);
      b.last = Math.max(b.last, r.lastHour);
    }
    return [...by.values()]
      .sort((a, b) => processedTokens(b.tokens) - processedTokens(a.tokens))
      .slice(0, limit)
      .map(({ agents, first, last, ...b }) => {
        const out: UsageProjectBucket = { ...b, firstAt: hourIso(first), lastAt: hourIso(last) };
        if (agents.size === 1) out.agent = [...agents][0]!;
        return out;
      });
  }

  function buildWorkflows(st: UsageStore, rows: UsageAggRow[]): UsageWorkflowBucket[] {
    const byAgent = new Map<AgentKind, string[]>();
    for (const r of rows) if (r.runId) byAgent.set(r.agent, [...(byAgent.get(r.agent) ?? []), r.runId]);
    const metas = new Map<AgentKind, ReturnType<UsageStore['workflowsMeta']>>();
    for (const [agent, ids] of byAgent) metas.set(agent, st.workflowsMeta(agent, ids));
    const out: UsageWorkflowBucket[] = [];
    for (const r of rows) {
      if (!r.runId) continue;
      const m = metas.get(r.agent)?.get(r.runId);
      const b: UsageWorkflowBucket = {
        key: r.runId,
        agent: r.agent,
        runId: r.runId,
        sessionId: m?.sessionId ?? r.sessionId ?? '',
        tokens: r.tokens,
        firstAt: iso(m?.startedAt) ?? hourIso(r.firstHour),
        lastAt: hourIso(r.lastHour),
      };
      if (m?.name) b.label = m.name;
      const cwd = m?.cwd ?? r.cwd;
      if (cwd) b.cwd = cwd;
      if (m?.agentCount !== undefined) b.agentCount = m.agentCount;
      if (m?.durationMs !== undefined) b.durationMs = m.durationMs;
      if (m?.status) b.status = m.status;
      out.push(b);
    }
    return out;
  }

  function buildPlanHistory(snaps: readonly StoredQuota[]): UsagePlanPeriod[] {
    const out: UsagePlanPeriod[] = [];
    const open = new Map<AgentKind, UsagePlanPeriod>();
    for (const s of snaps) {
      const plan = s.plan ?? s.quota.plan;
      if (!plan) continue;
      const at = new Date(s.observedAt).toISOString();
      const cur = open.get(s.agent);
      if (cur && cur.plan === plan) {
        cur.to = at;
        continue;
      }
      const p: UsagePlanPeriod = { agent: s.agent, plan, from: at, to: at };
      out.push(p);
      open.set(s.agent, p);
    }
    return out;
  }

  function buildQuotaSeries(st: UsageStore, quotas: readonly AgentQuota[], agent: AgentKind | undefined): UsageQuotaSeries[] {
    if (quotas.length === 0) return [];
    const snaps = st.quotaSnapshots(now() - SERIES_LOOKBACK_MS, agent);
    const out: UsageQuotaSeries[] = [];
    for (const q of quotas) {
      for (const w of q.windows) {
        const pts = new Map<number, number>();
        for (const s of snaps) {
          if (s.agent !== q.agent) continue;
          const sw = s.quota.windows.find((x) => x.kind === w.kind && (x.scope ?? '') === (w.scope ?? '') && sameReset(x.resetsAt, w.resetsAt));
          if (sw && Number.isFinite(sw.usedPercent)) pts.set(s.observedAt, sw.usedPercent);
        }
        const cur = q.observedAt ? Date.parse(q.observedAt) : NaN;
        if (Number.isFinite(cur) && Number.isFinite(w.usedPercent)) pts.set(cur, w.usedPercent);
        if (pts.size === 0) continue;
        const points = [...pts.entries()]
          .sort((a, b) => a[0] - b[0])
          .slice(-SERIES_MAX_POINTS)
          .map(([t, v]) => [new Date(t).toISOString(), v] as [string, number]);
        const series: UsageQuotaSeries = { agent: q.agent, kind: w.kind, points };
        if (w.scope) series.scope = w.scope;
        if (w.resetsAt) series.resetsAt = w.resetsAt;
        out.push(series);
      }
    }
    return out;
  }

  async function buildSummary(sinceMs: number, agent: AgentKind | undefined, limit: number): Promise<UsageSummary> {
    const out = emptySummary(sinceMs);
    const agents = AGENT_KINDS.filter((a) => !agent || a === agent);
    out.quotas = await quotasFor(agents);
    const st = store;
    if (!st) return out;
    const from = now() - sinceMs;
    /** 질의 사이 양보 — 그새 저장소를 바꿔 끼웠으면(손상 복구·종료) 이 답은 버려요 */
    const pause = async () => {
      await yieldNow();
      if (store !== st) throw STORE_SWAPPED;
    };
    try {
      // 에이전트별 — 비용(estimatedCostUsd)은 싣지 않아요: 세션 비용(cost-state)은 세션 전체 값이라 기간 합계로 더하면 틀려요
      for (const r of st.query({ sinceMs: from, agent, groupBy: [] })) {
        out.agents.push({ key: r.agent, agent: r.agent, tokens: r.tokens, firstAt: hourIso(r.firstHour), lastAt: hourIso(r.lastHour) });
      }
      // 서브에이전트·워크플로우 몫 — 목록 상한과 상관없이 기간 전체로(화면의 비중이 하한이 되지 않게)
      for (const b of out.agents) {
        b.subagentTokens = zeroUsageTokens();
        b.workflowTokens = zeroUsageTokens();
      }
      const bucketOf = (a: AgentKind) => out.agents.find((b) => b.agent === a);
      // 질의 사이마다 이벤트 루프를 놓아줘요(90일 질의 하나가 수십 ms라 다 이어 돌면 100ms를 넘어요)
      await pause();
      for (const r of st.query({ sinceMs: from, agent, groupBy: ['sub'] })) {
        const b = bucketOf(r.agent);
        if (b?.subagentTokens && r.sub) addUsageTokens(b.subagentTokens, r.tokens);
      }
      await pause();
      for (const r of st.query({ sinceMs: from, agent, groupBy: [], workflowsOnly: true })) {
        const b = bucketOf(r.agent);
        if (b?.workflowTokens) addUsageTokens(b.workflowTokens, r.tokens);
      }
      // 날짜·시간대(로컬)
      await pause();
      const daily = new Map<string, UsageBucket & { day: string; agent: AgentKind }>();
      const hod = new Map<AgentKind, number[]>();
      for (const r of st.query({ sinceMs: from, agent, groupBy: ['hour'] })) {
        const ms = (r.hour ?? 0) * 3_600_000;
        const day = localDay(ms);
        const key = `${day}|${r.agent}`;
        let b = daily.get(key);
        if (!b) {
          b = { ...emptyTokensBucket(day, r.agent), day, agent: r.agent };
          daily.set(key, b);
        }
        addUsageTokens(b.tokens, r.tokens);
        const arr = hod.get(r.agent) ?? new Array<number>(24).fill(0);
        const h = new Date(ms).getHours();
        arr[h] = (arr[h] ?? 0) + processedTokens(r.tokens);
        hod.set(r.agent, arr);
      }
      out.daily = [...daily.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.agent < b.agent ? -1 : 1));
      out.hourOfDay = AGENT_KINDS.filter((a) => hod.has(a)).map((a) => ({ agent: a, processed: hod.get(a)! }));
      await pause();
      out.projects = buildProjects(st.query({ sinceMs: from, agent, groupBy: ['cwd'] }), limit);
      await pause();
      out.sessions = buildSessions(st, st.query({ sinceMs: from, agent, groupBy: ['session_id', 'sub'] }), limit);
      await pause();
      out.workflows = buildWorkflows(st, st.query({ sinceMs: from, agent, groupBy: ['run_id', 'session_id'], workflowsOnly: true, limit }));
      await pause();
      out.models = st
        .query({ sinceMs: from, agent, groupBy: ['model'] })
        .sort((a, b) => processedTokens(b.tokens) - processedTokens(a.tokens))
        .map((r) => {
          const model = r.model ?? 'unknown';
          return { key: `${r.agent}:${model}`, label: model, agent: r.agent, model, tokens: r.tokens, firstAt: hourIso(r.firstHour), lastAt: hourIso(r.lastHour) };
        });
      out.limitEvents = st.limitEvents(from, agent).map((e) => {
        const ev: UsageSummary['limitEvents'][number] = { agent: e.agent, at: new Date(e.at).toISOString(), kind: e.kind };
        const r = iso(e.resetsAt);
        if (r) ev.resetsAt = r;
        return ev;
      });
      await pause();
      out.planHistory = buildPlanHistory(st.quotaSnapshots(from, agent));
      await pause();
      out.quotaSeries = buildQuotaSeries(st, out.quotas, agent);
    } catch (e) {
      if (e === STORE_SWAPPED) return out;
      const line = `usage index read failed: ${errorLine(e)}`;
      log(line);
      noteStoreError(e);
      const errors = { ...(out.indexing.errors ?? {}) };
      for (const a of agents) errors[a] ??= line;
      out.indexing.errors = errors;
      return out;
    }
    // 제목이 없는 세션은 세션 색인기에서(저장하지 않아요)
    await Promise.all(
      out.sessions.map(async (s) => {
        if (s.label) return;
        const t = await titleOf(s.agent, s.sessionId);
        if (t) s.label = t;
      }),
    );
    return out;
  }

  return {
    async summary(p = {}) {
      const sinceMs = clamp(Number.isFinite(p.sinceMs) ? (p.sinceMs as number) : USAGE_DEFAULT_SINCE_MS, 0, USAGE_MAX_SINCE_MS);
      const limit = clamp(Math.floor(Number.isFinite(p.limit) ? (p.limit as number) : USAGE_DEFAULT_LIMIT), 1, USAGE_MAX_LIMIT);
      // 허브는 기간 시작을 로컬 자정으로 정해 sinceMs가 요청마다 조금씩 달라요 — 분 단위로 내려 캐시가 맞게 해요(저장소는 시간 단위)
      const key = JSON.stringify([Math.floor(sinceMs / 60_000), p.agent ?? '', limit]);
      const t = now();
      if (summaryCache && summaryCache.key === key && t - summaryCache.at < SUMMARY_CACHE_MS) {
        // 진행(처음 훑기)은 늘 새로
        return { ...summaryCache.value, indexing: indexing() };
      }
      const myGen = gen;
      const myEpoch = cacheEpoch;
      const value = await buildSummary(sinceMs, p.agent, limit);
      // 만드는 사이 저장소를 바꿔 끼웠거나 새 값이 써졌으면(invalidate) 캐시에 두지 않아요 — 쓰기 앞 값이 다음 요청에 다시 나가지 않게
      if (gen === myGen && cacheEpoch === myEpoch) summaryCache = { key, at: t, value };
      return value;
    },

    async refreshQuota(p = {}) {
      const agents = AGENT_KINDS.filter((a) => (!p.agent || a === p.agent) && readers.has(a));
      const force = p.force === true;
      const results = await Promise.all(agents.map(async (a) => ((await refreshOne(a, force)) ? a : undefined)));
      const refreshed = results.filter((a): a is AgentKind => a !== undefined);
      // ~/.claude.json도 다시 읽어요(싸요) — Claude Code가 그 사이 새 캐시를 남겼으면 그 값이, 리셋권·플랜도 새로
      if (!p.agent || p.agent === 'claude') passiveCache.delete('claude');
      const quotas = await quotasFor(p.agent ? [p.agent] : AGENT_KINDS);
      if (refreshed.length > 0) {
        invalidate();
        requestNotify();
      }
      return { quotas, refreshed };
    },

    start(cb) {
      if (started || stopped) return;
      started = true;
      onChange = cb;
      if (!store || recovering) return; // 되살리는 중이면 끝난 뒤 처음 훑기를 시작해요
      startFirstPass();
    },

    stop() {
      if (stopped) return;
      stopped = true;
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = undefined;
      if (notifyTimer) clearTimeout(notifyTimer);
      notifyTimer = undefined;
      const st = store;
      store = undefined;
      // 도는 훑기는 aborted를 보고 곧 멈춰요 — 그 뒤에 닫아요(파일 하나의 transaction은 동기라 반쯤 쓰이지 않아요)
      void (busy ?? Promise.resolve()).finally(() => st?.close());
    },

    async whenIdle() {
      while (busy || recovering) await (busy ?? recovering);
    },
  };
}

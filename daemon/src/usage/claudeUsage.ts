// Claude 사용량 스캐너·잔여량 리더(D57).
// 스캐너: <claudeDir>/projects 아래 transcript의 assistant 레코드 message.usage를 시간 단위로 모아 저장소에 더해요.
//   본 세션 <slug>/<sessionId>.jsonl, 서브에이전트 <slug>/<sessionId>/subagents/agent-<id>.jsonl(sub, 부모 세션),
//   워크플로우 agent <slug>/<sessionId>/subagents/workflows/<runId>/agent-<id>.jsonl(sub, runId). 부모 세션 id는 경로에서 얻어요.
//   한 응답이 content block마다 같은 usage로 여러 줄이고, 긴 세션은 이어 붙인·다시 쓴 대화로 같은 응답이 수천 줄 뒤에 또 나와요 —
//   message.id로 중복을 지워요(커서 state: 늘어난 값을 맞추는 최근 id 링, 저장소 seen_ids 표: 이 파일에서 센 id 전부의 48비트 해시).
//   줄 단위로 덧붙은 부분만 읽고, 표지 문자열이 없는 줄(큰 도구 결과 등)은 JSON.parse하지 않아요.
// 잔여량 passive: Claude Code가 ~/.claude.json에 남긴 마지막 사용량 조회 결과(cachedUsageUtilization)에서 정해진 키만 뽑아요.
// 잔여량 refresh: Claude Code CLI(번들 claude.exe)를 빈 cwd에서 -p stream-json으로 띄워 제어 요청 initialize·get_usage만 보내요 —
//   CLI 자체 로그인으로 서버에 물어요(턴 없음, 세션 기록 없음). Mk42는 토큰을 읽지 않고, reset_rate_limits는 보내지 않아요.
// 읽기 전용이에요. 대화 본문은 파싱만 하고 남기지 않아요(수·id·경로·모델 이름·제목 앞 120자만).
// 자격 증명 파일(.credentials.json·sessions/*.key)은 열지 않아요. 계정 식별자(이메일·이름·uuid)는 꺼내지 않아요.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, type Stats } from 'node:fs';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentQuota, UsageResetCredits, UsageTokens, UsageWindow, UsageWindowKind } from '@mark42/protocol';
import { claudeConfigDir, defaultMark42Home, normalizePath } from '@mark42/protocol/paths';
import { compareVersions } from '../extensions.ts';
import { parseWorkflowRun } from '../tasks/claudeTasks.ts';
import { clipText, isRec, num, str, type Rec } from '../tasks/common.ts';
import { cleanModel, cursorKeyPages, hourOf, type QuotaReader, type UsageHourRow, type UsageLimitHit, type UsageScanContext, type UsageScanner } from './types.ts';

export interface ClaudeUsageOptions {
  /** CLAUDE_CONFIG_DIR 또는 ~/.claude */
  claudeDir?: string;
  /** ~/.claude.json 위치(기본: CLAUDE_CONFIG_DIR가 있으면 그 안의 .claude.json, 없으면 홈의 .claude.json) */
  claudeJson?: string;
  /** 기본 경로 계산에 쓰는 환경 변수(시험용) */
  env?: NodeJS.ProcessEnv;
  /** Claude Code 확장 폴더들(번들 CLI를 찾을 곳, 기본: ~/.mk42/extensions·~/.vscode/extensions) */
  extensionsDirs?: string[];
  /** 확장 번들 CLI가 없을 때 쓸 claude 실행 파일(시험: .mjs 가짜 CLI) */
  claudeBin?: string;
  /** get_usage를 물을 때 CLI의 cwd(빈 폴더, 기본 <MARK42_HOME>/usage/claude-cwd) */
  claudeCwd?: string;
  /** get_usage 한 번의 한도(기본 CLAUDE_USAGE_TUNING.refreshTimeoutMs) */
  refreshTimeoutMs?: number;
  now?: () => number;
  log?: (m: string) => void;
}

/** 시험에서 조절할 수 있는 내부 값 */
export const CLAUDE_USAGE_TUNING = {
  /** 한 번에 읽는 크기 */
  chunkBytes: 1024 * 1024,
  /** 이보다 긴 줄은 건너뛰어요(큰 도구 결과) */
  maxLineBytes: 8 * 1024 * 1024,
  /** 이보다 짧은 줄만 제목·비용 표지를 더 찾아요 */
  smallLineBytes: 64 * 1024,
  /** 늘어난 값(같은 응답의 다음 줄)을 맞추려고 커서 state에 센 값까지 두는 최근 message id 수 */
  idRing: 64,
  /** 큰 파일은 이만큼 읽을 때마다 중간 저장(커서와 같은 transaction) */
  flushBytes: 64 * 1024 * 1024,
  /** 전체 목록 훑기 간격 — 그 사이엔 최근 세션만 다시 봐요 */
  fullWalkMs: 30 * 60_000,
  /** 최근 세션(덧붙음을 지켜보는 세션) */
  hotSessionMs: 7 * 24 * 3_600_000,
  /** 최근 파일(지문에서 stat하는 서브에이전트·워크플로우 파일) */
  hotFileMs: 24 * 3_600_000,
  /** 결과 json 없이 이만큼 안에 움직인 워크플로우는 실행 중으로 */
  runningWorkflowMs: 15 * 60_000,
  /** ~/.claude.json이 이보다 크면 읽지 않아요 */
  maxClaudeJsonBytes: 64 * 1024 * 1024,
  /** get_usage 한 번의 한도 — 서비스 한도(45초)보다 짧게 */
  refreshTimeoutMs: 30_000,
  /** CLI 표준 출력을 이만큼까지만 읽어요 */
  maxStdoutBytes: 1024 * 1024,
  /** 답을 받고 stdin을 닫은 뒤 이만큼 안에 안 끝나면 끝내요 */
  closeGraceMs: 2_000,
};

/** 잔여량 값이 이보다 오래되면 stale */
export const CLAUDE_QUOTA_STALE_MS = 6 * 3_600_000;

const CURSOR_JSONL = 'claude:jsonl:';
const CURSOR_WF = 'claude:wf:';
const TITLE_MAX = 120;

// 이 표지가 있는 줄만 JSON.parse해요 — assistant 레코드(오류 줄 포함)에는 늘 "usage":가 있어요
const MARK_USAGE = Buffer.from('"usage":');
const MARK_SMALL = ['"type":"cost-state"', '"type":"custom-title"', '"type":"ai-title"', '"type":"summary"'].map((m) => Buffer.from(m));

type FileKind = 'main' | 'sub' | 'wf';

interface TranscriptFile {
  path: string;
  kind: FileKind;
  /** 뿌리(부모) 세션 id */
  sessionId: string;
  runId?: string;
  size: number;
  mtimeMs: number;
}

interface WorkflowJson {
  path: string;
  runId: string;
  sessionId: string;
}

interface SessionEntry {
  slugDir: string;
  sessionId: string;
  /** 이 세션 파일·폴더의 가장 늦은 mtime */
  lastActive: number;
}

/** 커서 state — 작게(수 KB) 둬요. 센 id 전부는 저장소 seen_ids 표에 있어요 */
interface FileState {
  /** 최근 message id → 이미 센 [input, cacheRead, cacheWrite, output, reasoning] */
  ids?: [string, number, number, number, number, number][];
  /** (옛 판) 이 파일에서 센 id 전부의 48비트 해시(6바이트씩 base64) — 읽으면 seen_ids로 옮기고 다시 쓰지 않아요 */
  seen?: string;
  /** 긴 줄을 건너뛰는 중(다음 개행까지 버려요) */
  skip?: boolean;
  /** 이미 저장한 제목의 우선순위(custom-title 3 > summary 2 > ai-title 1) */
  tk?: number;
  /** 마지막으로 본 레코드 시각(시각 없는 줄용) */
  ts?: number;
  /** 워크플로우 cwd를 저장했어요 */
  wc?: boolean;
}

type Counted = [number, number, number, number, number];

function zero(): UsageTokens {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, requests: 0 };
}

/** rate_limit_info.rateLimitType → 창 종류 */
export function claudeLimitKind(t: unknown): UsageWindowKind {
  if (t === 'five_hour') return 'fiveHour';
  if (t === 'seven_day') return 'weekly';
  if (typeof t === 'string' && t.startsWith('seven_day_')) return 'weeklyScoped';
  return 'other';
}

/** 초·밀리초 어느 쪽이든 epoch ms로 */
function epochMs(v: unknown): number | undefined {
  const n = num(v);
  if (n === undefined || n <= 0) return undefined;
  return n < 1e12 ? n * 1000 : n;
}

/**
 * message id의 48비트 해시(FNV-1a 32비트 두 개) — 파일 안 중복 제거용. 파일 하나의 id는 수만 개 이하라 충돌은 무시해도 돼요
 * (3만 개에서 충돌 확률 약 10^-6, 충돌하면 응답 하나를 덜 세요).
 */
export function claudeIdHash(id: string): number {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < id.length; i++) {
    const c = id.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x01000193) ^ (b >>> 13);
  }
  return (a >>> 0) * 0x10000 + ((b >>> 0) & 0xffff);
}

function decodeSeen(v: unknown): Set<number> {
  const out = new Set<number>();
  if (typeof v !== 'string' || v.length === 0) return out;
  const buf = Buffer.from(v, 'base64');
  for (let o = 0; o + 6 <= buf.length; o += 6) out.add(buf.readUIntBE(o, 6));
  return out;
}

/** 파일시스템 오류(열기·읽기·stat — syscall이 붙어 와요)인지. 저장소(SQLite) 오류·그 밖의 오류는 아니에요 */
function isFsError(e: unknown): e is NodeJS.ErrnoException {
  return e instanceof Error && typeof (e as NodeJS.ErrnoException).syscall === 'string';
}

/** 파일 하나를 읽는 동안 모으는 값 — flush 때 저장소에 쓰고 비워요(링·센 id·제목 우선순위는 남겨요) */
class FileAcc {
  readonly f: TranscriptFile;
  rows = new Map<string, UsageHourRow>();
  ring: Map<string, Counted>;
  /**
   * 이번에 읽으며 센 id(해시) — 긴 세션은 이어 붙인·다시 쓴 대화로 같은 응답이 수천 줄 뒤에 또 나와요.
   * 지난번까지 센 것은 저장소 seen_ids에 있어요(stored일 때만 물어봐요)
   */
  seen = new Set<number>();
  /** 아직 저장소에 넣지 않은 해시(flush 때 커서와 같은 transaction으로 넣어요) */
  #unsaved: number[] = [];
  readonly #key: string;
  readonly #store: UsageScanContext['store'];
  /** 저장소에 이 파일의 센 id가 있어요(없으면 새 파일 — 줄마다 묻지 않아요) */
  readonly #stored: boolean;
  limits: UsageLimitHit[] = [];
  firstAt: number | undefined;
  lastAt: number | undefined;
  cwd: string | undefined;
  title: string | undefined;
  titleKind: number;
  costUsd: number | undefined;
  lastTs: number | undefined;
  wfCwdSaved: boolean;
  #cwdCache = new Map<string, string>();

  constructor(f: TranscriptFile, st: FileState, key: string, store: UsageScanContext['store']) {
    this.f = f;
    this.#key = key;
    this.#store = store;
    this.ring = new Map<string, Counted>();
    if (Array.isArray(st.ids)) {
      for (const e of st.ids) {
        if (Array.isArray(e) && typeof e[0] === 'string' && e.length === 6) this.ring.set(e[0], [e[1], e[2], e[3], e[4], e[5]].map((x) => (typeof x === 'number' ? x : 0)) as Counted);
      }
    }
    this.#stored = store.hasAnySeenIds(key);
    if (typeof st.seen === 'string') {
      // 옛 판 커서 — state의 해시(와 링의 id)를 표로 옮겨요
      for (const h of decodeSeen(st.seen)) this.#remember(h);
      for (const id of this.ring.keys()) this.#remember(claudeIdHash(id));
    }
    this.titleKind = st.tk ?? 0;
    this.lastTs = st.ts;
    this.wfCwdSaved = st.wc === true;
  }

  state(skip: boolean): FileState {
    const st: FileState = {};
    if (this.ring.size > 0) st.ids = [...this.ring].map(([id, c]): [string, number, number, number, number, number] => [id, c[0], c[1], c[2], c[3], c[4]]);
    if (skip) st.skip = true;
    if (this.titleKind > 0) st.tk = this.titleKind;
    if (this.lastTs !== undefined) st.ts = this.lastTs;
    if (this.wfCwdSaved) st.wc = true;
    return st;
  }

  #remember(h: number): void {
    if (this.seen.has(h)) return;
    this.seen.add(h);
    this.#unsaved.push(h);
  }

  /** 이 파일에서 이미 센 응답인지 — 이번에 읽은 것, 그다음 저장소 */
  #counted(h: number): boolean {
    return this.seen.has(h) || (this.#stored && this.#store.hasSeenId(this.#key, h));
  }

  #normCwd(raw: string): string {
    let c = this.#cwdCache.get(raw);
    if (c === undefined) {
      try {
        c = normalizePath(raw);
      } catch {
        c = raw;
      }
      this.#cwdCache.set(raw, c);
    }
    return c;
  }

  record(r: Rec): void {
    const tsMs = typeof r.timestamp === 'string' ? Date.parse(r.timestamp) : NaN;
    if (Number.isFinite(tsMs)) this.lastTs = tsMs;
    const at = Number.isFinite(tsMs) ? tsMs : (this.lastTs ?? this.f.mtimeMs);
    switch (r.type) {
      case 'assistant':
        this.#assistant(r, at);
        break;
      case 'custom-title':
        this.#title(3, r.customTitle);
        break;
      case 'summary':
        this.#title(2, r.summary);
        break;
      case 'ai-title':
        this.#title(1, r.aiTitle);
        break;
      case 'cost-state':
        if (this.f.kind === 'main') {
          const c = num(r.totalCostUSD);
          if (c !== undefined && c >= 0) this.costUsd = c;
        }
        break;
    }
  }

  #title(kind: number, v: unknown): void {
    if (this.f.kind !== 'main' || kind < this.titleKind) return;
    const s = str(v);
    if (!s) return;
    const t = clipText(s, TITLE_MAX);
    if (!t) return;
    this.title = t;
    this.titleKind = kind;
  }

  #assistant(r: Rec, at: number): void {
    const msg = isRec(r.message) ? r.message : undefined;
    // 한도에 걸린 기록 — 오류 줄(<synthetic>)에 실려 와요
    const api = isRec(r.apiErrorParams) && isRec(r.apiErrorParams.rate_limit_info) ? r.apiErrorParams.rate_limit_info : undefined;
    const info = api ?? (isRec(r.quotaLimits) ? r.quotaLimits : undefined);
    if (info && info.status === 'rejected') {
      this.limits.push({ agent: 'claude', kind: claudeLimitKind(info.rateLimitType), at, resetsAt: epochMs(info.resetsAt) });
    }
    if (!msg || !isRec(msg.usage)) return;
    const rawModel = str(msg.model);
    if (rawModel === '<synthetic>') return;
    const u = msg.usage;
    const details = isRec(u.output_tokens_details) ? u.output_tokens_details : undefined;
    const cur: Counted = [
      Math.max(0, num(u.input_tokens) ?? 0),
      Math.max(0, num(u.cache_read_input_tokens) ?? 0),
      Math.max(0, num(u.cache_creation_input_tokens) ?? 0),
      Math.max(0, num(u.output_tokens) ?? 0),
      Math.max(0, num(details?.thinking_tokens) ?? 0),
    ];
    let add: Counted = cur;
    let requests = 1;
    const id = str(msg.id);
    if (id) {
      const prev = this.ring.get(id);
      if (prev) {
        // 같은 응답의 다음 줄 — 늘어난 만큼만(보통 0)
        add = [0, 0, 0, 0, 0];
        let any = false;
        for (let i = 0; i < 5; i++) {
          const d = cur[i]! - prev[i]!;
          if (d > 0) {
            add[i] = d;
            prev[i] = cur[i]!;
            any = true;
          }
        }
        this.ring.delete(id);
        this.ring.set(id, prev);
        if (!any) return;
        requests = 0;
      } else {
        const h = claudeIdHash(id);
        // 이미 센 응답의 사본(같은 파일에 다시 적힌 대화) — 더하지 않아요
        if (this.#counted(h)) return;
        this.#remember(h);
        this.ring.set(id, [...cur]);
        while (this.ring.size > CLAUDE_USAGE_TUNING.idRing) {
          const oldest = this.ring.keys().next().value;
          if (oldest === undefined) break;
          this.ring.delete(oldest);
        }
      }
    }
    const model = cleanModel(rawModel);
    const sub = this.f.kind !== 'main' || r.isSidechain === true;
    const rawCwd = str(r.cwd);
    const cwd = rawCwd ? this.#normCwd(rawCwd) : undefined;
    if (cwd && this.cwd === undefined) this.cwd = cwd;
    const hour = hourOf(at);
    const key = `${hour}|${this.f.sessionId}|${this.f.runId ?? ''}|${sub ? 1 : 0}|${model ?? ''}`;
    let row = this.rows.get(key);
    if (!row) {
      row = { agent: 'claude', at: hour * 3_600_000, sessionId: this.f.sessionId, runId: this.f.runId, sub, model, cwd, tokens: zero() };
      this.rows.set(key, row);
    } else if (cwd) row.cwd = cwd;
    const t = row.tokens;
    t.input += add[0];
    t.cacheRead += add[1];
    t.cacheWrite += add[2];
    t.output += add[3];
    t.reasoning += add[4];
    t.requests += requests;
    if (this.firstAt === undefined || at < this.firstAt) this.firstAt = at;
    if (this.lastAt === undefined || at > this.lastAt) this.lastAt = at;
  }

  /** 모은 값을 저장소에 쓰고(커서와 같은 transaction에서 부르세요) 비워요 */
  writeTo(ctx: UsageScanContext): void {
    const store = ctx.store;
    const f = this.f;
    if (this.rows.size > 0) store.addUsage([...this.rows.values()]);
    if (this.lastAt !== undefined || this.title !== undefined || this.costUsd !== undefined) {
      store.upsertSession({
        agent: 'claude',
        sessionId: f.sessionId,
        // 세션 cwd는 본 세션의 첫 cwd만(서브에이전트는 worktree일 수 있어요)
        cwd: f.kind === 'main' ? this.cwd : undefined,
        title: this.title,
        firstAt: this.firstAt,
        lastAt: this.lastAt,
        costUsd: this.costUsd,
      });
    }
    if (f.kind === 'wf' && f.runId && this.cwd && !this.wfCwdSaved) {
      store.upsertWorkflow({ agent: 'claude', runId: f.runId, sessionId: f.sessionId, cwd: this.cwd });
      this.wfCwdSaved = true;
    }
    for (const e of this.limits) store.addLimitEvent(e);
    if (this.#unsaved.length > 0) {
      store.addSeenIds(this.#key, this.#unsaved);
      this.#unsaved = [];
    }
    this.rows.clear();
    this.limits = [];
    this.title = undefined;
    this.costUsd = undefined;
    this.firstAt = undefined;
    this.lastAt = undefined;
  }
}

function shouldParse(line: Buffer): boolean {
  if (line.indexOf(MARK_USAGE) >= 0) return true;
  if (line.length > CLAUDE_USAGE_TUNING.smallLineBytes) return false;
  for (const m of MARK_SMALL) if (line.indexOf(m) >= 0) return true;
  return false;
}

function parseLine(line: Buffer): Rec | undefined {
  let s = 0;
  while (s < line.length && (line[s] === 0x20 || line[s] === 0x09)) s++;
  if (line[s] !== 0x7b) return undefined; // '{'
  try {
    const v: unknown = JSON.parse(line.toString('utf8'));
    return isRec(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

async function readdirSafe(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function statSafe(p: string): Promise<Stats | undefined> {
  try {
    return await stat(p);
  } catch {
    return undefined;
  }
}

const AGENT_FILE = /^agent-.+\.jsonl$/;

interface Walk {
  files: TranscriptFile[];
  workflowJsons: WorkflowJson[];
}

/**
 * Claude 사용량 스캐너 — 처음 훑기는 전체, 그 뒤엔 최근 세션(7일)만 다시 보고 30분마다 한 번 전체 목록을 다시 봐요.
 * 파일마다 커서(size·mtime·offset·state)를 저장소에 남겨 덧붙은 부분만 읽어요.
 */
export function createClaudeUsageScanner(opts: ClaudeUsageOptions = {}): UsageScanner {
  const claudeDir = opts.claudeDir ?? claudeConfigDir(opts.env);
  const projectsDir = join(claudeDir, 'projects');
  const now = opts.now ?? Date.now;

  // 지난 목록 훑기에서 알게 된 것(메모리만) — 지문과 최근 훑기에 써요
  const slugMtimes = new Map<string, number>();
  const sessions = new Map<string, SessionEntry>();
  /** 경로 → 지난번 stat(size·mtime) */
  const known = new Map<string, { size: number; mtimeMs: number }>();
  /** 최근에 움직인 워크플로우 실행 폴더 */
  const runDirs = new Map<string, { dirMtime: number; active: number }>();
  let lastFullBucket = -1;
  /** 경로 → 저장소 커서의 size·mtime(최근 훑기에서 저장소를 덜 읽게) */
  const stamps = new Map<string, { size: number; mtimeMs: number }>();

  function bucket(t: number): number {
    return Math.floor(t / CLAUDE_USAGE_TUNING.fullWalkMs);
  }

  function sessionKey(slugDir: string, sessionId: string): string {
    return `${slugDir}\u0000${sessionId}`;
  }

  function touchSession(slugDir: string, sessionId: string, mtimeMs: number): SessionEntry {
    const k = sessionKey(slugDir, sessionId);
    let e = sessions.get(k);
    if (!e) {
      e = { slugDir, sessionId, lastActive: mtimeMs };
      sessions.set(k, e);
    } else if (mtimeMs > e.lastActive) e.lastActive = mtimeMs;
    return e;
  }

  /** 파일 하나 stat — 최근 훑기에서는 오래 안 움직인 파일을 건너뛰어요(30분마다 전체 훑기가 잡아요) */
  async function addFile(out: Walk, full: boolean, t: number, f: Omit<TranscriptFile, 'size' | 'mtimeMs'>, slugDir: string): Promise<void> {
    const k = known.get(f.path);
    if (!full && k && t - k.mtimeMs > CLAUDE_USAGE_TUNING.hotFileMs) return;
    const s = await statSafe(f.path);
    if (!s || !s.isFile()) return;
    known.set(f.path, { size: s.size, mtimeMs: s.mtimeMs });
    touchSession(slugDir, f.sessionId, s.mtimeMs);
    out.files.push({ ...f, size: s.size, mtimeMs: s.mtimeMs });
  }

  async function walkSessionDir(out: Walk, full: boolean, t: number, slugDir: string, sessionId: string, dirMtime: number): Promise<void> {
    touchSession(slugDir, sessionId, dirMtime);
    const sdir = join(slugDir, sessionId);
    const subDir = join(sdir, 'subagents');
    for (const e of await readdirSafe(subDir)) {
      if (e.isFile() && AGENT_FILE.test(e.name)) {
        await addFile(out, full, t, { path: join(subDir, e.name), kind: 'sub', sessionId }, slugDir);
      } else if (e.isDirectory() && e.name === 'workflows') {
        const wfRoot = join(subDir, 'workflows');
        for (const r of await readdirSafe(wfRoot)) {
          if (!r.isDirectory()) continue;
          const runDir = join(wfRoot, r.name);
          const last = runDirs.get(runDir);
          const rs = await statSafe(runDir);
          if (!rs) continue;
          // 최근 훑기: 오래 조용했고(폴더·파일 모두) 폴더가 그대로인 실행은 건너뛰어요(새 agent 파일은 폴더 mtime이 바뀌어요)
          if (!full && last && t - last.active > CLAUDE_USAGE_TUNING.hotFileMs && rs.mtimeMs === last.dirMtime) continue;
          let active = rs.mtimeMs;
          for (const a of await readdirSafe(runDir)) {
            if (a.isFile() && AGENT_FILE.test(a.name)) {
              const path = join(runDir, a.name);
              await addFile(out, full, t, { path, kind: 'wf', sessionId, runId: r.name }, slugDir);
              const k = known.get(path);
              if (k && k.mtimeMs > active) active = k.mtimeMs;
            }
          }
          runDirs.set(runDir, { dirMtime: rs.mtimeMs, active });
        }
      }
    }
    const wfDir = join(sdir, 'workflows');
    for (const e of await readdirSafe(wfDir)) {
      if (e.isFile() && e.name.endsWith('.json')) {
        out.workflowJsons.push({ path: join(wfDir, e.name), runId: e.name.slice(0, -'.json'.length), sessionId });
      }
    }
  }

  /** 프로젝트 폴더 하나 — 최근 훑기(full=false)에서는 이번 훑기 전에 몰랐던 세션만(prior = 그때 알던 세션) */
  async function walkSlug(out: Walk, full: boolean, t: number, slugDir: string, prior: ReadonlySet<string>, ctx: UsageScanContext): Promise<void> {
    const ents = await readdirSafe(slugDir);
    for (const e of ents) {
      if (ctx.aborted) return;
      if (e.isFile() && e.name.endsWith('.jsonl')) {
        const sessionId = e.name.slice(0, -'.jsonl'.length);
        if (!full && prior.has(sessionKey(slugDir, sessionId))) continue; // 아는 세션은 최근 세션 쪽에서 봐요
        await addFile(out, true, t, { path: join(slugDir, e.name), kind: 'main', sessionId }, slugDir);
      } else if (e.isDirectory()) {
        if (!full && prior.has(sessionKey(slugDir, e.name))) continue;
        const s = await statSafe(join(slugDir, e.name));
        await walkSessionDir(out, true, t, slugDir, e.name, s?.mtimeMs ?? 0);
      }
    }
  }

  /** 전체 목록(full) 또는 최근 세션 + 새로 생긴 것만 */
  async function walk(full: boolean, ctx: UsageScanContext): Promise<Walk> {
    const out: Walk = { files: [], workflowJsons: [] };
    const t = now();
    const slugs = await readdirSafe(projectsDir);
    let n = 0;
    const seenSlugs = new Set<string>();
    const prior = new Set(sessions.keys());
    for (const e of slugs) {
      if (!e.isDirectory()) continue;
      if (ctx.aborted) return out;
      const slugDir = join(projectsDir, e.name);
      seenSlugs.add(slugDir);
      const s = await statSafe(slugDir);
      if (!s) continue;
      const prev = slugMtimes.get(slugDir);
      slugMtimes.set(slugDir, s.mtimeMs);
      // 최근 훑기: 폴더 mtime이 바뀐 프로젝트만 다시 나열(새 세션)
      if (full || prev !== s.mtimeMs) await walkSlug(out, full, t, slugDir, prior, ctx);
      if (++n % 32 === 0) await ctx.yieldNow();
    }
    for (const k of [...slugMtimes.keys()]) if (!seenSlugs.has(k)) slugMtimes.delete(k);
    if (!full) {
      // 최근 세션: 본 세션 파일 + 세션 폴더를 다시 봐요
      const listed = new Set(out.files.map((f) => f.path));
      for (const se of [...sessions.values()]) {
        if (ctx.aborted) return out;
        if (t - se.lastActive > CLAUDE_USAGE_TUNING.hotSessionMs) continue;
        const main = join(se.slugDir, `${se.sessionId}.jsonl`);
        if (!listed.has(main)) await addFile(out, true, t, { path: main, kind: 'main', sessionId: se.sessionId }, se.slugDir);
        const sdirStat = await statSafe(join(se.slugDir, se.sessionId));
        if (sdirStat?.isDirectory()) {
          const before = out.files.length;
          await walkSessionDir(out, false, t, se.slugDir, se.sessionId, sdirStat.mtimeMs);
          // 새로 나열된 세션 폴더 파일 중 이미 넣은 것(같은 경로)은 빼요
          const uniq = out.files.slice(before).filter((f) => !listed.has(f.path));
          out.files.length = before;
          for (const f of uniq) {
            listed.add(f.path);
            out.files.push(f);
          }
        }
        if (++n % 32 === 0) await ctx.yieldNow();
      }
    }
    return out;
  }

  /** 줄 단위로 읽어요 — 덩어리마다 onChunk(덧붙은 데까지 소비한 바이트)를 불러요. false면 멈춰요 */
  async function readLines(
    path: string,
    start: number,
    end: number,
    skipping0: boolean,
    onLine: (line: Buffer) => void,
    onChunk: (consumed: number, skipping: boolean) => Promise<boolean>,
  ): Promise<{ consumed: number; skipping: boolean; stopped: boolean }> {
    const chunkBytes = Math.max(16, CLAUDE_USAGE_TUNING.chunkBytes);
    const maxLine = CLAUDE_USAGE_TUNING.maxLineBytes;
    const fh = await open(path, 'r');
    let pos = start;
    let consumed = start;
    let skipping = skipping0;
    let stopped = false;
    let carry: Buffer[] = [];
    let carryLen = 0;
    const buf = Buffer.allocUnsafe(Math.min(chunkBytes, Math.max(16, end - start)));
    try {
      while (pos < end) {
        const len = Math.min(buf.length, end - pos);
        const { bytesRead } = await fh.read(buf, 0, len, pos);
        if (bytesRead === 0) break;
        const c = buf.subarray(0, bytesRead);
        let s = 0;
        for (;;) {
          const nl = c.indexOf(0x0a, s);
          if (nl < 0) break;
          if (skipping) {
            skipping = false;
          } else {
            const piece = c.subarray(s, nl);
            onLine(carryLen > 0 ? Buffer.concat([...carry, piece]) : piece);
          }
          carry = [];
          carryLen = 0;
          s = nl + 1;
          consumed = pos + s;
        }
        if (s < c.length && !skipping) {
          const rest = Buffer.from(c.subarray(s)); // buf를 다시 쓰니 복사해요
          carry.push(rest);
          carryLen += rest.length;
          if (carryLen > maxLine) {
            carry = [];
            carryLen = 0;
            skipping = true;
          }
        }
        pos += bytesRead;
        // 긴 줄을 건너뛰는 중이면 읽은 데까지 소비한 셈이에요(다음 번에 다시 읽지 않게)
        if (skipping) consumed = pos;
        if (!(await onChunk(consumed, skipping))) {
          stopped = true;
          break;
        }
      }
    } finally {
      await fh.close();
    }
    return { consumed, skipping, stopped };
  }

  /** 파일 하나의 덧붙은 부분을 읽어 저장소에 더해요. 새로 읽은 게 있으면 true */
  async function scanFile(f: TranscriptFile, ctx: UsageScanContext): Promise<boolean> {
    const key = CURSOR_JSONL + f.path;
    const cur = ctx.store.getCursor(key);
    if (cur && cur.size === f.size && cur.mtimeMs === f.mtimeMs) return false;
    let offset = cur?.offset ?? 0;
    let st: FileState = isRec(cur?.state) ? (cur.state as FileState) : {};
    if (cur && (f.size < cur.offset || f.mtimeMs < cur.mtimeMs)) {
      // 파일이 줄었거나 시각이 거꾸로 — 처음부터(저장소는 더하기만 해요 — 이미 센 id는 그대로 두어 같은 응답을 두 번 세지 않아요)
      offset = 0;
      st = { ids: st.ids, seen: st.seen };
    }
    if (offset >= f.size) {
      ctx.store.setCursor(key, { size: f.size, mtimeMs: f.mtimeMs, offset, state: st });
      stamps.set(f.path, { size: f.size, mtimeMs: f.mtimeMs });
      return false;
    }
    const acc = new FileAcc(f, st, key, ctx.store);
    let sinceFlush = 0;
    let lastConsumed = offset;
    const flush = (consumed: number, skipping: boolean, done: boolean): void => {
      const size = done ? f.size : consumed;
      ctx.store.transaction(() => {
        acc.writeTo(ctx);
        // 덜 읽고 멈췄으면 size를 소비한 데까지로 둬서 다음 번에 이어 읽게 해요
        ctx.store.setCursor(key, { size, mtimeMs: f.mtimeMs, offset: consumed, state: acc.state(skipping) });
      });
      stamps.set(f.path, { size, mtimeMs: f.mtimeMs });
    };
    const r = await readLines(
      f.path,
      offset,
      f.size,
      st.skip === true,
      (line) => {
        if (!shouldParse(line)) return;
        const rec = parseLine(line);
        if (rec) acc.record(rec);
      },
      async (consumed, skipping) => {
        sinceFlush += consumed - lastConsumed;
        lastConsumed = consumed;
        if (sinceFlush >= CLAUDE_USAGE_TUNING.flushBytes) {
          sinceFlush = 0;
          flush(consumed, skipping, false);
        }
        await ctx.yieldNow();
        return !ctx.aborted;
      },
    );
    flush(r.consumed, r.skipping, !r.stopped);
    return true;
  }

  /** 끝난 워크플로우 결과 json — mtime이 바뀐 것만 다시 읽어요 */
  async function scanWorkflowJson(w: WorkflowJson, ctx: UsageScanContext): Promise<void> {
    const s = await statSafe(w.path);
    if (!s) return;
    const key = CURSOR_WF + w.path;
    const cur = ctx.store.getCursorStamp(key);
    if (cur && cur.size === s.size && cur.mtimeMs === s.mtimeMs) return;
    let info;
    try {
      info = parseWorkflowRun(JSON.parse(await readFile(w.path, 'utf8')));
    } catch {
      return; // 쓰는 중이면 다음 번에
    }
    ctx.store.transaction(() => {
      if (info) {
        ctx.store.upsertWorkflow({
          agent: 'claude',
          runId: w.runId,
          sessionId: w.sessionId,
          name: info.workflowName,
          agentCount: info.agentCount,
          durationMs: info.durationMs,
          startedAt: info.startTimeMs,
          status: info.status,
        });
      }
      ctx.store.setCursor(key, { size: s.size, mtimeMs: s.mtimeMs, offset: s.size });
    });
  }

  /** 사라진 파일의 커서를 지워요(전체 훑기 때만, 파일이 정말 없을 때만) */
  async function pruneCursors(ctx: UsageScanContext, seen: Set<string>): Promise<void> {
    let n = 0;
    for await (const keys of cursorKeyPages(ctx, CURSOR_JSONL)) {
      for (const k of keys) {
        const p = k.slice(CURSOR_JSONL.length);
        if (seen.has(p)) continue;
        try {
          await stat(p);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
            ctx.store.deleteCursor(k);
            known.delete(p);
            stamps.delete(p);
          }
        }
        if (++n % 64 === 0) await ctx.yieldNow();
      }
    }
  }

  return {
    agent: 'claude',
    reset() {
      known.clear();
      runDirs.clear();
      stamps.clear();
      lastFullBucket = -1;
    },
    async scan(ctx) {
      const t = now();
      const full = lastFullBucket < 0 || bucket(t) !== lastFullBucket;
      const w = await walk(full, ctx);
      if (ctx.aborted) return;
      if (full) lastFullBucket = bucket(t);

      // 바뀐 파일만, 최근 것부터(처음 훑기에서 최근 7일 합계가 먼저 차요)
      // 커서 비교: 최근 훑기는 메모리의 stamp로, 전체 훑기는 저장소로(커서를 누가 지웠어도 30분 안에 바로잡혀요)
      const todo: TranscriptFile[] = [];
      for (const f of w.files) {
        let c = full ? undefined : stamps.get(f.path);
        if (!c) {
          // state(링 등)는 읽지 않고 size·mtime만
          const cur = ctx.store.getCursorStamp(CURSOR_JSONL + f.path);
          if (cur) {
            c = { size: cur.size, mtimeMs: cur.mtimeMs };
            stamps.set(f.path, c);
          }
          // 조회마다 불러요 — 서비스가 시간(기본 8ms)으로 잘라 그때만 실제로 놓아줘요(색인 페이지가 캐시 밖이면 몇십 개로도 길어져요)
          await ctx.yieldNow();
          if (ctx.aborted) return;
        }
        if (!c || c.size !== f.size || c.mtimeMs !== f.mtimeMs) todo.push(f);
      }
      todo.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const filesTotal = todo.length;
      let filesDone = 0;
      ctx.progress({ filesDone, filesTotal });
      /** 이번에 새로 읽은 워크플로우 agent 파일의 실행 → (세션, 가장 늦은 mtime) */
      const touchedRuns = new Map<string, { sessionId: string; mtimeMs: number }>();
      for (const f of todo) {
        if (ctx.aborted) return;
        try {
          const read = await scanFile(f, ctx);
          if (read && f.kind === 'wf' && f.runId) {
            const r = touchedRuns.get(f.runId);
            if (!r || f.mtimeMs > r.mtimeMs) touchedRuns.set(f.runId, { sessionId: f.sessionId, mtimeMs: f.mtimeMs });
          }
        } catch (e) {
          // 파일 읽기 오류만 파일 하나로 넘겨요(사라졌거나 잠김 — 다음 번에, 커서는 그대로).
          // 저장소 오류(디스크 가득·손상 등)는 다음 파일도 똑같이 실패하니 던져서 서비스가 스캐너 오류로 남기게 해요
          if (!isFsError(e)) throw e;
          const code = e.code;
          if (code !== 'ENOENT' && code !== 'EBUSY' && code !== 'EPERM') ctx.log(`usage read failed: ${f.path}: ${code ?? e.message}`);
        }
        filesDone++;
        if (filesDone % 20 === 0 || filesDone === filesTotal) ctx.progress({ filesDone, filesTotal });
        await ctx.yieldNow();
      }

      const withJson = new Set<string>();
      for (const wj of w.workflowJsons) {
        if (ctx.aborted) return;
        withJson.add(wj.runId);
        await scanWorkflowJson(wj, ctx);
      }
      // 결과 json이 아직 없고 최근에 움직인 실행은 «실행 중»
      for (const [runId, r] of touchedRuns) {
        if (withJson.has(runId)) continue;
        if (now() - r.mtimeMs <= CLAUDE_USAGE_TUNING.runningWorkflowMs) {
          ctx.store.upsertWorkflow({ agent: 'claude', runId, sessionId: r.sessionId, status: 'running' });
        }
      }
      if (full && !ctx.aborted) await pruneCursors(ctx, new Set(w.files.map((f) => f.path)));
    },

    async fingerprint() {
      const t = now();
      const h = createHash('sha1');
      // 30분마다 바뀌어 전체 훑기가 한 번은 돌아요
      h.update(`b${bucket(t)}`);
      const root = await statSafe(projectsDir);
      h.update(`|r${root?.mtimeMs ?? 0}`);
      const paths: string[] = [...slugMtimes.keys()];
      for (const se of sessions.values()) {
        if (t - se.lastActive > CLAUDE_USAGE_TUNING.hotSessionMs) continue;
        const sdir = join(se.slugDir, se.sessionId);
        paths.push(join(se.slugDir, `${se.sessionId}.jsonl`), join(sdir, 'subagents'), join(sdir, 'subagents', 'workflows'), join(sdir, 'workflows'));
      }
      for (const [p, k] of known) if (t - k.mtimeMs <= CLAUDE_USAGE_TUNING.hotFileMs) paths.push(p);
      for (const [p, m] of runDirs) if (t - m.active <= CLAUDE_USAGE_TUNING.hotFileMs) paths.push(p);
      const uniq = [...new Set(paths)].sort();
      for (let i = 0; i < uniq.length; i += 64) {
        const part = uniq.slice(i, i + 64);
        const stats = await Promise.all(part.map((p) => statSafe(p)));
        for (let j = 0; j < part.length; j++) {
          const s = stats[j];
          h.update(`|${part[j]}:${s ? `${s.size}:${s.mtimeMs}` : '-'}`);
        }
      }
      return h.digest('hex');
    },
  };
}

// ---- 잔여량(passive) — ~/.claude.json의 cachedUsageUtilization

function defaultClaudeJson(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.CLAUDE_CONFIG_DIR;
  return dir ? join(dir, '.claude.json') : join(homedir(), '.claude.json');
}

function isoAt(v: unknown): string | undefined {
  if (typeof v === 'string') {
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
  }
  const ms = epochMs(v);
  return ms !== undefined ? new Date(ms).toISOString() : undefined;
}

function pct(v: unknown): number | undefined {
  const n = num(v);
  return n === undefined ? undefined : Math.min(100, Math.max(0, n));
}

function windowOf(kind: UsageWindowKind, o: unknown, windowMinutes: number, scope?: string): UsageWindow | undefined {
  if (!isRec(o)) return undefined;
  const used = pct(o.utilization_precise) ?? pct(o.utilization);
  if (used === undefined) return undefined;
  const w: UsageWindow = { kind, usedPercent: used, windowMinutes };
  if (scope) w.scope = scope;
  const r = isoAt(o.resets_at);
  if (r) w.resetsAt = r;
  return w;
}

/** 리셋권 캐시(있을 때만) — grants[]의 남은 수·가장 이른 만료·이름 */
function resetCreditsOf(c: unknown): UsageResetCredits | undefined {
  if (!isRec(c)) return undefined;
  const grants = Array.isArray(c.grants) ? c.grants : isRec(c.data) && Array.isArray(c.data.grants) ? c.data.grants : undefined;
  if (!grants) return undefined;
  let available = 0;
  let next: number | undefined;
  const titles: string[] = [];
  for (const g of grants) {
    if (!isRec(g)) continue;
    const left = num(g.resets_left);
    if (left === undefined || left <= 0) continue;
    available += Math.floor(left);
    const ends = typeof g.ends_at === 'string' ? Date.parse(g.ends_at) : (epochMs(g.ends_at) ?? NaN);
    if (Number.isFinite(ends) && (next === undefined || ends < next)) next = ends;
    const label = str(g.label);
    if (label && titles.length < 8) titles.push(clipText(label, 80));
  }
  const out: UsageResetCredits = { available };
  if (next !== undefined) out.nextExpiresAt = new Date(next).toISOString();
  if (titles.length > 0) out.titles = titles;
  return out;
}

/** 어떤 창이 리셋 시각을 지났거나 확인한 지 6시간이 넘었으면 stale */
export function claudeQuotaStale(q: Pick<AgentQuota, 'observedAt' | 'windows'>, nowMs: number): boolean {
  const obs = q.observedAt ? Date.parse(q.observedAt) : NaN;
  if (!Number.isFinite(obs) || nowMs - obs > CLAUDE_QUOTA_STALE_MS) return true;
  for (const w of q.windows) {
    if (!w.resetsAt) continue;
    const r = Date.parse(w.resetsAt);
    if (Number.isFinite(r) && r < nowMs) return true;
  }
  return false;
}

/** 사용량 조회 결과의 utilization 부분(캐시 cachedUsageUtilization.utilization·get_usage rate_limits가 같은 모양)에서 창만 뽑아요 */
export function windowsFromUtilization(u: Rec): UsageWindow[] {
  const windows: UsageWindow[] = [];
  const five = windowOf('fiveHour', u.five_hour, 300);
  if (five) windows.push(five);
  const week = windowOf('weekly', u.seven_day, 7 * 24 * 60);
  if (week) windows.push(week);
  if (Array.isArray(u.limits)) {
    // session·weekly_all은 five_hour·seven_day와 같은 값이라 weekly_scoped만
    for (const l of u.limits) {
      if (!isRec(l) || l.kind !== 'weekly_scoped') continue;
      const used = pct(l.percent_precise) ?? pct(l.percent);
      if (used === undefined) continue;
      const scopeObj = isRec(l.scope) ? l.scope : undefined;
      const modelObj = scopeObj && isRec(scopeObj.model) ? scopeObj.model : undefined;
      const name = str(modelObj?.display_name);
      const w: UsageWindow = { kind: 'weeklyScoped', usedPercent: used, windowMinutes: 7 * 24 * 60 };
      if (name) w.scope = clipText(name, 40);
      const r = isoAt(l.resets_at);
      if (r) w.resetsAt = r;
      windows.push(w);
    }
  } else if (Array.isArray(u.model_scoped)) {
    // limits[]가 없는 get_usage 응답 — 모델 이름이 있는 항목만(이름 없는 항목은 모델별 창인지 알 수 없어요). scope는 passive와 같은 display_name
    for (const m of u.model_scoped) {
      if (!isRec(m)) continue;
      const modelObj = isRec(m.scope) && isRec(m.scope.model) ? m.scope.model : undefined;
      const name = str(m.display_name) ?? str(modelObj?.display_name);
      if (!name) continue;
      const w = windowOf('weeklyScoped', m, 7 * 24 * 60, clipText(name, 40));
      if (w) windows.push(w);
    }
  } else {
    // limits[]가 없는 옛 응답 — 모델별 주간 창(있을 때만)
    const opus = windowOf('weeklyScoped', u.seven_day_opus, 7 * 24 * 60, 'Opus');
    if (opus) windows.push(opus);
    const sonnet = windowOf('weeklyScoped', u.seven_day_sonnet, 7 * 24 * 60, 'Sonnet');
    if (sonnet) windows.push(sonnet);
  }
  return windows;
}

/** utilization 부분의 extra_usage(한도 밖 결제) */
function extraOf(u: Rec): AgentQuota['extra'] | undefined {
  const ex = isRec(u.extra_usage) ? u.extra_usage : undefined;
  if (!ex) return undefined;
  const extra: NonNullable<AgentQuota['extra']> = { kind: 'extraUsage' };
  if (typeof ex.is_enabled === 'boolean') extra.enabled = ex.is_enabled;
  const used = pct(ex.utilization);
  if (used !== undefined) extra.usedPercent = used;
  return extra;
}

/** ~/.claude.json의 계정 쪽 값 — 플랜(organizationRateLimitTier)·리셋권 캐시. 사용량 조회 결과(cachedUsageUtilization)가 없어도 읽어요 */
export interface ClaudeAccountPart {
  plan?: string;
  resetCredits?: UsageResetCredits;
}

/** ~/.claude.json(파싱한 값)에서 플랜·리셋권만 뽑아요. 이메일·이름·org uuid·accountUuid 같은 계정 값은 읽지 않아요 */
export function extractClaudeAccount(o: unknown): ClaudeAccountPart {
  const a: ClaudeAccountPart = {};
  if (!isRec(o)) return a;
  const oa = isRec(o.oauthAccount) ? o.oauthAccount : undefined;
  const tier = str(oa?.organizationRateLimitTier) ?? str(o.organizationRateLimitTier);
  if (tier) a.plan = clipText(tier, 60);
  const rc = resetCreditsOf(o.unusedLimitResetStatusCache);
  if (rc) a.resetCredits = rc;
  return a;
}

/**
 * ~/.claude.json(파싱한 값)에서 잔여량에 필요한 키만 뽑아요. 이메일·이름·org uuid·accountUuid 같은 계정 값은 읽지 않아요.
 * 사용량 조회 결과가 없으면 undefined(플랜·리셋권만 따로 필요하면 extractClaudeAccount).
 */
export function extractClaudeQuota(o: unknown, nowMs: number = Date.now(), account: ClaudeAccountPart = extractClaudeAccount(o)): AgentQuota | undefined {
  if (!isRec(o)) return undefined;
  const cu = isRec(o.cachedUsageUtilization) ? o.cachedUsageUtilization : undefined;
  const u = cu && isRec(cu.utilization) ? cu.utilization : undefined;
  if (!cu || !u) return undefined;
  const q: AgentQuota = { agent: 'claude', source: 'claudeCache', windows: windowsFromUtilization(u), stale: false };
  const fetched = epochMs(cu.fetchedAtMs);
  if (fetched !== undefined) q.observedAt = new Date(fetched).toISOString();
  if (account.plan) q.plan = account.plan;
  const extra = extraOf(u);
  if (extra) q.extra = extra;
  if (account.resetCredits) q.resetCredits = structuredClone(account.resetCredits);
  q.stale = claudeQuotaStale(q, nowMs);
  return q;
}

// ---- 잔여량(refresh) — Claude Code CLI의 get_usage 제어 요청

/** CLI 인자 — 이것만 써요. 프롬프트 인자는 주지 않고(턴 없음), 세션 기록·사용자 설정·MCP를 켜지 않아요 */
export const CLAUDE_USAGE_ARGS: readonly string[] = Object.freeze([
  '-p',
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
  '--no-session-persistence',
  '--setting-sources',
  'project',
  '--strict-mcp-config',
]);

/** stdin으로 보내도 되는 제어 요청 — 이것뿐이에요(사용자 메시지 type:'user'는 보내지 않아요) */
export const CLAUDE_USAGE_SUBTYPES: ReadonlySet<string> = new Set(['initialize', 'get_usage']);
/** 리셋권을 쓰는 요청 — 허용 목록과 따로 한 번 더 막아요(D57(3)) */
const CLAUDE_DENIED_SUBTYPES: ReadonlySet<string> = new Set(['reset_rate_limits']);
const INIT_REQUEST_ID = 'mk42-init';
const USAGE_REQUEST_ID = 'mk42-usage';
/** get_usage 답이 있는 줄에만 있는 표지 — 이 줄만 JSON.parse해요(initialize 답은 명령·모델 목록이라 커요) */
const MARK_USAGE_RESPONSE = Buffer.from(`"${USAGE_REQUEST_ID}"`);

export interface FindClaudeOptions {
  /** Claude Code 확장 폴더들(기본: ~/.mk42/extensions·~/.vscode/extensions) */
  extensionsDirs?: string[];
  /** 확장 번들이 없을 때 쓸 실행 파일 */
  claudeBin?: string;
  /** ~/.local/bin/claude를 찾을 홈(기본 os.homedir()) */
  home?: string;
  platform?: NodeJS.Platform;
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function defaultClaudeExtensionsDirs(): string[] {
  return [join(homedir(), '.mk42', 'extensions'), join(homedir(), '.vscode', 'extensions')];
}

/**
 * claude 실행 파일: 확장 폴더들의 가장 높은 버전 `anthropic.claude-code-<ver>[-<platform>]/resources/native-binary/claude(.exe)`
 * (패널과 같은 판) → claudeBin → ~/.local/bin/claude(.exe) 중 있는 것. 없으면 undefined
 */
export function findClaudeBinary(o: FindClaudeOptions = {}): string | undefined {
  const exe = (o.platform ?? process.platform) === 'win32' ? 'claude.exe' : 'claude';
  let best: { version: string; path: string } | undefined;
  for (const dir of o.extensionsDirs ?? defaultClaudeExtensionsDirs()) {
    for (const name of listDir(dir)) {
      const m = /^anthropic\.claude-code-(\d+\.\d+\.\d+)(?:-.+)?$/.exec(name);
      if (!m) continue;
      const p = join(dir, name, 'resources', 'native-binary', exe);
      if (!existsSync(p)) continue;
      if (!best || compareVersions(m[1]!, best.version) > 0) best = { version: m[1]!, path: p };
    }
  }
  if (best) return best.path;
  for (const c of [o.claudeBin, join(o.home ?? homedir(), '.local', 'bin', exe)]) if (c && existsSync(c)) return c;
  return undefined;
}

/** 스크립트 경로(.js/.mjs/.ts)면 현재 node로 실행해요 — 시험용 가짜 CLI(agy와 같은 방식) */
function claudeCommand(bin: string): { file: string; args: string[] } {
  if (/\.(?:m?js|ts)$/i.test(bin)) return { file: process.execPath, args: [bin, ...CLAUDE_USAGE_ARGS] };
  return { file: bin, args: [...CLAUDE_USAGE_ARGS] };
}

/**
 * CLI를 한 번 띄워 initialize → get_usage 제어 요청만 보내고 get_usage 답(response.response)을 돌려줘요.
 * 답을 받으면 stdin을 닫아요(턴이 없으니 CLI가 스스로 끝나요) — closeGraceMs 안에 안 끝나면 끝내요. 한도를 넘으면 끝내고 실패.
 * CLI가 끝난 뒤에 돌려줘요(조회가 끝났는데 프로세스가 남지 않게). 표준 출력은 남기거나 로그에 쓰지 않아요 — 실패 메시지에는 CLI가 준 오류 한 줄만.
 */
export function runClaudeGetUsage(bin: string, cwd: string, timeoutMs: number): Promise<unknown> {
  const { file, args } = claudeCommand(bin);
  mkdirSync(cwd, { recursive: true });
  return new Promise((resolve, reject) => {
    let settled = false;
    /** 먼저 정해진 결과(답·오류·한도 초과) — CLI가 끝나면 이걸로 끝내요 */
    let outcome: { err?: Error; value?: unknown } | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    // CLAUDE_CONFIG_DIR는 그대로 넘겨요(같은 로그인) — 자동 업데이트만 꺼요
    const child = spawn(file, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      shell: false,
      env: { ...process.env, DISABLE_AUTOUPDATER: '1' },
    });
    const kill = (): void => {
      try {
        child.kill();
      } catch {
        // 이미 끝남
      }
    };
    const closeInput = (): void => {
      try {
        child.stdin?.end();
      } catch {
        // 이미 닫힘
      }
    };
    const finish = (): void => {
      if (settled || !outcome) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      if (outcome.err) reject(outcome.err);
      else resolve(outcome.value);
    };
    /** 결과를 정하고 CLI를 끝내러 가요 — stdin을 닫고, closeGraceMs 뒤에도 살아 있으면 끝내요. 그 뒤로도 close가 안 오면 그냥 돌려줘요 */
    const decide = (o: { err?: Error; value?: unknown }, killNow = false): void => {
      if (outcome) return;
      outcome = o;
      closeInput();
      if (killNow) kill();
      if (child.exitCode !== null || child.signalCode !== null) {
        finish();
        return;
      }
      graceTimer = setTimeout(() => {
        kill();
        graceTimer = setTimeout(finish, CLAUDE_USAGE_TUNING.closeGraceMs);
      }, killNow ? 0 : CLAUDE_USAGE_TUNING.closeGraceMs);
    };
    /** 제어 요청 한 줄 — 허용 목록 밖(사용자 메시지·리셋권 사용 등)은 보내지 않아요 */
    const send = (requestId: string, request: { subtype: string } & Rec): void => {
      if (!CLAUDE_USAGE_SUBTYPES.has(request.subtype) || CLAUDE_DENIED_SUBTYPES.has(request.subtype)) {
        throw new Error(`claude usage: refusing to send ${request.subtype}`);
      }
      child.stdin?.write(`${JSON.stringify({ type: 'control_request', request_id: requestId, request })}\n`);
    };
    const timer = setTimeout(() => decide({ err: new Error(`claude get_usage timed out after ${Math.round(timeoutMs / 1000)}s`) }, true), timeoutMs);
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let skipping = false;
    const onLine = (line: Buffer): void => {
      if (outcome || line.indexOf(MARK_USAGE_RESPONSE) < 0) return;
      let m: unknown;
      try {
        m = JSON.parse(line.toString('utf8'));
      } catch {
        return;
      }
      if (!isRec(m) || m.type !== 'control_response' || !isRec(m.response) || m.response.request_id !== USAGE_REQUEST_ID) return;
      const r = m.response;
      if (r.subtype === 'error') decide({ err: new Error(`claude get_usage failed: ${clipText(str(r.error) ?? 'unknown error', 160)}`) });
      else decide({ value: r.response });
    };
    child.stdout?.on('data', (b: Buffer) => {
      let from = 0;
      while (from < b.length) {
        const nl = b.indexOf(10, from);
        const end = nl < 0 ? b.length : nl;
        if (!skipping) {
          pending.push(b.subarray(from, end));
          pendingBytes += end - from;
          // 너무 긴 줄(명령·모델 목록 등)은 버려요 — get_usage 답은 수십 KB예요
          if (pendingBytes > CLAUDE_USAGE_TUNING.maxStdoutBytes) {
            skipping = true;
            pending = [];
            pendingBytes = 0;
          }
        }
        if (nl < 0) break;
        if (!skipping) onLine(Buffer.concat(pending));
        skipping = false;
        pending = [];
        pendingBytes = 0;
        from = nl + 1;
      }
    });
    child.stdin?.on('error', () => {
      // CLI가 먼저 끝나 파이프가 닫힘 — close에서 실패로 끝나요
    });
    child.once('error', (e) => {
      decide({ err: new Error(`claude CLI spawn failed (${(e as NodeJS.ErrnoException).code ?? 'error'})`) });
      finish();
    });
    child.once('close', (code) => {
      if (!outcome) outcome = { err: new Error(`claude CLI exited with code ${code} before answering get_usage`) };
      finish();
    });
    try {
      // SDK처럼 늘 initialize 먼저, 그다음 get_usage(skip_behaviors — 화면 안내 문구는 받지 않아요)
      send(INIT_REQUEST_ID, { subtype: 'initialize' });
      send(USAGE_REQUEST_ID, { subtype: 'get_usage', skip_behaviors: true });
    } catch (e) {
      decide({ err: e instanceof Error ? e : new Error(String(e)) }, true);
    }
  });
}

/** get_usage 답의 subscription_type(passive에 플랜이 없을 때만 플랜으로 써요) */
export function claudeSubscriptionType(res: unknown): string | undefined {
  return isRec(res) ? str(res.subscription_type) : undefined;
}

/**
 * get_usage 답 → AgentQuota(source claudeAccount, observedAt = 지금). 모양(Claude Code 2.1.345 실측):
 * `{subscription_type, rate_limits_available, rate_limits:{five_hour, seven_day:{utilization(0~100), utilization_precise, resets_at(ISO)},
 *   limits:[{kind, percent, percent_precise, resets_at, scope:{model:{display_name}}}], extra_usage, model_scoped:[{display_name, utilization, resets_at}], …}}`.
 * rate_limits는 ~/.claude.json 캐시(cachedUsageUtilization.utilization)와 같은 모양이라 캐시 모양도 받아요. 플랜은 넣지 않아요(리더가 passive에서 이어 받아요).
 * 실험 단계 API라 모양이 다르면 던져요 — 서비스가 지난 값에 오류를 붙여 보여요.
 */
export function parseClaudeUsageResponse(res: unknown, nowMs: number): AgentQuota {
  if (!isRec(res)) throw new Error('claude usage: unexpected response');
  if (res.rate_limits_available === false) throw new Error('claude usage: limits not available for this sign-in');
  let u: Rec | undefined;
  if (isRec(res.rate_limits)) u = res.rate_limits;
  else if (isRec(res.cachedUsageUtilization) && isRec(res.cachedUsageUtilization.utilization)) u = res.cachedUsageUtilization.utilization;
  else if (isRec(res.utilization)) u = res.utilization;
  else if ('five_hour' in res || 'seven_day' in res) u = res;
  if (!u) throw new Error('claude usage: limits not available for this sign-in');
  const windows = windowsFromUtilization(u);
  if (windows.length === 0) throw new Error('claude usage: no limit windows in response');
  const q: AgentQuota = { agent: 'claude', source: 'claudeAccount', observedAt: new Date(nowMs).toISOString(), windows, stale: false };
  const extra = extraOf(u);
  if (extra) q.extra = extra;
  return q;
}

/**
 * Claude 잔여량 리더.
 * passive: ~/.claude.json을 mtime·size가 바뀔 때만 다시 읽어요.
 * refresh: Claude Code CLI의 get_usage(CLI 자체 로그인, 턴 없음 — D57(2) 개정). 서버 답에 없는 리셋권·플랜(·결제)은 passive에서 이어 받아요.
 * 리셋권을 쓰는 요청(reset_rate_limits)은 어디에서도 보내지 않아요.
 */
export function createClaudeQuotaReader(opts: ClaudeUsageOptions = {}): QuotaReader {
  const file = opts.claudeJson ?? defaultClaudeJson(opts.env);
  const now = opts.now ?? Date.now;
  let cache: { mtimeMs: number; size: number; quota: AgentQuota | undefined; account: ClaudeAccountPart } | undefined;
  /** ~/.claude.json을 mtime·size가 바뀔 때만 다시 읽어 cache를 맞춰요. 못 읽으면 undefined(쓰는 중이면 지난 cache) */
  async function load(): Promise<typeof cache> {
    const s = await statSafe(file);
    if (!s || !s.isFile()) return undefined;
    if (!cache || cache.mtimeMs !== s.mtimeMs || cache.size !== s.size) {
      if (s.size > CLAUDE_USAGE_TUNING.maxClaudeJsonBytes) return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(await readFile(file, 'utf8'));
      } catch {
        // Claude Code가 쓰는 중 — 지난 값(있으면)을 그대로, 다음 번에 다시 읽어요
        parsed = undefined;
      }
      if (parsed !== undefined) {
        const account = extractClaudeAccount(parsed);
        cache = { mtimeMs: s.mtimeMs, size: s.size, quota: extractClaudeQuota(parsed, now(), account), account };
        parsed = undefined;
      }
    }
    return cache;
  }
  async function passive(): Promise<AgentQuota | undefined> {
    const q = (await load())?.quota;
    if (!q) return undefined;
    // 캐시를 바깥에서 고치지 못하게 복사해서 줘요
    const out = structuredClone(q);
    out.stale = claudeQuotaStale(out, now());
    return out;
  }
  return {
    agent: 'claude',
    passive,
    async refresh() {
      const bin = findClaudeBinary({
        ...(opts.extensionsDirs ? { extensionsDirs: opts.extensionsDirs } : {}),
        ...(opts.claudeBin ? { claudeBin: opts.claudeBin } : {}),
        ...(opts.env ? { home: opts.env.USERPROFILE || opts.env.HOME || homedir() } : {}),
      });
      if (!bin) throw new Error('claude executable not found');
      const cwd = opts.claudeCwd ?? join(defaultMark42Home(), 'usage', 'claude-cwd');
      const res = await runClaudeGetUsage(bin, cwd, opts.refreshTimeoutMs ?? CLAUDE_USAGE_TUNING.refreshTimeoutMs);
      const q = parseClaudeUsageResponse(res, now());
      // 리셋권·결제·플랜은 서버 답에 없거나 다른 이름이에요 — ~/.claude.json에서 이어 받아요.
      // 플랜·리셋권은 계정 쪽(사용량 캐시가 아직 없어도 있어요), 결제는 사용량 캐시(passive)에서.
      // 플랜은 organizationRateLimitTier를 그대로(subscription_type과 섞이면 플랜 이력이 번갈아 바뀌어요), 그게 없을 때만 subscription_type
      let c: typeof cache;
      try {
        c = await load();
      } catch {
        c = undefined;
      }
      const account = c?.account;
      if (account?.resetCredits && q.resetCredits === undefined) q.resetCredits = structuredClone(account.resetCredits);
      if (c?.quota?.extra && q.extra === undefined) q.extra = structuredClone(c.quota.extra);
      const plan = account?.plan ?? claudeSubscriptionType(res);
      if (plan) q.plan = clipText(plan, 60);
      return q;
    },
  };
}

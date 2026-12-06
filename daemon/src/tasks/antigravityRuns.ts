// Antigravity 대화의 터미널 명령(«실행» 보기) — conversations/<id>.db(SQLite, WAL)의 steps 표에서 run_command 도구 호출만 모아요(읽기 전용).
// 실측(agy 1.5.x·hub 같은 모양, 2026-12): 도구 호출 step은 step_type = 132. metadata BLOB(CortexStepMetadata, protobuf)의
//   1 created_at·6·7·8(끝난 시각) = google.protobuf.Timestamp, 4 = 도구 호출 {1 호출 id, 2 도구 이름, 3 인자 JSON}.
//   run_command 인자: CommandLine(명령 전문), toolSummary(짧은 설명 — 제목), WaitMsBeforeAsync, IsDaemon, Cwd, toolAction.
//   status: 3 끝남, 6 취소·7 오류(훅 거절 포함) → 실패, 그 밖(1·2·4 …)은 아직 안 끝남. 백그라운드로 넘어간 명령은 끝날 때 같은 행이
//   UPDATE돼요(status·필드 8) — 그래서 안 끝난 행은 다시 읽어요.
// **명령 전문·출력·프롬프트는 싣지도 남기지도 않아요**: 인자 JSON은 디코드한 자리에서 commandHeadline(첫 줄, 비밀 가림)과
//   detectAgentCliCalls(에이전트 CLI 호출)만 남기고 버려요. 로그·오류 메시지에도 넣지 않아요(실패는 조용히 다음 차례로).
// 종료 코드: step_payload의 140 → 2 → 3 → 10 → 3 → 3(varint)만 protowire 선택 훑기로 꺼내요(문자열은 풀지 않아요) — 0이 아니면 실패.
//   step_payload에는 출력이 함께 들어 있어 크기가 커요 → 화면에 실을 끝난 명령(대화당 RUNS_PER_SESSION개까지)만, 한 번씩만,
//   PAYLOAD_MAX_BYTES 이하인 것만 읽어요. 더 크거나 자리가 없으면 «모름» = 끝남으로 둬요(실측 경로라 판이 바뀌면 조용히 빠져요).
// 읽기(교훈 013): 대화 DB는 크고(명령 수천 개) node:sqlite는 동기라 usage/sqliteWorker.ts worker에서 읽고, 묶음 사이마다 양보해요.
//   DB·-wal 서명(크기·시각)이 바뀔 때만, 지난번 뒤에 붙은 step(idx > 마지막)과 아직 안 끝난 idx만 다시 읽어요.
//   새 step은 SQL에서 step_type = 132 AND instr(metadata, 'run_command')로 먼저 걸러요(다른 도구의 큰 인자 — 파일 쓰기 본문 — 를 옮기지 않게).
//   되감기(revert)로 step이 지워지고 다시 쓰이면 마지막 step의 created_at이 달라져요 → 처음부터 다시 읽어요.
import { stat } from 'node:fs/promises';
import type { AgentCliCall, BackgroundRun, BackgroundTaskStatus } from '@mark42/protocol';
import { ANTIGRAVITY_DB_READ } from '../indexers/antigravity.ts';
import { getBytes, getMessage, getString, getVarint, scanFields, type WireFields } from '../usage/protowire.ts';
import { openReadDb, type ReadDb, type SqlRow } from '../usage/sqliteWorker.ts';
import { detectAgentCliCalls } from './agentCli.ts';
import { BG_STALE_MS, RUNS_PER_SESSION, sortRuns, type RunKind } from './claudeRuns.ts';
import { clipLabel, clipText, commandHeadline, iso, isRec, num, str, TASKS_TUNING } from './common.ts';

/** 도구 호출 step의 step_type */
export const AGY_TOOL_STEP = 132;
export const AGY_RUN_TOOL = 'run_command';
const RUN_TOOL_BYTES = new TextEncoder().encode(AGY_RUN_TOOL);
const DONE_STATUS = 3;
const FAILED_STATUS = new Set([6, 7]);
/** 대화 하나에 들고 있는 끝난 명령 수 상한(안 끝난 것은 모두) — 넘으면 오래된 것부터 버려요 */
const RUNS_KEEP = 200;
/** 인자 JSON이 이보다 크면 풀지 않아요(제목은 도구 이름) */
const ARGS_MAX_BYTES = 256 * 1024;
/** 종료 코드를 보려고 읽는 step_payload 크기 상한 */
const PAYLOAD_MAX_BYTES = 256 * 1024;
/** WaitMsBeforeAsync가 없을 때(실측에서는 늘 있어요) */
const DEFAULT_WAIT_MS = 10_000;
/** 끝난 명령이 WaitMsBeforeAsync보다 이만큼 넘게 걸렸으면 백그라운드로 넘어갔던 거예요 */
const ASYNC_SLACK_MS = 1000;

/** 시험에서 조절할 수 있는 내부 값 */
export const ANTIGRAVITY_RUNS_TUNING = {
  /** worker에서 한 번에 받는 행 수 */
  batchRows: 128,
  /** idx IN (…) 한 번에 넣는 수 */
  inChunk: 200,
};

/** run_command step 하나를 다듬은 것 — 명령 전문은 없어요 */
export interface AgyRunStep {
  idx: number;
  id: string;
  label: string;
  /** 명령 첫 줄(가림·자름) — label과 다를 때만 */
  command?: string;
  calls?: AgentCliCall[];
  startedMs: number;
  /** 끝난 시각(끝났을 때만) */
  endedMs?: number;
  state: 'open' | 'done' | 'failed';
  waitMs: number;
  /** IsDaemon: true — 처음부터 오래 도는 백그라운드 프로세스 */
  daemon: boolean;
  /** 종료 코드를 봤어요(끝난 것만) */
  exitChecked?: boolean;
  /** 종료 코드가 0이 아니에요 */
  exitFailed?: boolean;
}

function timestampMs(b: Uint8Array | undefined): number | undefined {
  if (!b) return undefined;
  const t = scanFields(b, [1, 2]);
  const sec = getVarint(t, 1);
  // 엉뚱한 값(Date 범위 밖)은 버려요 — toISOString이 던지면 목록 전체를 잃어요
  if (sec === undefined || sec <= 0 || sec >= 8.64e12) return undefined;
  return sec * 1000 + Math.floor((getVarint(t, 2) ?? 0) / 1e6);
}

function tsOf(m: WireFields, field: number): number | undefined {
  return timestampMs(getBytes(m, field));
}

/** CortexStepMetadata의 created_at(1)만 — 되감기 확인용. 모양이 틀리면 undefined */
export function stepCreatedMs(metadata: Uint8Array | undefined): number | undefined {
  if (!metadata) return undefined;
  try {
    return tsOf(scanFields(metadata, [1]), 1);
  } catch {
    return undefined;
  }
}

interface RunArgs {
  command?: string;
  summary?: string;
  waitMs?: number;
  daemon: boolean;
}

/** 인자 JSON → 필요한 것만. 명령 전문은 부른 쪽이 첫 줄·CLI 판별에만 쓰고 버려요 */
function parseArgs(json: string | undefined): RunArgs {
  if (!json) return { daemon: false };
  let j: unknown;
  try {
    j = JSON.parse(json);
  } catch {
    return { daemon: false };
  }
  if (!isRec(j)) return { daemon: false };
  const w = num(j.WaitMsBeforeAsync) ?? (typeof j.WaitMsBeforeAsync === 'string' && /^\d+$/.test(j.WaitMsBeforeAsync) ? Number(j.WaitMsBeforeAsync) : undefined);
  const out: RunArgs = { daemon: j.IsDaemon === true || j.IsDaemon === 'true' };
  const cmd = str(j.CommandLine);
  if (cmd) out.command = cmd;
  const sum = str(j.toolSummary);
  if (sum) out.summary = sum;
  if (w !== undefined && w >= 0) out.waitMs = w;
  return out;
}

function callsOf(command: string | undefined): AgentCliCall[] | undefined {
  if (!command) return undefined;
  try {
    const calls = detectAgentCliCalls(command);
    return calls.length ? calls : undefined;
  } catch {
    return undefined;
  }
}

/**
 * steps 행 하나(idx·status·metadata) → run_command 명령. 다른 도구·모양이 틀린 행은 undefined.
 * status가 없으면(열이 없는 판) 끝난 시각(8)이 있으면 끝남으로 봐요.
 */
export function decodeRunStep(idx: number, status: number | undefined, metadata: Uint8Array): AgyRunStep | undefined {
  let top: WireFields;
  let call: WireFields | undefined;
  try {
    top = scanFields(metadata, [1, 4, 6, 7, 8]);
    call = getMessage(top, 4, [1, 2, 3]);
  } catch {
    return undefined;
  }
  if (!call || getString(call, 2, 64) !== AGY_RUN_TOOL) return undefined;
  let created: number | undefined;
  let t6: number | undefined;
  let t7: number | undefined;
  let t8: number | undefined;
  try {
    created = tsOf(top, 1);
    t6 = tsOf(top, 6);
    t7 = tsOf(top, 7);
    t8 = tsOf(top, 8);
  } catch {
    return undefined;
  }
  const startedMs = t7 ?? t6 ?? created;
  if (startedMs === undefined) return undefined;
  const args = parseArgs(getString(call, 3, ARGS_MAX_BYTES));
  const headline = args.command ? commandHeadline(args.command) : undefined;
  const calls = callsOf(args.command);
  const summary = args.summary ? clipLabel(args.summary) : '';
  const label = summary || headline || AGY_RUN_TOOL;
  const rawId = getString(call, 1, 256);
  const state: AgyRunStep['state'] =
    status === undefined ? (t8 !== undefined ? 'done' : 'open') : status === DONE_STATUS ? 'done' : FAILED_STATUS.has(status) ? 'failed' : 'open';
  const r: AgyRunStep = {
    idx,
    id: rawId && rawId.trim() ? clipText(rawId, 128) : String(idx),
    label,
    startedMs,
    state,
    waitMs: args.waitMs ?? DEFAULT_WAIT_MS,
    daemon: args.daemon,
  };
  if (headline && headline !== label) r.command = headline;
  if (calls) r.calls = calls;
  if (state !== 'open') r.endedMs = Math.max(startedMs, t8 ?? Math.max(startedMs, t6 ?? 0, t7 ?? 0));
  return r;
}

/** step_payload → RunCommand 종료 코드(140.2.3.10.3.3). 자리가 없으면 undefined. 문자열 필드는 풀지 않아요 */
export function exitCodeOf(payload: Uint8Array | undefined): number | undefined {
  if (!payload) return undefined;
  try {
    const a = getMessage(scanFields(payload, [140]), 140, [2]);
    const b = a && getMessage(a, 2, [3]);
    const c = b && getMessage(b, 3, [10]);
    const d = c && getMessage(c, 10, [3]);
    if (!d) return undefined;
    const e = getMessage(d, 3, [3]);
    // proto3: 메시지는 있는데 값이 없으면 0
    return e ? (getVarint(e, 3) ?? 0) : undefined;
  } catch {
    return undefined;
  }
}

/** 백그라운드: IsDaemon, 또는 WaitMsBeforeAsync를 넘겨 비동기 작업이 된 것 */
export function agyRunBackground(r: AgyRunStep, t: number): boolean {
  if (r.daemon) return true;
  if (r.state === 'open') return t > r.startedMs + r.waitMs;
  return r.endedMs !== undefined && r.endedMs - r.startedMs > r.waitMs + ASYNC_SLACK_MS;
}

/**
 * 상태: 끝난 행은 그대로(종료 코드 ≠ 0이면 실패). 안 끝난 행 — 백그라운드는 끝날 때까지 실행 중(BG_STALE_MS 지나면 stale),
 * 포그라운드는 대화가 실행 중(active — indexers conversationActivity)일 때만 실행 중, 아니면 stale.
 */
export function agyRunStatus(r: AgyRunStep, t: number, active: boolean): BackgroundTaskStatus {
  if (r.state !== 'open') return r.exitFailed ? 'failed' : r.state;
  if (agyRunBackground(r, t)) return t - r.startedMs > BG_STALE_MS ? 'stale' : 'running';
  return active ? 'running' : 'stale';
}

function isKind(r: AgyRunStep, kind: RunKind): boolean {
  return kind === 'all' || (kind === 'cli') === (r.calls !== undefined);
}

export function toBackgroundRun(r: AgyRunStep, t: number, active: boolean): BackgroundRun {
  const status = agyRunStatus(r, t, active);
  const background = agyRunBackground(r, t);
  const startedAt = iso(r.startedMs);
  const endedAt = r.endedMs !== undefined ? iso(r.endedMs) : undefined;
  const run: BackgroundRun = { id: r.id, label: r.label, tool: AGY_RUN_TOOL, background, status, startedAt, updatedAt: endedAt ?? startedAt };
  if (r.command) run.command = r.command;
  if (background) run.taskId = `task-${r.idx}`;
  if (endedAt) run.endedAt = endedAt;
  if (r.calls) run.calls = r.calls.map((c) => ({ ...c }));
  return run;
}

/** 대화 하나의 명령 상태(캐시) */
export interface ConvRunsState {
  runs: Map<number, AgyRunStep>;
  /** idx < next인 step은 다 봤어요 */
  next: number;
  /** 지난번 마지막 step idx와 그 created_at — 다르면 되감긴 거예요 */
  tailIdx?: number;
  tailAt?: number;
  /** 에이전트 CLI 블록만 들고 있어요(서브에이전트 대화) */
  onlyCli: boolean;
}

export function newConvRunsState(onlyCli = false): ConvRunsState {
  return { runs: new Map(), next: 0, onlyCli };
}

/** 실행 중인 명령 수 — fingerprint에 넣어 시간이 지나 stale로 넘어가는 순간도 알아채요 */
export function agyRunningCount(st: ConvRunsState, t: number, active: boolean, kind: RunKind = 'all'): number {
  let n = 0;
  for (const r of st.runs.values()) if (isKind(r, kind) && agyRunStatus(r, t, active) === 'running') n++;
  return n;
}

export function hasOpenRuns(st: ConvRunsState): boolean {
  for (const r of st.runs.values()) if (r.state === 'open') return true;
  return false;
}

/**
 * 화면에 실을 명령(다듬기 전) — 실행 중·stale은 모두, 끝난 것은 cutoff 안에 끝난 것만. 실행 중 먼저, 최근 순, RUNS_PER_SESSION개.
 * 에이전트 CLI 블록은 창보다 먼저 시작해 끝 기록 없이 남은 stale도 버려요(claudeRuns.ts runsOf와 같은 규칙)
 */
export function pickRuns(st: ConvRunsState, t: number, cutoffMs: number, active: boolean, kind: RunKind): AgyRunStep[] {
  const rows: { r: AgyRunStep; run: BackgroundRun }[] = [];
  for (const r of st.runs.values()) {
    if (!isKind(r, kind)) continue;
    const status = agyRunStatus(r, t, active);
    const updatedMs = r.endedMs ?? r.startedMs;
    if ((status === 'done' || status === 'failed') && updatedMs < cutoffMs) continue;
    if (r.calls && status === 'stale' && updatedMs < cutoffMs) continue;
    rows.push({ r, run: toBackgroundRun(r, t, active) });
  }
  const order = new Map(rows.map((x) => [x.run, x.r] as const));
  return sortRuns(rows.map((x) => x.run))
    .slice(0, RUNS_PER_SESSION)
    .map((run) => order.get(run)!);
}

async function hasTable(db: ReadDb, name: string): Promise<boolean> {
  return (await db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)) !== undefined;
}

function bytes(v: unknown): Uint8Array | undefined {
  return v instanceof Uint8Array ? v : undefined;
}

function chunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function prune(st: ConvRunsState): void {
  const ended = [...st.runs.values()].filter((r) => r.state !== 'open').sort((a, b) => a.idx - b.idx);
  for (const r of ended.slice(0, Math.max(0, ended.length - RUNS_KEEP))) st.runs.delete(r.idx);
}

function reset(st: ConvRunsState): void {
  st.runs.clear();
  st.next = 0;
  delete st.tailIdx;
  delete st.tailAt;
}

/**
 * 열린 대화 DB에서 지난번(st) 뒤로 바뀐 것만 반영해요(st를 고쳐요): 되감기 확인 → 안 끝난 idx 다시 읽기 → 새 run_command step.
 * steps 표·열이 없으면(다른 판·빈 파일) 빈 상태. 질의 실패는 던져요(부른 쪽이 직전 상태로 버텨요).
 */
export async function readConversationRuns(db: ReadDb, st: ConvRunsState, yieldNow?: () => Promise<void>): Promise<void> {
  if (!(await hasTable(db, 'steps'))) {
    reset(st);
    return;
  }
  const cols = new Set((await db.all('PRAGMA table_info(steps)')).map((c) => String(c.name)));
  if (!cols.has('idx') || !cols.has('metadata')) {
    reset(st);
    return;
  }
  const statusCol = cols.has('status') ? 'status' : 'NULL AS status';
  const typeCond = cols.has('step_type') ? `step_type = ${AGY_TOOL_STEP} AND ` : '';

  if (st.tailIdx !== undefined) {
    const row = await db.get('SELECT metadata FROM steps WHERE idx = ?', st.tailIdx);
    if (!row || stepCreatedMs(bytes(row.metadata)) !== st.tailAt) reset(st);
  }
  const lastIdx = num((await db.get('SELECT MAX(idx) AS m FROM steps'))?.m);
  if (lastIdx === undefined) {
    reset(st);
    return;
  }

  const apply = (r: SqlRow): void => {
    const idx = num(r.idx);
    const meta = bytes(r.metadata);
    if (idx === undefined || !meta) return;
    const run = decodeRunStep(idx, num(r.status), meta);
    if (!run || (st.onlyCli && !run.calls)) {
      st.runs.delete(idx);
      return;
    }
    const prev = st.runs.get(idx);
    // 끝난 행의 종료 코드는 이미 봤으면 그대로
    if (prev && prev.state === run.state && prev.endedMs === run.endedMs && prev.exitChecked) {
      run.exitChecked = true;
      if (prev.exitFailed) run.exitFailed = true;
    }
    st.runs.set(idx, run);
  };

  // 안 끝난 행 — 백그라운드 명령은 끝날 때 같은 행이 바뀌어요
  const open = [...st.runs.values()].filter((r) => r.state === 'open' && r.idx < st.next).map((r) => r.idx);
  for (const part of chunks(open, ANTIGRAVITY_RUNS_TUNING.inChunk)) {
    const rows = await db.all(`SELECT idx, ${statusCol}, metadata FROM steps WHERE idx IN (${part.map(() => '?').join(', ')})`, ...part);
    const seen = new Set<number>();
    for (const r of rows) {
      const idx = num(r.idx);
      if (idx !== undefined) seen.add(idx);
      apply(r);
    }
    for (const idx of part) if (!seen.has(idx)) st.runs.delete(idx);
    if (yieldNow) await yieldNow();
  }

  if (lastIdx >= st.next) {
    const q =
      `SELECT idx, ${statusCol}, metadata FROM steps WHERE ${typeCond}instr(metadata, ?) > 0 AND idx >= ? AND idx <= ? ORDER BY idx`;
    for await (const batch of db.batches(q, [RUN_TOOL_BYTES, st.next, lastIdx], ANTIGRAVITY_RUNS_TUNING.batchRows)) {
      for (const r of batch) apply(r);
      if (st.runs.size > RUNS_KEEP * 2) prune(st);
      if (yieldNow) await yieldNow();
    }
    // MAX(idx)와 이 읽기 사이에 붙은 step은 다음 차례 몫(위로 막았어요)
    st.next = lastIdx + 1;
    st.tailIdx = lastIdx;
    const tail = await db.get('SELECT metadata FROM steps WHERE idx = ?', lastIdx);
    const at = stepCreatedMs(bytes(tail?.metadata));
    if (at !== undefined) st.tailAt = at;
    else delete st.tailAt;
  }
  prune(st);
}

/** 화면에 실을 끝난 명령 중 종료 코드를 아직 안 본 것만 step_payload에서 읽어요(PAYLOAD_MAX_BYTES 넘는 것은 읽지 않아요) */
export async function fillExitCodes(db: ReadDb, runs: readonly AgyRunStep[]): Promise<void> {
  const want = runs.filter((r) => r.state === 'done' && !r.exitChecked);
  if (want.length === 0) return;
  const cols = new Set((await db.all('PRAGMA table_info(steps)')).map((c) => String(c.name)));
  if (!cols.has('step_payload')) {
    for (const r of want) r.exitChecked = true;
    return;
  }
  const byIdx = new Map(want.map((r) => [r.idx, r] as const));
  for (const part of chunks([...byIdx.keys()], ANTIGRAVITY_RUNS_TUNING.inChunk)) {
    const rows = await db.all(
      `SELECT idx, CASE WHEN length(step_payload) <= ${PAYLOAD_MAX_BYTES} THEN step_payload END AS p FROM steps WHERE idx IN (${part.map(() => '?').join(', ')})`,
      ...part,
    );
    for (const row of rows) {
      const r = byIdx.get(num(row.idx) ?? -1);
      if (!r) continue;
      const code = exitCodeOf(bytes(row.p));
      if (code !== undefined && code !== 0) r.exitFailed = true;
    }
    for (const idx of part) byIdx.get(idx)!.exitChecked = true;
  }
}

/** conversations/<id>.db·-wal 서명(크기·시각). 없으면 undefined */
export async function conversationDbSignature(dbPath: string): Promise<string | undefined> {
  let main: { size: number; mtimeMs: number };
  try {
    main = await stat(dbPath);
  } catch {
    return undefined;
  }
  let wal = 'none';
  try {
    const w = await stat(`${dbPath}-wal`);
    wal = `${w.size}:${w.mtimeMs}`;
  } catch {
    // WAL 없음
  }
  return `${main.size}:${main.mtimeMs}|${wal}`;
}

interface Entry {
  path: string;
  sig?: string;
  state: ConvRunsState;
  seen: number;
  /** 세션을 지정한 요청(에이전트 창)이 본 대화 — fingerprint가 새 명령 시작도 알아채게 서명을 넣어요 */
  scoped: boolean;
}

export interface RunsRequest {
  /** 대화 id(conversations/<id>.db) */
  id: string;
  path: string;
  t: number;
  cutoffMs: number;
  /** 대화가 실행 중(포그라운드 명령이 실행 중일 수 있어요) */
  active: boolean;
  kind: RunKind;
  /** 서브에이전트 대화 — 에이전트 CLI 블록만 들고 있어요 */
  onlyCli?: boolean;
  scoped?: boolean;
}

export interface FingerprintEntry {
  id: string;
  path: string;
  state: ConvRunsState;
}

/** 대화별 명령 캐시 — collect가 부르고, fingerprint는 들고 있는 상태만 봐요 */
export interface AntigravityRunReader {
  /** 화면에 실을 명령(plain·cli·all). 서명이 바뀌었을 때만 DB를 다시 읽고, 읽기에 실패하면 직전 상태로 답해요 */
  runs(req: RunsRequest): Promise<BackgroundRun[]>;
  /** fingerprint가 볼 대화: 안 끝난 명령이 있거나 에이전트 창이 본 것 */
  watched(): FingerprintEntry[];
  /** 오래 안 쓴 대화를 버려요 */
  sweep(t: number): void;
  /** 시험용 */
  readonly size: number;
}

const yieldNow = (): Promise<void> => new Promise((r) => setImmediate(r));

export function createAntigravityRunReader(): AntigravityRunReader {
  const cache = new Map<string, Entry>();

  async function withDb<T>(path: string, fn: (db: ReadDb) => Promise<T>): Promise<T> {
    const db = await openReadDb(path, ANTIGRAVITY_DB_READ);
    try {
      return await fn(db);
    } finally {
      await db.close().catch(() => {});
    }
  }

  return {
    async runs(req) {
      const sig = await conversationDbSignature(req.path);
      if (sig === undefined) {
        cache.delete(req.id);
        return [];
      }
      let e = cache.get(req.id);
      const onlyCli = req.onlyCli === true;
      if (!e || e.path !== req.path || e.state.onlyCli !== onlyCli) {
        // 에이전트 창이 본 대화라는 표시(fingerprint가 볼 대화)는 다시 만들어도 이어 가요
        e = { path: req.path, state: newConvRunsState(onlyCli), seen: req.t, scoped: e?.scoped === true };
        cache.set(req.id, e);
      }
      e.seen = req.t;
      if (req.scoped) e.scoped = true;
      const entry = e;
      let picked: AgyRunStep[] = [];
      try {
        if (entry.sig !== sig) {
          await withDb(req.path, (db) => readConversationRuns(db, entry.state, yieldNow));
          entry.sig = sig;
        }
        picked = pickRuns(entry.state, req.t, req.cutoffMs, req.active, req.kind);
        if (picked.some((r) => r.state === 'done' && !r.exitChecked)) await withDb(req.path, (db) => fillExitCodes(db, picked));
      } catch {
        // 잠김·쓰는 중·worker 사라짐 — 읽은 데까지로 답하고 다음 차례에 다시(서명을 안 바꿨으니 다시 읽어요). 명령 글이 새지 않게 오류는 버려요
        picked = pickRuns(entry.state, req.t, req.cutoffMs, req.active, req.kind);
      }
      return picked.map((r) => toBackgroundRun(r, req.t, req.active));
    },

    watched() {
      const out: FingerprintEntry[] = [];
      for (const [id, e] of [...cache].sort(([a], [b]) => (a < b ? -1 : 1))) {
        if (e.scoped || hasOpenRuns(e.state)) out.push({ id, path: e.path, state: e.state });
      }
      return out;
    },

    sweep(t) {
      const old = t - TASKS_TUNING.cacheIdleMs;
      for (const [id, e] of cache) if (e.seen < old) cache.delete(id);
    },

    get size() {
      return cache.size;
    },
  };
}

// Antigravity 사용량 스캐너·잔여량 리더(D57).
// 스캐너: agy 데이터 폴더(확장 hub ~/.gemini/antigravity, agy CLI ~/.gemini/antigravity-cli)의 conversations/<id>.db(SQLite, WAL)를
// 읽기 전용으로 열어 표 steps의 metadata BLOB(CortexStepMetadata, protobuf)에서 created_at(1)과 model_usage(9)만 꺼내요.
// 실측(agy 1.5.x, 2026-12): steps(idx INTEGER PK, step_type, status, metadata BLOB, step_payload BLOB …),
// gen_metadata(idx INTEGER PK, data BLOB, size). ModelUsageStats: 1 모델 enum, 2 입력(캐시 제외), 3 출력(=9+10), 4 캐시 쓰기,
// 5 캐시 읽기, 9 생각, 10 응답, 11 응답 id. ChatModelMetadata(gen_metadata.data의 1): 3 모델 enum, 19 모델 이름.
// **프롬프트가 든 필드(steps.step_payload, ChatModelMetadata 1·2·16, CortexStepGeneratorMetadata 9)는 열지도 풀지도 않아요** —
// protowire.ts는 고른 필드만 모으고 나머지는 길이만큼 건너뛰어요. conversation_summaries.db에서도 preview·FTS 표는 읽지 않아요.
// 잔여량: `agy usage --json`(인자 정확히 이것만 — `-p`는 실제 대화 턴을 돌려 할당량을 써요. 절대 쓰지 않아요).
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import type { AgentQuota, UsageTokens, UsageWindow } from '@mark42/protocol';
import { antigravityDataDir, defaultMark42Home } from '@mark42/protocol/paths';
import { ANTIGRAVITY_DB, ANTIGRAVITY_DB_READ, antigravityDbSignature, parseAntigravityTime, parseWorkspaceUris } from '../indexers/antigravity.ts';
import { isWorkerGone, openReadDb, type ReadDb } from './sqliteWorker.ts';
import { getBytes, getMessage, getString, getVarint, scanFields, type WireFields } from './protowire.ts';
import { cleanModel, cursorKeyPages, hourOf, type QuotaReader, type UsageHourRow, type UsageScanContext, type UsageScanner, type UsageSessionMeta } from './types.ts';

export interface AntigravityUsageOptions {
  /** 확장 hub 데이터 폴더(기본 antigravityDataDir()) + agy CLI 데이터 폴더(기본 ~/.gemini/antigravity-cli) */
  dataDirs?: string[];
  /** agy 실행 파일(없으면 %LOCALAPPDATA%\agy\bin\agy.exe → ~/.gemini/bin/agy.exe) — 2단계 서버 조회용 */
  agyBin?: string;
  /** agy를 띄울 작업 폴더(비어 있는 데몬 폴더 — 기본 <MARK42_HOME>/usage/agy-cwd) */
  agyCwd?: string;
  /** `agy usage --json` 한도(기본 30초) */
  refreshTimeoutMs?: number;
  now?: () => number;
  log?: (m: string) => void;
}

const AGENT = 'antigravity' as const;
/** conversations/<id>.db (옛 IDE의 암호화된 <id>.pb는 못 읽어요) */
const CONV_FILE = /^([A-Za-z0-9_-]{1,128})\.db$/;
const CURSOR_PREFIX = `${AGENT}:conv:`;
/** 모델 enum → 이름 표(대화마다 gen_metadata를 다시 풀지 않게 저장소 커서 state에 남겨요) */
const MODELS_KEY = `${AGENT}:models`;
const TITLE_MAX = 120;
/**
 * step status 중 끝난 값(실측 3이 대부분, 4·6·7도 있어요). 나머지(0·1·2 — 생성 중·대기)는 아직 바뀔 수 있어 다음 차례에 다시 봐요.
 * 끝난 step의 model_usage만 세요(스트리밍 중 일부 값이 먼저 적힐 수 있어서).
 */
const SETTLED_STATUS = new Set([3, 4, 5, 6, 7]);
/** 끝나지 않은 step 뒤로 이만큼 더 쌓였으면 버려진 step으로 보고 지나가요(커서 state가 커지지 않게) */
const STUCK_STEPS = 50;
/** 모르는 모델 enum을 찾으려고 gen_metadata를 대화당 이만큼만 거꾸로 읽어요(행마다 프롬프트가 든 큰 BLOB이에요) */
const GEN_SCAN_MAX = 32;
/** fingerprint가 stat하는 최근 대화 파일 수 */
const RECENT_FILES = 16;

type Row = Record<string, unknown>;

function num(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'bigint') return Number(v);
  return undefined;
}
function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}
function bytes(v: unknown): Uint8Array | undefined {
  return v instanceof Uint8Array ? v : undefined;
}

// ---- protobuf 해석(수만)

export interface AntigravityStepUsage {
  /** step 생성 시각(epoch ms, 소수 가능). Timestamp가 없으면 undefined */
  createdAtMs?: number;
  /** ModelUsageStats.1 — 모델 enum(이름은 gen_metadata에서) */
  modelEnum?: number;
  /** model_usage가 없는 step이면 undefined */
  tokens?: UsageTokens;
}

/** google.protobuf.Timestamp 바이트 → epoch ms */
function timestampMs(b: Uint8Array | undefined): number | undefined {
  if (!b) return undefined;
  const t = scanFields(b, [1, 2]);
  const sec = getVarint(t, 1);
  if (sec === undefined || sec <= 0) return undefined;
  return sec * 1000 + (getVarint(t, 2) ?? 0) / 1e6;
}

/** ModelUsageStats → UsageTokens: input=2(캐시 제외), cacheRead=5, cacheWrite=4, output=3(생각 포함), reasoning=9, requests=1 */
export function modelUsageTokens(m: WireFields): UsageTokens {
  return {
    input: getVarint(m, 2) ?? 0,
    cacheRead: getVarint(m, 5) ?? 0,
    cacheWrite: getVarint(m, 4) ?? 0,
    output: getVarint(m, 3) ?? 0,
    reasoning: getVarint(m, 9) ?? 0,
    requests: 1,
  };
}

/** CortexStepMetadata BLOB → 시각·model_usage(필드 1·9만 내려가요). 모양이 틀리면 던져요 */
export function decodeStepMetadata(buf: Uint8Array): AntigravityStepUsage {
  const top = scanFields(buf, [1, 9]);
  const out: AntigravityStepUsage = {};
  const at = timestampMs(getBytes(top, 1));
  if (at !== undefined) out.createdAtMs = at;
  const usage = getMessage(top, 9, [1, 2, 3, 4, 5, 9, 10]);
  if (usage) {
    out.tokens = modelUsageTokens(usage);
    const e = getVarint(usage, 1);
    if (e !== undefined) out.modelEnum = e;
  }
  return out;
}

/** gen_metadata.data BLOB → (모델 enum, 모델 이름). 1(ChatModelMetadata) 안의 3·19만 봐요 — 프롬프트 필드(1·2·16)는 건너뛰어요 */
export function decodeGenModel(buf: Uint8Array): { modelEnum?: number; model?: string } {
  const chat = getMessage(scanFields(buf, [1]), 1, [3, 19]);
  if (!chat) return {};
  const out: { modelEnum?: number; model?: string } = {};
  const e = getVarint(chat, 3);
  if (e !== undefined) out.modelEnum = e;
  const name = cleanModel(getString(chat, 19, 128));
  if (name && /^[\x20-\x7e]+$/.test(name)) out.model = name;
  return out;
}

// ---- 대화 하나 읽기(증분)

/** 대화 DB 커서 state(작게) */
export interface ConvState {
  /** idx < next인 step은 모두 끝났고 셌어요 */
  next: number;
  /** step next−1의 created_at — 다르면 대화가 되감겨(revert) 다시 쓰인 거예요 */
  tail?: number;
  /** 센 step 중 가장 늦은 created_at — 되감긴 대화를 다시 읽을 때 이보다 늦은 것만 세요 */
  maxAt?: number;
  /** next 뒤에서 이미 센 step idx(앞에 아직 안 끝난 step이 있을 때만) */
  held?: number[];
}

export interface CountedStep {
  idx: number;
  /** epoch ms — 없으면 undefined(부른 쪽이 대화 시각으로 채워요) */
  at?: number;
  modelEnum?: number;
  tokens: UsageTokens;
}

function isConvState(v: unknown): v is ConvState {
  return typeof v === 'object' && v !== null && typeof (v as ConvState).next === 'number';
}

async function hasTable(db: ReadDb, name: string): Promise<boolean> {
  return (await db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)) !== undefined;
}

async function columns(db: ReadDb, table: string): Promise<Set<string>> {
  return new Set((await db.all(`PRAGMA table_info(${table})`)).map((c) => String(c.name)));
}

/** step·gen_metadata·대화 색인을 이만큼씩 worker에서 받아 사이마다 양보해요(BLOB 디코드는 이 스레드라 한 번에 다 하면 길어요) */
export const ANTIGRAVITY_USAGE_TUNING = { batchRows: 256 };

function safeDecode(b: Uint8Array | undefined): AntigravityStepUsage | undefined {
  if (!b) return undefined;
  try {
    return decodeStepMetadata(b);
  } catch {
    return undefined;
  }
}

/**
 * 열린 대화 DB에서 지난번(state) 뒤의 끝난 step만 세요. 새 state도 돌려줘요(저장은 부른 쪽이 transaction으로).
 * steps 표·열이 없으면(다른 판) 빈 결과. 읽기는 worker(ReadDb)에서, step 묶음 사이마다 yieldNow를 불러요.
 */
export async function readConversationSteps(
  db: ReadDb,
  prev: ConvState | undefined,
  yieldNow?: () => Promise<void>,
): Promise<{ steps: CountedStep[]; state: ConvState }> {
  const state: ConvState = prev ? { ...prev } : { next: 0 };
  if (!(await hasTable(db, 'steps'))) return { steps: [], state };
  const cols = await columns(db, 'steps');
  if (!cols.has('idx') || !cols.has('metadata')) return { steps: [], state };
  const hasStatus = cols.has('status');
  const META_AT = 'SELECT metadata FROM steps WHERE idx = ?';
  const tsAt = async (idx: number): Promise<number | undefined> => safeDecode(bytes((await db.get(META_AT, idx))?.metadata))?.createdAtMs;

  let floor: number | undefined;
  let held = new Set(state.held ?? []);
  if (state.next > 0) {
    const r = await db.get(META_AT, state.next - 1);
    const tail = r ? safeDecode(bytes(r.metadata))?.createdAtMs : undefined;
    if (!r || tail !== state.tail) {
      // 되감기·다시 쓰기 — 처음부터 다시 보되 이미 센 시각(maxAt)보다 늦은 step만 세요(저장소는 더하기만 해서 빼지 못해요)
      floor = state.maxAt ?? 0;
      state.next = 0;
      held = new Set();
    }
  }
  const lastIdx = num((await db.get('SELECT MAX(idx) AS m FROM steps'))?.m);
  const steps: CountedStep[] = [];
  if (lastIdx === undefined || lastIdx < state.next) {
    state.held = undefined;
    return { steps, state };
  }
  let firstOpen: number | undefined;
  const last = lastIdx;
  const countRow = (r: Row): void => {
    const idx = num(r.idx);
    if (idx === undefined) return;
    const status = num(r.status);
    const settled = status === undefined || SETTLED_STATUS.has(status) || last - idx >= STUCK_STEPS;
    if (!settled) {
      if (firstOpen === undefined) firstOpen = idx;
      return;
    }
    if (held.has(idx)) return;
    const d = safeDecode(bytes(r.metadata));
    if (!d?.tokens) return;
    if (floor !== undefined && (d.createdAtMs === undefined || d.createdAtMs <= floor)) return;
    const step: CountedStep = { idx, tokens: d.tokens };
    if (d.createdAtMs !== undefined) {
      step.at = d.createdAtMs;
      if (state.maxAt === undefined || d.createdAtMs > state.maxAt) state.maxAt = d.createdAtMs;
    }
    if (d.modelEnum !== undefined) step.modelEnum = d.modelEnum;
    steps.push(step);
    if (firstOpen !== undefined) held.add(idx);
  };
  // 위 MAX(idx)와 이 읽기는 다른 읽기 시점이에요 — 그 사이 Antigravity가 덧붙인 step은 다음 훑기 몫(위로 막지 않으면 next가 lastIdx+1이라 두 번 세요)
  const q = `SELECT idx, ${hasStatus ? 'status' : 'NULL AS status'}, metadata FROM steps WHERE idx >= ? AND idx <= ? ORDER BY idx`;
  for await (const batch of db.batches(q, [state.next, lastIdx], ANTIGRAVITY_USAGE_TUNING.batchRows)) {
    for (const r of batch) countRow(r);
    if (yieldNow) await yieldNow();
  }
  state.next = firstOpen ?? lastIdx + 1;
  const keep = [...held].filter((i) => i >= state.next).sort((a, b) => a - b);
  state.held = keep.length > 0 ? keep : undefined;
  state.tail = state.next > 0 ? await tsAt(state.next - 1) : undefined;
  if (state.held === undefined) delete state.held;
  if (state.tail === undefined) delete state.tail;
  return { steps, state };
}

/** 모르는 모델 enum을 gen_metadata에서 찾아 models에 더해요(최근 행부터 GEN_SCAN_MAX개). 더했으면 true */
export async function resolveModels(
  db: ReadDb,
  wanted: Set<number>,
  models: Record<string, string>,
  yieldNow?: () => Promise<void>,
): Promise<boolean> {
  if (wanted.size === 0 || !(await hasTable(db, 'gen_metadata'))) return false;
  const cols = await columns(db, 'gen_metadata');
  if (!cols.has('data')) return false;
  const order = cols.has('idx') ? 'ORDER BY idx DESC' : '';
  let added = false;
  let seen = 0;
  scan: for await (const batch of db.batches(`SELECT data FROM gen_metadata ${order} LIMIT ${GEN_SCAN_MAX}`, [], ANTIGRAVITY_USAGE_TUNING.batchRows)) {
    for (const r of batch) {
      seen++;
      const b = bytes(r.data);
      if (!b) continue;
      let g: ReturnType<typeof decodeGenModel>;
      try {
        g = decodeGenModel(b);
      } catch {
        continue;
      }
      if (g.modelEnum === undefined || !g.model) continue;
      if (models[String(g.modelEnum)] !== g.model) {
        models[String(g.modelEnum)] = g.model;
        added = true;
      }
      wanted.delete(g.modelEnum);
      if (wanted.size === 0 || seen >= GEN_SCAN_MAX) break scan;
    }
    if (yieldNow) await yieldNow();
  }
  return added;
}

// ---- 대화 색인(conversation_summaries.db) — 부모·작업 폴더·제목만

interface SummaryRow {
  parent?: string;
  cwd?: string;
  title?: string;
  modifiedMs?: number;
}

/** 대화 색인에서 id → 부모·작업 폴더(첫 번째)·제목(앞 120자)·수정 시각. preview·FTS는 읽지 않아요 */
export async function readSummaryIndex(dbPath: string, yieldNow?: () => Promise<void>): Promise<Map<string, SummaryRow>> {
  const out = new Map<string, SummaryRow>();
  if (!existsSync(dbPath)) return out;
  const db = await openReadDb(dbPath, ANTIGRAVITY_DB_READ);
  try {
    if (!(await hasTable(db, 'conversation_summaries'))) return out;
    const cols = await columns(db, 'conversation_summaries');
    if (!cols.has('conversation_id')) return out;
    const pick = ['conversation_id'];
    if (cols.has('title')) pick.push(`substr("title", 1, ${TITLE_MAX}) AS title`);
    for (const c of ['workspace_uris', 'parent_conversation_id', 'last_modified_time']) if (cols.has(c)) pick.push(`"${c}"`);
    for await (const batch of db.batches(`SELECT ${pick.join(', ')} FROM conversation_summaries`, [], ANTIGRAVITY_USAGE_TUNING.batchRows)) {
      for (const r of batch) addRow(r);
      if (yieldNow) await yieldNow();
    }
    return out;
  } finally {
    await db.close();
  }

  function addRow(r: Row): void {
    const id = str(r.conversation_id);
    if (!id) return;
    const row: SummaryRow = {};
    const parent = str(r.parent_conversation_id);
    if (parent && parent !== id) row.parent = parent;
    const ws = parseWorkspaceUris(r.workspace_uris);
    if (ws[0]) row.cwd = ws[0];
    const title = str(r.title)?.replace(/\s+/g, ' ').trim();
    if (title) row.title = title.slice(0, TITLE_MAX);
    const m = parseAntigravityTime(r.last_modified_time);
    if (m !== undefined) row.modifiedMs = m;
    out.set(id, row);
  }
}

/** 부모를 따라 올라간 맨 위 대화 id(고리는 64단계에서 끊어요) */
export function rootConversation(id: string, index: ReadonlyMap<string, SummaryRow>): string {
  let cur = id;
  for (let i = 0; i < 64; i++) {
    const p = index.get(cur)?.parent;
    if (!p) return cur;
    cur = p;
  }
  return cur;
}

// ---- 스캐너

function defaultDataDirs(): string[] {
  return [antigravityDataDir(), join(homedir(), '.gemini', 'antigravity-cli')];
}

interface ConvFile {
  dir: string;
  id: string;
  path: string;
  size: number;
  mtimeMs: number;
}

async function statConv(path: string): Promise<{ size: number; mtimeMs: number } | undefined> {
  try {
    const st = await stat(path);
    let size = st.size;
    let mtimeMs = st.mtimeMs;
    try {
      const w = await stat(`${path}-wal`);
      size += w.size;
      mtimeMs = Math.max(mtimeMs, w.mtimeMs);
    } catch {
      // WAL 없음
    }
    return { size, mtimeMs };
  } catch {
    return undefined;
  }
}

function isBusy(e: unknown): boolean {
  const m = e instanceof Error ? e.message : String(e);
  return /locked|busy/i.test(m);
}

export function createAntigravityUsageScanner(opts: AntigravityUsageOptions = {}): UsageScanner {
  const dataDirs = [...new Set(opts.dataDirs ?? defaultDataDirs())];
  const log = opts.log ?? (() => {});
  const summaries = new Map<string, { sig: string; index: Map<string, SummaryRow> }>();
  let recent: string[] = [];

  async function summaryFor(dir: string, ctx: UsageScanContext): Promise<Map<string, SummaryRow>> {
    const sig = await antigravityDbSignature(dir);
    const hit = summaries.get(dir);
    if (hit && hit.sig === sig) return hit.index;
    let index = hit?.index ?? new Map<string, SummaryRow>();
    try {
      index = await readSummaryIndex(join(dir, ANTIGRAVITY_DB), () => ctx.yieldNow());
      summaries.set(dir, { sig, index });
    } catch (e) {
      // 잠김 — 직전 색인으로 버티고 다음 차례에 다시 읽어요
      log(`antigravity usage: summaries read failed in ${dir} (${isBusy(e) || isWorkerGone(e) ? 'busy' : e instanceof Error ? e.message : String(e)})`);
    }
    return index;
  }

  async function listFiles(): Promise<{ files: ConvFile[]; listed: string[] }> {
    const files: ConvFile[] = [];
    const listed: string[] = [];
    for (const dir of dataDirs) {
      const convDir = join(dir, 'conversations');
      let names: string[];
      try {
        names = await readdir(convDir);
      } catch {
        continue;
      }
      listed.push(convDir);
      for (const name of names) {
        const m = CONV_FILE.exec(name);
        if (!m) continue;
        const path = join(convDir, name);
        const st = await statConv(path);
        if (st) files.push({ dir, id: m[1]!, path, ...st });
      }
    }
    return { files, listed };
  }

  function loadModels(ctx: UsageScanContext): Record<string, string> {
    const st = ctx.store.getCursor(MODELS_KEY)?.state;
    const out: Record<string, string> = {};
    if (st && typeof st === 'object') for (const [k, v] of Object.entries(st)) if (typeof v === 'string' && /^\d+$/.test(k)) out[k] = v;
    return out;
  }

  return {
    agent: AGENT,
    async scan(ctx) {
      const { files, listed } = await listFiles();
      const total = files.length;
      let done = 0;
      ctx.progress({ filesDone: 0, filesTotal: total });
      const models = loadModels(ctx);
      const present = new Set<string>();
      let busy = 0;
      for (const f of files) {
        if (ctx.aborted) return;
        const key = `${CURSOR_PREFIX}${f.path}`;
        present.add(key);
        const cur = ctx.store.getCursor(key);
        if (cur && cur.size === f.size && cur.mtimeMs === f.mtimeMs) {
          done++;
          continue;
        }
        const index = await summaryFor(f.dir, ctx);
        let result: { steps: CountedStep[]; state: ConvState } | undefined;
        let modelsChanged = false;
        let db: ReadDb | undefined;
        try {
          // 열기·읽기는 worker에서 — 대화 DB가 수백 개라 차가운 디스크·백신 검사로 하나에 수백 ms 걸려도 데몬은 멈추지 않아요
          db = await openReadDb(f.path, ANTIGRAVITY_DB_READ);
          const y = () => ctx.yieldNow();
          result = await readConversationSteps(db, isConvState(cur?.state) ? cur.state : undefined, y);
          const unknown = new Set<number>();
          for (const s of result.steps) if (s.modelEnum !== undefined && models[String(s.modelEnum)] === undefined) unknown.add(s.modelEnum);
          modelsChanged = await resolveModels(db, unknown, models, y);
        } catch (e) {
          if (isBusy(e) || isWorkerGone(e)) {
            // hub가 쓰는 중(또는 worker가 닫힘) — 커서를 그대로 두고 다음 차례에
            busy++;
          } else {
            // 깨진·다른 모양의 DB — 바뀔 때까지 다시 열지 않아요(이미 센 state는 그대로)
            log(`antigravity usage: ${f.path} skipped (${e instanceof Error ? e.message : String(e)})`);
            ctx.store.setCursor(key, { size: f.size, mtimeMs: f.mtimeMs, offset: 0, state: cur?.state });
          }
          result = undefined;
        } finally {
          try {
            await db?.close();
          } catch {
            // 이미 닫힘
          }
        }
        if (result) {
          const r = result;
          const own = index.get(f.id);
          const rootId = rootConversation(f.id, index);
          const root = index.get(rootId);
          const sub = rootId !== f.id;
          const cwd = own?.cwd ?? root?.cwd;
          const fallbackAt = own?.modifiedMs ?? f.mtimeMs;
          // 같은 시간·모델은 한 줄로 묶어 써요
          const rows = new Map<string, UsageHourRow>();
          let firstAt: number | undefined;
          let lastAt: number | undefined;
          for (const s of r.steps) {
            const at = s.at ?? fallbackAt;
            // 모델: step의 enum을 같은 대화(또는 앞서 본 대화)의 gen_metadata 이름으로. 못 찾으면 비워요
            const model = s.modelEnum !== undefined ? models[String(s.modelEnum)] : undefined;
            const k = `${hourOf(at)}|${model ?? ''}`;
            let row = rows.get(k);
            if (!row) {
              row = { agent: AGENT, at, sessionId: rootId, sub, tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, requests: 0 } };
              if (model) row.model = model;
              if (cwd) row.cwd = cwd;
              rows.set(k, row);
            }
            const t = row.tokens;
            t.input += s.tokens.input;
            t.cacheRead += s.tokens.cacheRead;
            t.cacheWrite += s.tokens.cacheWrite;
            t.output += s.tokens.output;
            t.reasoning += s.tokens.reasoning;
            t.requests += s.tokens.requests;
            if (firstAt === undefined || at < firstAt) firstAt = at;
            if (lastAt === undefined || at > lastAt) lastAt = at;
          }
          ctx.store.transaction(() => {
            ctx.store.addUsage([...rows.values()]);
            if (r.steps.length > 0) {
              const meta: UsageSessionMeta = { agent: AGENT, sessionId: rootId, firstAt, lastAt };
              const metaCwd = root?.cwd ?? cwd;
              if (metaCwd) meta.cwd = metaCwd;
              if (root?.title) meta.title = root.title;
              ctx.store.upsertSession(meta);
            }
            if (modelsChanged) ctx.store.setCursor(MODELS_KEY, { size: 0, mtimeMs: 0, offset: 0, state: models });
            ctx.store.setCursor(key, { size: f.size, mtimeMs: f.mtimeMs, offset: 0, state: r.state });
          });
        }
        done++;
        if (done % 10 === 0) ctx.progress({ filesDone: done, filesTotal: total });
        await ctx.yieldNow();
      }
      if (busy > 0) log(`antigravity usage: ${busy} conversation db(s) busy, retry next pass`);
      // 사라진 대화 파일의 커서 정리(목록을 읽은 폴더만 — 못 읽은 폴더의 커서를 지우면 나중에 두 번 세요)
      for (const convDir of listed) {
        for await (const keys of cursorKeyPages(ctx, `${CURSOR_PREFIX}${convDir}${sep}`)) {
          for (const k of keys) if (!present.has(k)) ctx.store.deleteCursor(k);
        }
      }
      recent = files
        .slice()
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, RECENT_FILES)
        .map((f) => f.path);
      ctx.progress({ filesDone: total, filesTotal: total });
    },
    async fingerprint() {
      // 대화 색인 DB(대화가 바뀔 때마다 갱신돼요)·conversations 폴더(새 대화)·최근 대화 파일 몇 개만 stat해요
      const parts: string[] = [];
      for (const dir of dataDirs) {
        parts.push(await antigravityDbSignature(dir));
        try {
          parts.push(String((await stat(join(dir, 'conversations'))).mtimeMs));
        } catch {
          parts.push('none');
        }
      }
      for (const p of recent) {
        const st = await statConv(p);
        parts.push(st ? `${st.size}:${st.mtimeMs}` : 'gone');
      }
      return parts.join('|');
    },
  };
}

// ---- 잔여량(`agy usage --json`)

/** `agy usage --json`의 인자 — 이것만 써요(`-p`·프롬프트는 실제 턴을 돌려 할당량을 써요) */
export const AGY_USAGE_ARGS: readonly string[] = Object.freeze(['usage', '--json']);
const OUTPUT_MAX = 1024 * 1024;

/** agy 실행 파일: agyBin → %LOCALAPPDATA%\agy\bin\agy.exe → ~/.gemini/bin/agy.exe 중 있는 것 */
export function findAgyBinary(agyBin?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const exe = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const cands = [
    agyBin,
    join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'agy', 'bin', exe),
    join(homedir(), '.gemini', 'bin', exe),
  ];
  for (const c of cands) if (c && existsSync(c)) return c;
  return undefined;
}

function windowOf(w: unknown): Pick<UsageWindow, 'kind' | 'windowMinutes'> {
  const s = typeof w === 'string' ? w.trim().toLowerCase() : '';
  if (s === '5h') return { kind: 'fiveHour', windowMinutes: 300 };
  if (s === 'weekly') return { kind: 'weekly', windowMinutes: 7 * 24 * 60 };
  return { kind: 'other' };
}

/**
 * `agy usage --json` 출력 → AgentQuota. 모양(agy 1.5.23 실측):
 * `{status:'SUCCESS', command:{name:'usage', data:{groups:[{name, buckets:[{id, name, window:'weekly'|'5h', remaining_fraction, reset_time}]}]}}}`.
 * usedPercent = (1 − remaining_fraction)×100, scope = 그룹 이름. reset_time이 1970년(없음)이면 resetsAt 없음. SUCCESS가 아니면 던져요.
 */
export function parseAgyUsage(out: unknown, observedAt: string): AgentQuota {
  const o = out as { status?: unknown; command?: { data?: { groups?: unknown } } } | null;
  if (!o || typeof o !== 'object') throw new Error('agy usage: unexpected output');
  if (o.status !== 'SUCCESS') {
    const st = typeof o.status === 'string' ? o.status.replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) : 'unknown';
    throw new Error(`agy usage returned status ${st}`);
  }
  const groups = o.command?.data?.groups;
  if (!Array.isArray(groups)) throw new Error('agy usage: no groups in output');
  const windows: UsageWindow[] = [];
  for (const g of groups as unknown[]) {
    if (!g || typeof g !== 'object') continue;
    const gname = str((g as { name?: unknown }).name)?.slice(0, 80);
    const buckets = (g as { buckets?: unknown }).buckets;
    if (!Array.isArray(buckets)) continue;
    for (const b of buckets as unknown[]) {
      if (!b || typeof b !== 'object') continue;
      const bb = b as { window?: unknown; remaining_fraction?: unknown; reset_time?: unknown };
      const frac = num(bb.remaining_fraction);
      if (frac === undefined) continue;
      const used = Math.min(100, Math.max(0, (1 - frac) * 100));
      const w: UsageWindow = { ...windowOf(bb.window), usedPercent: Math.round(used * 100) / 100 };
      if (gname) w.scope = gname;
      const reset = typeof bb.reset_time === 'string' ? Date.parse(bb.reset_time) : NaN;
      if (Number.isFinite(reset) && reset >= Date.UTC(2000, 0, 1)) w.resetsAt = new Date(reset).toISOString();
      windows.push(w);
    }
  }
  return { agent: AGENT, source: 'agyUsage', observedAt, windows, stale: false };
}

/** 스크립트 경로(.js/.mjs/.ts)면 현재 node로 실행해요 — 시험용 가짜 agy(codex-app-server.ts command()와 같은 방식) */
function command(bin: string): { file: string; args: string[] } {
  if (/\.(?:m?js|ts)$/i.test(bin)) return { file: process.execPath, args: [bin, ...AGY_USAGE_ARGS] };
  return { file: bin, args: [...AGY_USAGE_ARGS] };
}

/** `agy usage --json`을 한 번 돌려 표준 출력 JSON을 돌려줘요. 실패 메시지에는 출력 내용을 넣지 않아요 */
export function runAgyUsage(bin: string, cwd: string, timeoutMs: number): Promise<unknown> {
  const { file, args } = command(bin);
  return new Promise((resolve, reject) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let size = 0;
    const child = spawn(file, args, { cwd, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, shell: false });
    const finish = (err: Error | undefined, v?: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(v);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // 이미 끝남
      }
      finish(new Error(`agy usage timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.stdout?.on('data', (b: Buffer) => {
      size += b.length;
      if (size > OUTPUT_MAX) {
        child.kill();
        finish(new Error('agy usage output too large'));
        return;
      }
      chunks.push(b);
    });
    child.once('error', (e) => finish(new Error(`agy usage spawn failed (${(e as NodeJS.ErrnoException).code ?? 'error'})`)));
    child.once('close', (code) => {
      if (code !== 0) {
        finish(new Error(`agy usage exited with code ${code}`));
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8').trim();
      try {
        finish(undefined, JSON.parse(text));
        return;
      } catch {
        // 앞뒤에 로그 줄이 섞였을 때 — 가장 바깥 {…}만
      }
      const a = text.indexOf('{');
      const z = text.lastIndexOf('}');
      try {
        if (a < 0 || z <= a) throw new Error('no json');
        finish(undefined, JSON.parse(text.slice(a, z + 1)));
      } catch {
        finish(new Error('agy usage printed no JSON'));
      }
    });
  });
}

export function createAntigravityQuotaReader(opts: AntigravityUsageOptions = {}): QuotaReader {
  const now = opts.now ?? Date.now;
  return {
    agent: AGENT,
    async passive() {
      // agy는 잔여량을 디스크에 남기지 않아요(서버 조회만)
      return undefined;
    },
    async refresh() {
      const bin = findAgyBinary(opts.agyBin);
      if (!bin) throw new Error('agy CLI not found');
      const cwd = opts.agyCwd ?? join(defaultMark42Home(), 'usage', 'agy-cwd');
      mkdirSync(cwd, { recursive: true });
      const out = await runAgyUsage(bin, cwd, opts.refreshTimeoutMs ?? 30_000);
      return parseAgyUsage(out, new Date(now()).toISOString());
    },
  };
}

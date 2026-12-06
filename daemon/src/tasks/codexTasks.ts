// Codex 백그라운드 작업 수집 — 하위 스레드(thread_spawn)를 부모 스레드의 서브에이전트로 묶어요.
// state_5.sqlite는 읽기 전용으로 열고 열은 런타임에 확인해요(codex-sqlite.ts와 같은 방식).
// 하위 스레드 상태는 rollout 뒤쪽의 task_started·task_complete·turn_aborted 중 마지막으로 정해요.
// 손주(깊이 2+) 스레드도 부모 링크를 따라 맨 위(본) 세션 아래로 묶어요. 창 밖 하위 스레드는 rollout 꼬리를 읽지 않아요.
// 터미널 명령(«실행», codexRuns.ts): 맨 위 스레드 rollout에서 — 처음엔 끝 4MB만, 그 뒤로 덧붙은 줄만 읽어요.
// 명령은 세션을 지정한 요청(에이전트 창)에만 실어요. 전체 목록(통합 창)은 include cliRuns일 때 에이전트 CLI 블록만 — 그때는 하위 스레드가 없는
// 최근 맨 위 스레드(CLI_ROOTS_MAX개)도 봐요. 하위 스레드의 명령은 에이전트 CLI 블록만(띄운 하위 스레드를 origin으로).
import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BackgroundAgent, BackgroundRun, BackgroundTaskStatus, SessionTasks } from '@mark42/protocol';
import { codexHome, normalizePath } from '@mark42/protocol/paths';
import { CODEX_DB_READ, parseSource } from '../indexers/codex-sqlite.ts';
import { peekJsonl } from '../indexers/jsonl-peek.ts';
import { RUNS_PER_SESSION, sortRuns } from './claudeRuns.ts';
import { RUNS_TAIL_BYTES, type CollectOptions, type TaskCollector } from './claudeTasks.ts';
import { applyCodexRunRecord, codexRunningCount, codexRunsOf, newCodexRunsState, type CodexRunsState } from './codexRuns.ts';
import {
  byRunningThenRecent,
  clipLabel,
  clipText,
  DEFAULT_SINCE_MS,
  iso,
  isRec,
  liveness,
  newCursor,
  num,
  readAppended,
  singleFlight,
  str,
  SUBAGENTS_PER_SESSION,
  sweepCache,
  toolActivity,
  zeroTokens,
  type CacheTouch,
  type TailCursor,
} from './common.ts';

export interface CodexTaskOptions {
  codexHome?: string;
  now?: () => number;
}

type Row = Record<string, unknown>;

const DB_FILES = ['state_5.sqlite', 'state_5.sqlite-wal'];
const TASK_EVENTS = new Set(['task_started', 'task_complete', 'turn_aborted']);
const TOOL_ITEMS = new Set(['function_call', 'custom_tool_call', 'local_shell_call']);
/** rollout 꼬리 캐시 상한(넘으면 가장 오래 안 쓴 것부터 버려요) */
export const ROLLOUT_CACHE_MAX = 512;
/** 통합 창(include cliRuns)에서 에이전트 CLI 블록을 찾아보는 최근 맨 위 스레드 수 — codex exec 스레드가 수천 개라 상한을 둬요 */
export const CLI_ROOTS_MAX = 50;
/** 제목 열은 앞부분만 — codex exec 스레드는 프롬프트 전문이 title에 들어 있어요(교훈 013) */
const TITLE_PREFIX = 800;
const TITLE_COLS = new Set(['title', 'name']);

interface ThreadRow {
  id: string;
  cwd?: string;
  title?: string;
  nickname?: string;
  role?: string;
  rolloutPath?: string;
  tokensUsed?: number;
  createdMs?: number;
  updatedMs?: number;
  parentId?: string;
  model?: string;
  effort?: string;
  /** source가 서브에이전트(부모를 모르는 것 포함) */
  sub?: boolean;
}

interface RolloutEntry extends CacheTouch {
  size: number;
  mtimeMs: number;
  /** 마지막 task 이벤트 */
  last?: string;
  activity?: string;
}

/** 스레드 rollout의 터미널 명령 상태(덧붙은 줄만 읽어요) */
interface RunsEntry extends CacheTouch {
  cursor: TailCursor;
  state: CodexRunsState;
}

/** readCodexSpawnTree에 더 읽을 맨 위 스레드 */
export interface SpawnTreeExtra {
  /** 이 id들의 행도(세션을 지정한 요청의 맨 위 스레드) */
  rootIds?: readonly string[];
  /** 이 시각(ms) 뒤에 갱신된 최근 스레드도 — 보관한 것·서브에이전트는 빼요 */
  recentSinceMs?: number;
  recentLimit?: number;
}

/**
 * 부모 링크를 따라 맨 위 스레드까지 올라가요. 고리가 있으면 고리 안에서 가장 작은 id로 멈춰요
 * (어느 스레드에서 시작해도 같은 곳으로 모이게요).
 */
export function rootThread(id: string, parentOf: ReadonlyMap<string, string>): string {
  let cur = id;
  const seen = new Set<string>([cur]);
  for (;;) {
    const p = parentOf.get(cur);
    if (p === undefined) return cur;
    if (seen.has(p)) {
      // 고리 — 고리에 든 스레드 중 가장 작은 id
      const ring: string[] = [p];
      for (let x = parentOf.get(p); x !== undefined && x !== p && ring.length <= seen.size; x = parentOf.get(x)) ring.push(x);
      return ring.sort()[0]!;
    }
    seen.add(p);
    cur = p;
  }
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
}

function msOf(r: Row, msCol: string, secCol: string): number | undefined {
  const ms = num(r[msCol]);
  if (ms !== undefined) return ms;
  const sec = num(r[secCol]);
  return sec !== undefined ? sec * 1000 : undefined;
}

/**
 * 부모가 있는(서브에이전트) 스레드와 그 부모를 읽어요. 테이블·열이 없으면 빈 목록.
 * extra로 맨 위 스레드 행도 parents에 더 읽어요(id로, 또는 최근 갱신 순으로 recent에 id 목록) — 모두 인덱스로 고른 몇 행만이에요.
 */
export function readCodexSpawnTree(
  dbPath: string,
  extra: SpawnTreeExtra = {},
): { children: ThreadRow[]; parents: Map<string, ThreadRow>; recent: string[] } {
  const db = new DatabaseSync(dbPath, CODEX_DB_READ);
  try {
    if (!hasTable(db, 'threads')) return { children: [], parents: new Map(), recent: [] };
    const cols = new Set((db.prepare('PRAGMA table_info(threads)').all() as Row[]).map((c) => String(c.name)));
    if (!cols.has('id')) return { children: [], parents: new Map(), recent: [] };
    const want = [
      'id',
      'cwd',
      'title',
      'name',
      'agent_nickname',
      'agent_role',
      'rollout_path',
      'tokens_used',
      'created_at_ms',
      'created_at',
      'updated_at_ms',
      'updated_at',
      'source',
      'model',
      'reasoning_effort',
    ];
    const sel = want
      .filter((c) => cols.has(c))
      .map((c) => (TITLE_COLS.has(c) ? `substr("${c}", 1, ${TITLE_PREFIX}) AS "${c}"` : `"${c}"`))
      .join(', ');
    const edgeParent = new Map<string, string>();
    const hasEdges = hasTable(db, 'thread_spawn_edges');
    if (hasEdges) {
      for (const e of db.prepare('SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges').all() as Row[]) {
        const c = str(e.child_thread_id);
        const p = str(e.parent_thread_id);
        if (c && p) edgeParent.set(c, p);
      }
    }
    const toRow = (r: Row): ThreadRow | undefined => {
      const id = str(r.id);
      if (!id) return undefined;
      const t: ThreadRow = { id };
      const cwd = str(r.cwd);
      if (cwd) t.cwd = cwd;
      const title = str(r.name) ?? str(r.title);
      if (title) t.title = clipLabel(title);
      const nickname = str(r.agent_nickname);
      if (nickname) t.nickname = clipLabel(nickname);
      const role = str(r.agent_role);
      if (role) t.role = clipLabel(role);
      const rp = str(r.rollout_path);
      if (rp) t.rolloutPath = rp;
      const tk = num(r.tokens_used);
      if (tk !== undefined) t.tokensUsed = tk;
      const c = msOf(r, 'created_at_ms', 'created_at');
      if (c !== undefined) t.createdMs = c;
      const u = msOf(r, 'updated_at_ms', 'updated_at');
      if (u !== undefined) t.updatedMs = u;
      const model = str(r.model);
      if (model) t.model = clipText(model, 80);
      const effort = str(r.reasoning_effort);
      if (effort) t.effort = clipText(effort, 20);
      const src = parseSource(r.source);
      if (src.isSubagent) t.sub = true;
      const p = src.parentId ?? edgeParent.get(id);
      if (p) t.parentId = p;
      return t;
    };
    const children: ThreadRow[] = [];
    const parentIds = new Set<string>();
    // 서브에이전트만 — source JSON이 subagent이거나 spawn 간선이 있는 스레드
    const conds: string[] = [];
    if (cols.has('source')) conds.push(`"source" LIKE '{%'`);
    if (hasEdges) conds.push('"id" IN (SELECT child_thread_id FROM thread_spawn_edges)');
    if (conds.length > 0) {
      for (const r of db.prepare(`SELECT ${sel} FROM threads WHERE ${conds.join(' OR ')}`).all() as Row[]) {
        const t = toRow(r);
        if (!t?.parentId) continue;
        children.push(t);
        parentIds.add(t.parentId);
      }
    }
    const parents = new Map<string, ThreadRow>();
    const q = db.prepare(`SELECT ${sel} FROM threads WHERE "id" = ?`);
    const load = (id: string): ThreadRow | undefined => {
      if (parents.has(id)) return parents.get(id);
      const r = q.get(id) as Row | undefined;
      const t = r ? toRow(r) : undefined;
      if (t) parents.set(id, t);
      return t;
    };
    for (const id of parentIds) load(id);
    for (const id of extra.rootIds ?? []) load(id);
    const recent: string[] = [];
    if (extra.recentSinceMs !== undefined) {
      // 갱신 시각 인덱스로 id만 먼저 고르고 그 행만 읽어요(recentCodexRollouts와 같은 방식)
      const byMs = cols.has('updated_at_ms');
      const order = byMs ? 'updated_at_ms' : cols.has('updated_at') ? 'updated_at' : undefined;
      if (order) {
        const since = byMs ? extra.recentSinceMs : Math.floor(extra.recentSinceMs / 1000);
        const where = cols.has('archived') ? 'AND "archived" = 0' : '';
        const limit = Math.max(1, Math.floor(extra.recentLimit ?? CLI_ROOTS_MAX));
        const rows = db.prepare(`SELECT "id" FROM threads WHERE "${order}" >= ? ${where} ORDER BY "${order}" DESC LIMIT ?`).all(since, limit) as Row[];
        for (const r of rows) {
          const id = str(r.id);
          const t = id ? load(id) : undefined;
          if (t && !t.sub && !t.parentId) recent.push(t.id);
        }
      }
    }
    return { children, parents, recent };
  } finally {
    db.close();
  }
}

function applyRolloutRecord(e: RolloutEntry, r: unknown): void {
  if (!isRec(r) || !isRec(r.payload)) return;
  const p = r.payload;
  const t = str(p.type);
  if (!t) return;
  if (r.type === 'event_msg' && TASK_EVENTS.has(t)) e.last = t;
  else if (r.type === 'response_item' && TOOL_ITEMS.has(t)) {
    // 도구 이름만 — arguments(명령·패치 본문)는 보지 않아요
    e.activity = toolActivity(str(p.name) ?? t, undefined);
  }
}

export function createCodexTaskCollector(opts: CodexTaskOptions = {}): TaskCollector & { readonly cachedRollouts: number; readonly cachedRunFiles: number } {
  const home = opts.codexHome ?? codexHome();
  const dbPath = join(home, 'state_5.sqlite');
  const now = opts.now ?? Date.now;
  const rollouts = new Map<string, RolloutEntry>();
  /** 터미널 명령을 읽는 rollout(맨 위 스레드 전부, 하위 스레드는 에이전트 CLI 블록만) */
  const runFiles = new Map<string, RunsEntry>();
  /** 끝나지 않은 하위 스레드의 rollout → 맨 위 세션 id */
  const hot = new Map<string, string>();
  /** 전체(세션 필터 없는) 수집 패스 번호 */
  let pass = 0;

  async function rolloutState(path: string, t: number): Promise<RolloutEntry | undefined> {
    let s;
    try {
      s = await stat(path);
    } catch {
      rollouts.delete(path);
      return undefined;
    }
    const c = rollouts.get(path);
    if (c && c.size === s.size && c.mtimeMs === s.mtimeMs) {
      c.seen = t;
      c.pass = pass;
      return c;
    }
    const e: RolloutEntry = { size: s.size, mtimeMs: s.mtimeMs, seen: t, pass };
    try {
      const peek = await peekJsonl(path, {
        headBytes: 4 * 1024,
        maxHeadBytes: 4 * 1024,
        tailBytes: 256 * 1024,
        maxTailBytes: 2 * 1024 * 1024,
        tailUntil: (recs) => recs.some((r) => isRec(r) && r.type === 'event_msg' && isRec(r.payload) && TASK_EVENTS.has(String(r.payload.type))),
      });
      for (const r of [...peek.head, ...peek.tail]) applyRolloutRecord(e, r);
    } catch {
      // 쓰는 중·지워짐 — 다음 번에
    }
    rollouts.set(path, e);
    return e;
  }

  /** 스레드 rollout의 터미널 명령 — 처음엔 끝 RUNS_TAIL_BYTES만, 그 뒤로 덧붙은 줄만(파일이 줄면 처음부터 다시) */
  async function threadRuns(path: string, onlyCli: boolean, t: number): Promise<CodexRunsState | undefined> {
    let s;
    try {
      s = await stat(path);
    } catch {
      runFiles.delete(path);
      return undefined;
    }
    let e = runFiles.get(path);
    if (!e || s.size < e.cursor.offset || e.state.onlyCli !== onlyCli) {
      const cursor = s.size > RUNS_TAIL_BYTES ? { offset: s.size - RUNS_TAIL_BYTES, skipping: true } : newCursor();
      e = { cursor, state: newCodexRunsState(onlyCli), seen: t, pass };
      runFiles.set(path, e);
    }
    e.seen = t;
    e.pass = pass;
    if (s.size > e.cursor.offset) {
      const st = e.state;
      try {
        await readAppended(path, e.cursor, s.size, (r) => applyCodexRunRecord(st, r));
      } catch {
        // 잠김·쓰는 중 — 읽은 데까지는 반영됐어요, 나머지는 다음 번에
      }
    }
    return e.state;
  }

  /** 하위 스레드가 띄운 에이전트 CLI 블록 — 띄운 하위 스레드를 origin으로 */
  async function childCliRuns(path: string, a: BackgroundAgent, t: number, cutoff: number): Promise<BackgroundRun[]> {
    const st = await threadRuns(path, true, t);
    if (!st || (st.runs.size === 0 && st.open.size === 0)) return [];
    const agentEnded = a.status !== 'running';
    return codexRunsOf(st, t, cutoff, 'cli').map((r) => {
      r.origin = { agentId: a.id, label: a.label };
      // 띄운 하위 스레드가 끝났는데 끝 기록이 없으면 실행 중으로 두지 않아요(12시간 동안 세션을 맨 위에 붙잡지 않게)
      if (agentEnded && r.status === 'running') {
        r.status = 'stale';
        r.endedAt = a.endedAt ?? a.updatedAt;
        r.updatedAt = r.endedAt;
      }
      return r;
    });
  }

  async function collectOnce(o: CollectOptions): Promise<SessionTasks[]> {
    const t = now();
    const full = o.sessionId === undefined;
    const scoped = !full;
    const cli = o.cliRuns === true;
    if (full) pass++;
    const cutoff = t - (o.sinceMs ?? DEFAULT_SINCE_MS);
    let tree: ReturnType<typeof readCodexSpawnTree>;
    try {
      await stat(dbPath);
      tree = readCodexSpawnTree(dbPath, {
        rootIds: o.sessionId !== undefined ? [o.sessionId] : undefined,
        // 통합 창의 에이전트 CLI 블록 — 하위 스레드가 없는 맨 위 스레드도(최근 CLI_ROOTS_MAX개)
        recentSinceMs: full && cli ? cutoff : undefined,
        recentLimit: CLI_ROOTS_MAX,
      });
    } catch {
      hot.clear();
      return [];
    }
    // 손주 스레드도 맨 위 세션으로 — 부모 링크를 따라 올라가요
    const parentOf = new Map<string, string>();
    for (const c of tree.children) parentOf.set(c.id, c.parentId!);
    const bySession = new Map<string, BackgroundAgent[]>();
    const cliBySession = new Map<string, BackgroundRun[]>();
    const cwdOf = new Map<string, string>();
    const nextHot = new Map<string, string>();
    for (const c of tree.children) {
      const rootId = rootThread(c.id, parentOf);
      if (o.sessionId !== undefined && rootId !== o.sessionId) continue;
      // 창 밖이면 rollout 꼬리를 읽기 전에 걸러요(DB 시각을 모를 때만 rollout 시각으로)
      const dbMs = Math.max(c.updatedMs ?? 0, c.createdMs ?? 0);
      const knowsTime = c.updatedMs !== undefined || c.createdMs !== undefined;
      if (knowsTime && dbMs < cutoff) continue;
      const ro = c.rolloutPath ? await rolloutState(c.rolloutPath, t) : undefined;
      const updatedMs = Math.max(dbMs, ro?.mtimeMs ?? 0);
      if (updatedMs < cutoff) continue;
      let status: BackgroundTaskStatus;
      if (ro?.last === 'task_complete') status = 'done';
      else if (ro?.last === 'turn_aborted') status = 'failed';
      else status = liveness(updatedMs, t);
      if ((status === 'running' || status === 'stale') && c.rolloutPath) nextHot.set(c.rolloutPath, rootId);
      const label = c.nickname ? (c.title ? `${c.nickname} · ${c.title}` : c.nickname) : (c.title ?? c.id.slice(0, 8));
      const a: BackgroundAgent = { id: c.id, label: clipLabel(label), status, updatedAt: iso(updatedMs) };
      if (c.role) a.kind = c.role;
      if (c.createdMs !== undefined) a.startedAt = iso(c.createdMs);
      if (status === 'done' || status === 'failed') a.endedAt = a.updatedAt;
      if (c.tokensUsed !== undefined && c.tokensUsed > 0) a.tokens = { ...zeroTokens(), total: c.tokensUsed };
      if (ro?.activity) a.activity = ro.activity;
      if (c.model) a.model = c.model;
      if (c.effort) a.effort = c.effort;
      const list = bySession.get(rootId) ?? [];
      list.push(a);
      bySession.set(rootId, list);
      if (c.cwd && !cwdOf.has(rootId)) cwdOf.set(rootId, c.cwd);
      if (cli && c.rolloutPath) {
        const blocks = await childCliRuns(c.rolloutPath, a, t, cutoff);
        if (blocks.length > 0) cliBySession.set(rootId, [...(cliBySession.get(rootId) ?? []), ...blocks]);
      }
    }
    if (full) hot.clear();
    else for (const [p, root] of hot) if (root === o.sessionId) hot.delete(p);
    for (const [p, root] of nextHot) hot.set(p, root);

    // 맨 위 스레드 — 하위 스레드가 있는 것 + 세션을 지정한 요청의 스레드 + (통합 창 블록) 최근 스레드. 중간(하위) 스레드는 세션이 아니에요
    const isRoot = (id: string): boolean => {
      const row = tree.parents.get(id);
      return row !== undefined && !(row.sub && !row.parentId) && rootThread(id, parentOf) === id;
    };
    const roots = new Set(bySession.keys());
    if (o.sessionId !== undefined && isRoot(o.sessionId)) roots.add(o.sessionId);
    for (const id of tree.recent) if (isRoot(id)) roots.add(id);

    const out: SessionTasks[] = [];
    for (const rootId of roots) {
      const agents = bySession.get(rootId) ?? [];
      const parent = tree.parents.get(rootId);
      // 본 스레드 명령: 세션 하나 요청은 모두, 통합 창(include cliRuns)은 에이전트 CLI 블록만.
      // include가 없으면(옛 확장) 세션 하나 요청에 본 스레드 명령만(블록도 보통 명령으로), 하위 스레드가 띄운 블록은 싣지 않아요
      let mainRuns: BackgroundRun[] = [];
      if ((scoped || cli) && parent?.rolloutPath) {
        const st = await threadRuns(parent.rolloutPath, false, t);
        if (st) mainRuns = [...codexRunsOf(st, t, cutoff, 'plain'), ...codexRunsOf(st, t, cutoff, 'cli')];
      }
      let runs: BackgroundRun[];
      let blocks: BackgroundRun[] = [];
      if (cli) {
        const cliRuns = [...(cliBySession.get(rootId) ?? [])];
        for (const r of mainRuns) if (r.calls) cliRuns.push(r);
        blocks = sortRuns(cliRuns).slice(0, RUNS_PER_SESSION);
        runs = scoped ? [...mainRuns.filter((r) => !r.calls), ...blocks] : blocks;
      } else {
        runs = sortRuns(mainRuns).slice(0, RUNS_PER_SESSION);
      }
      if (agents.length === 0 && runs.length === 0) continue;
      const cwd = parent?.cwd ?? cwdOf.get(rootId);
      const tokens = zeroTokens();
      let running = 0;
      let updatedAt = '';
      for (const a of agents) {
        tokens.total += a.tokens?.total ?? 0;
        if (a.status === 'running') running++;
        if (a.updatedAt > updatedAt) updatedAt = a.updatedAt;
      }
      for (const r of runs) if (r.updatedAt > updatedAt) updatedAt = r.updatedAt;
      if (!updatedAt && parent?.updatedMs !== undefined) updatedAt = iso(parent.updatedMs);
      const st: SessionTasks = {
        agent: 'codex',
        sessionId: rootId,
        cwd: cwd ? normalizePath(cwd) : '',
        workflows: [],
        subagents: agents.sort(byRunningThenRecent).slice(0, SUBAGENTS_PER_SESSION),
        // agent만 세요 — 터미널 명령·에이전트 CLI 블록은 세지 않아요(→ cliRunning)
        running,
        tokens,
        updatedAt,
      };
      if (parent?.title) st.title = parent.title;
      if (runs.length > 0) st.runs = runs;
      if (cli) st.cliRunning = blocks.filter((r) => r.status === 'running').length;
      out.push(st);
    }
    sweepCache([rollouts], t, pass, full);
    // 명령 상태는 시간으로만 버려요 — 서명에 들어 있어서, 전체 패스가 에이전트 창의 것을 버리면 서명이 바뀌고 창이 다시 넣고…를 되풀이해요
    sweepCache([runFiles], t, pass, false);
    // 상한을 넘으면 가장 오래 안 쓴 것부터
    for (const m of [rollouts, runFiles] as Map<string, CacheTouch>[]) {
      if (m.size <= ROLLOUT_CACHE_MAX) continue;
      const byAge = [...m].sort((a, b) => a[1].seen - b[1].seen);
      for (const [k] of byAge.slice(0, m.size - ROLLOUT_CACHE_MAX)) m.delete(k);
    }
    return out;
  }

  return {
    // 한 번에 하나씩 — 같은 옵션으로 기다리는 차례가 있으면 같이 써요(두 패스가 같은 TailCursor를 동시에 읽지 않게)
    collect: singleFlight(collectOnce, (o) => `${o.sessionId ?? ''}|${o.sinceMs ?? ''}|${o.cliRuns === true ? 'cli' : ''}`),

    /** 테스트용: 지금 들고 있는 rollout 꼬리 캐시 수 */
    get cachedRollouts(): number {
      return rollouts.size;
    },

    /** 테스트용: 지금 들고 있는 명령 상태(rollout) 수 */
    get cachedRunFiles(): number {
      return runFiles.size;
    },

    async fingerprint() {
      const t = now();
      const h = createHash('sha1');
      for (const f of DB_FILES) {
        try {
          const s = await stat(join(home, f));
          h.update(`${f}|${s.size}|${s.mtimeMs}\n`);
        } catch {
          h.update(`${f}|none\n`);
        }
      }
      for (const p of [...hot.keys()].sort()) {
        try {
          const s = await stat(p);
          h.update(`${p}|${s.size}|${s.mtimeMs}|${liveness(s.mtimeMs, t)}\n`);
        } catch {
          h.update(`${p}|gone\n`);
        }
      }
      // 명령을 읽는 rollout — 새 명령·끝(덧붙음)과 시간이 지나 stale로 넘어가는 순간(파일은 그대로여도)
      for (const [p, e] of [...runFiles].sort(([a], [b]) => (a < b ? -1 : 1))) {
        try {
          const s = await stat(p);
          h.update(`${p}|runs|${s.size}|${s.mtimeMs}|${codexRunningCount(e.state, t)}\n`);
        } catch {
          h.update(`${p}|runs|gone\n`);
        }
      }
      return h.digest('hex');
    },
  };
}

// Antigravity 백그라운드 작업 수집 — 서브에이전트 대화(parent_conversation_id가 있는 행)를 맨 위 대화 아래로 묶어요.
// conversation_summaries.db는 읽기 전용(indexers/antigravity.ts와 같은 읽기). 워크플로우는 없어요.
// 손주(깊이 2·3) 대화도 부모 링크를 따라 맨 위로 — 3단계를 넘거나 고리가 있으면 빼요.
// 터미널 명령(«실행», 2026-12-06): conversations/<id>.db의 run_command step(antigravityRuns.ts). Claude(claudeTasks.ts)와 같은 규칙 —
//   세션을 지정한 요청(에이전트 창)에만 맨 위 대화의 명령을 모두 싣고, 통합 창(include cliRuns)에는 에이전트 CLI 블록만 실어요.
//   서브에이전트 대화의 명령은 에이전트 CLI 블록(origin = 그 서브에이전트)일 때만, include cliRuns일 때만. 명령만 있는 대화도 세션이 돼요.
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { BackgroundAgent, BackgroundRun, BackgroundTaskStatus, SessionTasks } from '@mark42/protocol';
import { antigravityDataDir } from '@mark42/protocol/paths';
import {
  ANTIGRAVITY_DB,
  antigravityDbSignature,
  antigravityTitle,
  conversationActivity,
  readAntigravityConversations,
  type AntigravityConversation,
  type ConversationActivity,
} from '../indexers/antigravity.ts';
import { agyRunningCount, conversationDbSignature, createAntigravityRunReader } from './antigravityRuns.ts';
import type { CollectOptions, TaskCollector } from './claudeTasks.ts';
import { RUNS_PER_SESSION, sortRuns } from './claudeRuns.ts';
import { byRunningThenRecent, clipLabel, DEFAULT_SINCE_MS, iso, laterIso, singleFlight, SUBAGENTS_PER_SESSION, zeroTokens } from './common.ts';

export interface AntigravityTaskOptions {
  /** 기본 antigravityDataDir() */
  dataDir?: string;
  now?: () => number;
}

/** 부모 링크를 따라 올라가는 최대 단계 */
export const ANTIGRAVITY_MAX_DEPTH = 3;

/**
 * 맨 위 대화 id. 부모가 없는 대화까지 ANTIGRAVITY_MAX_DEPTH 단계 안에 닿지 못하거나 고리면 undefined(빼요).
 * 부모 행이 DB에 없으면(지워짐) 마지막으로 아는 부모 id를 맨 위로 봐요.
 */
export function antigravityRoot(id: string, parentOf: ReadonlyMap<string, string>): string | undefined {
  let cur = id;
  const seen = new Set<string>([cur]);
  for (let depth = 0; depth < ANTIGRAVITY_MAX_DEPTH; depth++) {
    const p = parentOf.get(cur);
    if (p === undefined) return depth === 0 ? undefined : cur;
    if (seen.has(p)) return undefined;
    seen.add(p);
    cur = p;
  }
  return parentOf.has(cur) ? undefined : cur;
}

/** 인덱서와 같은 규칙(indexers/antigravity.ts conversationActivity): 실행 중 표시 + 최근 활동이면 running */
function statusOf(c: AntigravityConversation, a: ConversationActivity): BackgroundTaskStatus {
  if (c.killed) return 'failed';
  // 끝났다는 기록(IDLE) 없이 마지막 활동이 activeWindowMs보다 오래되면 stale — hub가 죽으며 남긴 RUNNING
  if (c.running) return a.active ? 'running' : 'stale';
  return 'done';
}

/** 서브에이전트 하나(에이전트 CLI 블록의 origin) */
interface SubEntry {
  conv: AntigravityConversation;
  agent: BackgroundAgent;
}

export function createAntigravityTaskCollector(opts: AntigravityTaskOptions = {}): TaskCollector {
  const dataDir = opts.dataDir ?? antigravityDataDir();
  const dbPath = join(dataDir, ANTIGRAVITY_DB);
  const convDir = join(dataDir, 'conversations');
  const convPath = (id: string) => join(convDir, `${id}.db`);
  const now = opts.now ?? Date.now;
  /** DB가 바뀔 때만 다시 읽어요 */
  let cache: { sig: string; all: AntigravityConversation[]; byId: Map<string, AntigravityConversation> } | undefined;
  /** 실행 중 표시가 있는 서브에이전트 — fingerprint가 마지막 활동(conversations/<id>.db 시각 포함)을 새로 재서 running↔stale 바뀜을 잡아요 */
  let hot = new Map<string, AntigravityConversation>();
  /** 대화별 터미널 명령 캐시 */
  const runReader = createAntigravityRunReader();

  async function conversations(): Promise<AntigravityConversation[]> {
    const sg = await antigravityDbSignature(dataDir);
    if (!cache || cache.sig !== sg) {
      const all = readAntigravityConversations(dbPath);
      cache = { sig: sg, all, byId: new Map(all.map((c) => [c.id, c] as const)) };
    }
    return cache.all;
  }

  /** 대화가 실행 중인지(포그라운드 명령 판정) — 색인 행이 없으면(아직 안 쓰임) 실행 중으로 보지 않아요 */
  async function activeOf(c: AntigravityConversation | undefined, t: number): Promise<boolean> {
    return c ? (await conversationActivity(dataDir, c, t)).active : false;
  }

  async function collectOnce(o: CollectOptions): Promise<SessionTasks[]> {
    const t = now();
    const cutoff = t - (o.sinceMs ?? DEFAULT_SINCE_MS);
    const scoped = o.sessionId !== undefined;
    const cli = o.cliRuns === true;
    let all: AntigravityConversation[];
    try {
      all = await conversations();
    } catch {
      // 잠김·깨짐 — 다음 번에(서명이 그대로 다르니 다시 읽어요)
      cache = undefined;
      return [];
    }
    // 확장 hub가 쓴 대화(conversations/<id>.db)만 — 옛 Antigravity IDE 대화(<id>.pb)는 인덱서처럼 빼요
    const hubIds = await readdir(convDir).then(
      (names) => new Set(names.filter((x) => x.endsWith('.db')).map((x) => x.slice(0, -3))),
      () => new Set<string>(),
    );
    const byId = new Map(all.map((c) => [c.id, c] as const));
    const parentOf = new Map<string, string>();
    for (const c of all) if (c.parentId && c.parentId !== c.id) parentOf.set(c.id, c.parentId);
    const bySession = new Map<string, SubEntry[]>();
    const cwdOf = new Map<string, string>();
    const nextHot = new Map<string, AntigravityConversation>();
    for (const c of all) {
      if (!c.parentId) continue;
      const rootId = antigravityRoot(c.id, parentOf);
      if (rootId === undefined) continue;
      if (o.sessionId !== undefined && rootId !== o.sessionId) continue;
      if (!hubIds.has(rootId)) continue;
      // 실행 중 표시가 없고 기록 시각이 이미 기간 밖이면 파일 시각을 재지 않고 건너뛰어요(오래된 행이 많아도 싸게)
      const stamp = Math.max(c.modifiedMs ?? 0, c.userInputMs ?? 0);
      if (!c.running && stamp > 0 && stamp < cutoff) continue;
      const act = await conversationActivity(dataDir, c, t);
      const updatedMs = act.updatedMs ?? 0;
      if (updatedMs < cutoff) continue;
      const status = statusOf(c, act);
      if (status === 'running' || status === 'stale') nextHot.set(c.id, c);
      const desc = antigravityTitle(c);
      const label = c.agentName ? (desc ? `${c.agentName} · ${desc}` : c.agentName) : (desc ?? c.id.slice(0, 8));
      const a: BackgroundAgent = { id: c.id, label: clipLabel(label), status, updatedAt: iso(updatedMs) };
      if (c.agentName) a.kind = clipLabel(c.agentName);
      if (status === 'done' || status === 'failed') a.endedAt = a.updatedAt;
      const list = bySession.get(rootId) ?? [];
      list.push({ conv: c, agent: a });
      bySession.set(rootId, list);
      const cwd = c.workspaces[0];
      if (cwd && !cwdOf.has(rootId)) cwdOf.set(rootId, cwd);
    }
    if (o.sessionId === undefined) hot = nextHot;
    else {
      for (const id of [...hot.keys()]) {
        const c = byId.get(id);
        if (c?.parentId && antigravityRoot(id, parentOf) === o.sessionId) hot.delete(id);
      }
      for (const [id, c] of nextHot) hot.set(id, c);
    }

    // 명령을 볼 맨 위 대화: 세션 하나 요청은 그 대화, 통합 창(include cliRuns)은 기간 안의 맨 위 대화 모두.
    // include가 없는 전체 목록(옛 통합 창)은 명령을 싣지 않아요 — 대화 DB도 열지 않아요
    const runRoots = new Set<string>();
    if (scoped) {
      // 맨 위 대화만(Codex isRoot와 같은 규칙) — 서브에이전트 대화를 에이전트 창에서 열어도 그 명령은 통합 창처럼 블록으로만 다뤄요.
      // 같은 대화를 «맨 위(모든 명령)»·«서브에이전트(블록만)» 두 모양으로 번갈아 읽으면 캐시가 매번 새로 읽혀요
      if (hubIds.has(o.sessionId!) && !parentOf.has(o.sessionId!)) runRoots.add(o.sessionId!);
    } else if (cli) {
      for (const id of bySession.keys()) runRoots.add(id);
      for (const c of all) {
        if (c.parentId || !hubIds.has(c.id) || runRoots.has(c.id)) continue;
        const stamp = Math.max(c.modifiedMs ?? 0, c.userInputMs ?? 0);
        if (!c.running && stamp > 0 && stamp < cutoff) continue;
        const act = await conversationActivity(dataDir, c, t);
        if ((act.updatedMs ?? 0) >= cutoff) runRoots.add(c.id);
      }
    }
    const runsBySession = new Map<string, { runs: BackgroundRun[]; blocks: BackgroundRun[] }>();
    for (const rootId of runRoots) {
      try {
        const root = byId.get(rootId);
        const active = await activeOf(root, t);
        const req = { id: rootId, path: convPath(rootId), t, cutoffMs: cutoff, active, scoped };
        // 세션 하나 요청은 보통 명령 + 블록(각각 RUNS_PER_SESSION개까지), 통합 창은 블록만(보통 명령의 종료 코드도 읽지 않아요)
        const mainRuns = scoped ? await runReader.runs({ ...req, kind: 'plain' }) : [];
        mainRuns.push(...(await runReader.runs({ ...req, kind: 'cli' })));
        let runs: BackgroundRun[];
        let blocks: BackgroundRun[] = [];
        if (cli) {
          const cliRuns: BackgroundRun[] = [];
          for (const { conv, agent } of bySession.get(rootId) ?? []) {
            if (!hubIds.has(conv.id)) continue;
            const subActive = agent.status === 'running';
            const subRuns = await runReader.runs({ id: conv.id, path: convPath(conv.id), t, cutoffMs: cutoff, active: subActive, kind: 'cli', onlyCli: true });
            for (const r of subRuns) {
              r.origin = { agentId: agent.id, label: agent.label };
              // 띄운 서브에이전트가 끝났는데 끝 기록이 없으면 실행 중으로 두지 않아요(claudeTasks.ts agentCliRuns와 같은 규칙)
              if (agent.status !== 'running' && r.status === 'running') {
                r.status = 'stale';
                r.endedAt = agent.endedAt ?? agent.updatedAt;
                r.updatedAt = r.endedAt;
              }
              cliRuns.push(r);
            }
          }
          for (const r of mainRuns) if (r.calls) cliRuns.push(r);
          blocks = sortRuns(cliRuns).slice(0, RUNS_PER_SESSION);
          runs = scoped ? [...mainRuns.filter((r) => !r.calls), ...blocks] : blocks;
        } else {
          runs = sortRuns(mainRuns).slice(0, RUNS_PER_SESSION);
        }
        runsBySession.set(rootId, { runs, blocks });
      } catch {
        // 대화 하나가 깨져도 나머지는 보여줘요
      }
    }
    runReader.sweep(t);

    const out: SessionTasks[] = [];
    for (const rootId of new Set([...bySession.keys(), ...runsBySession.keys()])) {
      const subs = bySession.get(rootId) ?? [];
      const agents = subs.map((s) => s.agent);
      const r = runsBySession.get(rootId);
      const runs = r?.runs ?? [];
      if (agents.length === 0 && runs.length === 0) continue;
      const root = byId.get(rootId);
      let running = 0;
      let updatedAt: string | undefined;
      for (const a of agents) {
        if (a.status === 'running') running++;
        updatedAt = laterIso(updatedAt, a.updatedAt);
      }
      for (const x of runs) updatedAt = laterIso(updatedAt, x.updatedAt);
      const st: SessionTasks = {
        agent: 'antigravity',
        sessionId: rootId,
        cwd: root?.workspaces[0] ?? cwdOf.get(rootId) ?? '',
        workflows: [],
        subagents: agents.sort(byRunningThenRecent).slice(0, SUBAGENTS_PER_SESSION),
        running,
        tokens: zeroTokens(),
        updatedAt: updatedAt ?? '',
      };
      const title = root ? antigravityTitle(root) : undefined;
      if (title) st.title = clipLabel(title);
      if (runs.length > 0) st.runs = runs;
      if (cli) st.cliRunning = (r?.blocks ?? []).filter((x) => x.status === 'running').length;
      out.push(st);
    }
    return out;
  }

  return {
    // 한 번에 하나씩 — 같은 옵션으로 기다리는 차례가 있으면 같이 써요
    collect: singleFlight(collectOnce, (o) => `${o.sessionId ?? ''}|${o.sinceMs ?? ''}|${o.cliRuns === true ? 'cli' : ''}`),

    async fingerprint() {
      const t = now();
      const h = createHash('sha1');
      h.update(`${await antigravityDbSignature(dataDir)}\n`);
      for (const id of [...hot.keys()].sort()) {
        const a = await conversationActivity(dataDir, hot.get(id)!, t);
        h.update(`${id}|${a.updatedMs ?? 'none'}|${a.active}\n`);
      }
      // 터미널 명령: 안 끝난 명령이 있는 대화와 에이전트 창이 보는 대화만 — 대화 DB 서명(새 명령·끝남)과 실행 중 수(시간이 지나
      // stale로 넘어가는 순간). DB는 열지 않아요(stat 두 번)
      for (const e of runReader.watched()) {
        const sig = await conversationDbSignature(e.path);
        const active = await activeOf(cache?.byId.get(e.id), t);
        h.update(`${e.id}|runs|${sig ?? 'gone'}|${agyRunningCount(e.state, t, active)}\n`);
      }
      return h.digest('hex');
    },
  };
}

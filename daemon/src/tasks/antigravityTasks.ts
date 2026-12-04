// Antigravity 백그라운드 작업 수집 — 서브에이전트 대화(parent_conversation_id가 있는 행)를 맨 위 대화 아래로 묶어요.
// conversation_summaries.db는 읽기 전용(indexers/antigravity.ts와 같은 읽기). 워크플로우·터미널 실행은 없어요.
// 손주(깊이 2·3) 대화도 부모 링크를 따라 맨 위로 — 3단계를 넘거나 고리가 있으면 빼요.
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { BackgroundAgent, BackgroundTaskStatus, SessionTasks } from '@mark42/protocol';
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
import type { CollectOptions, TaskCollector } from './claudeTasks.ts';
import { byRunningThenRecent, clipLabel, DEFAULT_SINCE_MS, iso, singleFlight, SUBAGENTS_PER_SESSION, zeroTokens } from './common.ts';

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

export function createAntigravityTaskCollector(opts: AntigravityTaskOptions = {}): TaskCollector {
  const dataDir = opts.dataDir ?? antigravityDataDir();
  const dbPath = join(dataDir, ANTIGRAVITY_DB);
  const now = opts.now ?? Date.now;
  /** DB가 바뀔 때만 다시 읽어요 */
  let cache: { sig: string; all: AntigravityConversation[] } | undefined;
  /** 실행 중 표시가 있는 서브에이전트 — fingerprint가 마지막 활동(conversations/<id>.db 시각 포함)을 새로 재서 running↔stale 바뀜을 잡아요 */
  let hot = new Map<string, AntigravityConversation>();

  async function conversations(): Promise<AntigravityConversation[]> {
    const sg = await antigravityDbSignature(dataDir);
    if (!cache || cache.sig !== sg) cache = { sig: sg, all: readAntigravityConversations(dbPath) };
    return cache.all;
  }

  async function collectOnce(o: CollectOptions): Promise<SessionTasks[]> {
    const t = now();
    const cutoff = t - (o.sinceMs ?? DEFAULT_SINCE_MS);
    let all: AntigravityConversation[];
    try {
      all = await conversations();
    } catch {
      // 잠김·깨짐 — 다음 번에(서명이 그대로 다르니 다시 읽어요)
      cache = undefined;
      return [];
    }
    // 확장 hub가 쓴 대화(conversations/<id>.db)만 — 옛 Antigravity IDE 대화(<id>.pb)는 인덱서처럼 빼요
    const hubIds = await readdir(join(dataDir, 'conversations')).then(
      (names) => new Set(names.filter((x) => x.endsWith('.db')).map((x) => x.slice(0, -3))),
      () => new Set<string>(),
    );
    const byId = new Map(all.map((c) => [c.id, c] as const));
    const parentOf = new Map<string, string>();
    for (const c of all) if (c.parentId && c.parentId !== c.id) parentOf.set(c.id, c.parentId);
    const bySession = new Map<string, BackgroundAgent[]>();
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
      list.push(a);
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

    const out: SessionTasks[] = [];
    for (const [rootId, agents] of bySession) {
      const root = byId.get(rootId);
      let running = 0;
      let updatedAt = '';
      for (const a of agents) {
        if (a.status === 'running') running++;
        if (a.updatedAt > updatedAt) updatedAt = a.updatedAt;
      }
      const st: SessionTasks = {
        agent: 'antigravity',
        sessionId: rootId,
        cwd: root?.workspaces[0] ?? cwdOf.get(rootId) ?? '',
        workflows: [],
        subagents: agents.sort(byRunningThenRecent).slice(0, SUBAGENTS_PER_SESSION),
        running,
        tokens: zeroTokens(),
        updatedAt,
      };
      const title = root ? antigravityTitle(root) : undefined;
      if (title) st.title = clipLabel(title);
      out.push(st);
    }
    return out;
  }

  return {
    // 한 번에 하나씩 — 같은 옵션으로 기다리는 차례가 있으면 같이 써요
    collect: singleFlight(collectOnce, (o) => `${o.sessionId ?? ''}|${o.sinceMs ?? ''}`),

    async fingerprint() {
      const t = now();
      const h = createHash('sha1');
      h.update(`${await antigravityDbSignature(dataDir)}\n`);
      for (const id of [...hot.keys()].sort()) {
        const a = await conversationActivity(dataDir, hot.get(id)!, t);
        h.update(`${id}|${a.updatedMs ?? 'none'}|${a.active}\n`);
      }
      return h.digest('hex');
    },
  };
}

// 자기 보드 state.json 요약(사용자 결정 5) — 자기 보드만, 요청 때만(eg.status {probe:true}). 2 MiB 상한.
// LLM이 직접 쓰는 파일이라 파싱이 실패하면 직전 정상본을 유지해요(보드 서버도 그렇게 해요). 제목만 가림·120자, 그 밖의 칸은 꺼내지 않아요.
import type { EgBoardDigest } from '@mark42/protocol';
import { readGuarded } from './fsGuard.ts';
import { isoOf, safeText } from './redact.ts';

const STATE_MAX = 2 * 1024 * 1024;
const CLOSED_DECISION = new Set(['resolved', 'closed', 'decided', 'done', 'rejected', 'withdrawn', 'superseded', 'answered', 'cancelled', 'canceled']);

/** 파싱된 state.json → 요약. 모양이 아니면 undefined */
export function digestOf(j: unknown): EgBoardDigest | undefined {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return undefined;
  const o = j as Record<string, unknown>;
  const count = (k: string) => (Array.isArray(o[k]) ? (o[k] as unknown[]).length : null);
  let decisionsOpen: number | null = null;
  if (Array.isArray(o.decisions)) {
    const withStatus = (o.decisions as unknown[]).filter((d) => d && typeof d === 'object' && typeof (d as Record<string, unknown>).status === 'string');
    // 상태 어휘가 아직 문서화되지 않았어요 — 상태 칸이 하나도 없으면 «모름»
    if (withStatus.length > 0)
      decisionsOpen = withStatus.filter((d) => !CLOSED_DECISION.has(String((d as Record<string, unknown>).status).toLowerCase())).length;
  }
  const current: { title: string }[] = [];
  if (Array.isArray(o.current)) {
    for (const c of o.current as unknown[]) {
      if (current.length >= 10) break;
      const r = c && typeof c === 'object' ? (c as Record<string, unknown>) : undefined;
      const t = safeText(r?.title ?? r?.name ?? r?.text ?? (typeof c === 'string' ? c : undefined), 120);
      if (t) current.push({ title: t });
    }
  }
  return {
    updatedAt: isoOf(o.updatedAt),
    counts: { current: count('current'), planned: count('planned'), done: count('done'), decisionsOpen },
    current,
  };
}

const lastGood = new Map<string, { sig: string; digest: EgBoardDigest }>();

/** state.json 하나 — 실패하면 직전 정상본(없으면 undefined) */
export async function readDigest(statePath: string): Promise<EgBoardDigest | undefined> {
  const prev = lastGood.get(statePath);
  const r = await readGuarded(statePath, 'board', { maxBytes: STATE_MAX });
  if (!r.ok) return prev?.digest;
  const sig = `${r.size}:${r.mtimeMs}`;
  if (prev && prev.sig === sig) return prev.digest;
  let d: EgBoardDigest | undefined;
  try {
    d = digestOf(JSON.parse(r.text));
  } catch {
    d = undefined;
  }
  if (!d) return prev?.digest;
  lastGood.set(statePath, { sig, digest: d });
  if (lastGood.size > 64) lastGood.delete(lastGood.keys().next().value!);
  return d;
}

/**
 * 창 ↔ 세션 묶음의 출처와 우선순위(2026-12-02).
 *
 * - explicit: 데몬이 연 세션(agent.openSession의 세션, 새 세션이면 그 뒤 확인된 것) — 항상 받아요.
 * - remembered: 데몬 슬롯에 기록된 세션(hello 응답) — 확장 호스트만 다시 시작한 창이 자기 세션을 되찾는 길.
 *   아무것도 안 묶였을 때만 받아요.
 *
 * «이 확장 호스트의 자식 CLI»로 찾는 길은 쓰지 않아요: Claude 확장은 새 대화용 CLI를 미리 띄워 두기도 해서(빈 세션)
 * 자식이 여럿이고, 먼저 뜬 쪽이 빈 것일 수 있어요(검토 wf_35f0f8df-85b, 실측). 탭 여러 개·스모크 세션도 섞여요.
 */
export type BindSource = 'explicit' | 'remembered';

export interface BindState {
  sessionId?: string;
  source?: BindSource;
}

/** 새로 알게 된 세션(next)으로 지금 묶음(current)을 바꿀지. 같은 세션이면 출처만 낮아지지 않게 false. */
export function acceptBinding(current: BindState, next: { sessionId: string; source: BindSource }): boolean {
  if (next.source === 'explicit') return true;
  return current.sessionId === undefined;
}

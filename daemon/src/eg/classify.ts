// pre-send-probe.cjs의 «의미 있는 인바운드» 판정(§13.16.9 CLASSIFY)을 TS로 옮긴 것 — probe를 띄우지 않고 같은 규칙으로 세요.
// 원본: EstreGenesis constellation/reference/runtime/stop-hook/pre-send-probe.cjs(ALLOWLIST + `CLASSIFY BEGIN`~`CLASSIFY END`).
// 플러그인 사본(plugins/constellation/hooks/pre-send-probe.cjs)과 CLASSIFY 블록이 바이트 동일해요(2026-12-11 확인).
// 상류 원본은 «사본 간 바이트 동일»을 요구하는데 TS 이식은 그럴 수 없어서, 아래 sha256을 고정하고 시험이 원본 블록과 같은 답을 내는지 대조해요
// (daemon/test/eg/fixtures/classify-block.cjs.txt, classify.test.ts). 원본이 바뀌면 시험이 알려요 — 이 파일과 고정 값을 함께 갱신해요.
// SELF_AGENT_ID는 env 대신 인자로 받아요(창·바인딩마다 달라요).

/** 대조 기준 — constellation@estregenesis-plugins 0.3.47, CLASSIFY 블록(BEGIN~END 줄, LF, 끝 개행 포함) sha256 */
export const CLASSIFY_UPSTREAM = {
  plugin: 'constellation@estregenesis-plugins',
  version: '0.3.47',
  blockSha256: 'd34535b163288a3b8739d1ddc1b30658f257c9e1612500d97ddae047c89ef73c',
} as const;

export const ALLOWLIST: ReadonlySet<string> = new Set([
  'Delegate', 'UserPrompt', 'WorkerReport', 'WorkerAck',
  'Report', 'BlockerManifest', 'BlockerNudge',
  'PRRequest', 'PRDraftReady', 'PRReviewAck',
  'PRMergeRequest', 'PRMergeAck', 'PRStatusUpdate',
  'PRRequestRejected',
  'Handoff', 'HandoffRequested', 'HandoffReady',
  'Command', 'Priority', 'Cancel',
  'DeadlockProbe', 'ReviewSLAAck', 'PreemptRequest',
  'PreemptForce', 'MediationProposal', 'MediationAck',
  'EscalationRequest',
  'RelayUnreachable',
  'Response',
  'SelectionPrompt', 'SelectionExpired',
  'SpecGapReport', 'SpecGapCode',
  'Proposal',
  'ReturnPackage',
  'PhaseBScopeShare',
  'TaskEnvelope',
  'Request', 'Reply',
  'Attachment',
  'AgentText',
  'ArtifactManifest', 'ArtifactComplete',
]);

export const EXCLUDE_NAMES: ReadonlySet<string> = new Set([
  'Ack', 'AckProcessed', 'AgentHello', 'AgentList', 'History', 'ConnectionInfo',
  'SERVER_HELLO', 'HELLO', 'Heartbeat', 'ArtifactChunk',
  'EchoModeState', 'CommandManifest', 'OpsState', 'CapabilityManifest', 'CorporateChart', 'RoleState', 'SeatTelemetry',
  'KeyIssued', 'KeyList', 'KeyRevoked', 'KeyRevokePending', 'CollabKeyIssued',
  'StateSync', 'StateUpdate', 'BoardState', 'CursorAdvance', 'Presence',
  'OnboardAck',
  'UserPromptAccepted',
]);
export const EXCLUDE_TYPE_PREFIX: readonly string[] = ['TEXT_MESSAGE_', 'RUN_', 'STEP_', 'TOOL_CALL_'];
export const ACK_TIER_NAMES: ReadonlySet<string> = new Set(['Ack', 'AckProcessed', 'AckCumulative']);
const TRANSPORT_ACK_KEYS: ReadonlySet<string> = new Set([
  'ackFor', 'kind', 'tier', 'nonce', 'from', 'recipients', 'offline', 'dedupHit', 'msgId', 'targetAgentId', 'attemptCount', 'lastError',
]);

export interface ClassifyHit {
  /** 원본과 같은 값(문자열이 아닐 수도 있어요 — 내보내기 전에 safeText) */
  name: unknown;
  why: 'listed' | 'addressed' | 'ack-with-body';
}

/* eslint-disable @typescript-eslint/no-explicit-any -- 원본의 JS 참/거짓 의미를 그대로 옮기려고 느슨한 타입을 써요 */
/** classifyMeaningful(o) — self = SELF_AGENT_ID ?? CONSTELLATION_AGENT_ID(없으면 null: 지목 가지가 꺼져요) */
export function classify(o: any, self: string | null): ClassifyHit | null {
  if (o && o.ev === 'sent') return null;
  const msg: any = (o && o.msg) || o || {};
  const outerName: any = msg.name || null;
  const innerName: any = (msg.value && msg.value.name) || null;
  const listed =
    outerName && ALLOWLIST.has(outerName)
      ? outerName
      : innerName && ALLOWLIST.has(innerName) && (outerName === 'CUSTOM' || !outerName)
        ? innerName
        : null;
  if (listed) return { name: listed, why: 'listed' };
  if (!self) return null;
  const addressed =
    msg.targetAgentId === self || (msg.value && Array.isArray(msg.value.addressee) && msg.value.addressee.includes(self));
  if (!addressed) return null;
  const eff: any = outerName && outerName !== 'CUSTOM' ? outerName : innerName || outerName;
  if (eff && EXCLUDE_NAMES.has(eff) && !ACK_TIER_NAMES.has(eff)) return null;
  if (eff && EXCLUDE_NAMES.has(eff)) {
    const v = msg.value;
    const bodyKeys = v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v) : [];
    const carriesBody = bodyKeys.some((k) => !TRANSPORT_ACK_KEYS.has(k));
    if (!carriesBody) return null;
    return { name: eff, why: 'ack-with-body' };
  }
  if (msg.type && EXCLUDE_TYPE_PREFIX.some((p) => String(msg.type).startsWith(p))) return null;
  return { name: eff || '(unnamed type=' + (msg.type || '?') + ')', why: 'addressed' };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

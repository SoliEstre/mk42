// D11 스모크 상태 — 확장 버전별로 «Enter 자동 전송이 통하는지» 기록하고, 실패한 버전에서는 채우기만 해요.
import { sourceText, type Translate } from './l10n.ts';

export type SenderKind = 'osKeys' | 'none';
/** 어댑터가 보내는 길(agents.ts SendVia와 같아요) — command는 확장 명령으로 보내서 OS 키·포커스가 필요 없어요 */
export type SendVia = 'osKeys' | 'command';
/** 스모크 기록의 보낸 길 — OS 키 sender 설정값 또는 명령(Antigravity) */
export type SmokeSender = SenderKind | 'command';

export interface SmokeRecord {
  ok: boolean;
  /** ISO-8601 */
  at: string;
  sender: SmokeSender;
  detail?: string;
}

export const SMOKE_KEY_PREFIX = 'mark42.smoke:';

/** globalState 키 — 확장 ID + 버전 (`mark42.smoke:anthropic.claude-code@2.1.301`) */
export function smokeKey(extensionId: string, version: string): string {
  return `${SMOKE_KEY_PREFIX}${extensionId.toLowerCase()}@${version}`;
}

export function smokeRequestId(extensionId: string, version: string): string {
  return `smoke:${extensionId.toLowerCase()}@${version}`;
}

export function isSmokeRecord(v: unknown): v is SmokeRecord {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Partial<SmokeRecord>;
  return typeof r.ok === 'boolean' && typeof r.at === 'string' && (r.sender === 'osKeys' || r.sender === 'none' || r.sender === 'command');
}

export interface SendGateInput {
  /** 요청(고정 세션·설정)의 autoSend */
  requested: boolean;
  /** mark42.autoSend 설정 */
  settingEnabled: boolean;
  /** mark42.sender 설정 */
  sender: SenderKind;
  /** 이 확장 버전의 마지막 스모크 결과 */
  smoke: SmokeRecord | undefined;
  /** 창이 포커스돼 있는지 — OS 키 입력은 전경 창으로 가요 */
  windowFocused: boolean;
  /** 어댑터가 보내는 길(없으면 osKeys — Claude·Codex) */
  sendVia?: SendVia;
}

export type SendGate =
  | { send: true; sender: SendVia }
  | { send: false; reason: 'not-requested' | 'disabled' | 'sender-none' | 'smoke-failed' | 'not-focused' };

/**
 * 전송 여부. 스모크를 아직 안 돌린 버전은 보내 봐요(D11: «실패하면 채우기만»).
 * 창이 포커스가 아니면 다른 앱에 Enter가 갈 수 있어서 보내지 않아요.
 * mark42.sender 'none'은 «자동 전송 끄기»라서 보내는 길과 상관없이 지켜요. 명령으로 보내는 어댑터(sendVia 'command',
 * Antigravity)는 OS 키를 치지 않아서 창 포커스만 보지 않아요(요청·mark42.autoSend·sender·스모크 실패는 똑같이 봐요).
 */
export function gateSend(i: SendGateInput): SendGate {
  if (!i.requested) return { send: false, reason: 'not-requested' };
  if (!i.settingEnabled) return { send: false, reason: 'disabled' };
  if (i.sender === 'none') return { send: false, reason: 'sender-none' };
  if (i.smoke && !i.smoke.ok) return { send: false, reason: 'smoke-failed' };
  if (i.sendVia === 'command') return { send: true, sender: 'command' };
  if (!i.windowFocused) return { send: false, reason: 'not-focused' };
  return { send: true, sender: 'osKeys' };
}

/**
 * 프롬프트 전송과 설정 명령(applySettings, 2026-12-07)을 따로 판단해요. 둘 다 같은 키 전송 조건(mark42.autoSend·sender·스모크·포커스)을
 * 지키고, 요청만 달라요: 프롬프트 = autoSend, 설정 = applySettings(없으면 옛 데몬 — 옛 규칙대로 autoSend를 따라요).
 */
export function gateSendAndSettings(
  i: Omit<SendGateInput, 'requested'> & { autoSend: boolean; applySettings?: boolean | undefined },
): { prompt: SendGate; settings: SendGate } {
  const { autoSend, applySettings, ...rest } = i;
  const prompt = gateSend({ ...rest, requested: autoSend });
  const settings = applySettings === undefined ? prompt : gateSend({ ...rest, requested: applySettings });
  return { prompt, settings };
}

export const SMOKE_MARKER_PREFIX = 'm42-smoke-';

export function smokePrompt(nonce: string, tr: Translate = sourceText): string {
  return `${tr('This is a Mark42 smoke test. Do not use any tools; just reply OK.')} [${SMOKE_MARKER_PREFIX}${nonce}]`;
}

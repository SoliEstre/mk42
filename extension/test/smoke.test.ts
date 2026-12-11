import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gateSend, gateSendAndSettings, isSmokeRecord, smokeKey, smokePrompt, smokeRequestId, type SendGateInput } from '../src/lib/smoke.ts';
import { koT } from './helpers/l10n.ts';

const base: SendGateInput = { requested: true, settingEnabled: true, sender: 'osKeys', smoke: undefined, windowFocused: true };

test('smoke key is per extension id + version', () => {
  assert.equal(smokeKey('Anthropic.claude-code', '2.1.301'), 'mark42.smoke:anthropic.claude-code@2.1.301');
  assert.equal(smokeRequestId('openai.chatgpt', '26.1007.21434'), 'smoke:openai.chatgpt@26.1007.21434');
});

test('untested version sends; failed smoke falls back to fill-only', () => {
  assert.deepEqual(gateSend(base), { send: true, sender: 'osKeys' });
  assert.deepEqual(gateSend({ ...base, smoke: { ok: true, at: 'x', sender: 'osKeys' } }), { send: true, sender: 'osKeys' });
  assert.deepEqual(gateSend({ ...base, smoke: { ok: false, at: 'x', sender: 'osKeys' } }), { send: false, reason: 'smoke-failed' });
});

test('gate order: request, setting, sender, smoke, focus', () => {
  assert.deepEqual(gateSend({ ...base, requested: false }), { send: false, reason: 'not-requested' });
  assert.deepEqual(gateSend({ ...base, settingEnabled: false }), { send: false, reason: 'disabled' });
  assert.deepEqual(gateSend({ ...base, sender: 'none' }), { send: false, reason: 'sender-none' });
  assert.deepEqual(gateSend({ ...base, windowFocused: false }), { send: false, reason: 'not-focused' });
});

test('isSmokeRecord validates shape', () => {
  assert.equal(isSmokeRecord({ ok: true, at: '2026', sender: 'osKeys' }), true);
  assert.equal(isSmokeRecord({ ok: 'yes', at: '2026', sender: 'osKeys' }), false);
  assert.equal(isSmokeRecord(undefined), false);
  assert.match(smokePrompt('abc'), /\[m42-smoke-abc\]$/);
  assert.match(smokePrompt('abc', koT), /^Mark42 스모크 테스트예요\..* \[m42-smoke-abc\]$/);
});

test('command send (Antigravity): needs request, setting, sender not none and no failed smoke — not window focus', () => {
  const cmd: SendGateInput = { ...base, sendVia: 'command' };
  assert.deepEqual(gateSend(cmd), { send: true, sender: 'command' });
  // mark42.sender 'none' = 자동 전송 끄기 — 명령으로 보내는 어댑터도 지켜요
  assert.deepEqual(gateSend({ ...cmd, sender: 'none' }), { send: false, reason: 'sender-none' });
  assert.deepEqual(gateSend({ ...cmd, sender: 'none', windowFocused: false }), { send: false, reason: 'sender-none' });
  assert.deepEqual(gateSend({ ...cmd, windowFocused: false }), { send: true, sender: 'command' });
  assert.deepEqual(gateSend({ ...cmd, requested: false }), { send: false, reason: 'not-requested' });
  assert.deepEqual(gateSend({ ...cmd, settingEnabled: false }), { send: false, reason: 'disabled' });
  assert.deepEqual(gateSend({ ...cmd, smoke: { ok: false, at: 'x', sender: 'command' } }), { send: false, reason: 'smoke-failed' });
  // osKeys(기본·명시) 판정은 그대로
  assert.deepEqual(gateSend({ ...base, sendVia: 'osKeys', windowFocused: false }), { send: false, reason: 'not-focused' });
  assert.deepEqual(gateSend({ ...base, sendVia: 'osKeys', sender: 'none' }), { send: false, reason: 'sender-none' });
  assert.equal(isSmokeRecord({ ok: true, at: '2026', sender: 'command' }), true);
});

test('applySettings is gated apart from the prompt but keeps the same key-sending rules', () => {
  const { requested: _r, ...rest } = base;
  // 프롬프트는 채우기만, 설정은 보내요
  assert.deepEqual(gateSendAndSettings({ ...rest, autoSend: false, applySettings: true }), {
    prompt: { send: false, reason: 'not-requested' },
    settings: { send: true, sender: 'osKeys' },
  });
  // 옛 데몬(applySettings 없음) = 옛 규칙: 설정도 autoSend를 따라요
  const old = gateSendAndSettings({ ...rest, autoSend: false });
  assert.equal(old.settings, old.prompt);
  // 자동 전송 끄기(sender none·mark42.autoSend false)·포커스 없음은 설정도 막아요
  assert.deepEqual(gateSendAndSettings({ ...rest, sender: 'none', autoSend: false, applySettings: true }).settings, { send: false, reason: 'sender-none' });
  assert.deepEqual(gateSendAndSettings({ ...rest, settingEnabled: false, autoSend: true, applySettings: true }).settings, { send: false, reason: 'disabled' });
  assert.deepEqual(gateSendAndSettings({ ...rest, windowFocused: false, autoSend: true, applySettings: true }).settings, { send: false, reason: 'not-focused' });
  assert.deepEqual(gateSendAndSettings({ ...rest, autoSend: true, applySettings: false }).settings, { send: false, reason: 'not-requested' });
});

test('resume pipeline (foregroundLane): planned with windowFocused true — keys allowed, focus is checked per key burst later', () => {
  const { requested: _r, ...rest } = base;
  // 파이프라인: 처음 포커스 확인을 미뤄요 — 계획은 포커스가 있다고 보고 세워요
  assert.deepEqual(gateSendAndSettings({ ...rest, windowFocused: true, autoSend: false, applySettings: true }).settings, { send: true, sender: 'osKeys' });
  // 옛 길(포커스 없음)은 그대로 not-focused
  assert.deepEqual(gateSendAndSettings({ ...rest, windowFocused: false, autoSend: false, applySettings: true }).settings, { send: false, reason: 'not-focused' });
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  claudeSettingCommands,
  codexSettingCommands,
  parseCodexCatalog,
  parseCodexSettingCommand,
  planAgentSteps,
  settingCommands,
  vetCodexSettingCommands,
} from '../src/lib/agentPlan.ts';
import { claudeOpenUri, codexConversationEditorUri, codexThreadUri } from '../src/lib/agentUris.ts';

test('claude settings map to slash commands', () => {
  assert.deepEqual(claudeSettingCommands({ effort: 'high' }, false), ['/effort high']);
  assert.deepEqual(claudeSettingCommands({ effort: 'high', ultracode: true }, false), ['/effort ultracode']);
  assert.deepEqual(claudeSettingCommands({ model: 'claude-opus-4-5', effort: 'max' }, false), ['/effort max']);
  assert.deepEqual(claudeSettingCommands({ model: 'claude-opus-4-5', effort: 'max' }, true), ['/model claude-opus-4-5', '/effort max']);
  assert.deepEqual(claudeSettingCommands({ effort: 'turbo; rm' as never, model: 'a b' }, true), []);
  assert.deepEqual(claudeSettingCommands(undefined, true), []);
});

test('send allowed: settings then prompt, all sent', () => {
  const p = planAgentSteps({ agent: 'claude', settings: { effort: 'xhigh' }, prompt: '재개해 주세요', newSession: false, sendAllowed: true });
  assert.deepEqual(p, {
    steps: [
      { text: '/effort xhigh', send: true, isSetting: true },
      { text: '재개해 주세요', send: true, isSetting: false },
    ],
    skipped: [],
  });
});

test('fill-only: prompt filled, settings skipped', () => {
  const p = planAgentSteps({ agent: 'claude', settings: { ultracode: true }, prompt: 'hi', newSession: false, sendAllowed: false });
  assert.deepEqual(p, { steps: [{ text: 'hi', send: false, isSetting: false }], skipped: ['/effort ultracode'] });
  assert.deepEqual(planAgentSteps({ agent: 'claude', prompt: '  ', newSession: true, sendAllowed: false }), { steps: [], skipped: [] });
});

test('codex settings become slash-menu picks: model first, then reasoning effort', () => {
  const p = planAgentSteps({ agent: 'codex', settings: { model: 'gpt-5', reasoningEffort: 'high' }, prompt: 'go', newSession: false, sendAllowed: true });
  assert.deepEqual(p.steps, [
    { text: '/model gpt-5', send: true, isSetting: true },
    { text: '/reasoning high', send: true, isSetting: true },
    { text: 'go', send: true, isSetting: false },
  ]);
  assert.deepEqual(codexSettingCommands({ reasoningEffort: 'xhigh' }), ['/reasoning xhigh']);
  assert.deepEqual(codexSettingCommands({ model: 'gpt-5.5-codex' }), ['/model gpt-5.5-codex']);
  // 재개·새 대화 모두 적용(스레드에 저장된 설정을 덮어써요)
  assert.deepEqual(settingCommands('codex', { model: 'gpt-5', reasoningEffort: 'low' }, true), ['/model gpt-5', '/reasoning low']);
  // 모르는 값·위험한 글·확인 창이 뜨는 ultra는 치지 않아요
  assert.deepEqual(codexSettingCommands({ model: 'gpt 5; rm', reasoningEffort: 'turbo' }), []);
  assert.deepEqual(codexSettingCommands({ reasoningEffort: 'ultra' }), []);
  assert.deepEqual(codexSettingCommands({ approvalPolicy: 'never', sandbox: 'danger-full-access' } as never), []);
  assert.deepEqual(codexSettingCommands(undefined), []);
  // 대소문자는 맞춰 줘요
  assert.deepEqual(codexSettingCommands({ reasoningEffort: ' High ' }), ['/reasoning high']);
});

test('vetCodexSettingCommands drops models missing from the Codex model list and efforts the chosen model does not take', () => {
  const catalog = parseCodexCatalog({
    models: [
      { slug: 'gpt-6-sol', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'High' }] },
      { slug: 'gpt-6-luna' },
      { nope: 1 },
    ],
  });
  assert.ok(catalog);
  assert.deepEqual([...catalog.models.keys()], ['gpt-6-sol', 'gpt-6-luna']);
  assert.deepEqual(vetCodexSettingCommands(['/model gpt-6-sol', '/reasoning high'], catalog), { keep: ['/model gpt-6-sol', '/reasoning high'], dropped: [] });
  const r = vetCodexSettingCommands(['/model gpt-6-sol', '/reasoning xhigh'], catalog);
  assert.deepEqual(r.keep, ['/model gpt-6-sol']);
  assert.match(r.dropped[0]!, /does not support/);
  // 목록에 없는 모델은 빼요 — 그러면 강도는 지금 모델 기준(모르면 확인 없이)
  const u = vetCodexSettingCommands(['/model gpt-9', '/reasoning xhigh'], catalog);
  assert.deepEqual(u.keep, ['/reasoning xhigh']);
  assert.match(u.dropped[0]!, /not in the Codex model list/);
  assert.deepEqual(vetCodexSettingCommands(['/reasoning xhigh'], catalog, 'gpt-6-sol').keep, []);
  // 받는 강도를 모르는 모델이면 그대로
  assert.deepEqual(vetCodexSettingCommands(['/model gpt-6-luna', '/reasoning max'], catalog).keep, ['/model gpt-6-luna', '/reasoning max']);
  // 목록이 없으면 거르지 않아요
  assert.deepEqual(vetCodexSettingCommands(['/model gpt-9'], undefined), { keep: ['/model gpt-9'], dropped: [] });
  assert.equal(parseCodexCatalog({ models: 'x' }), undefined);
  assert.equal(parseCodexCatalog(null), undefined);
});

test('parseCodexSettingCommand only accepts what codexSettingCommands makes', () => {
  assert.deepEqual(parseCodexSettingCommand('/model gpt-5.5'), { menu: 'model', query: 'gpt-5.5' });
  assert.deepEqual(parseCodexSettingCommand('/reasoning medium'), { menu: 'reasoning', query: 'medium' });
  for (const cmd of codexSettingCommands({ model: 'o4-mini', reasoningEffort: 'minimal' })) assert.ok(parseCodexSettingCommand(cmd), cmd);
  assert.equal(parseCodexSettingCommand('/reasoning ultra'), undefined);
  assert.equal(parseCodexSettingCommand('/reasoning very high'), undefined);
  assert.equal(parseCodexSettingCommand('/effort high'), undefined);
  assert.equal(parseCodexSettingCommand('/model a b'), undefined);
  assert.equal(parseCodexSettingCommand('hello /model gpt-5'), undefined);
});

test('applySettings: settings sent even when the prompt is only filled', () => {
  assert.deepEqual(
    planAgentSteps({ agent: 'claude', settings: { effort: 'high', ultracode: true }, prompt: 'hi', newSession: false, sendAllowed: false, settingsAllowed: true }),
    {
      steps: [
        { text: '/effort ultracode', send: true, isSetting: true },
        { text: 'hi', send: false, isSetting: false },
      ],
      skipped: [],
    },
  );
  // 프롬프트 없이(«프롬프트 없음») 설정만
  assert.deepEqual(
    planAgentSteps({ agent: 'codex', settings: { reasoningEffort: 'medium' }, newSession: false, sendAllowed: false, settingsAllowed: true }),
    { steps: [{ text: '/reasoning medium', send: true, isSetting: true }], skipped: [] },
  );
  // 설정은 막히고 프롬프트는 보내요
  assert.deepEqual(
    planAgentSteps({ agent: 'claude', settings: { effort: 'low' }, prompt: 'go', newSession: false, sendAllowed: true, settingsAllowed: false }),
    { steps: [{ text: 'go', send: true, isSetting: false }], skipped: ['/effort low'] },
  );
  // settingsAllowed 없음 = 옛 데몬: 옛 규칙(sendAllowed를 따라요)
  assert.deepEqual(
    planAgentSteps({ agent: 'claude', settings: { effort: 'low' }, prompt: 'go', newSession: false, sendAllowed: false }),
    { steps: [{ text: 'go', send: false, isSetting: false }], skipped: ['/effort low'] },
  );
});

test('claude effort: «keep current» (no effort) sends nothing; an explicit level is always sent', () => {
  assert.deepEqual(claudeSettingCommands({}, false), []);
  assert.deepEqual(claudeSettingCommands({ effort: '' as never }, false), []);
  assert.deepEqual(claudeSettingCommands({ effort: 'medium' }, false), ['/effort medium']);
});

test('agent URIs', () => {
  assert.equal(codexThreadUri('vscode', '019a-xyz'), 'vscode://openai.chatgpt/local/019a-xyz');
  assert.equal(codexConversationEditorUri('019a'), 'openai-codex://route/local/019a');
  assert.equal(claudeOpenUri('vscode'), 'vscode://anthropic.claude-code/open');
  assert.equal(
    claudeOpenUri('vscode', '0b6c4f7e-1111-2222-3333-444455556666', 'a b&c'),
    'vscode://anthropic.claude-code/open?session=0b6c4f7e-1111-2222-3333-444455556666&prompt=a+b%26c',
  );
  assert.throws(() => codexThreadUri('vscode', '../x'));
});

test('antigravity restores no settings (exhaustive switch)', () => {
  assert.deepEqual(settingCommands('antigravity', { model: 'gemini-3-pro' }, true), []);
  assert.deepEqual(planAgentSteps({ agent: 'antigravity', settings: { model: 'gemini-3-pro' }, newSession: false, sendAllowed: false, settingsAllowed: true }), { steps: [], skipped: [] });
  assert.deepEqual(settingCommands('claude', { effort: 'low' }, false), ['/effort low']);
  assert.deepEqual(planAgentSteps({ agent: 'antigravity', settings: { model: 'gemini-3-pro' }, prompt: 'go on', newSession: true, sendAllowed: true }), {
    steps: [{ text: 'go on', send: true, isSetting: false }],
    skipped: [],
  });
  assert.deepEqual(planAgentSteps({ agent: 'antigravity', prompt: 'go on', newSession: false, sendAllowed: false }), {
    steps: [{ text: 'go on', send: false, isSetting: false }],
    skipped: [],
  });
});

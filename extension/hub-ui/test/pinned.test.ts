// 고정 세션 탭 순수 로직: 그룹 이름·고르기·세션 재개 프롬프트·재개 결과 알림·Codex 고르기 목록·보기 설정
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_RESUME_PROMPTS, PINNED_GROUP_MAX, PINNED_PROMPT_MAX, PINNED_SESSION_PROMPTS_MAX, type PinnedSession } from '@mark42/protocol';
import {
  CODEX_EFFORTS,
  codexChoices,
  codexEffortApplied,
  newSessionPromptId,
  orderedSelection,
  pruneSelection,
  removeSessionPrompt,
  resolveGroupName,
  resumeSessionsMessage,
  selectAllState,
  sessionPromptDefaultOf,
  sessionPromptsOf,
  setSessionPromptText,
} from '../src/model.ts';
import { parsePinnedPrefs } from '../src/pinnedView.ts';
import { setLanguage } from '../src/i18n.ts';

setLanguage('ko');

function pin(p: Partial<PinnedSession> & { id: string }): PinnedSession {
  return {
    folderPath: 'C:\\Dev\\a',
    agent: 'claude',
    sessionId: `s-${p.id}`,
    settings: {},
    resumePrompt: DEFAULT_RESUME_PROMPTS.ko,
    autoSend: true,
    enabled: true,
    order: 0,
    ...p,
  };
}

test('resolveGroupName: 다듬고, 있던 그룹은 그 철자로', () => {
  assert.equal(resolveGroupName('  일상 ', []), '일상');
  assert.equal(resolveGroupName('daily', ['Daily', '가끔']), 'Daily', 'case-insensitive match reuses the spelling');
  assert.equal(resolveGroupName('   ', ['x']), '');
  assert.equal(resolveGroupName('a\u0007b', []), 'ab', 'control characters dropped');
  assert.equal(resolveGroupName('x'.repeat(PINNED_GROUP_MAX + 10), []).length, PINNED_GROUP_MAX);
});

test('고르기: 모두 선택 상태·없어진 id 빼기·카드 순서', () => {
  const sel = new Set(['b', 'z']);
  assert.equal(selectAllState(['a', 'b'], sel), 'some');
  assert.equal(selectAllState(['b'], sel), 'all');
  assert.equal(selectAllState(['a'], sel), 'none');
  assert.equal(selectAllState([], sel), 'none');
  assert.equal(pruneSelection(sel, ['a', 'b']), true);
  assert.deepEqual([...sel], ['b']);
  assert.equal(pruneSelection(sel, ['b']), false);
  assert.deepEqual(orderedSelection(new Set(['c', 'a']), ['a', 'b', 'c']), ['a', 'c']);
});

test('세션 재개 프롬프트: 읽기·기본값·글 바꾸기·지우기', () => {
  const p = pin({ id: 'p', sessionPrompts: [{ id: 'x', text: '이어서' }, { id: 'y', text: '정리' }], sessionPromptDefault: 'y' });
  assert.deepEqual(sessionPromptsOf(pin({ id: 'q' })), []);
  assert.equal(sessionPromptDefaultOf(p), 'y');
  assert.equal(sessionPromptDefaultOf({ ...p, sessionPromptDefault: 'nope' }), '', 'unknown id = no prompt');
  assert.equal(sessionPromptDefaultOf({ sessionPromptDefault: '' }), '');

  assert.deepEqual(setSessionPromptText(p, 'x', '다시'), {
    sessionPrompts: [{ id: 'x', text: '다시' }, { id: 'y', text: '정리' }],
    sessionPromptDefault: 'y',
  });
  // 없는 id = 막 추가한 칸 → 끝에 붙여요
  assert.deepEqual(setSessionPromptText(p, 'n', '새것').sessionPrompts?.map((s) => s.id), ['x', 'y', 'n']);
  // 빈 글이면 지워요 — 기본값이었으면 «프롬프트 없음»으로
  assert.deepEqual(setSessionPromptText(p, 'y', '  \n'), { sessionPrompts: [{ id: 'x', text: '이어서' }], sessionPromptDefault: '' });
  assert.equal(setSessionPromptText(p, 'x', 'a'.repeat(PINNED_PROMPT_MAX + 5)).sessionPrompts?.[0]?.text.length, PINNED_PROMPT_MAX);
  const full = pin({ id: 'f', sessionPrompts: Array.from({ length: PINNED_SESSION_PROMPTS_MAX }, (_, i) => ({ id: `i${i}`, text: 't' })) });
  assert.equal(setSessionPromptText(full, 'more', 'x').sessionPrompts?.length, PINNED_SESSION_PROMPTS_MAX, 'cap');

  assert.deepEqual(removeSessionPrompt(p, 'x'), { sessionPrompts: [{ id: 'y', text: '정리' }], sessionPromptDefault: 'y' });
  assert.deepEqual(removeSessionPrompt(p, 'y'), { sessionPrompts: [{ id: 'x', text: '이어서' }], sessionPromptDefault: '' });
});

test('newSessionPromptId: 데몬이 받는 모양, 겹치지 않게', () => {
  const id = newSessionPromptId([], 1_700_000_000_000, () => 0.5);
  assert.match(id, /^[A-Za-z0-9_-]{1,40}$/);
  const again = newSessionPromptId([{ id }], 1_700_000_000_000, () => 0.5);
  assert.notEqual(again, id);
  assert.match(again, /^[A-Za-z0-9_-]{1,40}$/);
  assert.match(newSessionPromptId([]), /^sp[a-z0-9]+$/);
});

test('resumeSessionsMessage: 시작·이미 열림·없음·실패', () => {
  // 가져올 창이 없는 경우(Mark42 창 밖·다른 재개가 띄우는 중)는 «창을 앞으로 가져왔어요»라고 하지 않아요
  assert.deepEqual(resumeSessionsMessage({ started: [], skipped: [{ pinnedId: 'a', reason: 'elsewhere', detail: 'running outside a Mark42 window' }] }), {
    text: '이미 Mark42 창 밖(터미널 등)에서 실행 중이에요 — 앞으로 가져올 창이 없어요',
    kind: 'info',
  });
  assert.deepEqual(resumeSessionsMessage({ started: [], skipped: [{ pinnedId: 'a', reason: 'resuming' }] }), { text: '이미 재개하는 중이에요', kind: 'info' });
  assert.equal(
    resumeSessionsMessage({
      started: ['x'],
      skipped: [
        { pinnedId: 'a', reason: 'elsewhere' },
        { pinnedId: 'b', reason: 'resuming' },
      ],
    }).text,
    '1개 세션 재개를 시작했어요 · 1개는 Mark42 창 밖에서 실행 중이에요 · 1개는 이미 재개하는 중이에요',
  );
  assert.deepEqual(resumeSessionsMessage({ started: ['a', 'b'], skipped: [] }), { text: '2개 세션 재개를 시작했어요', kind: 'info' });
  assert.deepEqual(resumeSessionsMessage({ started: [], skipped: [{ pinnedId: 'a', reason: 'open' }] }), {
    text: '이미 열려 있어요 — 창을 앞으로 가져왔어요',
    kind: 'info',
  });
  assert.deepEqual(
    resumeSessionsMessage({
      started: ['a'],
      skipped: [
        { pinnedId: 'b', reason: 'open' },
        { pinnedId: 'c', reason: 'open' },
        { pinnedId: 'd', reason: 'missing' },
      ],
    }),
    { text: '1개 세션 재개를 시작했어요 · 2개는 이미 열려 있어 창을 앞으로 가져왔어요 · 1개는 고정 목록에 없어요', kind: 'info' },
  );
  assert.deepEqual(resumeSessionsMessage({ started: [], skipped: [{ pinnedId: 'a', reason: 'failed', detail: 'boom' }] }), {
    text: '1개는 띄우지 못했어요 (boom)',
    kind: 'error',
  });
  assert.deepEqual(resumeSessionsMessage({ started: [], skipped: [] }), { text: '재개할 세션이 없어요', kind: 'info' });
  setLanguage('en');
  assert.equal(resumeSessionsMessage({ started: [], skipped: [{ pinnedId: 'a', reason: 'open' }] }).text, 'Already open — brought its window to the front');
  setLanguage('ko');
});

test('codexChoices: 모델 = Codex 세션 ∪ 고정 값, 추론 강도 = 기본 목록 ∪ 본 값', () => {
  const c = codexChoices(
    [
      { agent: 'codex', model: 'gpt-5.5', effort: 'high' },
      { agent: 'codex', model: 'GPT-5.5', effort: 'ultra' },
      { agent: 'claude', model: 'opus', effort: 'max' },
      { agent: 'codex', model: ' ', effort: undefined },
    ],
    [pin({ id: 'x', agent: 'codex', settings: { model: 'gpt-5.5-codex-max', reasoningEffort: 'turbo' } }), pin({ id: 'y', settings: { model: 'sonnet' } })],
  );
  assert.deepEqual(c.models, ['gpt-5.5', 'gpt-5.5-codex-max']);
  // 적용되지 않는 값(turbo·ultra)은 ▾ 목록에 넣지 않아요 — 적용되는 본 값만 더해요
  assert.deepEqual(c.efforts, [...CODEX_EFFORTS]);
  assert.deepEqual(codexChoices([{ agent: 'codex', effort: 'MAX' }], []).efforts, [...CODEX_EFFORTS, 'MAX']);
  assert.equal(codexEffortApplied(' High '), true);
  assert.equal(codexEffortApplied('ultra'), false);
  assert.deepEqual(codexChoices([], []), { models: [], efforts: [...CODEX_EFFORTS] });
});

test('parsePinnedPrefs: 잘못된 값은 기본값', () => {
  assert.deepEqual(parsePinnedPrefs('빌드', 'group', ['group:a', 3]), { query: '빌드', groupBy: 'group', collapsed: ['group:a'] });
  assert.deepEqual(parsePinnedPrefs(1, 'nope', 'x'), { query: '', groupBy: 'none', collapsed: [] });
});

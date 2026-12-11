import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  matchesPrompt,
  matchesSettingCommand,
  parseSlashCommand,
  stepMatcher,
  TranscriptTail,
  waitForRecord,
} from '../src/lib/transcriptVerify.ts';

// 실제 기록 모양을 줄여 옮긴 표본(내용은 지어냈어요)
const userEffort = (args: string) =>
  JSON.stringify({
    type: 'user',
    message: { role: 'user', content: `<command-name>/effort</command-name>\n            <command-message>effort</command-message>\n            <command-args>${args}</command-args>` },
    uuid: 'u1',
  });
const localCommand = (command: string, args: string) =>
  JSON.stringify({ type: 'system', subtype: 'local_command', content: '<local-command-stdout>Set effort</local-command-stdout>', commandRun: { command, args }, level: 'info' });
const enqueue = (content: string) => JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content });
const userPrompt = (text: string) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] }, uuid: 'u2' });

test('parseSlashCommand', () => {
  assert.deepEqual(parseSlashCommand('/effort ultracode'), { command: 'effort', args: 'ultracode' });
  assert.deepEqual(parseSlashCommand('/model claude-opus-5-5[1m]'), { command: 'model', args: 'claude-opus-5-5[1m]' });
  assert.equal(parseSlashCommand('재개해 주세요'), undefined);
});

test('setting commands match the local_command record or the user command record — with the exact args', () => {
  assert.ok(matchesSettingCommand('/effort ultracode', localCommand('effort', 'ultracode')));
  assert.ok(matchesSettingCommand('/effort ultracode', userEffort('ultracode')));
  assert.ok(!matchesSettingCommand('/effort ultracode', localCommand('effort', 'high')), 'high is not ultracode');
  assert.ok(!matchesSettingCommand('/effort high', userEffort('ultracode')));
  assert.ok(!matchesSettingCommand('/effort ultra', localCommand('effort', 'ultracode')), 'no prefix match');
  assert.ok(!matchesSettingCommand('/model x', localCommand('effort', 'x')));
  assert.ok(!matchesSettingCommand('/effort ultracode', enqueue('/effort ultracode')), 'an enqueue line alone is not enough');
});

test('prompts match a user record with the JSON-escaped text; an enqueue-only slice does not', () => {
  const prompt = '이어서 "설치기" 마저\n해 주세요 — C:\\Dev 경로도 확인';
  assert.ok(matchesPrompt(prompt, userPrompt(prompt)));
  assert.ok(matchesPrompt(prompt.replace(/\n/g, '\r\n'), userPrompt(prompt)), 'CRLF typed vs LF recorded');
  assert.ok(matchesPrompt(`  ${prompt}\n\n`, userPrompt(prompt)), 'outer blank space trimmed');
  assert.ok(!matchesPrompt(prompt, enqueue(prompt)), 'slash commands enqueue too — not a submit signal');
  assert.ok(!matchesPrompt(prompt, userPrompt('다른 글')));
  assert.ok(!matchesPrompt('   ', userPrompt('   ')), 'an empty prompt never matches');
  // ASCII 밖 글자를 \uXXXX로 쓴 기록도
  assert.ok(matchesPrompt('한글 프롬프트', JSON.stringify({ type: 'user', message: { content: '\\ud55c\\uae00 \\ud504\\ub86c\\ud504\\ud2b8' } }).replace(/\\\\u/g, '\\u')));
});

test('a slice with NUL bytes still matches; stepMatcher picks the right matcher', () => {
  const slice = `\u0000\u0000${localCommand('effort', 'ultracode')}\n\u0000garbage\n${userPrompt('계속')}`;
  assert.ok(stepMatcher({ text: '/effort ultracode', isSetting: true })(slice));
  assert.ok(stepMatcher({ text: '계속', isSetting: false })(slice));
  assert.ok(!stepMatcher({ text: '/effort ultracode', isSetting: false })(slice), 'a setting text as a prompt needs a user record with that text');
});

const root = mkdtempSync(join(tmpdir(), 'm42-transcript-'));
after(() => rmSync(root, { recursive: true, force: true }));

test('TranscriptTail: finds <config>/projects/*/<session>.jsonl and reads only bytes appended after the offset', async () => {
  const sid = '0b6c4f7e-1111-2222-3333-444455556666';
  mkdirSync(join(root, 'projects', 'C--Other'), { recursive: true });
  mkdirSync(join(root, 'projects', 'C--Dev-proj'), { recursive: true });
  const file = join(root, 'projects', 'C--Dev-proj', `${sid}.jsonl`);
  writeFileSync(file, `${localCommand('effort', 'ultracode')}\n`);
  assert.equal(await TranscriptTail.find(root, 'not/safe'), undefined);
  assert.equal(await TranscriptTail.find(root, '0b6c4f7e-0000-0000-0000-000000000000'), undefined);
  assert.equal(await TranscriptTail.find(join(root, 'missing'), sid), undefined);
  const tail = (await TranscriptTail.find(root, sid))!;
  assert.equal(tail.path, file);
  const offset = await tail.size();
  assert.ok(offset > 0);
  const m = stepMatcher({ text: '/effort ultracode', isSetting: true });
  assert.equal(m(await tail.readFrom(offset)), false, 'a record written before the send does not count');
  assert.equal(await waitForRecord(tail, offset, m, { timeoutMs: 0, pollMs: 1 }), false);
  appendFileSync(file, `${enqueue('/effort ultracode')}\n${localCommand('effort', 'ultracode')}\n`);
  assert.equal(m(await tail.readFrom(offset)), true);
  assert.equal(await tail.readFrom(1e9), '');
});

test('waitForRecord polls until the record shows up or the time runs out', async () => {
  let reads = 0;
  const fake = { readFrom: async () => (++reads >= 3 ? 'hit' : '') };
  let t = 0;
  const o = { timeoutMs: 1000, pollMs: 250, sleep: async (ms: number) => void (t += ms), now: () => t };
  assert.equal(await waitForRecord(fake, 0, (s) => s === 'hit', o), true);
  assert.equal(reads, 3);
  reads = -100;
  t = 0;
  assert.equal(await waitForRecord(fake, 0, (s) => s === 'hit', o), false);
  assert.equal(t, 1000);
});

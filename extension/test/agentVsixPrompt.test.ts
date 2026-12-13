// 공식 VSIX 길 프롬프트(lib/agentVsixPrompt.ts) — 영어·한국어, 필요한 사실(ID·게시자·플랫폼·버전·공식 페이지·저장 폴더), 편집기 이름 없음
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localTargetPlatform, officialSource, officialVsixPrompt, OFFICIAL_VSIX_SOURCES, promptVersion, type Translate } from '../src/lib/agentVsixPrompt.ts';
import { KO_BUNDLE } from './helpers/l10n.ts';

const fill = (text: string, args: (string | number | boolean)[]): string => text.replace(/\{(\d+)\}/g, (w, i: string) => (args[Number(i)] === undefined ? w : String(args[Number(i)])));
const en: Translate = (m, ...a) => fill(m, a);
const ko: Translate = (m, ...a) => {
  assert.ok(Object.hasOwn(KO_BUNDLE, m), `missing Korean entry: ${m}`);
  return fill(KO_BUNDLE[m]!, a);
};

test('prompt: English and Korean carry the id, publisher, platform, version, the official listing page and the save folder — never the editor name', () => {
  const o = { id: 'openai.chatgpt', name: 'Codex', platform: 'win32-x64', version: '26.1201.1', saveDir: 'C:\\Users\\me\\Downloads' };
  for (const t of [en, ko]) {
    const p = officialVsixPrompt(t, o);
    for (const part of ['openai.chatgpt', 'OpenAI', 'win32-x64', '26.1201.1', 'https://marketplace.visualstudio.com/items?itemName=openai.chatgpt', 'C:\\Users\\me\\Downloads', 'openai.chatgpt-26.1201.1-win32-x64.vsix', 'SHA-256', 'Visual Studio Marketplace']) {
      assert.ok(p.includes(part), `${part} in ${p}`);
    }
    assert.ok(!/VS ?Code/i.test(p), p);
    assert.ok(!/_apis|vspackage/i.test(p), 'the listing page, never the download API');
  }
  assert.match(officialVsixPrompt(en, o), /Do not install it\./);
  assert.match(officialVsixPrompt(ko, o), /설치는 하지 말아 주세요/);
});

test('prompt: without a version it asks for the latest stable release and names the file with a placeholder', () => {
  const o = { id: 'anthropic.claude-code', name: 'Claude Code', platform: 'win32-arm64', saveDir: 'D:\\dl' };
  const e = officialVsixPrompt(en, o);
  assert.ok(e.includes('- Version: the latest stable release (never a pre-release)'));
  assert.ok(e.includes('anthropic.claude-code-<version>-win32-arm64.vsix'));
  const k = officialVsixPrompt(ko, o);
  assert.ok(k.includes('- 버전: 최신 정식판(시험판은 받지 마세요)'));
  assert.ok(k.includes('anthropic.claude-code-<버전>-win32-arm64.vsix'));
  assert.ok(k.includes('(게시자: Anthropic)'));
});

test('prompt: known official sources, a fallback for others, and the local platform rule', () => {
  assert.deepEqual(Object.keys(OFFICIAL_VSIX_SOURCES).sort(), ['anthropic.claude-code', 'google.google-antigravity', 'openai.chatgpt']);
  assert.deepEqual(officialSource('acme.tool'), { publisher: 'acme', listing: 'https://marketplace.visualstudio.com/items?itemName=acme.tool' });
  assert.equal(localTargetPlatform('win32', 'x64'), 'win32-x64');
  assert.equal(localTargetPlatform('win32', 'arm64'), 'win32-arm64');
  assert.equal(localTargetPlatform('linux', 'arm'), 'linux-armhf');
  assert.equal(localTargetPlatform('darwin', 'arm64'), 'darwin-arm64');
});

test('prompt version: the offered version first; the gallery latest only when useful — never a revoked/conflicting build or the installed one', () => {
  assert.equal(promptVersion({ version: '2.1.350' }, { status: 'blocked', blockKind: 'revoked', latest: '2.1.340' }), '2.1.350');
  assert.equal(promptVersion(undefined, { status: 'blocked', blockKind: 'revoked', latest: '2.1.340', installed: '2.1.330' }), undefined, 'revoked');
  assert.equal(promptVersion(undefined, { status: 'blocked', blockKind: 'conflict', latest: '2.1.340' }), undefined, 'conflict');
  assert.equal(promptVersion({}, { status: 'blocked', blockKind: 'revoked', latest: '2.1.340' }), undefined, 'an offer without a version');
  assert.equal(promptVersion(undefined, { status: 'blocked', blockKind: 'mismatch', latest: '2.1.340', installed: '2.1.330' }), '2.1.340', 'a differing gallery file: the official one of that version');
  assert.equal(promptVersion(undefined, { status: 'current', latest: '2.1.330', installed: '2.1.330' }), undefined, 'already installed');
  assert.equal(promptVersion(undefined, { status: 'pending', latest: '2.1.340', installed: '2.1.330' }), '2.1.340');
  assert.equal(promptVersion(undefined, undefined), undefined);
});

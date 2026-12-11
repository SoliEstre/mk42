// 시드 헤더·마커 주석 파서 — 실측 4형식 + 앞으로의 문법, 산문은 파싱하지 않아요.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseMarkerJson, parseSeedComment, parseSeedHeader } from '../../src/eg/markers.ts';

test('seed_prompt.md 헤더(Mark42 형식)', () => {
  const text = '# 시드\n\n<!-- seed-tier: Compact; language: Korean; version: v2.7.0; date: 2026-10-14 -->\n본문';
  const m = parseSeedHeader(text)!;
  assert.equal(m.line, 3);
  assert.equal(m.tier, 'Compact');
  assert.equal(m.language, 'Korean');
  assert.equal(m.version, 'v2.7.0');
  assert.equal(m.date, '2026-10-14');
});

test('헤더는 앞 5줄만', () => {
  const text = '1\n2\n3\n4\n5\n<!-- seed-tier: Lite; version: v1.0.0 -->';
  assert.equal(parseSeedHeader(text), undefined);
});

test('AGENTS.md 실측 4형식', () => {
  const a = parseSeedComment('<!-- workspace: eg; seed-tier: Compact v2.4.3 -->\n# AGENTS', 10)!;
  assert.equal(a.tier, 'Compact');
  assert.equal(a.version, 'v2.4.3');

  const b = parseSeedComment('<!-- seed: AI_Native_Project_Seed_Prompt_Compact.md v2.7.0 · mode M1 · 2026-08-07 · EG OS edition 2026.08.1 -->', 10)!;
  assert.equal(b.version, 'v2.7.0');
  assert.equal(b.tier, null, '파일 이름 속 Compact는 단어 경계가 아니라 tier로 읽지 않아요');
  assert.deepEqual(b.edition, { value: '2026.08.1', raw: null });

  const c = parseSeedComment('<!-- eg-seed: tier=Compact; version=v2.6.0; harness-tier=lean -->', 10)!;
  assert.equal(c.tier, 'Compact');
  assert.equal(c.version, 'v2.6.0');
  assert.deepEqual(c.harnessTier, { value: 'lean', raw: null });

  const d = parseSeedComment('# t\n\n<!-- EstreGenesis seed: v2.6.1; tier: Lite; source: C:\\x\\EGOS -->', 10)!;
  assert.equal(d.line, 3);
  assert.equal(d.tier, 'Lite');
  assert.equal(d.version, 'v2.6.1');
});

test('앞으로의 마커 문법 — edition none·pace·어휘 밖 값', () => {
  const m = parseSeedComment(
    '<!-- eg-seed: tier=Master; language=English; version=v3.0.0; mode=B; bootstrapped=2026-12-01; edition=none; harness-tier=turbo; pace=Sprint -->',
    10,
  )!;
  assert.equal(m.tier, 'Master');
  assert.equal(m.language, 'English');
  assert.equal(m.version, 'v3.0.0');
  assert.deepEqual(m.edition, { value: 'none', raw: null });
  assert.deepEqual(m.harnessTier, { value: null, raw: 'turbo' }, '어휘 밖 = invalid 표지');
  assert.deepEqual(m.pace, { value: 'sprint', raw: null }, '대소문자 무시 → 소문자 정본');
});

test('어휘 밖 값의 raw(edition·pace·harness-tier)는 키 모양을 가리고 제어 문자를 빼요 — IPC로 나가요', () => {
  const m = parseSeedComment(
    '<!-- eg-seed: tier=Compact; edition=' + 'sk' + '-ABCDEFGHIJKLMNOPQRSTUV; pace=\x1b[31m' + 'ck' + '-ZZZZZZZZZZZZZZZZZZ; harness-tier=' + 'uk' + '-QQQQQQQQQQQQ -->',
    10,
  )!;
  for (const v of [m.edition, m.pace, m.harnessTier]) {
    assert.ok(v, '칸은 있어요');
    assert.equal(v.value, null);
    assert.ok(v.raw?.includes('<redacted>'), String(v.raw));
    assert.ok(!/[\x00-\x1f\x7f]/.test(v.raw!), '제어 문자 없음');
    assert.ok(v.raw!.length <= 40);
  }
  const all = JSON.stringify(m);
  for (const k of ['ABCDEFGHIJKLMNOPQRSTUV', 'ZZZZZZZZZZZZZZZZZZ', 'QQQQQQQQQQQQ']) assert.ok(!all.includes(k), k);
  // 평범한 어휘 밖 값은 그대로(진단용)
  assert.deepEqual(parseSeedComment('<!-- eg-seed: pace=turbo-desk -->', 10)!.pace, { value: null, raw: 'turbo-desk' });
});

test('산문은 파싱하지 않아요', () => {
  assert.equal(parseSeedComment('This project uses seed v2.7.0 (Compact), harness tier lean.', 10), undefined);
  assert.equal(parseSeedComment('<!-- 그냥 주석 v2.7.0 -->', 10), undefined, 'seed 낱말이 없는 주석');
});

test('토글 마커 JSON', () => {
  assert.deepEqual(parseMarkerJson(undefined), { state: 'absent' });
  assert.deepEqual(parseMarkerJson('{oops'), { state: 'invalid' });
  assert.deepEqual(parseMarkerJson('[1]'), { state: 'invalid' });
  assert.deepEqual(parseMarkerJson('\uFEFF{"mode":"auto"}'), { state: 'valid', json: { mode: 'auto' } });
});

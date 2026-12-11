// eg-status.json·board.json 관대한 읽기, inputs[] 신선도, machineTag.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  checkFreshness,
  machineTagOf,
  normalizedHash,
  parseBoardJson,
  parseEgStatus,
  readBoardJson,
  readEgStatus,
  type EgStatusContract,
} from '../../src/eg/contract.ts';
import { tmp, writeTree } from './helpers.ts';

const EXAMPLE = {
  schema: 1,
  notice: 'Derived file - do not edit.',
  asOf: '2026-12-11T08:14:03Z',
  writer: { name: 'egstatus', version: '0.1.0' },
  adopted: 'confirmed',
  seed: { tier: 'Compact', language: 'English', version: 'v2.7.0', date: '2026-08-02', source: '.agent/seed_prompt.md#L3' },
  edition: { value: null, basis: 'unknown', source: null },
  harnessTier: { value: 'lean', basis: 'marker', source: 'AGENTS.md#L1' },
  pace: { value: 'proactive', basis: 'resolver', source: '.agent/corporate.json' },
  toggles: {
    superscalar: { value: 'auto', basis: 'marker', source: '.agent/superscalar.json', demotedFrom: 'always' },
    speculation: { value: 'off', basis: 'default', source: null },
    subscaler: { value: null, basis: 'invalid', source: '.agent/subscaler.json', family: null, effort: null },
  },
  corporate: { roster: 'present', resolver: 'used' },
  boards: null,
  inputs: [],
};

test('eg-status v1 예시를 그대로 읽어요', () => {
  const c = parseEgStatus(EXAMPLE) as EgStatusContract;
  assert.equal(c.adopted, 'confirmed');
  assert.equal(c.writer, 'egstatus@0.1.0');
  assert.equal(c.asOf, '2026-12-11T08:14:03Z');
  assert.deepEqual(c.seed, EXAMPLE.seed);
  assert.deepEqual(c.edition, { value: null, basis: 'unknown', source: null });
  assert.deepEqual(c.harnessTier, { value: 'lean', basis: 'marker', source: 'AGENTS.md#L1' });
  assert.deepEqual(c.pace, { value: 'proactive', basis: 'resolver', source: '.agent/corporate.json' });
  assert.equal(c.toggles!.superscalar.demotedFrom, 'always');
  assert.deepEqual(c.toggles!.speculation, { value: 'off', basis: 'default', source: null });
  assert.equal(c.toggles!.subscaler.value, null);
  assert.equal(c.toggles!.subscaler.basis, 'invalid');
  assert.deepEqual(c.corporate, { roster: 'present', resolver: 'used' });
});

test('모르는 필드는 무시, 모르는 enum·basis는 «모름(원문)», invalid는 value null', () => {
  const c = parseEgStatus({
    ...EXAMPLE,
    extra: { whatever: 1 },
    adopted: 'maybe',
    harnessTier: { value: 'turbo', basis: 'marker', source: 'AGENTS.md#L1' },
    pace: { value: 'proactive', basis: 'guessed', source: null },
    edition: { value: 'egos-x', basis: 'marker', source: 'AGENTS.md#L1' },
    toggles: { ...EXAMPLE.toggles, speculation: { value: 'on', basis: 'invalid', source: '.agent/speculation.json' }, echo: { value: 'on' } },
  }) as EgStatusContract;
  assert.equal(c.adopted, null);
  assert.deepEqual(c.harnessTier, { value: null, basis: 'unknown', source: 'AGENTS.md#L1', raw: 'turbo' });
  assert.deepEqual(c.pace, { value: null, basis: 'unknown', source: null });
  assert.equal(c.edition.value, null);
  assert.equal(c.edition.raw, 'egos-x');
  assert.deepEqual(c.toggles!.speculation, { value: null, basis: 'invalid', source: '.agent/speculation.json' });
});

test('subscaler 불리언 값 — false/default·true/marker는 그대로, 문자열이면 «모름(원문)»', () => {
  const t = (sub: unknown) => (parseEgStatus({ ...EXAMPLE, toggles: { ...(EXAMPLE as { toggles: object }).toggles, subscaler: sub } }) as EgStatusContract).toggles!.subscaler;
  // /egstatus가 마커 없을 때 쓰는 모양(2026-12-11 실파일) — 예전엔 sourced()를 거쳐 «모름»이 됐어요
  assert.deepEqual(t({ value: false, basis: 'default', source: null, family: null, effort: null }), { value: false, basis: 'default', source: null, family: null, effort: null });
  const on = t({ value: true, basis: 'marker', source: '.agent/subscaler.json', family: 'anthropic', effort: 'high' });
  assert.equal(on.value, true);
  assert.equal(on.basis, 'marker');
  assert.equal(on.source, '.agent/subscaler.json');
  const odd = t({ value: 'yes', basis: 'marker', source: null });
  assert.equal(odd.value, null);
  assert.equal(odd.basis, 'unknown');
  assert.equal(t({ value: true, basis: 'invalid', source: null }).value, null);
});

test('절대 경로·..·~ 출처는 버려요', () => {
  const c = parseEgStatus({
    ...EXAMPLE,
    harnessTier: { value: 'lean', basis: 'marker', source: 'C:/Users/me/AGENTS.md' },
    pace: { value: 'burst', basis: 'marker', source: '../x/AGENTS.md#L1' },
  }) as EgStatusContract;
  assert.equal(c.harnessTier.source, null);
  assert.equal(c.pace.source, null);
});

test('schema 판정 — 더 새 스키마·숫자 아님', () => {
  assert.equal(parseEgStatus({ ...EXAMPLE, schema: 2 }), 'newer-schema');
  assert.equal(parseEgStatus({ ...EXAMPLE, schema: '1' }), undefined);
  assert.equal(parseEgStatus([]), undefined);
});

test('readEgStatus — 없음·깨짐·있음', async () => {
  const t = tmp();
  try {
    assert.deepEqual(await readEgStatus(t.dir), { state: 'absent' });
    writeTree(t.dir, { '.agent/eg-status.json': '{nope' });
    assert.deepEqual(await readEgStatus(t.dir), { state: 'invalid' });
    writeTree(t.dir, { '.agent/eg-status.json': EXAMPLE });
    const r = await readEgStatus(t.dir);
    assert.equal(r.state, 'present');
  } finally {
    t.cleanup();
  }
});

test('해시 규약 — BOM 빼고 CRLF→LF, head:N', () => {
  const h = (s: string) => createHash('sha256').update(s).digest('hex');
  assert.equal(normalizedHash('\uFEFFa\r\nb\r\nc', 'file'), h('a\nb\nc'));
  assert.equal(normalizedHash('a\nb\nc\nd', 'head:2'), h('a\nb'));
  assert.equal(normalizedHash('a', 'head:5'), h('a'));
});

test('inputs[] 신선도 — 빠른 경로·재해시·생긴 파일·사라진 파일·허용 밖', async () => {
  const t = tmp();
  try {
    writeTree(t.dir, { 'AGENTS.md': 'line1\nline2\nline3', '.agent/superscalar.json': '{"mode":"auto"}', 'notes/other.txt': 'x' });
    const agents = join(t.dir, 'AGENTS.md');
    const ss = join(t.dir, '.agent', 'superscalar.json');
    // 쓴 시각보다 오래된 파일로 맞춰요(빠른 경로)
    const old = new Date('2026-12-01T00:00:00Z');
    utimesSync(agents, old, old);
    utimesSync(ss, old, old);
    const st = (p: string) => statSync(p);
    const contract = parseEgStatus({
      ...EXAMPLE,
      asOf: '2026-12-11T08:14:03Z',
      inputs: [
        { path: 'AGENTS.md', state: 'present', range: 'head:10', size: st(agents).size, mtimeMs: Math.trunc(st(agents).mtimeMs), sha256: normalizedHash(readFileSync(agents, 'utf8'), 'head:10'), feeds: ['harnessTier'] },
        { path: '.agent/superscalar.json', state: 'present', range: 'file', size: st(ss).size, mtimeMs: Math.trunc(st(ss).mtimeMs), sha256: normalizedHash('{"mode":"auto"}', 'file'), feeds: ['toggles'] },
        { path: '.agent/speculation.json', state: 'absent', range: 'file', feeds: ['toggles'] },
        { path: 'notes/other.txt', state: 'present', range: 'file', size: 1, mtimeMs: 1, sha256: 'a'.repeat(64), feeds: ['pace'] },
      ],
    }) as EgStatusContract;
    let f = await checkFreshness(t.dir, contract);
    assert.deepEqual(f.staleSections, []);
    assert.deepEqual(f.unverifiable, ['pace'], '허용 목록 밖 입력은 열지 않고 «검증 불가»');

    // 내용은 같고 mtime만 바뀜 → 재해시 → 신선
    const now = new Date();
    utimesSync(agents, now, now);
    f = await checkFreshness(t.dir, contract);
    assert.ok(!f.staleSections.includes('harnessTier'));

    // 내용이 바뀜 → 낡음
    writeFileSync(ss, '{"mode":"off"}');
    // 없던 마커가 생김 → 낡음
    writeTree(t.dir, { '.agent/speculation.json': '{"mode":"on"}' });
    f = await checkFreshness(t.dir, contract);
    assert.deepEqual(f.staleSections, ['toggles']);
    assert.deepEqual(f.staleInputs.sort(), ['.agent/speculation.json', '.agent/superscalar.json']);
  } finally {
    t.cleanup();
  }
});

test('board.json v1 예시 3건', () => {
  const own = parseBoardJson(
    JSON.stringify({
      schema: 1,
      kind: 'eg-board-declaration',
      asOf: '2026-12-11T09:30:00Z',
      writer: 'board-declare@0.1.0',
      machineTag: '3f9a0c41d27be8a5',
      own: { declaredAt: 'x', boardId: 'acme-board', title: 'Acme 작업 보드', port: 8123, url: 'http://localhost:8123', exposed: false, bind: '127.0.0.1', primaryAgentId: 'acme-agent', statePath: 'coord/state.json' },
      joins: [{ id: 'hub', declaredAt: 'x', url: 'http://192.0.2.10:8200', role: 'peer', agentId: 'acme-agent', title: 'Hub' }],
    }),
  );
  assert.equal(own.state, 'present');
  if (own.state !== 'present') return;
  assert.equal(own.machineTag, '3f9a0c41d27be8a5');
  assert.equal(own.own?.port, 8123);
  assert.equal(own.own?.statePath, 'coord/state.json');
  assert.equal(own.joins[0]?.id, 'hub');
  const none = parseBoardJson(JSON.stringify({ schema: 1, kind: 'eg-board-declaration', asOf: 'x', writer: 'w@1', own: null, joins: [] }));
  assert.deepEqual(none, { state: 'present', machineTag: null, own: null, joins: [] });
});

test('board.json — 키 모양이 보이면 통째로 불신, kind·schema 확인', () => {
  const withKey = JSON.stringify({ schema: 1, kind: 'eg-board-declaration', own: null, joins: [{ id: 'x', url: 'http://h:1', role: 'peer', agentId: 'a', note: 'ck-ABCDEFGHIJKLMNOPQRST' }] });
  assert.deepEqual(parseBoardJson(withKey), { state: 'distrusted' });
  assert.deepEqual(parseBoardJson(JSON.stringify({ schema: 1, kind: 'x', own: null, joins: [] })), { state: 'unreadable', why: 'kind' });
  assert.deepEqual(parseBoardJson(JSON.stringify({ schema: 2, kind: 'eg-board-declaration', own: null, joins: [] })), { state: 'unreadable', why: 'newer-schema' });
  // 평범한 낱말은 걸리지 않아요
  const plain = parseBoardJson(JSON.stringify({ schema: 1, kind: 'eg-board-declaration', own: null, joins: [{ id: 'desk-1', url: 'http://h:1', role: 'peer', agentId: 'task-force' }] }));
  assert.equal(plain.state, 'present');
});

test('board.json — origin이 아닌 url은 버려요', () => {
  const r = parseBoardJson(JSON.stringify({ schema: 1, kind: 'eg-board-declaration', own: null, joins: [{ id: 'a', url: 'ws://h:1/ws', role: 'peer', agentId: 'x' }] }));
  assert.equal(r.state === 'present' && r.joins[0]?.url, null);
});

test('readBoardJson — 루트 .agent/board.json만(없으면 absent)', async () => {
  const t = tmp();
  try {
    writeTree(t.dir, { 'sub/.agent/board.json': { schema: 1, kind: 'eg-board-declaration', own: null, joins: [] } });
    assert.deepEqual(await readBoardJson(t.dir), { state: 'absent' }, '위·아래로 찾아다니지 않아요');
  } finally {
    t.cleanup();
  }
});

test('machineTag 식', () => {
  const expect = createHash('sha256').update('eg-machine-tag/1:my-pc').digest('hex').slice(0, 16);
  assert.equal(machineTagOf('My-PC'), expect);
});

test('IPC 위생 — 낡은 입력 경로·출처(locator)는 safeText를 지나요(키 모양 가림·제어 문자 제거)', async () => {
  const t = tmp();
  try {
    const contract = parseEgStatus({
      ...EXAMPLE,
      harnessTier: { value: 'lean', basis: 'marker', source: '.agent/ck-abcdefgh1234.md#L1' },
      inputs: [
        { path: '.agent/ck-abcdefgh1234.md', state: 'absent', range: 'file', feeds: ['pace'] },
        // 제어 문자는 파일 이름이 될 수 없어요(Windows) — «못 읽음»이라 적혔는데 사라졌으면 낡음으로 써요
        { path: '.agent/x\u0001y.md', state: 'unreadable', range: 'file', feeds: ['pace'] },
      ],
    }) as EgStatusContract;
    assert.equal(contract.harnessTier.source, '.agent/ck-<redacted>.md#L1');
    // «없다»고 적혔는데 생겼어요 → 낡음
    writeTree(t.dir, { '.agent/ck-abcdefgh1234.md': 'x' });
    const f = await checkFreshness(t.dir, contract);
    assert.deepEqual(f.staleSections, ['pace']);
    assert.deepEqual(f.staleInputs.sort(), ['.agent/ck-<redacted>.md', '.agent/x y.md']);
    assert.ok(!JSON.stringify(f).includes('abcdefgh1234'));
  } finally {
    t.cleanup();
  }
});

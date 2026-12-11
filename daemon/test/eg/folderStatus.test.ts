// 폴더 EG 현황 — 마커 직접 읽기(부재 = 기본값 표지, 깨진 마커 = invalid), 계약 우선·낡음, 판정, 플러그인, 보드 계약·기계 표지, probe.
import assert from 'node:assert/strict';
import { symlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { clearSettingsCache } from '../../src/eg/claudeSettings.ts';
import { machineTagOf, normalizedHash } from '../../src/eg/contract.ts';
import { computeFolderStatus, type FolderStatusDeps } from '../../src/eg/folderStatus.ts';
import { clearPluginCache } from '../../src/eg/plugins.ts';
import { createWhoamiProber, type HttpGet } from '../../src/eg/whoami.ts';
import { SECRET_NAMES, spyOpens, tmp, writeTree } from './helpers.ts';

const HOST = 'test-host';
function deps(claudeDir: string, get?: HttpGet): FolderStatusDeps {
  clearSettingsCache();
  clearPluginCache();
  return { claudeDir, whoami: createWhoamiProber(get ? { get } : { get: async () => 'refused' }), hostname: () => HOST, pidAlive: () => false };
}

test('마커가 없으면 기본값(표지 default), 판정 none, 플러그인 레지스트리 없음 = null', async () => {
  const t = tmp();
  try {
    writeTree(t.dir, { 'src/a.ts': '' });
    const { status: s } = await computeFolderStatus(t.dir, deps(join(t.dir, 'nohome')), {});
    assert.equal(s.adopted, 'none');
    assert.equal(s.origin, 'fallback');
    assert.equal(s.contract.egStatus, 'absent');
    assert.equal(s.seed, null);
    assert.deepEqual(s.toggles.superscalar, { value: 'auto', basis: 'default', source: null, demotedFrom: null });
    assert.deepEqual(s.toggles.speculation, { value: 'off', basis: 'default', source: null });
    assert.deepEqual(s.toggles.subscaler, { value: false, basis: 'default', source: null, family: null, effort: null });
    assert.deepEqual(s.harnessTier, { value: null, basis: 'unknown', source: null }, '티어는 기본값으로 채우지 않아요');
    assert.deepEqual(s.corporate, { roster: 'absent', resolver: null });
    assert.equal(s.claudePlugins, null);
    assert.equal(s.codexPlugins, null);
    assert.equal(s.openQuestions, null);
    assert.equal(s.board.used, false);
    assert.equal(s.board.declared, 'none-detected');
  } finally {
    t.cleanup();
  }
});

test('시드 헤더 → confirmed, 마커 값, 깨진 마커는 invalid(기본값으로 보고하지 않아요), subscaler pair→family', async () => {
  const t = tmp();
  try {
    writeTree(t.dir, {
      '.agent/seed_prompt.md': '# s\n\n<!-- seed-tier: Compact; language: Korean; version: v2.7.0; date: 2026-10-14 -->\n',
      'AGENTS.md': '<!-- eg-seed: tier=Compact; version=v2.7.0; harness-tier=lean; pace=burst; edition=2026.10.14 -->\n# AGENTS\n',
      '.agent/rules.md': '# rules',
      '.agent/superscalar.json': '{"mode":"auto","autoDemotedFrom":"always","note":"free text"}',
      '.agent/speculation.json': '{broken',
      '.agent/subscaler.json': '{"on":true,"pair":"opus-sonnet","effort":"high"}',
      '.agent/_questions/open/2026-12-11_A-to-B_001.md': 'q',
      '.agent/_questions/open/README.md': 'readme',
      '.agent/_coordination/STATE.md': 's',
    });
    const { status: s } = await computeFolderStatus(t.dir, deps(join(t.dir, 'nohome')), {});
    assert.equal(s.adopted, 'confirmed');
    assert.deepEqual(s.adoptedWhy, ['seed-prompt', 'agents-marker']);
    assert.deepEqual(s.seed, { tier: 'Compact', language: 'Korean', version: 'v2.7.0', date: '2026-10-14', source: '.agent/seed_prompt.md#L3' });
    assert.deepEqual(s.harnessTier, { value: 'lean', basis: 'marker', source: 'AGENTS.md#L1' });
    assert.deepEqual(s.pace, { value: 'burst', basis: 'marker', source: 'AGENTS.md#L1' });
    assert.equal(s.edition.value, '2026.10.14');
    assert.deepEqual(s.toggles.superscalar, { value: 'auto', basis: 'marker', source: '.agent/superscalar.json', demotedFrom: 'always' });
    assert.deepEqual(s.toggles.speculation, { value: null, basis: 'invalid', source: '.agent/speculation.json' });
    assert.deepEqual(s.toggles.subscaler, { value: true, basis: 'marker', source: '.agent/subscaler.json', family: 'opus-sonnet', effort: 'high' });
    assert.ok(!JSON.stringify(s).includes('free text'), '마커 자유 텍스트는 옮기지 않아요');
    assert.equal(s.openQuestions, 1);
    assert.deepEqual(
      s.docs.filter((d) => d.exists).map((d) => d.rel),
      ['AGENTS.md', '.agent/rules.md', '.agent/_coordination/STATE.md'],
    );
  } finally {
    t.cleanup();
  }
});

test('골격만 → presumed · Corporate 로스터가 깨지면 토글은 모름', async () => {
  const t = tmp();
  try {
    writeTree(t.dir, { 'AGENTS.md': '# A', '.agent/rules.md': '# R', '.agent/corporate.json': '{bad' });
    const { status: s } = await computeFolderStatus(t.dir, deps(join(t.dir, 'nohome')), {});
    assert.equal(s.adopted, 'presumed');
    assert.deepEqual(s.adoptedWhy, ['skeleton']);
    assert.equal(s.toggles.superscalar.basis, 'unknown');
    assert.equal(s.toggles.speculation.basis, 'default', 'speculation은 Corporate와 무관');
    assert.deepEqual(s.corporate, { roster: 'invalid', resolver: null });
  } finally {
    t.cleanup();
  }
});

test('Corporate 조직 층 defaults → resolver 표지(마커가 이겨요)', async () => {
  const t = tmp();
  try {
    writeTree(t.dir, {
      'AGENTS.md': '# A',
      '.agent/corporate.json': { defaults: { pace: 'Proactive', superscalar: { mode: 'always' }, subscaler: { on: true } } },
      '.agent/speculation.json': '{"mode":"on"}',
    });
    const { status: s } = await computeFolderStatus(t.dir, deps(join(t.dir, 'nohome')), {});
    assert.deepEqual(s.pace, { value: 'proactive', basis: 'resolver', source: '.agent/corporate.json' });
    assert.equal(s.toggles.superscalar.value, 'always');
    assert.equal(s.toggles.superscalar.basis, 'resolver');
    assert.equal(s.toggles.subscaler.value, true);
    assert.equal(s.toggles.subscaler.basis, 'resolver');
    assert.equal(s.toggles.speculation.basis, 'marker');
  } finally {
    t.cleanup();
  }
});

test('계약 eg-status.json이 먼저 — 낡은 토글은 마커 직접 읽기로 바꾸고, 낡은 섹션에 stale 표지, 깨지면 직전 정상본', async () => {
  const t = tmp();
  try {
    const ssText = '{"mode":"auto"}';
    writeTree(t.dir, { 'AGENTS.md': '# A', '.agent/rules.md': '# R', '.agent/superscalar.json': ssText });
    const contract = {
      schema: 1,
      asOf: '2026-12-11T08:14:03Z',
      writer: { name: 'egstatus', version: '0.1.0' },
      adopted: 'confirmed',
      seed: { tier: 'Lite', language: 'English', version: 'v2.6.0', date: null, source: 'AGENTS.md#L1' },
      edition: { value: 'none', basis: 'marker', source: 'AGENTS.md#L1' },
      harnessTier: { value: 'active', basis: 'marker', source: 'AGENTS.md#L1' },
      pace: { value: null, basis: 'unknown', source: null },
      toggles: {
        superscalar: { value: 'always', basis: 'marker', source: '.agent/superscalar.json', demotedFrom: null },
        speculation: { value: 'off', basis: 'default', source: null },
        subscaler: { value: false, basis: 'default', source: null, family: null, effort: null },
      },
      corporate: { roster: 'absent', resolver: 'notRun' },
      boards: [],
      inputs: [
        { path: '.agent/superscalar.json', state: 'present', range: 'file', size: 99, mtimeMs: 1, sha256: normalizedHash('{"mode":"always"}', 'file'), feeds: ['toggles'] },
        { path: 'AGENTS.md', state: 'present', range: 'head:10', size: 3, mtimeMs: 1, sha256: normalizedHash('# A', 'head:10'), feeds: ['harnessTier', 'edition'] },
      ],
    };
    writeTree(t.dir, { '.agent/eg-status.json': contract });
    const memo = {};
    const d = deps(join(t.dir, 'nohome'));
    let { status: s } = await computeFolderStatus(t.dir, d, memo);
    assert.equal(s.origin, 'contract');
    assert.equal(s.contract.egStatus, 'present');
    assert.equal(s.contract.writer, 'egstatus@0.1.0');
    assert.deepEqual(s.adoptedWhy, ['contract']);
    assert.equal(s.seed?.tier, 'Lite');
    assert.equal(s.harnessTier.value, 'active');
    assert.equal(s.harnessTier.stale, undefined, 'AGENTS.md 해시가 같아 신선');
    assert.deepEqual(s.contract.staleSections, ['toggles']);
    assert.deepEqual(s.contract.replaced, ['toggles']);
    assert.equal(s.toggles.superscalar.value, 'auto', '낡은 토글은 마커를 직접 읽은 값');
    assert.equal(s.edition.value, 'none');
    // 계약이 깨지면 직전 정상본
    writeTree(t.dir, { '.agent/eg-status.json': '{broken' });
    ({ status: s } = await computeFolderStatus(t.dir, d, memo));
    assert.equal(s.contract.egStatus, 'last-good');
    assert.equal(s.origin, 'contract');
    // 더 새 스키마는 해석하지 않아요
    writeTree(t.dir, { '.agent/eg-status.json': { ...contract, schema: 2 } });
    ({ status: s } = await computeFolderStatus(t.dir, d, memo));
    assert.equal(s.contract.egStatus, 'newer-schema');
    assert.equal(s.origin, 'fallback');
  } finally {
    t.cleanup();
  }
});

test('플러그인 — EG 마켓만, 이 폴더 project 범위가 user보다 먼저, @eg-os면 판 힌트, installPath 없음', async () => {
  const t = tmp();
  try {
    const home = join(t.dir, 'home');
    const proj = join(t.dir, 'proj');
    writeTree(home, {
      'plugins/installed_plugins.json': {
        version: 2,
        plugins: {
          'constellation@estregenesis-plugins': [
            { scope: 'user', installPath: 'C:/secret/path', version: '0.3.47', gitCommitSha: 'abc' },
            { scope: 'project', projectPath: proj, installPath: 'C:/secret/p2', version: '0.3.40' },
          ],
          'superscalar@eg-os': [{ scope: 'user', installPath: 'C:/x', version: '1.2.0' }],
          'playwright@claude-plugins-official': [{ scope: 'user', installPath: 'C:/y', version: '1.0.0' }],
        },
      },
      'settings.json': { enabledPlugins: { 'superscalar@eg-os': false } },
    });
    writeTree(proj, { 'AGENTS.md': '# A', '.claude/settings.json': { enabledPlugins: { 'constellation@estregenesis-plugins': true } } });
    const { status: s } = await computeFolderStatus(proj, deps(home), {});
    assert.deepEqual(s.claudePlugins, [
      { name: 'constellation', marketplace: 'estregenesis-plugins', version: '0.3.40', scope: 'project', enabled: true },
      { name: 'superscalar', marketplace: 'eg-os', version: '1.2.0', scope: 'user', enabled: false },
    ]);
    assert.equal(s.edition.hint, 'egos');
    assert.ok(!JSON.stringify(s).includes('secret'));
    assert.ok(!JSON.stringify(s).includes('abc'));
  } finally {
    t.cleanup();
  }
});

test('board.json 계약 — 같은 기계면 열 수 있고, 다른 기계의 loopback 주소는 못 열어요(local 합류도)', async () => {
  const t = tmp();
  try {
    const decl = (tag: string | undefined) => ({
      schema: 1,
      kind: 'eg-board-declaration',
      asOf: '2026-12-11T09:30:00Z',
      writer: 'board-declare@0.1.0',
      ...(tag ? { machineTag: tag } : {}),
      own: { declaredAt: 'x', boardId: 'b', title: '보드', port: 8123, url: 'http://localhost:8123', primaryAgentId: 'main-agent', statePath: 'coord/state.json' },
      joins: [
        { id: 'hub', declaredAt: 'x', url: 'http://192.0.2.10:8200', role: 'peer', agentId: 'a' },
        { id: 'team', declaredAt: 'x', url: 'http://localhost:7900', role: 'local', agentId: 'w' },
      ],
    });
    writeTree(t.dir, { '.agent/board.json': decl(machineTagOf(HOST)), 'coord/state.json': '{"current":[{"title":"일 ck-ABCDEFGHIJKL"}],"planned":[],"done":[1,2],"decisions":[{"status":"open"},{"status":"resolved"}]}' });
    const d = deps(
      join(t.dir, 'nohome'),
      async (_port, path) => (path === '/api/whoami' ? { status: 200, body: '{"loginRequired":true,"operator":"kim","operatorCount":1}' } : { status: 401, body: '' }),
    );
    let { status: s } = await computeFolderStatus(t.dir, d, {});
    assert.equal(s.board.declared, 'contract');
    assert.equal(s.board.machine, 'same');
    assert.deepEqual(
      s.board.targets.map((x) => [x.id, x.openable, x.reason ?? null]),
      [
        ['own', true, null],
        ['hub', true, null],
        ['team', true, null],
      ],
    );
    assert.equal(s.board.own?.statePresent, true);
    assert.equal(s.board.own?.live, undefined, 'probe 없이는 재지 않아요');
    ({ status: s } = await computeFolderStatus(t.dir, d, {}, { probe: true }));
    assert.equal(s.board.own?.live?.loginRequired, true);
    assert.deepEqual(s.board.own?.digest?.counts, { current: 1, planned: 0, done: 2, decisionsOpen: 1 });
    assert.ok(!JSON.stringify(s).includes('ck-ABCDEFGHIJKL'), '제목도 가려요');
    assert.ok(!JSON.stringify(s).includes('kim'));
    // 다른 기계가 쓴 선언
    writeTree(t.dir, { '.agent/board.json': decl('0000000000000000') });
    ({ status: s } = await computeFolderStatus(t.dir, d, {}));
    assert.equal(s.board.machine, 'other');
    assert.deepEqual(
      s.board.targets.map((x) => [x.id, x.openable, x.reason ?? null]),
      [
        ['own', false, 'other-machine'],
        ['hub', true, null],
        ['team', false, 'other-machine'],
      ],
    );
    assert.equal(s.board.own?.statePresent, null);
    // machineTag 없음 → 미검증
    writeTree(t.dir, { '.agent/board.json': decl(undefined) });
    ({ status: s } = await computeFolderStatus(t.dir, d, {}));
    assert.equal(s.board.targets[0]?.reason, 'unverified-machine');
    // 보드 없음이 결정됨
    writeTree(t.dir, { '.agent/board.json': { schema: 1, kind: 'eg-board-declaration', asOf: 'x', writer: 'w@1', own: null, joins: [] } });
    ({ status: s } = await computeFolderStatus(t.dir, d, {}));
    assert.equal(s.board.declared, 'contract-none');
    assert.equal(s.board.used, false);
  } finally {
    t.cleanup();
  }
});

test('board.json에 키 모양 → 불신(distrusted), 탐지로 물러나요', async () => {
  const t = tmp();
  try {
    writeTree(t.dir, {
      '.agent/board.json': JSON.stringify({ schema: 1, kind: 'eg-board-declaration', own: null, joins: [{ id: 'x', url: 'http://h:1/?key=ck-SECRETSECRETSECRET', role: 'peer', agentId: 'a' }] }),
      'collab/collab.host': 'localhost:7878',
      'collab/inbox.log': '',
    });
    const { status: s } = await computeFolderStatus(t.dir, deps(join(t.dir, 'nohome')), {});
    assert.equal(s.board.declared, 'distrusted');
    assert.equal(s.board.targets[0]?.origin, 'http://localhost:7878');
    // 불신이면 탐지한 보드도 열지 않아요 — 편집 창(openableTargets)·띠·허브가 같은 답을 내요
    assert.ok(s.board.targets.length > 0 && s.board.targets.every((x) => x.openable === false));
    assert.ok(!JSON.stringify(s).includes('ck-'));
  } finally {
    t.cleanup();
  }
});

test('전체 계산 — 비밀 급 파일은 어느 폴더에 있어도 열지 않고, 허용 목록 밖은 시도도 안 해요', async () => {
  const t = tmp();
  try {
    const files: Record<string, string> = {
      'AGENTS.md': '<!-- eg-seed: tier=Compact; version=v2.7.0 -->',
      '.agent/rules.md': '# r',
      '.claude/settings.local.json': JSON.stringify({ env: { COLLAB_KEY: 'ck-SECRETSECRETSECRET' } }),
      'collab-self/server.cjs': '',
      'collab-self/state.json': '{}',
      'collab-self/backends.json': '{"boardTitle":"b"}',
      'collab/inbox.log': '',
      'collab/.collab-client.pid': '1',
    };
    for (const d of ['', '.agent/', 'collab-self/', 'collab/']) for (const n of SECRET_NAMES) files[`${d}${n}`] = '{"key":"ck-SECRETSECRETSECRET"}';
    writeTree(t.dir, files);
    const spy = spyOpens();
    let s;
    try {
      ({ status: s } = await computeFolderStatus(t.dir, deps(join(t.dir, 'nohome')), {}, { probe: true }));
    } finally {
      spy.stop();
    }
    assert.ok(spy.attempts.length > 0);
    assert.ok(spy.attempts.every((a) => a.allowed), JSON.stringify(spy.attempts.filter((a) => !a.allowed)));
    const opened = new Set(spy.attempts.map((a) => basename(a.path)));
    for (const n of SECRET_NAMES) assert.ok(!opened.has(n), `opened ${n}`);
    assert.ok(!JSON.stringify(s).includes('ck-'));
  } finally {
    t.cleanup();
  }
});

test('계약에 빠진 섹션(seed·toggles·corporate)은 «모름» — 마커 값을 계약 값처럼 내보내지 않아요', async () => {
  const t = tmp();
  try {
    writeTree(t.dir, {
      'AGENTS.md': '<!-- eg-seed: tier=Compact; version=v2.7.0 -->',
      '.agent/rules.md': '# R',
      '.agent/superscalar.json': '{"mode":"always"}',
      '.agent/eg-status.json': { schema: 1, adopted: 'confirmed', inputs: [] },
    });
    const { status: s } = await computeFolderStatus(t.dir, deps(join(t.dir, 'nohome')), {});
    assert.equal(s.origin, 'contract');
    assert.equal(s.seed, null);
    assert.equal(s.toggles.superscalar.value, null);
    assert.equal(s.toggles.superscalar.basis, 'unknown');
    assert.equal(s.toggles.speculation.basis, 'unknown');
    assert.equal(s.toggles.subscaler.basis, 'unknown');
    assert.equal(s.corporate, null);
    assert.deepEqual(s.contract.replaced, []);
    assert.equal(s.edition.basis, 'unknown');
  } finally {
    t.cleanup();
  }
});

/** 심볼릭 링크를 못 만드는 환경(Windows 권한)이면 false */
function trySymlink(target: string, path: string): boolean {
  try {
    symlinkSync(target, path, 'file');
    return true;
  } catch {
    return false;
  }
}

test('심볼릭 링크 마커 — 대상이 허용 목록이면 따라가고(AGENTS.md → CLAUDE.md 포함), 비밀 급 대상은 «있지만 못 읽음»', async (tc) => {
  const t = tmp();
  try {
    writeTree(t.dir, {
      'p1/CLAUDE.md': '<!-- eg-seed: tier=Compact; version=v2.7.0 -->',
      'p1/.agent/rules.md': '# R',
      'p2/.agent/rules.md': '# R',
      'p2/key.json': '{"k":"ck-SECRETSECRET"}',
    });
    if (!trySymlink(join(t.dir, 'p1', 'CLAUDE.md'), join(t.dir, 'p1', 'AGENTS.md'))) {
      tc.skip('symlink not permitted here');
      return;
    }
    trySymlink(join(t.dir, 'p2', 'key.json'), join(t.dir, 'p2', 'AGENTS.md'));
    const spy = spyOpens();
    let a;
    let b;
    try {
      a = (await computeFolderStatus(join(t.dir, 'p1'), deps(join(t.dir, 'nohome')), {})).status;
      b = (await computeFolderStatus(join(t.dir, 'p2'), deps(join(t.dir, 'nohome')), {})).status;
    } finally {
      spy.stop();
    }
    assert.equal(a.adopted, 'confirmed', '링크 대상의 시드 마커');
    assert.equal(a.seed?.version, 'v2.7.0');
    assert.equal(b.adopted, 'presumed', '못 읽어도 «있음»(none이 아니에요)');
    assert.ok(!spy.attempts.some((x) => x.allowed && basename(x.path) === 'key.json'));
    assert.ok(!JSON.stringify(b).includes('ck-'));
  } finally {
    t.cleanup();
  }
});

test('IPC 위생 — board.json statePath 폴더·탐지 폴더 이름·플러그인 이름도 safeText를 지나요', async () => {
  const t = tmp();
  try {
    const home = join(t.dir, 'home');
    const proj = join(t.dir, 'proj');
    writeTree(home, {
      'plugins/installed_plugins.json': { version: 2, plugins: { 'ck-abcdefgh1234@estregenesis-plugins': [{ scope: 'user', version: '1.0.0' }] } },
    });
    writeTree(proj, {
      'AGENTS.md': '# A',
      // 16자 미만이라 불신(looksSecret)까진 아니지만 키 모양(redact)은 가려야 해요
      '.agent/board.json': {
        schema: 1,
        kind: 'eg-board-declaration',
        own: { title: 'b', url: 'http://localhost:8123', statePath: 'ck-abcdefgh1234/state.json' },
        joins: [],
      },
    });
    const { status: s } = await computeFolderStatus(proj, deps(home), {});
    assert.equal(s.board.declared, 'contract');
    assert.equal(s.board.own?.dir, 'ck-<redacted>');
    assert.equal(s.claudePlugins?.[0]?.name, 'ck-<redacted>');
    assert.ok(!JSON.stringify(s).includes('abcdefgh1234'));

    // 탐지한 보드 폴더 이름(readdir)
    const p2 = join(t.dir, 'p2');
    writeTree(p2, {
      'collab-ck-abcdefgh1234/server.cjs': '',
      'collab-ck-abcdefgh1234/backends.json': { boardTitle: 't' },
      'collab-ck-abcdefgh1234/start.ps1': "$env:PORT = '27878'",
    });
    const { status: s2 } = await computeFolderStatus(p2, deps(home), {});
    assert.equal(s2.board.own?.dir, 'collab-ck-<redacted>', JSON.stringify(s2.board));
    assert.ok(!JSON.stringify(s2.board).includes('abcdefgh1234'));
  } finally {
    t.cleanup();
  }
});

test('IPC 위생 — 마커 직접 읽기의 raw(edition·harnessTier·pace)도 가려요(계약 경로와 같게)', async () => {
  const t = tmp();
  try {
    writeTree(t.dir, {
      'AGENTS.md': '<!-- eg-seed: tier=Compact; edition=' + 'sk' + '-ABCDEFGHIJKLMNOPQRSTUV; pace=\x1b[31m' + 'ck' + '-ZZZZZZZZZZZZZZZZZZ; harness-tier=' + 'uk' + '-QQQQQQQQQQQQ -->\n# A\n',
    });
    const { status: s } = await computeFolderStatus(t.dir, deps(join(t.dir, 'nohome')), {});
    for (const v of [s.edition, s.harnessTier, s.pace]) {
      assert.equal(v.basis, 'invalid', JSON.stringify(v));
      assert.ok(v.raw?.includes('<redacted>'), JSON.stringify(v));
      assert.ok(!/[\x00-\x1f\x7f]/.test(v.raw!), '제어 문자 없음');
    }
    const all = JSON.stringify(s);
    for (const k of ['ABCDEFGHIJKLMNOPQRSTUV', 'ZZZZZZZZZZZZZZZZZZ', 'QQQQQQQQQQQQ']) assert.ok(!all.includes(k), k);
  } finally {
    t.cleanup();
  }
});

test('IPC 위생 — 탐지한 합류 주소에 키 모양 host면 버려요(collab.host·join-collab pid 이름·기동 스크립트)', async () => {
  const t = tmp();
  const KEY = 'ck-abcdefghijklmnopqrst';
  try {
    writeTree(t.dir, {
      'AGENTS.md': '# A',
      'collab-a/collab.host': `${KEY}:7878`,
      'collab-a/inbox.log': '',
      'collab-a/bridge.pid': '1',
      [`collab-b/.join-collab.me.${KEY}_7878.pid`]: '1',
      'collab-c/start.sh': `export COLLAB_HOST=${KEY}:7979\n`,
      'collab-d/collab.host': 'localhost:7171',
    });
    const { status: s } = await computeFolderStatus(t.dir, deps(join(t.dir, 'nohome')), {});
    assert.equal(s.board.declared, 'detected', JSON.stringify(s.board));
    const all = JSON.stringify(s);
    assert.ok(!all.includes('abcdefghijklmnopqrst'), all);
    const joins = s.board.joins;
    assert.ok(joins.some((j) => j.origin === 'http://localhost:7171'), '평범한 주소는 그대로');
    const a = joins.find((j) => j.dir === 'collab-a');
    assert.ok(a, 'collab.host가 버려져도 브리지 폴더 규칙으로 «주소 모르는 합류»');
    assert.equal(a.origin, null);
    const b = joins.find((j) => j.dir === 'collab-b');
    assert.ok(b);
    assert.equal(b.origin, null);
    const bt = s.board.targets.find((x) => x.id === b.id);
    assert.equal(bt?.openable, false);
    assert.equal(bt?.reason, 'no-url', '주소 모름 = 못 열어요');
    assert.ok(!joins.some((j) => j.dir === 'collab-c'), '키 모양 스크립트 주소는 합류로 세지 않아요');
  } finally {
    t.cleanup();
  }
});

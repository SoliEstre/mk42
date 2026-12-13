// Claude 설정 좁은 추출(U1)과 probe 바인딩 — 7개 이름만, 명령 안 대입이 env 블록을 이기고, 레지스트리 라우팅은 stop-hook 사본만.
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { bindingFromHook, channelFiles, commandAssignments, expandPath, probeBindings } from '../../src/eg/bindings.ts';
import { clearSettingsCache, extractNarrow, PROBE_ENV_NAMES } from '../../src/eg/claudeSettings.ts';
import { spyOpens, tmp, writeTree } from './helpers.ts';

const FAKE_SECRET = 'ck-FAKESECRETFAKESECRET1234';

test('좁은 추출 — enabledPlugins 키, env 7개 이름, pre-send-probe Stop 훅만', () => {
  const n = extractNarrow(
    JSON.stringify({
      enabledPlugins: { 'constellation@estregenesis-plugins': true, 'x@y': false, 'bad@z': 'yes' },
      env: { INBOX_PATH: 'collab/inbox.log', CONSTELLATION_AGENT_ID: 'eg-agent', COLLAB_KEY: FAKE_SECRET, ANTHROPIC_API_KEY: FAKE_SECRET, PROBE_RUNAWAY_BYTES: 1000 },
      permissions: { allow: ['Bash(*)'] },
      hooks: {
        Stop: [{ matcher: '*', hooks: [{ type: 'command', command: 'node stop-hook/pre-send-probe.cjs --rearm' }, { type: 'command', command: 'echo other' }] }],
        PreToolUse: [{ hooks: [{ type: 'command', command: 'node pre-send-probe.cjs' }] }],
      },
      apiKeyHelper: FAKE_SECRET,
    }),
    'local',
  )!;
  assert.deepEqual([...n.enabledPlugins], [
    ['constellation@estregenesis-plugins', true],
    ['x@y', false],
  ]);
  assert.deepEqual(n.env, { INBOX_PATH: 'collab/inbox.log', CONSTELLATION_AGENT_ID: 'eg-agent', PROBE_RUNAWAY_BYTES: '1000' });
  assert.deepEqual(n.probeHooks, ['node stop-hook/pre-send-probe.cjs --rearm']);
  assert.ok(!JSON.stringify({ ...n, enabledPlugins: [...n.enabledPlugins] }).includes(FAKE_SECRET));
  for (const k of Object.keys(n.env)) assert.ok((PROBE_ENV_NAMES as readonly string[]).includes(k));
});

test('명령 안 대입 — POSIX·cmd set·set "…"·PowerShell $env:', () => {
  const names = ['INBOX_PATH', 'CURSOR_FILE_PATH', 'SELF_AGENT_ID'] as const;
  assert.deepEqual(commandAssignments('INBOX_PATH="$CLAUDE_PROJECT_DIR/collab/a-inbox.log" CURSOR_FILE_PATH=x/.c SELF_AGENT_ID=a node p.cjs', names), {
    INBOX_PATH: '$CLAUDE_PROJECT_DIR/collab/a-inbox.log',
    CURSOR_FILE_PATH: 'x/.c',
    SELF_AGENT_ID: 'a',
  });
  assert.deepEqual(commandAssignments('set INBOX_PATH=C:\\x\\in.log&& set "SELF_AGENT_ID=b" && node p.cjs', names), { INBOX_PATH: 'C:\\x\\in.log', SELF_AGENT_ID: 'b' });
  assert.deepEqual(commandAssignments("$env:INBOX_PATH='c/in.log'; $env:SELF_AGENT_ID=\"z\"; node p.cjs", names), { INBOX_PATH: 'c/in.log', SELF_AGENT_ID: 'z' });
});

test('$CLAUDE_PROJECT_DIR 세 형식 + 상대 경로는 폴더 기준', () => {
  const f = resolve('/proj');
  assert.equal(expandPath('$CLAUDE_PROJECT_DIR/a.log', f), resolve(f, 'a.log'));
  assert.equal(expandPath('${CLAUDE_PROJECT_DIR}/a.log', f), resolve(f, 'a.log'));
  assert.equal(expandPath('%CLAUDE_PROJECT_DIR%/a.log', f), resolve(f, 'a.log'));
  assert.equal(expandPath('"collab/b.log"', f), resolve(f, 'collab/b.log'));
});

test('Stop 훅 → 바인딩: 명령 대입이 env 블록을 이기고, stop-hook 경로면 registry 라우팅', () => {
  const f = resolve('/proj');
  const b = bindingFromHook(
    'INBOX_PATH="$CLAUDE_PROJECT_DIR/collab/eg-inbox.log" CURSOR_FILE_PATH="$CLAUDE_PROJECT_DIR/collab/.eg-cursor" node "$CLAUDE_PROJECT_DIR/EstreGenesis/constellation/reference/runtime/stop-hook/pre-send-probe.cjs" --rearm',
    f,
    { INBOX_PATH: 'wrong.log', CONSTELLATION_AGENT_ID: 'eg-agent', PROBE_RUNAWAY_BYTES: '1000', LAST_SURFACED_CURSOR: '7' },
  )!;
  assert.equal(b.inbox, resolve(f, 'collab/eg-inbox.log'));
  assert.equal(b.cursorFile, resolve(f, 'collab/.eg-cursor'));
  assert.equal(b.self, 'eg-agent', 'env 블록의 CONSTELLATION_AGENT_ID가 SELF 대신');
  assert.equal(b.routing, 'registry');
  assert.equal(b.rearm, true);
  assert.equal(b.runawayBytes, 1000);
  assert.equal(b.cursorValue, 7);
});

test('Stop 훅 — INBOX_PATH가 없으면 원본 기본값(<script>/../../collab/inbox.log)', () => {
  const f = resolve('/proj');
  const b = bindingFromHook('node "$CLAUDE_PROJECT_DIR/rt/stop-hook/pre-send-probe.cjs"', f, {})!;
  assert.equal(b.inbox, resolve(f, 'rt/collab/inbox.log'));
  assert.equal(b.cursorFile, resolve(f, 'rt/collab/.last-surfaced-cursor'));
  assert.equal(b.rearm, false);
  const plugin = bindingFromHook('node "${CLAUDE_PLUGIN_ROOT}/hooks/pre-send-probe.cjs" --rearm', f, {});
  assert.equal(plugin, undefined, '플러그인 루트는 풀 수 없어요');
});

test('probeBindings — 설정 세 겹(사용자 < 프로젝트 < 로컬), 플러그인 훅은 routing none, 가짜 비밀은 어디에도 없어요', async () => {
  const t = tmp();
  clearSettingsCache();
  try {
    const home = join(t.dir, 'home', '.claude');
    const proj = join(t.dir, 'proj');
    writeTree(home, {
      'settings.json': { enabledPlugins: { 'constellation@estregenesis-plugins': true }, env: { SELF_AGENT_ID: 'user-self', OTHER_TOKEN: FAKE_SECRET } },
    });
    writeTree(proj, {
      '.claude/settings.json': { env: { INBOX_PATH: 'collab/plugin-inbox.log' } },
      '.claude/settings.local.json': {
        env: { CONSTELLATION_AGENT_ID: 'eg-agent', COLLAB_KEY: FAKE_SECRET },
        hooks: { Stop: [{ hooks: [{ type: 'command', command: 'INBOX_PATH=collab/a-inbox.log node stop-hook/pre-send-probe.cjs --rearm' }] }] },
      },
    });
    const logs: string[] = [];
    const spy = spyOpens();
    let bs;
    try {
      bs = await probeBindings(proj, { claudeDir: home });
    } finally {
      spy.stop();
    }
    assert.equal(bs.length, 2);
    const hook = bs.find((b) => b.source === 'hook')!;
    assert.equal(hook.inbox, join(proj, 'collab', 'a-inbox.log'));
    assert.equal(hook.routing, 'registry');
    assert.equal(hook.self, 'user-self', 'SELF_AGENT_ID가 CONSTELLATION_AGENT_ID보다 먼저(probe와 같아요)');
    const plugin = bs.find((b) => b.source === 'plugin')!;
    assert.equal(plugin.inbox, join(proj, 'collab', 'plugin-inbox.log'));
    assert.equal(plugin.routing, 'none');
    assert.ok(!JSON.stringify(bs).includes(FAKE_SECRET));
    assert.ok(!logs.join('\n').includes(FAKE_SECRET));
    // 가드는 부른 경로와 진짜 경로(realpath)가 다르면 진짜 경로도 한 번 더 기록해요 — %TEMP%가 8.3 짧은 이름(C:\Users\RUNNER~1)인
    // 환경(GitHub Actions)에서는 같은 파일이 두 이름으로 남아요. 진짜 경로로 맞추고(Windows는 대소문자 무시) 같은 파일은 한 번만 세요
    const realKey = (p: string) => {
      const r = realpathSync.native(p);
      return process.platform === 'win32' ? r.toLowerCase() : r;
    };
    const opened = [...new Set(spy.attempts.map((a) => a.path).filter((p) => /settings/.test(p)).map(realKey))].sort();
    assert.deepEqual(
      opened,
      [join(home, 'settings.json'), join(proj, '.claude', 'settings.json'), join(proj, '.claude', 'settings.local.json')].map(realKey).sort(),
    );
    assert.ok(spy.attempts.every((a) => a.purpose === 'settings' || a.allowed));
  } finally {
    t.cleanup();
  }
});

test('channelFiles — join-collab·join-local·local-bridge·Mark42 브리지', async () => {
  const t = tmp();
  try {
    writeTree(t.dir, {
      'lb/inbox.jsonl': '',
      'lb/outbox.jsonl': '',
      'mk/inbox.jsonl': '',
      'mk/outbox.jsonl': '',
      'mk/outbox.cursor': '0',
    });
    const jc = await channelFiles(join(t.dir, 'c', 'eg-agent-inbox.log'));
    assert.equal(jc.kind, 'join-collab');
    assert.equal(jc.agentId, 'eg-agent');
    assert.equal(jc.outbox, join(t.dir, 'c', 'eg-agent-outbox.jsonl'));
    assert.deepEqual(jc.outCursors, [join(t.dir, 'c', 'eg-agent-outbox.jsonl.cursor'), join(t.dir, 'c', '.eg-agent-outbox-cursor')]);
    assert.equal(jc.undelivered, join(t.dir, 'c', 'eg-agent-undelivered.jsonl'));
    const jl = await channelFiles(join(t.dir, 'c', 'local-obs.log'));
    assert.equal(jl.kind, 'join-local');
    assert.deepEqual(jl.outCursors, [join(t.dir, 'c', '.local-obs-outbox-cursor')]);
    assert.equal((await channelFiles(join(t.dir, 'lb', 'inbox.jsonl'))).kind, 'local-bridge');
    const mk = await channelFiles(join(t.dir, 'mk', 'inbox.jsonl'));
    assert.equal(mk.kind, 'bridge-dir');
    assert.deepEqual(mk.outCursors, [join(t.dir, 'mk', 'outbox.cursor')]);
  } finally {
    t.cleanup();
  }
});

test('Git Bash 꼴 경로 — ~ · $HOME · ${HOME} · %USERPROFILE% → 홈, (win32) /c/… → C:/…, 따옴표 벗기기', () => {
  const f = resolve('/proj');
  const home = resolve('/home-x');
  assert.equal(expandPath('~/collab/a.log', f, 'win32', home), resolve(home, 'collab/a.log'));
  assert.equal(expandPath('$HOME/collab/a.log', f, 'linux', home), resolve(home, 'collab/a.log'));
  assert.equal(expandPath('"${HOME}/collab/a.log"', f, 'linux', home), resolve(home, 'collab/a.log'));
  assert.equal(expandPath('%USERPROFILE%\\collab\\a.log', f, 'win32', home), resolve(home, 'collab/a.log'));
  assert.equal(expandPath('~other/a.log', f, 'linux', home), resolve(f, '~other/a.log'), '다른 사용자 홈(~name)은 풀지 않아요');
  if (process.platform === 'win32') {
    assert.equal(expandPath('/c/Dev/x/inbox.log', f, 'win32', home), resolve('C:/Dev/x/inbox.log'));
    assert.equal(expandPath("'/d/collab/inbox.log'", f, 'win32', home), resolve('D:/collab/inbox.log'));
    assert.equal(expandPath('/cx/a.log', f, 'win32', home), resolve('/cx/a.log'), '한 글자 드라이브만');
  } else {
    assert.equal(expandPath('/c/Dev/x/inbox.log', f, 'linux', home), '/c/Dev/x/inbox.log', 'win32가 아니면 그대로');
  }
});

test('runaway 상한 — stop-hook 사본만 있어요(플러그인 사본은 runawayGuard false)', () => {
  const f = resolve('/proj');
  const hook = bindingFromHook('INBOX_PATH=a.log node rt/stop-hook/pre-send-probe.cjs', f, {});
  assert.equal(hook?.runawayGuard, true);
  const pluginCopy = bindingFromHook('INBOX_PATH=a.log node plugins/constellation/hooks/pre-send-probe.cjs', f, {});
  assert.equal(pluginCopy?.runawayGuard, false);
  assert.equal(pluginCopy?.routing, 'none');
});

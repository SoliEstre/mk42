// EG 읽기 길목 — 레지스트리 이름(AGENT_SESSIONS_PATH), Claude 대화·세션 자리 거부, 링크 마커 대상 규칙.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { addPrivateRoots, isAllowed, linkTargetAllowed, openGuarded, readGuarded } from '../../src/eg/fsGuard.ts';
import { spyOpens, tmp, writeTree } from './helpers.ts';

const R = (...p: string[]) => resolve('/w', ...p);

test("'registry' — 아무 *.json 이름(AGENT_SESSIONS_PATH)이되 거부 목록·*.local.json은 그대로 막아요", () => {
  assert.ok(isAllowed(R('reg', 'sessions.json'), 'registry'));
  assert.ok(isAllowed(R('.agent-sessions.json'), 'registry'));
  for (const n of ['key.json', 'access.json', 'ws-keys.json', 'operators.json', 'observer.a.local.json', 'sessions.txt', 'token.json'])
    assert.ok(!isAllowed(R('reg', n), 'registry'), n);
  assert.ok(!isAllowed(R('reg', 'sessions.json'), 'channel'), "'channel'은 여전히 .agent-sessions.json만");
});

test('Claude 대화 원문·세션 자리(.claude/projects·sessions)는 설정이 가리켜도 열지 않아요 — 더한 뿌리도', () => {
  assert.ok(!isAllowed(R('home', '.claude', 'projects', 'c--x', 'abc.jsonl'), 'channel'));
  assert.ok(!isAllowed(R('home', '.CLAUDE', 'Sessions', 'x.log'), 'channel'));
  assert.ok(isAllowed(R('home', '.claude', 'settings.json'), 'settings'));
  assert.ok(isAllowed(R('proj', 'collab', 'inbox.log'), 'channel'));
  const custom = R('cfg-dir-x');
  addPrivateRoots([join(custom, 'projects')]);
  assert.ok(!isAllowed(join(custom, 'projects', 'p', 'a.jsonl'), 'channel'));
  assert.ok(isAllowed(join(custom, 'other', 'a.jsonl'), 'channel'));
});

test('링크 마커 대상 — 허용 목록 대상·AGENTS.md → CLAUDE.md만, 비밀 급·다른 목적은 따라가지 않아요', () => {
  assert.ok(linkTargetAllowed(R('p', 'AGENTS.md'), R('shared', 'AGENTS.md'), 'marker'));
  assert.ok(linkTargetAllowed(R('p', 'AGENTS.md'), R('p', 'CLAUDE.md'), 'marker'));
  assert.ok(linkTargetAllowed(R('p', '.agent', 'rules.md'), R('q', '.agent', 'rules.md'), 'marker'));
  assert.ok(!linkTargetAllowed(R('p', 'AGENTS.md'), R('p', 'key.json'), 'marker'));
  assert.ok(!linkTargetAllowed(R('p', '.agent', 'rules.md'), R('p', 'CLAUDE.md'), 'marker'), 'CLAUDE.md 예외는 AGENTS.md 링크만');
  assert.ok(!linkTargetAllowed(R('p', 'AGENTS.md'), R('.secrets', 'CLAUDE.md'), 'marker'));
  assert.ok(!linkTargetAllowed(R('c', 'inbox.log'), R('d', 'inbox.log'), 'channel'));
});

/** 폴더 링크 — Windows는 정션(관리자 권한 없이 돼요), 그 밖은 심볼릭 링크 */
function linkDir(target: string, path: string): void {
  symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
}

test('중간 폴더 정션·링크로 Claude 대화 자리를 돌아가지 못해요 — 읽기·꼬리 열기 둘 다, 진짜 경로로 다시 봐요', async () => {
  const t = tmp();
  try {
    writeTree(t.dir, { 'home/.claude/projects/c--x/abc.jsonl': '{"secret":1}\n', 'proj/collab/inbox.log': 'ok\n' });
    linkDir(join(t.dir, 'home', '.claude', 'projects'), join(t.dir, 'proj', 'x'));
    const via = join(t.dir, 'proj', 'x', 'c--x', 'abc.jsonl');
    assert.ok(isAllowed(via, 'channel'), '이름만 보면 통과해요(그래서 진짜 경로를 다시 봐야 해요)');
    const spy = spyOpens();
    try {
      const r = await readGuarded(via, 'channel', { maxBytes: 1024 });
      assert.deepEqual(r, { ok: false, why: 'denied' });
      assert.equal(await openGuarded(via, 'channel'), undefined);
      assert.ok(spy.attempts.some((a) => !a.allowed && /[\\/]\.claude[\\/]projects[\\/]/.test(a.path)), '진짜 경로 거부가 spy에 남아요');
    } finally {
      spy.stop();
    }
    // 평범한 파일은 그대로 읽어요
    const ok = await readGuarded(join(t.dir, 'proj', 'collab', 'inbox.log'), 'channel', { maxBytes: 1024 });
    assert.ok(ok.ok && ok.text === 'ok\n');
    const fh = await openGuarded(join(t.dir, 'proj', 'collab', 'inbox.log'), 'channel');
    assert.ok(fh);
    await fh.close();
    // 정션 아래라도 거부 자리가 아니면 읽어요(.agent가 다른 자리로 이어져도 마커를 읽을 수 있게)
    writeTree(t.dir, { 'shared/agentdocs/rules.md': '# r' });
    linkDir(join(t.dir, 'shared', 'agentdocs'), join(t.dir, 'proj', '.agent'));
    const m = await readGuarded(join(t.dir, 'proj', '.agent', 'rules.md'), 'marker', { maxBytes: 1024 });
    assert.ok(m.ok && m.text === '# r');
  } finally {
    t.cleanup();
  }
});

test('8.3 짧은 이름(CLAUDE~1)으로도 Claude 대화 자리를 돌아가지 못해요', { skip: process.platform !== 'win32' }, async (c) => {
  const t = tmp();
  try {
    writeTree(t.dir, { '.claude/projects/c--x/abc.jsonl': '{"secret":1}\n' });
    const short = join(t.dir, 'CLAUDE~1', 'projects', 'c--x', 'abc.jsonl');
    if (!existsSync(short)) return c.skip('이 볼륨은 8.3 이름을 만들지 않아요');
    assert.ok(isAllowed(short, 'channel'), '이름만 보면 통과해요');
    assert.deepEqual(await readGuarded(short, 'channel', { maxBytes: 1024 }), { ok: false, why: 'denied' });
    assert.equal(await openGuarded(short, 'channel'), undefined);
  } finally {
    t.cleanup();
  }
});

/** 8.3 짧은 이름 — `dir /x`에서 찾아요(8.3이 꺼진 볼륨이면 undefined) */
function shortNameOf(dir: string, longName: string): string | undefined {
  try {
    const out = execFileSync('cmd.exe', ['/d', '/c', 'dir', '/x', dir], { encoding: 'utf8', windowsHide: true });
    for (const line of out.split(/\r?\n/)) {
      if (!line.trimEnd().endsWith(` ${longName}`)) continue;
      const m = /\s([A-Z0-9_~$!#%&'()@^`{}-]+~\d+(?:\.[A-Z0-9_~$!#%&'()@^`{}-]{1,3})?)\s+\S/.exec(line);
      if (m) return m[1];
    }
  } catch {
    // dir 실패 = 모름
  }
  return undefined;
}

test('마지막 칸 8.3 별칭(TRANSC~1.LOG)으로 허용 목록을 돌아가지 못해요 — 진짜 이름 transcript.logs는 허용 밖', { skip: process.platform !== 'win32' }, async (c) => {
  const t = tmp();
  try {
    writeTree(t.dir, { 'transcript.logs': 'hi\n', 'inbox.log': 'ok\n', 'agents.md': '# a' });
    const sn = shortNameOf(t.dir, 'transcript.logs');
    if (!sn || !existsSync(join(t.dir, sn))) return c.skip('이 볼륨은 8.3 이름을 만들지 않아요');
    const short = join(t.dir, sn);
    assert.ok(isAllowed(short, 'channel'), `이름만 보면 통과해요(${sn})`);
    assert.equal(isAllowed(join(t.dir, 'transcript.logs'), 'channel'), false, '진짜 이름은 허용 밖');
    const spy = spyOpens();
    try {
      assert.deepEqual(await readGuarded(short, 'channel', { maxBytes: 1024 }), { ok: false, why: 'denied' });
      assert.equal(await openGuarded(short, 'channel'), undefined);
      assert.ok(spy.attempts.some((a) => !a.allowed && a.path.toLowerCase().endsWith('transcript.logs')), '진짜 경로 거부가 spy에 남아요');
    } finally {
      spy.stop();
    }
    // 대소문자만 다른 이름은 그대로 읽어요(AGENTS.md ↔ 디스크의 agents.md)
    const up = await readGuarded(join(t.dir, 'INBOX.LOG'), 'channel', { maxBytes: 1024 });
    assert.ok(up.ok && up.text === 'ok\n', up.ok ? up.text : up.why);
    const ag = await readGuarded(join(t.dir, 'AGENTS.md'), 'marker', { maxBytes: 1024 });
    assert.ok(ag.ok && ag.text === '# a', ag.ok ? ag.text : ag.why);
  } finally {
    t.cleanup();
  }
});

test('더한 뿌리(CLAUDE_CONFIG_DIR)가 정션이면 진짜 자리도 막아요', async () => {
  const t = tmp();
  try {
    writeTree(t.dir, { 'real-cfg/projects/p/a.jsonl': 'x\n', 'real-cfg/other/a.jsonl': 'y\n' });
    linkDir(join(t.dir, 'real-cfg'), join(t.dir, 'cfg-link'));
    addPrivateRoots([join(t.dir, 'cfg-link', 'projects'), join(t.dir, 'cfg-link', 'sessions')]);
    assert.deepEqual(await readGuarded(join(t.dir, 'real-cfg', 'projects', 'p', 'a.jsonl'), 'channel', { maxBytes: 1024 }), { ok: false, why: 'denied' });
    assert.deepEqual(await readGuarded(join(t.dir, 'cfg-link', 'projects', 'p', 'a.jsonl'), 'channel', { maxBytes: 1024 }), { ok: false, why: 'denied' });
    const other = await readGuarded(join(t.dir, 'cfg-link', 'other', 'a.jsonl'), 'channel', { maxBytes: 1024 });
    assert.ok(other.ok && other.text === 'y\n');
  } finally {
    t.cleanup();
  }
});

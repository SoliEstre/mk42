import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { CAPABILITY_OPEN_PIPELINE, ErrorCode, PINNED_PROMPT_MAX, PINNED_SESSION_PROMPTS_MAX, PROTOCOL_VERSION, RpcError, RpcPeer } from '@mark42/protocol';
import { normalizePath } from '@mark42/protocol/paths';
import { Registry } from '../src/registry.ts';
import { DaemonCore, HUB_THEME_FILE, PipeServer } from '../src/server.ts';
import { roleWorkspacePath } from '../src/workspaces.ts';
import {
  connectPipe,
  delay,
  fakeLauncher,
  FakeIndexer,
  memoryChannelPair,
  sequenceIds,
  tempDir,
  uniquePipeName,
  until,
  wrapPeer,
  type SpawnCall,
  type TestClient,
} from './helpers.ts';

interface Ctx {
  home: string;
  project: string;
  pipe: string;
  core: DaemonCore;
  server: PipeServer;
  registry: Registry;
  calls: SpawnCall[];
  claude: FakeIndexer;
  codex: FakeIndexer;
  clients: TestClient[];
  cleanup: () => void;
}

async function setup(): Promise<Ctx> {
  const t = tempDir();
  const home = join(t.dir, 'home');
  const project = join(t.dir, 'proj');
  mkdirSync(project, { recursive: true });
  const registry = await Registry.load(home);
  const calls: SpawnCall[] = [];
  const claude = new FakeIndexer('claude');
  const codex = new FakeIndexer('codex');
  const core = new DaemonCore({
    home,
    registry,
    indexers: [claude, codex],
    launcher: fakeLauncher(home, () => registry.settings, calls),
    newId: sequenceIds(),
    stateDebounceMs: 20,
    resumeGapMs: 0,
  });
  await core.start();
  const server = new PipeServer();
  const pipe = uniquePipeName();
  await server.listen(pipe);
  server.attachCore(core);
  return { home, project, pipe, core, server, registry, calls, claude, codex, clients: [], cleanup: t.cleanup };
}

async function teardown(ctx: Ctx): Promise<void> {
  for (const c of ctx.clients) c.close();
  await ctx.server.close();
  await ctx.core.close();
  ctx.cleanup();
}

async function client(ctx: Ctx): Promise<TestClient> {
  const c = await connectPipe(ctx.pipe);
  ctx.clients.push(c);
  return c;
}

let ctx: Ctx;
before(async () => {
  ctx = await setup();
});
after(async () => {
  await teardown(ctx);
});

test('hello: a window on its own role workspace gets the current managed keys (window title); other workspaces are left alone', async () => {
  const slotId = 's-title1';
  const folder = join(ctx.project, 'title-refresh');
  mkdirSync(folder, { recursive: true });
  const wsFile = roleWorkspacePath({ home: ctx.home, role: 'agent-claude', folderPath: folder, slotId });
  mkdirSync(join(wsFile, '..'), { recursive: true });
  const { writeFileSync } = await import('node:fs');
  // 옛 판이 쓴 파일: 옛 제목 틀 + 사용자 설정
  writeFileSync(wsFile, JSON.stringify({ folders: [{ path: folder }], settings: { 'window.title': '[Mk42 Claude] old', 'editor.fontSize': 15 } }));
  const other = join(ctx.project, 'mine.code-workspace');
  writeFileSync(other, JSON.stringify({ folders: [{ path: folder }], settings: { 'window.title': 'user title' } }));

  const a = await client(ctx);
  await a.hello({ role: 'agent-claude', slotId, folderPath: folder, workspaceFile: wsFile });
  await until(() => (JSON.parse(readFileSync(wsFile, 'utf8')) as { settings: Record<string, unknown> }).settings['window.title'] !== '[Mk42 Claude] old', 2000, 'workspace refreshed');
  const s = (JSON.parse(readFileSync(wsFile, 'utf8')) as { settings: Record<string, unknown> }).settings;
  assert.match(String(s['window.title']), /\$\{mark42Session\}/);
  assert.equal(s['editor.fontSize'], 15, 'user settings kept');

  const b = await client(ctx);
  await b.hello({ role: 'agent-claude', slotId: 's-title2', folderPath: folder, workspaceFile: other });
  await delay(100);
  assert.equal((JSON.parse(readFileSync(other, 'utf8')) as { settings: Record<string, unknown> }).settings['window.title'], 'user title', 'not our role workspace');
});

test('pipe: single instance — second listen on the same pipe gets EADDRINUSE', async () => {
  const other = new PipeServer();
  await assert.rejects(other.listen(ctx.pipe), (e: NodeJS.ErrnoException) => e.code === 'EADDRINUSE');
});

test('hello: protocol mismatch is rejected, valid hello assigns windowId', async () => {
  const c = await client(ctx);
  await assert.rejects(
    c.request('hello', { protocolVersion: PROTOCOL_VERSION + 1, window: { role: 'hub', pid: 1, appVersion: 'x', extensions: [] } }),
    (e: RpcError) => e.code === ErrorCode.ProtocolMismatch,
  );
  const r = await c.hello({ role: 'hub' });
  assert.equal(r.protocolVersion, PROTOCOL_VERSION);
  assert.ok(r.windowId);
  const list = await c.request('windows.list', {});
  assert.ok(list.some((w) => w.windowId === r.windowId && w.role === 'hub'));
});

test('folders: add (validated), list, remove; state.changed reaches hub', async () => {
  const hub = await client(ctx);
  await hub.hello({ role: 'hub' });
  await assert.rejects(
    hub.request('folders.add', { path: join(ctx.project, 'missing') }),
    (e: RpcError) => e.code === ErrorCode.InvalidPath,
  );
  const f = await hub.request('folders.add', { path: ctx.project + '\\' });
  assert.equal(f.path, normalizePath(ctx.project));
  assert.equal(f.label, 'proj');
  const again = await hub.request('folders.add', { path: ctx.project.toUpperCase() });
  assert.equal(again.id, f.id, 'same folder (case-insensitive on Windows) is not duplicated');
  assert.equal((await hub.request('folders.list', {})).length, 1);
  const changed = await hub.waitFor('state.changed', (p) => p.topics.includes('folders'));
  assert.ok(changed.topics.includes('folders'));
  await assert.rejects(hub.request('folders.remove', { folderId: 'nope' }), (e: RpcError) => e.code === ErrorCode.NotFound);
  await hub.request('folders.remove', { folderId: f.id });
  assert.equal((await hub.request('folders.list', {})).length, 0);
});

test('state.changed also reaches editor windows (their 세션 tab), not un-hello’d connections', async () => {
  const editor = await client(ctx);
  await editor.hello({ role: 'editor', folderPath: join(ctx.project, 'other-editor-folder') });
  const bare = await client(ctx);
  await bare.request('windows.list', {});
  ctx.core.markChanged('pinned');
  await editor.waitFor('state.changed', (p) => p.topics.includes('pinned'));
  await delay(60);
  assert.ok(!bare.notifications.some((n) => n.method === 'state.changed'));
});

test('$/bootResume is forwarded to onBootResume (false when not wired)', async () => {
  const c = await client(ctx);
  assert.deepEqual(await c.peer.request('$/bootResume', { remote: true }), { accepted: false });
});

test('window.open: new session → slot workspace launch → pending delivered on hello → sessionBound → focus', async () => {
  const hub = await client(ctx);
  await hub.hello({ role: 'hub' });
  ctx.calls.length = 0;

  const r = await hub.request('window.open', { folderPath: ctx.project, role: 'agent-claude', newSession: true });
  assert.equal(r.status, 'launched');
  assert.ok(r.slotId);
  const slotId = r.slotId!;
  const wsFile = roleWorkspacePath({ home: ctx.home, role: 'agent-claude', folderPath: ctx.project, slotId });
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.calls[0]!.command, 'C:\\Fake\\Code.exe');
  assert.equal(ctx.calls[0]!.args.at(-1), wsFile);
  assert.deepEqual(ctx.calls[0]!.args.slice(0, 2), ['--disable-extension', 'openai.chatgpt']);
  const ws = JSON.parse(readFileSync(wsFile, 'utf8'));
  assert.equal(ws.settings['mark42.slotId'], slotId);
  assert.equal(ws.settings['mark42.role'], 'agent-claude');
  assert.ok(ctx.registry.data.slots.some((s) => s.slotId === slotId && !s.sessionId));

  // 새 창의 확장이 붙어요
  const agent = await client(ctx);
  const hello = await agent.hello({ role: 'agent-claude', slotId, folderPath: ctx.project, workspaceFile: wsFile });
  assert.equal(hello.sessionId, undefined, 'new session: nothing to remember yet');
  const open = await agent.waitFor('agent.openSession');
  assert.equal(open.newSession, true);
  assert.equal(open.agent, 'claude');
  assert.equal(open.sessionId, undefined);
  assert.equal(open.autoSend, false);
  assert.ok(open.requestId);

  // 세션 ID가 정해짐
  const seen = hub.notifications.length;
  agent.peer.notify('window.sessionBound', { agent: 'claude', sessionId: 'sess-1' });
  await until(() => ctx.registry.data.slots.find((s) => s.slotId === slotId)?.sessionId === 'sess-1', 2000, 'slot bound');
  await until(
    () => hub.notifications.slice(seen).some((n) => n.method === 'state.changed'),
    2000,
    'state.changed after sessionBound',
  );
  await ctx.registry.flush();
  const onDisk = JSON.parse(readFileSync(ctx.registry.file, 'utf8'));
  assert.equal(onDisk.slots.find((s: { slotId: string }) => s.slotId === slotId).sessionId, 'sess-1');

  // 같은 세션 열기 → 기존 창 포커스 (같은 워크스페이스, 같은 버전으로 다시 실행)
  ctx.calls.length = 0;
  const f = await hub.request('window.open', { folderPath: ctx.project, role: 'agent-claude', sessionId: 'sess-1' });
  assert.equal(f.status, 'focused');
  assert.equal(f.windowId, hello.windowId);
  assert.equal(f.slotId, slotId);
  await delay(20);
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.calls[0]!.args.at(-1), wsFile);
  assert.equal(agent.notifications.filter((n) => n.method === 'agent.openSession').length, 1, 'plain focus sends no openSession');

  // window.reportResult
  await agent.request('window.reportResult', { requestId: open.requestId, ok: true, detail: 'filled' });
  assert.equal(ctx.core.reportedResult(open.requestId)?.ok, true);

  // 창이 닫히면 목록에서 빠져요
  agent.close();
  await until(() => !ctx.core.windows().some((w) => w.windowId === hello.windowId), 2000, 'window removed');
  const wins = await hub.request('windows.list', {});
  assert.ok(!wins.some((w) => w.windowId === hello.windowId));

  // 확장 호스트만 다시 시작(«확장 다시 시작»): 세션을 모르는 채 다시 hello → 슬롯의 세션을 돌려받고, 재개 요청은 없어요
  const again = await client(ctx);
  const rehello = await again.hello({ role: 'agent-claude', slotId, folderPath: ctx.project, workspaceFile: wsFile });
  assert.equal(rehello.sessionId, 'sess-1', 'hello returns the slot session');
  await delay(20);
  assert.equal(again.notifications.filter((n) => n.method === 'agent.openSession').length, 0, 'no resume request on re-hello');
  again.close();
});

test('window.open: existing session without window → new slot bound to session; reopen reuses the slot', async () => {
  const hub = await client(ctx);
  await hub.hello({ role: 'hub' });
  ctx.calls.length = 0;
  const r = await hub.request('window.open', { folderPath: ctx.project, role: 'agent-codex', sessionId: 'thread-7' });
  assert.equal(r.status, 'launched');
  const slotId = r.slotId!;
  assert.equal(ctx.registry.data.slots.find((s) => s.slotId === slotId)?.sessionId, 'thread-7');
  assert.deepEqual(ctx.calls[0]!.args.slice(0, 2), ['--disable-extension', 'anthropic.claude-code']);

  // 창이 뜨기 전에 다시 열어도 같은 슬롯
  const r2 = await hub.request('window.open', { folderPath: ctx.project, role: 'agent-codex', sessionId: 'thread-7' });
  assert.equal(r2.slotId, slotId);

  const agent = await client(ctx);
  const hello = await agent.hello({ role: 'agent-codex', slotId, folderPath: ctx.project });
  assert.equal(hello.sessionId, 'thread-7', 'hello returns the session filled from the slot');
  const open = await agent.waitFor('agent.openSession');
  assert.equal(open.sessionId, 'thread-7');
  assert.equal(open.agent, 'codex');
  await delay(30);
  assert.equal(agent.notifications.filter((n) => n.method === 'agent.openSession').length, 1, 'queued once per slot');

  const wins = await hub.request('windows.list', {});
  assert.equal(wins.find((w) => w.windowId === hello.windowId)?.sessionId, 'thread-7', 'session filled from slot');
  agent.close();
});

test('window.open: an Antigravity session opens in its own slot window with Claude and Codex disabled (D56)', async () => {
  const hub = await client(ctx);
  await hub.hello({ role: 'hub' });
  ctx.calls.length = 0;
  const sid = 'b7c1d2e3-0000-4000-8000-000000000002';
  const r = await hub.request('window.open', { folderPath: ctx.project, role: 'agent-antigravity', sessionId: sid });
  assert.equal(r.status, 'launched');
  const slotId = r.slotId!;
  const slot = ctx.registry.data.slots.find((s) => s.slotId === slotId);
  assert.deepEqual([slot?.agent, slot?.sessionId], ['antigravity', sid]);
  assert.deepEqual(ctx.calls[0]!.args.slice(0, 4), ['--disable-extension', 'anthropic.claude-code', '--disable-extension', 'openai.chatgpt']);
  assert.ok(!ctx.calls[0]!.args.includes('google.google-antigravity'), 'its own extension stays on');
  const wsFile = roleWorkspacePath({ home: ctx.home, role: 'agent-antigravity', folderPath: ctx.project, slotId });
  assert.equal(ctx.calls[0]!.args.at(-1), wsFile);
  assert.equal(JSON.parse(readFileSync(wsFile, 'utf8')).settings['mark42.role'], 'agent-antigravity');

  const agent = await client(ctx);
  const hello = await agent.hello({ role: 'agent-antigravity', slotId, folderPath: ctx.project });
  assert.equal(hello.sessionId, sid);
  const open = await agent.waitFor('agent.openSession');
  assert.deepEqual([open.agent, open.sessionId], ['antigravity', sid]);
  agent.close();
});

test('window.claimSession: first window binds, a second window gets ok:false, after the holder leaves the claim succeeds', async () => {
  const hub = await client(ctx);
  await hub.hello({ role: 'hub' });
  const sid = 'c1aa0000-0000-4000-8000-0000000000c1';
  const folder = join(ctx.project, 'claim');
  mkdirSync(folder, { recursive: true });

  const createdAt = new Date().toISOString();
  await ctx.registry.update((d) => {
    d.slots.push(
      { slotId: 's-claim-a', folderPath: normalizePath(folder), agent: 'antigravity', createdAt },
      { slotId: 's-claim-b', folderPath: normalizePath(folder), agent: 'antigravity', createdAt },
    );
  });
  const a = await client(ctx);
  const ha = await a.hello({ role: 'agent-antigravity', slotId: 's-claim-a', folderPath: folder });
  const b = await client(ctx);
  const hb = await b.hello({ role: 'agent-antigravity', slotId: 's-claim-b', folderPath: folder });

  const seen = hub.notifications.length;
  assert.deepEqual(await a.request('window.claimSession', { agent: 'antigravity', sessionId: sid }), { ok: true });
  assert.equal(ctx.core.windows().find((w) => w.windowId === ha.windowId)?.sessionId, sid);
  await until(() => ctx.registry.data.slots.find((s) => s.slotId === 's-claim-a')?.sessionId === sid, 2000, 'slot a bound');
  await until(() => hub.notifications.slice(seen).some((n) => n.method === 'state.changed'), 2000, 'state.changed after claim');
  // 같은 창이 다시 집어도 ok(자기 것)
  assert.deepEqual(await a.request('window.claimSession', { agent: 'antigravity', sessionId: sid }), { ok: true });

  // 다른 창 — 거절, 첫 창은 그대로
  assert.deepEqual(await b.request('window.claimSession', { agent: 'antigravity', sessionId: sid }), { ok: false });
  await delay(30);
  assert.equal(ctx.core.windows().find((w) => w.windowId === hb.windowId)?.sessionId, undefined);
  assert.equal(ctx.core.windows().find((w) => w.windowId === ha.windowId)?.sessionId, sid);
  assert.equal(ctx.registry.data.slots.find((s) => s.slotId === 's-claim-a')?.sessionId, sid);
  assert.equal(ctx.registry.data.slots.find((s) => s.slotId === 's-claim-b')?.sessionId, undefined);

  // 같은 id라도 다른 에이전트 창이 쥔 건 막지 않아요 — 역할이 다른 창은 아예 거절(InvalidParams)
  await assert.rejects(
    b.request('window.claimSession', { agent: 'claude', sessionId: sid }),
    (e: RpcError) => e.code === ErrorCode.InvalidParams,
  );
  await assert.rejects(
    hub.request('window.claimSession', { agent: 'antigravity', sessionId: sid }),
    (e: RpcError) => e.code === ErrorCode.InvalidParams,
  );
  await assert.rejects(
    b.request('window.claimSession', { agent: 'antigravity', sessionId: '../x' }),
    (e: RpcError) => e.code === ErrorCode.InvalidParams,
  );
  await assert.rejects(
    b.request('window.claimSession', { agent: 'gemini' as never, sessionId: sid }),
    (e: RpcError) => e.code === ErrorCode.InvalidParams,
  );

  // 쥔 창이 닫히면 다른 창이 집을 수 있어요(슬롯 매핑도 옮겨 가요)
  a.close();
  await until(() => !ctx.core.windows().some((w) => w.windowId === ha.windowId), 2000, 'holder removed');
  assert.deepEqual(await b.request('window.claimSession', { agent: 'antigravity', sessionId: sid }), { ok: true });
  assert.equal(ctx.core.windows().find((w) => w.windowId === hb.windowId)?.sessionId, sid);
  await until(() => ctx.registry.data.slots.find((s) => s.slotId === 's-claim-b')?.sessionId === sid, 2000, 'slot b bound');
  assert.equal(ctx.registry.data.slots.find((s) => s.slotId === 's-claim-a')?.sessionId, undefined, 'one session, one slot');
  b.close();
});

test('window.open: invalid role / missing folder', async () => {
  const c = await client(ctx);
  await assert.rejects(
    c.request('window.open', { folderPath: ctx.project, role: 'nope' as never }),
    (e: RpcError) => e.code === ErrorCode.InvalidParams,
  );
  await assert.rejects(
    c.request('window.open', { folderPath: join(ctx.project, 'zzz'), role: 'editor' }),
    (e: RpcError) => e.code === ErrorCode.InvalidPath,
  );
});

test('editor.route: queues until editor hello, then forwards directly', async () => {
  const c = await client(ctx);
  ctx.calls.length = 0;
  const r1 = await c.request('editor.route', { folderPath: ctx.project, uri: 'file:///a.ts', kind: 'file', selection: { startLine: 3 } });
  const r2 = await c.request('editor.route', { folderPath: ctx.project, uri: 'https://example.com', kind: 'web' });
  assert.equal(r1.status, 'launched');
  assert.equal(r2.status, 'launched');
  assert.equal(ctx.calls.length, 1, 'second route while launching does not relaunch');
  const edFile = roleWorkspacePath({ home: ctx.home, role: 'editor', folderPath: ctx.project });
  assert.equal(ctx.calls[0]!.args.at(-1), edFile);
  assert.deepEqual(ctx.calls[0]!.args.slice(0, 4), [
    '--disable-extension',
    'anthropic.claude-code',
    '--disable-extension',
    'openai.chatgpt',
  ]);

  const editor = await client(ctx);
  await editor.hello({ role: 'editor', folderPath: ctx.project.toLowerCase(), workspaceFile: edFile });
  const first = await editor.waitFor('editor.openUri');
  assert.equal(first.uri, 'file:///a.ts');
  assert.deepEqual(first.selection, { startLine: 3 });
  const second = await editor.waitFor('editor.openUri', (p) => p.kind === 'web');
  assert.equal(second.uri, 'https://example.com');

  const r3 = await c.request('editor.route', { folderPath: ctx.project, uri: 'file:///b.md', kind: 'preview' });
  assert.equal(r3.status, 'forwarded');
  const third = await editor.waitFor('editor.openUri', (p) => p.uri === 'file:///b.md');
  assert.equal(third.kind, 'preview');

  const w = await c.request('window.open', { folderPath: ctx.project, role: 'editor' });
  assert.equal(w.status, 'focused');
  editor.close();
});

test('sessions.list: aggregates indexers, filters cwd/agent/subagents, applies live status and limit', async () => {
  const other = join(ctx.project, '..', 'other');
  ctx.claude.sessions = [
    { agent: 'claude', id: 'c1', cwd: ctx.project.toUpperCase(), updatedAt: '2026-10-17T03:00:00.000Z' },
    { agent: 'claude', id: 'c2', cwd: other, updatedAt: '2026-10-17T05:00:00.000Z' },
  ];
  ctx.codex.sessions = [
    { agent: 'codex', id: 'x1', cwd: ctx.project, updatedAt: '2026-10-17T04:00:00.000Z' },
    { agent: 'codex', id: 'x2', cwd: ctx.project, updatedAt: '2026-10-17T06:00:00.000Z', isSubagent: true, parentId: 'x1' },
  ];
  ctx.claude.liveSessions = [{ agent: 'claude', sessionId: 'c1', cwd: ctx.project, status: 'busy' }];
  const c = await client(ctx);
  const all = await c.request('sessions.list', {});
  assert.deepEqual(all.map((s) => s.id), ['c2', 'x1', 'c1']);
  const mine = await c.request('sessions.list', { cwd: ctx.project, includeSubagents: true });
  assert.deepEqual(mine.map((s) => s.id), ['x2', 'x1', 'c1']);
  assert.equal(mine.find((s) => s.id === 'c1')?.status, 'busy');
  const codexOnly = await c.request('sessions.list', { agent: 'codex', cwd: ctx.project });
  assert.deepEqual(codexOnly.map((s) => s.id), ['x1']);
  const limited = await c.request('sessions.list', { limit: 1 });
  assert.deepEqual(limited.map((s) => s.id), ['c2']);
  await assert.rejects(c.request('sessions.list', { folderId: 'unknown' }), (e: RpcError) => e.code === ErrorCode.NotFound);

  // 인덱서 읽기 실패: 보통은 빈 목록으로 버티고, strict면 오류(묶기가 실패를 빈 폴더로 오해하지 않게)
  const realList = ctx.codex.list.bind(ctx.codex);
  ctx.codex.list = async () => {
    throw new Error('database is locked');
  };
  try {
    assert.deepEqual(await c.request('sessions.list', { agent: 'codex', cwd: ctx.project }), []);
    await assert.rejects(
      c.request('sessions.list', { agent: 'codex', cwd: ctx.project, strict: true }),
      (e: RpcError) => e.code === ErrorCode.InternalError,
    );
  } finally {
    ctx.codex.list = realList;
  }

  // 인덱서 변경 → sessions 토픽
  const hub = await client(ctx);
  await hub.hello({ role: 'hub' });
  ctx.claude.onChange?.();
  const ch = await hub.waitFor('state.changed', (p) => p.topics.includes('sessions'));
  assert.ok(ch.topics.includes('sessions'));
  ctx.claude.sessions = [];
  ctx.codex.sessions = [];
  ctx.claude.liveSessions = [];
});

test('pinned: upsert generates id and defaults, update keeps fields, remove', async () => {
  const c = await client(ctx);
  const p = await c.request('pinned.upsert', {
    folderPath: ctx.project,
    agent: 'claude',
    sessionId: 'sess-9',
    settings: { effort: 'high' },
    resumePrompt: '이어서 해 주세요',
    autoSend: true,
    enabled: true,
    order: 5,
  });
  assert.ok(p.id);
  const q = await c.request('pinned.upsert', { ...p, label: 'main', enabled: false });
  assert.equal(q.id, p.id);
  assert.equal(q.label, 'main');
  assert.equal(q.enabled, false);
  assert.deepEqual(q.settings, { effort: 'high' });
  assert.equal((await c.request('pinned.list', {})).length, 1);
  // 내 그룹: 다듬어 넣고(제어 문자·앞뒤 공백 빼고, 60자), 안 보내면 그대로, 빈 문자열이면 빼요
  const g = await c.request('pinned.upsert', { ...q, group: `  일\u0007상 ${'x'.repeat(80)}` });
  assert.equal(g.group, `일상 ${'x'.repeat(57)}`);
  assert.equal((await c.request('pinned.upsert', { ...q, label: 'main2' })).group, g.group);
  const { group: _g, ...noGroup } = g;
  assert.equal((await c.request('pinned.upsert', { ...noGroup, group: '' })).group, undefined);
  // 빠진 값: 판 기본값(공개판 — 자동 전송 끔, 기본 재개 프롬프트), 부팅 재개(enabled)는 꺼요
  const bare = await c.request('pinned.upsert', { folderPath: ctx.project, agent: 'claude', sessionId: 'sess-10' } as never);
  assert.equal(bare.autoSend, false);
  const defaults = await c.request('pinned.defaults', {});
  assert.equal(bare.resumePrompt, defaults.resumePrompt);
  assert.ok(defaults.knownPrompts.includes(defaults.resumePrompt));
  assert.equal(bare.enabled, false);
  await c.request('pinned.remove', { pinnedId: bare.id });
  await assert.rejects(
    c.request('pinned.upsert', { ...p, agent: 'gpt' as never }),
    (e: RpcError) => e.code === ErrorCode.InvalidParams,
  );
  // D56: Antigravity 세션도 고정해요(설정은 그대로 담기만 — 되살리는 설정은 없어요)
  const ag = await c.request('pinned.upsert', { folderPath: ctx.project, agent: 'antigravity', sessionId: 'b7c1d2e3-0000-4000-8000-000000000001' } as never);
  assert.equal(ag.agent, 'antigravity');
  await c.request('pinned.remove', { pinnedId: ag.id });
  await c.request('pinned.remove', { pinnedId: p.id });
  assert.equal((await c.request('pinned.list', {})).length, 0);
  await assert.rejects(c.request('pinned.remove', { pinnedId: p.id }), (e: RpcError) => e.code === ErrorCode.NotFound);
});

test('pinned: session-resume prompts are sanitized (ids, duplicates, caps, empty text) and the default must exist', async () => {
  const c = await client(ctx);
  const long = 'y'.repeat(PINNED_PROMPT_MAX + 50);
  const many = Array.from({ length: PINNED_SESSION_PROMPTS_MAX + 5 }, (_, i) => ({ id: `m${i}`, text: `t${i}` }));
  // 옛 기록(필드 없음)도 그대로 유효해요
  const p = await c.request('pinned.upsert', { folderPath: ctx.project, agent: 'claude', sessionId: 'sp-1', settings: {} } as never);
  assert.equal(p.sessionPrompts, undefined);
  assert.equal(p.sessionPromptDefault, undefined);

  const q = await c.request('pinned.upsert', {
    ...p,
    sessionPrompts: [
      { id: 'a', text: ' 첫째 \n', extra: 1 },
      { id: 'a', text: 'dup id' },
      { id: 'bad id!', text: 'x' },
      { id: 'b', text: '   ' },
      { id: 'c', text: long },
      { id: 'd', text: 42 },
      'junk',
      { id: 'e'.repeat(41), text: 'too long id' },
    ],
    sessionPromptDefault: 'c',
  } as never);
  assert.deepEqual(q.sessionPrompts, [
    { id: 'a', text: ' 첫째 \n' },
    { id: 'c', text: 'y'.repeat(PINNED_PROMPT_MAX) },
  ]);
  assert.equal(q.sessionPromptDefault, 'c');
  // 안 보내면 그대로(옛 통합 창이 보내는 기록에는 없어요)
  const { sessionPrompts: _sp, sessionPromptDefault: _sd, ...oldHub } = q;
  const kept = await c.request('pinned.upsert', { ...oldHub, label: 'old hub edit' });
  assert.deepEqual(kept.sessionPrompts, q.sessionPrompts);
  assert.equal(kept.sessionPromptDefault, 'c');
  // 목록에서 기본값이 빠지면 기본값도 빠져요(«프롬프트 없음»)
  const r = await c.request('pinned.upsert', { ...kept, sessionPrompts: [{ id: 'a', text: 'x' }] } as never);
  assert.equal(r.sessionPromptDefault, undefined);
  // 없는 id를 기본값으로 → 빼요, '' → 빼요
  assert.equal((await c.request('pinned.upsert', { ...r, sessionPromptDefault: 'zz' } as never)).sessionPromptDefault, undefined);
  const withDef = await c.request('pinned.upsert', { ...r, sessionPromptDefault: 'a' } as never);
  assert.equal(withDef.sessionPromptDefault, 'a');
  assert.equal((await c.request('pinned.upsert', { ...withDef, sessionPromptDefault: '' } as never)).sessionPromptDefault, undefined);
  // 개수 상한, 빈 목록이면 필드를 빼요
  const capped = await c.request('pinned.upsert', { ...r, sessionPrompts: many } as never);
  assert.equal(capped.sessionPrompts?.length, PINNED_SESSION_PROMPTS_MAX);
  const cleared = await c.request('pinned.upsert', { ...capped, sessionPrompts: [] } as never);
  assert.equal(cleared.sessionPrompts, undefined);
  // 부팅 재개 프롬프트도 같은 길이 상한
  assert.equal((await c.request('pinned.upsert', { ...cleared, resumePrompt: long })).resumePrompt.length, PINNED_PROMPT_MAX);
  // 저장된 기록(pinned.list)에도 같은 모양
  const listed = (await c.request('pinned.list', {})).find((x) => x.id === p.id)!;
  assert.equal(listed.sessionPrompts, undefined);
  await c.request('pinned.remove', { pinnedId: p.id });
});

test('unknown method → MethodNotFound; autostart without backend → NotFound', async () => {
  const c = await client(ctx);
  await assert.rejects(c.peer.request('nope.method', {}), (e: RpcError) => e.code === ErrorCode.MethodNotFound);
  await assert.rejects(c.request('autostart.get', {}), (e: RpcError) => e.code === ErrorCode.NotFound);
  await assert.rejects(c.peer.request('$/openHub', {}), (e: RpcError) => e.code === ErrorCode.NotFound);
});

test('theme: the hub follows the most recently focused window that reported its theme; bad colors are dropped', async () => {
  const hub = await client(ctx);
  await hub.hello({ role: 'hub' });
  assert.deepEqual(await hub.request('theme.get', {}), {}, 'nothing reported yet');
  const a = await client(ctx);
  await a.hello({ role: 'editor', folderPath: join(ctx.project, 'theme-a') });
  const b = await client(ctx);
  await b.hello({ role: 'editor', folderPath: join(ctx.project, 'theme-b') });

  a.peer.notify('window.theme', { kind: 'dark', name: 'A', colors: { foreground: '#AAAAAA', 'input.border': 'red' } });
  await hub.waitFor('state.changed', (p) => p.topics.includes('theme'));
  assert.deepEqual(await hub.request('theme.get', {}), { theme: { kind: 'dark', name: 'A', colors: { foreground: '#aaaaaa' } } });

  b.peer.notify('window.theme', { kind: 'light', name: 'B', colors: {} });
  await delay(30);
  assert.equal((await hub.request('theme.get', {})).theme?.name, 'B', 'neither focused yet: the newer report');

  a.peer.notify('window.status', { focused: true });
  await delay(30);
  assert.equal((await hub.request('theme.get', {})).theme?.name, 'A', 'focus moved to A: the hub follows A');

  a.peer.notify('window.theme', { kind: 'purple', colors: {} }); // unknown kind: ignored
  await delay(30);
  assert.equal((await hub.request('theme.get', {})).theme?.name, 'A');

  const bare = await client(ctx); // not hello'd: cannot set the theme
  bare.peer.notify('window.theme', { kind: 'light', name: 'X', colors: {} });
  await delay(30);
  assert.equal((await hub.request('theme.get', {})).theme?.name, 'A');

  // a window that only connects later (daemon restart, background agent window) does not take over from the focused one
  const late = await client(ctx);
  await late.hello({ role: 'editor', folderPath: join(ctx.project, 'theme-late') });
  late.peer.notify('window.status', { focused: false });
  late.peer.notify('window.theme', { kind: 'light', name: 'Late', colors: {} });
  await delay(30);
  assert.equal((await hub.request('theme.get', {})).theme?.name, 'A');

  // the followed window closes: the hub picks again among the rest
  b.peer.notify('window.status', { focused: true });
  await delay(30);
  assert.equal((await hub.request('theme.get', {})).theme?.name, 'B');
  b.close();
  await delay(60);
  assert.equal((await hub.request('theme.get', {})).theme?.name, 'A', 'B gone: back to A (focused before)');
});

test('theme: the last synced theme is kept on disk — a restarted daemon (reboot) shows it before any window reports', async () => {
  const own = await setup();
  const freshCore = (registry: Registry) =>
    new DaemonCore({
      home: own.home,
      registry,
      indexers: [new FakeIndexer('claude'), new FakeIndexer('codex')],
      launcher: fakeLauncher(own.home, () => registry.settings, []),
      newId: sequenceIds(),
      stateDebounceMs: 20,
      resumeGapMs: 0,
    });
  try {
    const w = await client(own);
    await w.hello({ role: 'editor', folderPath: join(own.project, 'theme-keep') });
    w.peer.notify('window.theme', { kind: 'light', name: 'Kept', colors: { foreground: '#123456' } });
    await until(() => own.core.hubTheme?.name === 'Kept');
    await own.core.close(); // waits for the file write
    const file = join(own.home, HUB_THEME_FILE);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { kind: 'light', name: 'Kept', colors: { foreground: '#123456' } });

    const again = freshCore(own.registry);
    assert.equal(again.hubTheme, undefined, 'nothing before start');
    await again.start();
    assert.deepEqual(again.hubTheme, { kind: 'light', name: 'Kept', colors: { foreground: '#123456' } });
    await again.close();

    // a broken or hand-edited file is checked like a window report: bad colors dropped, a bad kind means no theme
    writeFileSync(file, JSON.stringify({ kind: 'dark', name: 'Hand', colors: { foreground: '#ABCDEF', 'input.border': 'url(x)' } }));
    const hand = freshCore(own.registry);
    await hand.start();
    assert.deepEqual(hand.hubTheme, { kind: 'dark', name: 'Hand', colors: { foreground: '#abcdef' } });
    await hand.close();
    for (const text of ['{not json', JSON.stringify({ kind: 'purple', colors: {} })]) {
      writeFileSync(file, text);
      const bad = freshCore(own.registry);
      await bad.start();
      assert.equal(bad.hubTheme, undefined, `ignored: ${text}`);
      await bad.close();
    }
  } finally {
    for (const c of own.clients) c.close();
    await own.server.close();
    await own.core.close();
    own.cleanup();
  }
});

test('extensions: checkUpdates without an updater is empty; an installed update is announced to attached windows', async () => {
  const w = await client(ctx);
  await w.hello({ role: 'agent-claude', folderPath: join(ctx.project, 'upd') });
  assert.deepEqual(await w.request('extensions.checkUpdates', {}), { updates: [] });
  const got = w.waitFor('extensions.updated', (p) => p.ids.includes('openai.chatgpt'));
  ctx.core.notifyExtensionsUpdated(['openai.chatgpt']);
  assert.deepEqual(await got, { ids: ['openai.chatgpt'] });
});

// ---- 재개 열기 파이프라인(2026-12-11): 전경 차례·단계 알림·hello 기다리기

/** 옵션을 바꾼 코어(메모리 채널) */
async function laneCore(extra: Partial<ConstructorParameters<typeof DaemonCore>[0]> = {}, o: { tweakLauncher?: (l: ReturnType<typeof fakeLauncher>) => void } = {}) {
  const t = tempDir();
  const home = join(t.dir, 'home');
  const project = join(t.dir, 'proj');
  mkdirSync(project, { recursive: true });
  const registry = await Registry.load(home);
  const calls: SpawnCall[] = [];
  const launcher = fakeLauncher(home, () => registry.settings, calls);
  o.tweakLauncher?.(launcher);
  const core = new DaemonCore({
    home,
    registry,
    indexers: [new FakeIndexer('claude'), new FakeIndexer('codex')],
    launcher,
    newId: sequenceIds(),
    stateDebounceMs: 20,
    resumeGapMs: 0,
    ...extra,
  });
  const clients: TestClient[] = [];
  const attach = () => {
    const [a, b] = memoryChannelPair();
    core.attach(new RpcPeer(a), 'pipe');
    const c = wrapPeer(new RpcPeer(b));
    clients.push(c);
    return c;
  };
  return {
    core,
    registry,
    project,
    calls,
    attach,
    async close() {
      for (const c of clients) c.close();
      await core.close();
      t.cleanup();
    },
  };
}

test('window.foregroundTurn: granted at once when free, serialized between windows, never focuses; release / report / disconnect free it', async () => {
  const c = await laneCore();
  try {
    const a = c.attach();
    await a.hello({ role: 'agent-claude', slotId: 'sa', folderPath: c.project });
    const b = c.attach();
    await b.hello({ role: 'agent-claude', slotId: 'sb', folderPath: c.project });
    const d = c.attach();
    await d.hello({ role: 'agent-claude', slotId: 'sd', folderPath: c.project });
    const before = c.calls.length;
    assert.deepEqual(await a.request('window.foregroundTurn', { requestId: 'ra', focused: false }), { granted: true });
    let bGot: unknown;
    const bTurn = b.request('window.foregroundTurn', { requestId: 'rb', focused: true }).then((r) => (bGot = r));
    await delay(30);
    assert.equal(bGot, undefined, 'b waits while a types');
    a.peer.notify('window.foregroundRelease', { requestId: 'ra' });
    await bTurn;
    assert.deepEqual(bGot, { granted: true });
    // 결과 보고가 b의 차례를 풀어요
    let dGot: unknown;
    const dTurn = d.request('window.foregroundTurn', { requestId: 'rd', focused: true }).then((r) => (dGot = r));
    await delay(20);
    assert.equal(dGot, undefined);
    await b.request('window.reportResult', { requestId: 'rb', ok: true, detail: 'send; steps 1, sent 1; verified 1' });
    await dTurn;
    assert.deepEqual(dGot, { granted: true });
    // 연결이 끊기면 d의 차례가 풀려요
    d.close();
    await until(() => c.core.foregroundLane.snapshot().holds.length === 0, 2000, 'released on disconnect');
    assert.equal(c.calls.length, before, 'the daemon never relaunches/focuses for a turn');
    await assert.rejects(a.request('window.foregroundTurn', { requestId: 'x'.repeat(65), focused: true }), (e: RpcError) => e.code === ErrorCode.InvalidParams);
  } finally {
    await c.close();
  }
});

test('window.foregroundTurn: a turn not granted within the server wait is withdrawn ({granted:false}, no phantom hold later)', async () => {
  const c = await laneCore({ foregroundTurnWaitMs: 40 });
  try {
    const a = c.attach();
    await a.hello({ role: 'agent-claude', slotId: 'sa', folderPath: c.project });
    const b = c.attach();
    await b.hello({ role: 'agent-claude', slotId: 'sb', folderPath: c.project });
    assert.deepEqual(await a.request('window.foregroundTurn', { requestId: 'ra', focused: true }), { granted: true });
    assert.deepEqual(await b.request('window.foregroundTurn', { requestId: 'rb', focused: true }), { granted: false });
    assert.deepEqual(c.core.foregroundLane.snapshot().waiting, [], 'the waiter left the queue');
    a.peer.notify('window.foregroundRelease', { requestId: 'ra' });
    await until(() => c.core.foregroundLane.snapshot().holds.length === 0, 2000, 'released');
    await delay(20);
    assert.deepEqual(c.core.foregroundLane.snapshot(), { holds: [], waiting: [] }, 'b never gets a late hold');
  } finally {
    await c.close();
  }
});

test('window.foregroundRelease only drops the sender’s own holds (another window or the resume loop keeps theirs)', async () => {
  const c = await laneCore();
  try {
    const a = c.attach();
    await a.hello({ role: 'agent-claude', slotId: 'sa', folderPath: c.project });
    const b = c.attach();
    await b.hello({ role: 'agent-claude', slotId: 'sb', folderPath: c.project });
    const spawn = await c.core.foregroundLane.acquireShared('spawn', { requestId: 'rb' }, 10_000); // 재개 루프의 띄우기 차례
    assert.deepEqual(await b.request('window.foregroundTurn', { requestId: 'rb', focused: true }), { granted: true });
    a.peer.notify('window.foregroundRelease', { requestId: 'rb' }); // 다른 창이 b의 requestId로
    await delay(20);
    assert.equal(c.core.foregroundLane.snapshot().holds.length, 2, 'b’s key turn and the spawn hold stay');
    b.peer.notify('window.foregroundRelease', { requestId: 'rb' });
    await until(() => c.core.foregroundLane.snapshot().holds.length === 1, 2000, 'b released its own turn');
    assert.deepEqual(c.core.foregroundLane.snapshot().holds, [{ kind: 'spawn', requestId: 'rb' }]);
    spawn();
  } finally {
    await c.close();
  }
});

test('resume focus: the focus hold lasts until the slow focus relaunch finishes (past FOCUS_HOLD_MS), then the grace', async () => {
  const gate: { open?: () => void } = {};
  const opened = new Promise<void>((r) => (gate.open = r));
  let focusLaunches = 0;
  const c = await laneCore(
    { resumeResultTimeoutMs: 50 },
    {
      tweakLauncher: (l) => {
        const realLaunch = l.launch.bind(l);
        l.launch = async (req) => {
          if (req.exactVersion) {
            focusLaunches++;
            await opened; // 다시 실행 준비가 오래 걸려요
          }
          return realLaunch(req);
        };
      },
    },
  );
  try {
    const ctl = c.attach();
    const pin = await ctl.request('pinned.upsert', { folderPath: c.project, agent: 'claude', sessionId: 'held-1', settings: {} } as never);
    const holder = c.attach();
    await holder.hello({ role: 'agent-claude', slotId: 'sx', folderPath: c.project, sessionId: 'held-1' });
    const other = c.attach();
    await other.hello({ role: 'agent-claude', slotId: 'sy', folderPath: c.project });
    await ctl.request('resume.sessions', { items: [{ pinnedId: pin.id, prompt: 'none' }] });
    await until(() => focusLaunches === 1, 2000, 'focus relaunch started');
    let got: unknown;
    const turn = other.request('window.foregroundTurn', { requestId: 'ro', focused: true }).then((r) => (got = r));
    await delay(1_700); // FOCUS_HOLD_MS(1.5초)를 넘겨도
    assert.equal(got, undefined, 'no key turn while the focus relaunch is still running');
    gate.open!();
    await delay(200);
    assert.equal(got, undefined, 'the grace after the relaunch still holds');
    await turn;
    assert.deepEqual(got, { granted: true });
  } finally {
    await c.close();
  }
});

test('resume focus on a slot-bound window: an old window (no pipeline capability) is focused at once, a pipeline window waits for the focus turn', async () => {
  let focusLaunches = 0;
  const c = await laneCore(
    {},
    {
      tweakLauncher: (l) => {
        const realLaunch = l.launch.bind(l);
        l.launch = async (req) => {
          if (req.exactVersion) focusLaunches++;
          return realLaunch(req);
        };
      },
    },
  );
  try {
    const hub = c.attach();
    await hub.hello({ role: 'hub' });
    // 슬롯 둘을 띄우고 창이 붙은 뒤에 슬롯을 세션에 묶어요 — 창은 그 세션을 안 들었으니 슬롯으로 찾아요(bySlot 갈래)
    const r1 = await hub.request('window.open', { folderPath: c.project, role: 'agent-claude', newSession: true });
    const r2 = await hub.request('window.open', { folderPath: c.project, role: 'agent-claude', newSession: true });
    const oldWin = c.attach();
    await oldWin.hello({ role: 'agent-claude', slotId: r1.slotId!, folderPath: c.project });
    const newWin = c.attach();
    await newWin.hello({ role: 'agent-claude', slotId: r2.slotId!, folderPath: c.project, capabilities: [CAPABILITY_OPEN_PIPELINE] });
    await c.registry.update((d) => {
      for (const s of d.slots) {
        if (s.slotId === r1.slotId) s.sessionId = 'bound-old';
        if (s.slotId === r2.slotId) s.sessionId = 'bound-new';
      }
    });
    // 앞 핀의 띄우기 차례가 아직 들려 있어요(첫 띄우기가 hello까지 오래 걸리는 경우)
    const spawn = await c.core.foregroundLane.acquireShared('spawn', { requestId: 'r-prev' }, 10_000);
    // 옛 창: openSession 뒤 10초만 포커스를 기다리니 차례를 기다리지 않고 바로 앞으로 가져와요
    const oldOut = await c.core.openWindow({ folderPath: c.project, role: 'agent-claude', sessionId: 'bound-old' }, undefined, { guardFocus: true });
    assert.equal(oldOut.status, 'focused');
    await oldWin.waitFor('agent.openSession', (p) => p.sessionId === 'bound-old');
    await until(() => focusLaunches === 1, 2000, 'old window focused while the spawn turn is still held');
    // 파이프라인 창: 지킨 포커스 — 띄우기 차례가 풀릴 때까지 기다려요
    const newOut = await c.core.openWindow({ folderPath: c.project, role: 'agent-claude', sessionId: 'bound-new' }, undefined, { guardFocus: true });
    assert.equal(newOut.status, 'focused');
    await newWin.waitFor('agent.openSession', (p) => p.sessionId === 'bound-new');
    await delay(100);
    assert.equal(focusLaunches, 1, 'the pipeline window waits for the focus turn');
    spawn();
    await until(() => focusLaunches === 2, 2000, 'pipeline window focused after the spawn turn');
  } finally {
    await c.close();
  }
});

test('window.openProgress: validated, stored, forwarded; waitForOpenStage resolves on the stage (or a later one) and on an early report', async () => {
  const seen: unknown[] = [];
  const c = await laneCore({ onOpenProgress: (p) => void seen.push(p) });
  try {
    const w = c.attach();
    await w.hello({ role: 'agent-claude', slotId: 'sp', folderPath: c.project });
    const panel = c.core.waitForOpenStage('r1', 'panel', 2000);
    w.peer.notify('window.openProgress', { requestId: 'r1', stage: 'agent' });
    w.peer.notify('window.openProgress', { requestId: 'r1', stage: 'bogus' } as never);
    w.peer.notify('window.openProgress', { requestId: 42, stage: 'panel' } as never);
    w.peer.notify('window.openProgress', { requestId: 'r1', stage: 'settings', detail: `/effort ${'x'.repeat(60)}\n` });
    assert.equal(await panel, true, 'a later stage also counts');
    assert.deepEqual(seen.map((p) => (p as { stage: string }).stage), ['agent', 'settings']);
    const last = seen[1] as { requestId: string; detail: string };
    assert.equal(last.requestId, 'r1');
    assert.equal(last.detail.length, 40, 'detail clipped');
    assert.equal(c.core.openStage('r1')?.stage, 'settings');
    assert.equal(await c.core.waitForOpenStage('r1', 'panel', 10), true, 'already reached');
    assert.equal(await c.core.waitForOpenStage('r2', 'panel', 20), false, 'timeout');
    const viaReport = c.core.waitForOpenStage('r3', 'panel', 2000);
    await w.request('window.reportResult', { requestId: 'r3', ok: true });
    assert.equal(await viaReport, true, 'a report that comes first also advances');
    // hello 전 연결의 알림은 무시
    const anon = c.attach();
    anon.peer.notify('window.openProgress', { requestId: 'r9', stage: 'panel' });
    await delay(20);
    assert.equal(c.core.openStage('r9'), undefined);
  } finally {
    await c.close();
  }
});

test('waitForWindowHello: an attached slot at once, a later hello with its capabilities, undefined on timeout; onWindowHello gets the slotId', async () => {
  const hellos: (string | undefined)[] = [];
  const c = await laneCore({ onWindowHello: (w) => void hellos.push(w.slotId) });
  try {
    const a = c.attach();
    await a.hello({ role: 'agent-claude', slotId: 's1', folderPath: c.project });
    assert.deepEqual(await c.core.waitForWindowHello('s1', 10), {});
    const later = c.core.waitForWindowHello('s2', 2000);
    const b = c.attach();
    await b.hello({ role: 'agent-codex', slotId: 's2', folderPath: c.project, capabilities: [CAPABILITY_OPEN_PIPELINE] });
    assert.deepEqual(await later, { capabilities: [CAPABILITY_OPEN_PIPELINE] });
    assert.equal(await c.core.waitForWindowHello('s3', 20), undefined);
    assert.deepEqual(hellos, ['s1', 's2']);
  } finally {
    await c.close();
  }
});

test('agent.openSession from this daemon always carries foregroundLane: true', async () => {
  const c = await laneCore();
  try {
    const hub = c.attach();
    await hub.hello({ role: 'hub' });
    const r = await hub.request('window.open', { folderPath: c.project, role: 'agent-claude', newSession: true });
    const w = c.attach();
    await w.hello({ role: 'agent-claude', slotId: r.slotId!, folderPath: c.project });
    assert.equal((await w.waitFor('agent.openSession')).foregroundLane, true);
    const r2 = await hub.request('window.open', { folderPath: c.project, role: 'agent-codex', sessionId: 'thread-1' });
    const w2 = c.attach();
    await w2.hello({ role: 'agent-codex', slotId: r2.slotId!, folderPath: c.project });
    assert.equal((await w2.waitFor('agent.openSession')).foregroundLane, true);
  } finally {
    await c.close();
  }
});

test('resume.sessions hands the progress list folder / agent / label per pin, with pre-skips', async () => {
  const batches: unknown[] = [];
  const c = await laneCore({
    resumeResultTimeoutMs: 50,
    resumeProgress: {
      beginBatch: (items, o) => {
        batches.push({ items, o });
        return { launching: () => undefined, launched: () => undefined, failed: () => undefined, skipped: () => undefined, end: () => undefined };
      },
    },
  });
  try {
    const ctl = c.attach();
    const p1 = await ctl.request('pinned.upsert', { folderPath: c.project, agent: 'claude', sessionId: 'sess-1', settings: {}, label: ' My task ' } as never);
    const p2 = await ctl.request('pinned.upsert', { folderPath: c.project, agent: 'codex', sessionId: 'thread-2', settings: {} } as never);
    const holder = c.attach();
    await holder.hello({ role: 'agent-codex', slotId: 'sx', folderPath: c.project, sessionId: 'thread-2' });
    await ctl.request('resume.sessions', { items: [{ pinnedId: p1.id, prompt: 'none' }, { pinnedId: p2.id, prompt: 'none' }] });
    await until(() => batches.length === 1, 2000, 'beginBatch');
    assert.deepEqual(batches[0], {
      items: [
        { pinId: p1.id, folderPath: c.project, agent: 'claude', title: 'My task' },
        { pinId: p2.id, folderPath: c.project, agent: 'codex', skip: { reason: 'open' } },
      ],
      o: { resultTimeoutMs: 50 },
    });
  } finally {
    await c.close();
  }
});

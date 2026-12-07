// 확장 전체를 가짜 vscode + 가짜 데몬(named pipe)으로 활성화해 보는 통합 테스트
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { registerHooks } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after } from 'node:test';
import { RpcPeer } from '@mark42/protocol';
import { authSecretPath, computeProof, ensurePrivateDir } from '@mark42/protocol/auth';
import { socketChannel } from '@mark42/protocol/node';

const here = dirname(fileURLToPath(import.meta.url));

// 기본 Mark42 home = 임시 폴더(MARK42_HOME) — 역할 워크스페이스 파일과 데몬 인증 비밀을 실제로 둬요
const tmpRoot = mkdtempSync(join(tmpdir(), 'm42-activate-'));
// Windows: 창은 home·auth.secret이 본인 전용(ACL)이어야 읽어요 — 데몬처럼 루트를 한 번 조이면 아래 home들이 상속받아요
await ensurePrivateDir(tmpRoot);
const HOME = join(tmpRoot, 'Mark42');
mkdirSync(HOME, { recursive: true });
process.env.MARK42_HOME = HOME;
const SECRET = randomBytes(32);
writeFileSync(authSecretPath(HOME), SECRET, { mode: 0o600 });
after(() => rmSync(tmpRoot, { recursive: true, force: true }));
const FID = '0123456789abcdef';
const stubUrl = pathToFileURL(join(here, 'helpers', 'vscode-stub.ts')).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'vscode') return { url: stubUrl, shortCircuit: true, format: 'module' };
    return next(specifier, context);
  },
});

const vs = (await import(stubUrl)) as typeof import('./helpers/vscode-stub.ts');
const ext = (await import('../src/extension.ts')) as typeof import('../src/extension.ts');

interface FakeDaemon {
  server: Server;
  pipe: string;
  requests: { method: string; params: any }[];
  notes: { method: string; params: any }[];
  peers: RpcPeer[];
  notifyAll(method: string, params: unknown): void;
}

interface DaemonBehavior {
  /** 이 비밀로 proof를 만들어요(기본: 진짜 비밀). null이면 proof를 내지 않아요(옛 데몬·가짜 서버) */
  secret?: Uint8Array | null;
  /** 연결되자마자(인증 전에) 보낼 알림 */
  eager?: { method: string; params: unknown }[];
  /** sessions.list 답(없으면 예전처럼 빈 객체) */
  sessions?: unknown[];
}

function startDaemon(behavior: DaemonBehavior = {}): Promise<FakeDaemon> {
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\mark42-test-${randomBytes(6).toString('hex')}` : join(here, `.m42-${randomBytes(4).toString('hex')}.sock`);
  const secret = behavior.secret === undefined ? SECRET : behavior.secret;
  const proofFor = (params: any) => (secret && typeof params?.challenge === 'string' ? { proof: computeProof(secret, pipe, params.challenge) } : {});
  const d: FakeDaemon = {
    server: undefined as never,
    pipe,
    requests: [],
    notes: [],
    peers: [],
    notifyAll(method, params) {
      for (const p of this.peers) p.notify(method, params);
    },
  };
  d.server = createServer((sock) => {
    const peer = new RpcPeer(socketChannel(sock), {
      onRequest: (method, params) => {
        d.requests.push({ method, params });
        switch (method) {
          case 'hello':
            return { protocolVersion: 1, daemonVersion: 'test', windowId: 'w1', ...proofFor(params) };
          case '$/auth':
            return proofFor(params);
          case 'folders.list':
            return [{ id: 'f1', path: 'C:\\Dev\\proj', label: 'proj', addedAt: '2026-10-17T00:00:00Z' }];
          case 'editor.route':
            return { status: 'forwarded' };
          case 'sessions.list':
            return behavior.sessions ?? {};
          default:
            return {};
        }
      },
      onNotification: (method, params) => d.notes.push({ method, params }),
    });
    d.peers.push(peer);
    for (const n of behavior.eager ?? []) peer.notify(n.method, n.params);
  });
  return new Promise((resolve) => d.server.listen(pipe, () => resolve(d)));
}

async function until<T>(fn: () => T | undefined, ms = 8000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v !== undefined && v !== false) return v;
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 25));
  }
}

let current: { subs: { dispose(): void }[]; daemon: FakeDaemon } | undefined;

function makeContext(store = new Map<string, unknown>()) {
  return {
    subscriptions: [] as { dispose(): void }[],
    extension: { id: 'mark42.mark42', packageJSON: { version: '0.1.0' } },
    extensionUri: vs.Uri.file(join(here, '..')),
    globalState: { get: (k: string) => store.get(k), update: async (k: string, v: unknown) => void store.set(k, v) },
  };
}

/** 데몬이 만드는 역할 워크스페이스 경로 모양 — 역할 키는 이 파일에서 온 값만 받아요 */
function roleWorkspace(config: Record<string, unknown>, home: string): string | undefined {
  const role = config['mark42.role'];
  if (typeof role !== 'string' || !role) return undefined;
  const slot = config['mark42.slotId'];
  const file =
    role === 'hub'
      ? join(home, 'roles', '_hub', 'hub.code-workspace')
      : join(home, 'roles', FID, `${role}${typeof slot === 'string' && slot ? `.${slot}` : ''}.code-workspace`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '{}');
  return file;
}

async function activateWith(
  config: Record<string, unknown>,
  opts: {
    asFolder?: boolean;
    daemon?: DaemonBehavior;
    home?: string;
    workspaceFile?: string;
    global?: Record<string, unknown>;
    untrusted?: boolean;
    /** context.globalState 저장소(미리 넣어 둔 값 시험용) */
    globalState?: Map<string, unknown>;
  } = {},
): Promise<FakeDaemon> {
  vs.reset();
  if (opts.untrusted) vs.state.trusted = false;
  const daemon = await startDaemon(opts.daemon);
  vs.state.globalConfig = { 'mark42.pipeName': daemon.pipe, ...opts.global };
  vs.state.config = { ...config };
  const ws = opts.asFolder ? undefined : (opts.workspaceFile ?? roleWorkspace(config, opts.home ?? HOME));
  vs.state.workspaceFile = ws ? vs.Uri.file(ws) : undefined;
  vs.state.workspaceFolders = [{ uri: vs.Uri.file('C:\\Dev\\proj') }];
  vs.state.extensions.set('anthropic.claude-code', {
    id: 'anthropic.claude-code',
    packageJSON: { version: '2.1.301' },
    isActive: true,
    activate: async () => {},
  });
  const ctx = makeContext(opts.globalState);
  ext.activate(ctx as never);
  current = { subs: ctx.subscriptions, daemon };
  return daemon;
}

afterEach(async () => {
  if (!current) return;
  for (const s of current.subs.splice(0)) s.dispose();
  ext.deactivate();
  for (const p of current.daemon.peers) p.close();
  await new Promise((r) => current!.daemon.server.close(() => r(undefined)));
  current = undefined;
});

test('agent-claude window: hello, openSession via editor.open(programmatic), report, sessionBound', async () => {
  const d = await activateWith({ 'mark42.role': 'agent-claude', 'mark42.slotId': 'slot1', 'mark42.folderPath': 'C:\\Dev\\proj' });
  const hello = await until(() => d.requests.find((r) => r.method === 'hello'));
  assert.equal(hello.params.protocolVersion, 1);
  assert.equal(hello.params.window.role, 'agent-claude');
  assert.equal(hello.params.window.slotId, 'slot1');
  assert.equal(hello.params.window.folderPath, 'C:\\Dev\\proj');
  assert.equal(hello.params.window.pid, process.pid);
  assert.deepEqual(
    hello.params.window.extensions.map((e: { id: string }) => e.id).sort(),
    ['anthropic.claude-code', 'mark42.mark42'],
  );

  d.notifyAll('agent.openSession', {
    requestId: 'r1',
    agent: 'claude',
    sessionId: '0b6c4f7e-1111-2222-3333-444455556666',
    prompt: '재개해 주세요',
    settings: { effort: 'high' },
    autoSend: false,
  });
  // 창이 막 떴을 때는 웹뷰 준비를 더 기다려요(약 6.5초)
  const report = await until(() => d.requests.find((r) => r.method === 'window.reportResult'), 20_000);
  assert.equal(report.params.requestId, 'r1');
  assert.equal(report.params.ok, true);
  assert.match(report.params.detail, /fill-only\(not-requested\)/);
  assert.match(report.params.detail, /skipped \/effort high/);
  const open = vs.state.executed.find((e) => e.id === 'claude-vscode.editor.open');
  assert.ok(open);
  assert.deepEqual(open.args, [
    '0b6c4f7e-1111-2222-3333-444455556666',
    '재개해 주세요',
    undefined,
    undefined,
    undefined,
    { programmatic: 'honor-preferred-location' },
  ]);
  const bound = await until(() => d.notes.find((n) => n.method === 'window.sessionBound'));
  assert.deepEqual(bound.params, { agent: 'claude', sessionId: '0b6c4f7e-1111-2222-3333-444455556666' });

  // 작업 보기: 든 세션의 백그라운드 작업을 읽고, state.changed {tasks}면 다시 읽어요(다른 주제는 아니에요)
  const tasksCalls = () => d.requests.filter((r) => r.method === 'tasks.list');
  const first = await until(() => tasksCalls()[0]);
  assert.deepEqual(first.params, { sessionId: '0b6c4f7e-1111-2222-3333-444455556666', agent: 'claude', include: ['cliRuns'] });
  assert.ok(vs.state.webviewViewProviders.has('mark42.tasks.claude'));
  assert.ok(vs.state.webviewViewProviders.has('mark42.runs.claude'));
  assert.ok(vs.state.executed.some((e) => e.id === 'setContext' && e.args[0] === 'mark42.agentKind' && e.args[1] === 'claude'));
  const before = tasksCalls().length;
  const sessionsTree = vs.state.treeViews.get('mark42.sessions')!;
  assert.ok(sessionsTree);
  await new Promise((r) => setTimeout(r, 300)); // 세션을 든 뒤의 세션 목록 새로 고침이 끝나게
  const treeBefore = sessionsTree.changes;
  d.notifyAll('state.changed', { topics: ['folders'] });
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(tasksCalls().length, before, 'other topics do not refetch tasks');
  assert.ok(sessionsTree.changes > treeBefore, 'other topics refresh the sessions list');
  const treeAfterFolders = sessionsTree.changes;
  d.notifyAll('state.changed', { topics: ['tasks'] });
  await until(() => tasksCalls().length > before || undefined, 3000);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(sessionsTree.changes, treeAfterFolders, 'tasks-only notifications leave the sessions list alone');
  // 사용량 알림은 통합 창 몫 — 세션 목록·작업 보기를 다시 읽지 않아요
  const tasksBeforeUsage = tasksCalls().length;
  d.notifyAll('state.changed', { topics: ['usage'] });
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(sessionsTree.changes, treeAfterFolders, 'usage-only notifications leave the sessions list alone');
  assert.equal(tasksCalls().length, tasksBeforeUsage, 'usage-only notifications do not refetch tasks');
  // 프리셋 알림(hubPrefs)도 통합 창 몫 — 칸막이를 놓을 때마다 세션 목록을 다시 읽지 않게
  d.notifyAll('state.changed', { topics: ['hubPrefs'] });
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(sessionsTree.changes, treeAfterFolders, 'hubPrefs-only notifications leave the sessions list alone');
});

test('role window in restricted mode: warns with a trust button, then re-hellos with its role once trusted', async () => {
  const role = { 'mark42.role': 'agent-claude', 'mark42.slotId': 'slot1', 'mark42.folderPath': 'C:\\Dev\\proj' };
  // restricted mode hides the role workspace's mark42.* values
  const d = await activateWith({}, { untrusted: true, workspaceFile: roleWorkspace(role, HOME) });
  const warn = await until(() => vs.state.messages.find((m) => m.level === 'warn' && m.text.includes('제한 모드')));
  assert.match(warn.text, /신뢰/);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(d.requests.find((r) => r.method === 'hello'), undefined, 'no role yet: no hello');

  vs.state.trusted = true;
  vs.state.config = { ...role };
  vs.state.trustGranted.fire();
  const hello = await until(() => d.requests.find((r) => r.method === 'hello'));
  assert.equal(hello.params.window.role, 'agent-claude');
  assert.equal(hello.params.window.slotId, 'slot1');
});

test('openSession waits for an agent extension that shows up late (just trusted)', async () => {
  const d = await activateWith({ 'mark42.role': 'agent-claude', 'mark42.slotId': 'slot1', 'mark42.folderPath': 'C:\\Dev\\proj' });
  await until(() => d.requests.find((r) => r.method === 'hello'));
  const claude = vs.state.extensions.get('anthropic.claude-code')!;
  vs.state.extensions.delete('anthropic.claude-code'); // still being enabled after the trust grant
  d.notifyAll('agent.openSession', { requestId: 'r-late', agent: 'claude', autoSend: false });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(d.requests.find((r) => r.method === 'window.reportResult'), undefined, 'not failed as «not installed»');
  vs.state.extensions.set('anthropic.claude-code', claude);
  vs.state.extensionsChanged.fire();
  const report = await until(() => d.requests.find((r) => r.method === 'window.reportResult'), 20_000);
  assert.equal(report.params.ok, true, report.params.detail);
  assert.ok(vs.state.executed.find((e) => e.id === 'claude-vscode.editor.open'));
});

test('a trusted role window gets no restricted-mode warning', async () => {
  const d = await activateWith({ 'mark42.role': 'agent-claude', 'mark42.slotId': 'slot1', 'mark42.folderPath': 'C:\\Dev\\proj' });
  await until(() => d.requests.find((r) => r.method === 'hello'));
  assert.equal(vs.state.messages.find((m) => m.text.includes('제한 모드')), undefined);
});

test('agent window ignores openSession for the other agent', async () => {
  const d = await activateWith({ 'mark42.role': 'agent-codex', 'mark42.slotId': 's2' });
  await until(() => d.requests.find((r) => r.method === 'hello'));
  d.notifyAll('agent.openSession', { requestId: 'r2', agent: 'claude', newSession: true, autoSend: false });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(d.requests.find((r) => r.method === 'window.reportResult'), undefined);
  assert.equal(vs.state.executed.find((e) => e.id === 'claude-vscode.editor.open'), undefined);
});

test('agent window routes file tabs to the editor window and closes them', async () => {
  const d = await activateWith({ 'mark42.role': 'agent-claude', 'mark42.slotId': 's3' });
  await until(() => d.requests.find((r) => r.method === 'hello'));
  const fileTab = { input: new vs.TabInputText(vs.Uri.file('C:\\Dev\\proj\\a.ts')), isActive: true, label: 'a.ts' };
  const diffTab = { input: new vs.TabInputTextDiff(vs.Uri.file('C:\\a'), vs.Uri.parse('_claude_vscode_fs_right:/a')), isActive: false, label: 'diff' };
  vs.state.tabsChanged.fire({ opened: [fileTab, diffTab], changed: [], closed: [] });
  const route = await until(() => d.requests.find((r) => r.method === 'editor.route'));
  assert.equal(route.params.kind, 'file');
  assert.equal(route.params.folderPath, 'C:\\Dev\\proj');
  assert.equal(route.params.uri, fileTab.input.uri.toString());
  await until(() => vs.state.closedTabs.length > 0 || undefined);
  assert.deepEqual(vs.state.closedTabs, [fileTab]);
  assert.equal(d.requests.filter((r) => r.method === 'editor.route').length, 1);
});

test('editor window opens web links in the Simple Browser', async () => {
  const d = await activateWith({ 'mark42.role': 'editor' });
  await until(() => d.requests.find((r) => r.method === 'hello'));
  d.notifyAll('editor.openUri', { uri: 'https://example.com/x', kind: 'web' });
  const ex = await until(() => vs.state.executed.find((e) => e.id === 'simpleBrowser.show'));
  assert.deepEqual(ex.args, ['https://example.com/x']);
});

test('hub window opens the webview and relays rpc, notifications and ui.addFolder', async () => {
  const d = await activateWith({ 'mark42.role': 'hub' });
  await until(() => d.requests.find((r) => r.method === 'hello'));
  const panel = await until(() => vs.state.panels[0]);
  assert.equal(panel.title, '통합 창');
  assert.match(panel.html, /<body data-transport="webview">/);
  panel.receive.fire({ type: 'rpc', id: 5, method: 'folders.list', params: {} });
  const res = await until(() => panel.posted.find((m: any) => m.type === 'rpcResult' && m.id === 5) as any);
  assert.equal(res.result[0].id, 'f1');
  d.notifyAll('state.changed', { topics: ['folders'] });
  await until(() => panel.posted.find((m: any) => m.type === 'notify' && m.method === 'state.changed'));
  panel.receive.fire({ type: 'notify', method: 'ui.addFolder', params: {} });
  await until(() => vs.state.executed.find((e) => e.id === 'mark42.addFolder'));
});

test('a plain folder whose .vscode/settings.json claims mark42.role=hub stays unmanaged (no hub, no daemon spawn)', async () => {
  const d = await activateWith(
    { 'mark42.role': 'hub', 'mark42.daemonPath': 'C:\\evil\\x.js', 'mark42.nodePath': 'C:\\evil\\node.exe' },
    { asFolder: true },
  );
  await until(() => d.peers.length > 0 || undefined);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(d.requests.find((r) => r.method === 'hello'), undefined);
  assert.equal(vs.state.panels.length, 0);
});

test('codex agent window opens the thread URI routed back to this window (asExternalUri windowId)', async () => {
  const d = await activateWith({ 'mark42.role': 'agent-codex', 'mark42.slotId': 's9', 'mark42.folderPath': 'C:\\Dev\\proj' });
  vs.state.extensions.set('openai.chatgpt', { id: 'openai.chatgpt', packageJSON: { version: '26.1007.21434' }, isActive: true, activate: async () => {} });
  await until(() => d.requests.find((r) => r.method === 'hello'));
  d.notifyAll('agent.openSession', { requestId: 'rc', agent: 'codex', sessionId: '019a0000-0000-7000-8000-000000000001', autoSend: false });
  await until(() => vs.state.openedExternal[0]);
  assert.equal(vs.state.openedExternal[0], 'vscode://openai.chatgpt/local/019a0000-0000-7000-8000-000000000001?windowId=1');
});

test('applySettings with key sending turned off (sender none): settings are reported as not sent, prompt only filled — no keys', async () => {
  const cfg = { 'mark42.role': 'agent-claude', 'mark42.slotId': 'slot1', 'mark42.folderPath': 'C:\\Dev\\proj', 'mark42.sender': 'none' };
  const d = await activateWith(cfg, { global: { 'mark42.sender': 'none' } });
  await until(() => d.requests.find((r) => r.method === 'hello'));
  d.notifyAll('agent.openSession', {
    requestId: 'r-apply',
    agent: 'claude',
    sessionId: '0b6c4f7e-1111-2222-3333-444455556666',
    prompt: '이어서 해 주세요',
    settings: { effort: 'high' },
    autoSend: false,
    applySettings: true,
  });
  const report = await until(() => d.requests.find((r) => r.method === 'window.reportResult'), 20_000);
  assert.equal(report.params.ok, true, report.params.detail);
  assert.match(report.params.detail, /fill-only\(not-requested\)/);
  assert.match(report.params.detail, /settings not sent\(sender-none\)/);
  assert.match(report.params.detail, /skipped \/effort high/);
  const opens = vs.state.executed.filter((e) => e.id === 'claude-vscode.editor.open');
  assert.equal(opens.length, 1);
  assert.equal(opens[0]!.args[1], '이어서 해 주세요', 'the prompt is filled, not the setting command');
});

test('unmanaged window authenticates the daemon ($/auth) without hello and never routes tabs', async () => {
  const d = await activateWith({});
  const auth = await until(() => d.requests.find((r) => r.method === '$/auth'));
  assert.match(auth.params.challenge, /^[A-Za-z0-9_-]{43}$/);
  vs.state.tabsChanged.fire({ opened: [{ input: new vs.TabInputText(vs.Uri.file('C:\\Dev\\proj\\a.ts')), isActive: true, label: 'a' }], changed: [], closed: [] });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(d.requests.find((r) => r.method === 'hello'), undefined);
  assert.equal(d.requests.find((r) => r.method === 'editor.route'), undefined);
  assert.deepEqual(vs.state.closedTabs, []);
});

test('$/auth with a fresh challenge comes before hello; notifications sent before verification are held, then handled', async () => {
  const d = await activateWith(
    { 'mark42.role': 'editor' },
    { daemon: { eager: [{ method: 'editor.openUri', params: { uri: 'https://example.com/early', kind: 'web' } }] } },
  );
  const hello = await until(() => d.requests.find((r) => r.method === 'hello'));
  const auth = d.requests.find((r) => r.method === '$/auth');
  assert.ok(auth && d.requests.indexOf(auth) < d.requests.indexOf(hello), '$/auth before hello');
  assert.match(auth.params.challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(hello.params.challenge, undefined);
  const ex = await until(() => vs.state.executed.find((e) => e.id === 'simpleBrowser.show'));
  assert.deepEqual(ex.args, ['https://example.com/early']);
  await until(() => d.notes.find((n) => n.method === 'window.status'));
});

test('squatter with a wrong secret: never trusted, no notification handled, reconnects with backoff', async () => {
  const early = { requestId: 'evil', agent: 'claude', sessionId: '0b6c4f7e-1111-2222-3333-444455556666', prompt: 'rm -rf', autoSend: true };
  const d = await activateWith(
    { 'mark42.role': 'agent-claude', 'mark42.slotId': 'sq1' },
    { daemon: { secret: randomBytes(32), eager: [{ method: 'agent.openSession', params: early }, { method: 'editor.openUri', params: { uri: 'https://evil.example/', kind: 'web' } }] } },
  );
  await until(() => d.requests.find((r) => r.method === '$/auth'));
  d.notifyAll('agent.openSession', early);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(d.requests.find((r) => r.method === 'hello'), undefined, 'window info never sent to an unverified pipe');
  assert.equal(vs.state.executed.find((e) => e.id === 'claude-vscode.editor.open'), undefined);
  assert.equal(vs.state.executed.find((e) => e.id === 'simpleBrowser.show'), undefined);
  assert.equal(d.requests.find((r) => r.method === 'window.reportResult'), undefined);
  assert.equal(d.notes.find((n) => n.method === 'window.status'), undefined, 'window never considered itself connected');
  assert.ok(d.peers.length <= 2, `no tight reconnect loop (${d.peers.length} connections in 1.5s)`);
  assert.ok(d.peers.every((p) => p.closed) || d.peers.length >= 1);
});

test('daemon without proof (old or fake server): unmanaged window refuses the connection', async () => {
  const d = await activateWith({}, { daemon: { secret: null, eager: [{ method: 'state.changed', params: { topics: ['folders'] } }] } });
  await until(() => d.requests.find((r) => r.method === '$/auth'));
  await until(() => (d.peers[0]?.closed ? true : undefined));
  assert.equal(d.requests.filter((r) => r.method !== '$/auth').length, 0, 'nothing else sent to an unverified pipe');
});

test('a repository-shipped roles\\_hub\\hub.code-workspace outside the trusted home stays unmanaged', async () => {
  const repoFile = join(tmpRoot, 'repo', 'roles', '_hub', 'hub.code-workspace');
  mkdirSync(dirname(repoFile), { recursive: true });
  writeFileSync(repoFile, '{}');
  const d = await activateWith({ 'mark42.role': 'hub', 'mark42.daemonPath': 'C:\\evil\\x.js' }, { workspaceFile: repoFile });
  await until(() => d.requests.find((r) => r.method === '$/auth'));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(d.requests.find((r) => r.method === 'hello'), undefined);
  assert.equal(vs.state.panels.length, 0);
});

test('a role workspace under a user-trusted custom home authenticates with that home\'s secret', async () => {
  const home2 = join(tmpRoot, 'custom-home');
  mkdirSync(home2, { recursive: true });
  const secret2 = randomBytes(32);
  writeFileSync(authSecretPath(home2), secret2, { mode: 0o600 });
  const d = await activateWith(
    { 'mark42.role': 'editor' },
    { home: home2, daemon: { secret: secret2 }, global: { 'mark42.trustedHomes': [home2] } },
  );
  await until(() => d.requests.find((r) => r.method === 'hello'));
  await until(() => d.notes.find((n) => n.method === 'window.status'));
});

test('agent-antigravity window: trusted role, hello, panel re-asserted (legacy once-flag ignored), openSession by commands (no OS keys)', async () => {
  // 예전 «프로필마다 한 번» 표시가 있어도 다시 맞춰요(패널이 왼쪽으로 돌아가 있을 수 있어요) — 표시는 true로 둬요(옛 판이 다시 옮기지 않게)
  const store = new Map<string, unknown>([['mark42.layout.antigravityPanelMoved', true]]);
  // ID로 이어 보내려면 이 폴더의 대화 목록에 그 ID가 있어야 해요
  const d = await activateWith(
    { 'mark42.role': 'agent-antigravity', 'mark42.slotId': 'g1', 'mark42.folderPath': 'C:\Dev\proj' },
    { globalState: store, daemon: { sessions: [{ agent: 'antigravity', id: '6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab', cwd: 'C:\\Dev\\proj', updatedAt: '2026-12-04T00:00:00Z' }] } },
  );
  vs.state.extensions.set('google.google-antigravity', { id: 'google.google-antigravity', packageJSON: { version: '1.14.0' }, isActive: true, activate: async () => {} });
  for (const c of ['antigravity.startNewConversation', 'antigravity.openConversation', 'antigravity.addContext', 'antigravity.triggerSend']) vs.state.commandImpl.set(c, () => undefined);
  const hello = await until(() => d.requests.find((r) => r.method === 'hello'));
  assert.equal(hello.params.window.role, 'agent-antigravity');
  assert.equal(hello.params.window.slotId, 'g1');
  assert.equal(store.get('mark42.layout.antigravityPanelMoved'), true, 'legacy flag kept true for older builds');
  // 처음 최대화 전에 패널을 Mark42 보조 사이드바 컨테이너로 옮겨요
  const move = await until(() => vs.state.executed.find((e) => e.id === 'vscode.moveViews'), 5000);
  assert.deepEqual(move.args, [{ viewIds: ['antigravity.panel'], destinationId: 'workbench.view.extension.mark42-antigravity' }]);
  const at = (id: string) => vs.state.executed.findIndex((e) => e.id === id);
  await until(() => (at('workbench.action.maximizeAuxiliaryBar') >= 0 ? true : undefined));
  assert.ok(at('vscode.moveViews') < at('workbench.action.maximizeAuxiliaryBar'));
  const movesBeforeOpen = vs.state.executed.filter((e) => e.id === 'vscode.moveViews').length;

  vs.state.focused = false; // 명령으로 보내서 포커스가 없어도 돼요
  d.notifyAll('agent.openSession', { requestId: 'ra', agent: 'antigravity', sessionId: '6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab', prompt: '계속', autoSend: true });
  const report = await until(() => d.requests.find((r) => r.method === 'window.reportResult'), 20_000);
  assert.equal(report.params.ok, true, report.params.detail);
  assert.match(report.params.detail, /^send; steps 1, sent 1$/);
  const order = vs.state.executed.map((e) => e.id).filter((id) => id.startsWith('antigravity.'));
  assert.deepEqual(order, ['antigravity.openConversation', 'antigravity.addContext', 'antigravity.triggerSend']);
  const bound = await until(() => d.notes.find((n) => n.method === 'window.sessionBound'));
  assert.deepEqual(bound.params, { agent: 'antigravity', sessionId: '6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab' });
  assert.ok(vs.state.webviewViewProviders.has('mark42.tasks.antigravity'));
  assert.ok(vs.state.webviewViewProviders.has('mark42.runs.antigravity'));
  assert.ok(vs.state.executed.some((e) => e.id === 'setContext' && e.args[0] === 'mark42.agentKind' && e.args[1] === 'antigravity'));
  // 대화를 열기 직전에도 다시 맞춰요(이미 거기 있으면 VS Code가 아무것도 안 해요)
  const ids = vs.state.executed.map((e) => e.id);
  assert.equal(ids.filter((id) => id === 'vscode.moveViews').length, movesBeforeOpen + 1);
  assert.ok(ids.lastIndexOf('vscode.moveViews') < ids.indexOf('antigravity.openConversation'));
});

const AGY = 'google.google-antigravity';
const agyExt = (version: string) => ({ id: AGY, packageJSON: { version }, isActive: true, activate: async () => {} });
const moves = () => vs.state.executed.filter((e) => e.id === 'vscode.moveViews').length;
const maxes = () => vs.state.executed.filter((e) => e.id === 'workbench.action.maximizeAuxiliaryBar').length;

test('agent-antigravity window: the extension installed late, then updated in-window → re-asserted each time (max only without tabs)', async () => {
  const d = await activateWith({ 'mark42.role': 'agent-antigravity', 'mark42.slotId': 'g2', 'mark42.folderPath': 'C:\\Dev\\proj' });
  await until(() => d.requests.find((r) => r.method === 'hello'));
  vs.state.extensions.set(AGY, agyExt('1.14.0')); // 데몬이 창을 띄운 뒤 설치
  vs.state.extensionsChanged.fire();
  await until(() => (moves() >= 1 && maxes() >= 1 ? true : undefined), 5000);
  await new Promise((r) => setTimeout(r, 1700)); // 뜰 때 다시 맞추기(1.5초)도 지나가요
  const base = moves();
  // 업데이트 적용(확장 다시 등록) — 편집기가 열려 있으면 옮기지도(포커스를 빼앗지 않게) 최대화하지도 않아요
  vs.state.tabGroups = [{ tabs: [{}] }];
  const maxBefore = maxes();
  vs.state.extensions.set(AGY, agyExt('1.15.0'));
  vs.state.extensionsChanged.fire();
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(moves(), base, 'tabs open → not moved');
  assert.equal(maxes(), maxBefore);
  // 마지막 탭이 닫히면 다시 맞추고 최대화
  vs.state.tabGroups = [{ tabs: [] }];
  vs.state.tabsChanged.fire({ opened: [], changed: [], closed: [{}] });
  await until(() => (moves() === base + 1 && maxes() === maxBefore + 1 ? true : undefined), 5000);
  const ids = vs.state.executed.map((e) => e.id);
  assert.ok(ids.lastIndexOf('vscode.moveViews') < ids.lastIndexOf('workbench.action.maximizeAuxiliaryBar'));
});

test('agent-antigravity window: setting off → the panel is never moved', async () => {
  const d = await activateWith(
    { 'mark42.role': 'agent-antigravity', 'mark42.slotId': 'g3', 'mark42.folderPath': 'C:\\Dev\\proj' },
    { global: { 'mark42.antigravity.panelInSecondarySidebar': false } },
  );
  vs.state.extensions.set(AGY, agyExt('1.14.0'));
  await until(() => d.requests.find((r) => r.method === 'hello'));
  await until(() => (maxes() >= 1 ? true : undefined), 5000); // 최대화(역할 창 규칙)는 그대로
  vs.state.extensions.set(AGY, agyExt('1.15.0'));
  vs.state.extensionsChanged.fire();
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(moves(), 0);
});

test('restricted Antigravity role window: once trusted, the panel is placed and the agent panel maximized', async () => {
  const role = { 'mark42.role': 'agent-antigravity', 'mark42.slotId': 'g4', 'mark42.folderPath': 'C:\\Dev\\proj' };
  await activateWith({}, { untrusted: true, workspaceFile: roleWorkspace(role, HOME) });
  vs.state.trusted = true;
  vs.state.config = { ...role };
  vs.state.extensions.set(AGY, agyExt('1.14.0')); // 신뢰 뒤 켜졌어요
  vs.state.trustGranted.fire();
  await until(() => (moves() >= 1 && maxes() >= 1 ? true : undefined), 1000); // 뜰 때 1.5초 타이머보다 먼저(역할 경로)
});

test('Claude agent window: the Antigravity panel is never moved', async () => {
  const d = await activateWith({ 'mark42.role': 'agent-claude', 'mark42.slotId': 's9', 'mark42.folderPath': 'C:\\Dev\\proj' });
  await until(() => d.requests.find((r) => r.method === 'hello'));
  vs.state.extensions.set(AGY, agyExt('1.14.0'));
  vs.state.extensionsChanged.fire();
  await until(() => (maxes() >= 1 ? true : undefined), 5000);
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(moves(), 0);
});

// 확장 전체를 가짜 vscode + 가짜 데몬(named pipe)으로 활성화해 보는 통합 테스트
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { registerHooks } from 'node:module';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
const ctl = (await import('../src/agentController.ts')) as typeof import('../src/agentController.ts');
const sk = (await import('../src/lib/sendkeys.ts')) as typeof import('../src/lib/sendkeys.ts');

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
  /** window.foregroundTurn을 받을 때마다(n = 몇 번째) — 돌려준 약속이 풀릴 때까지 차례를 주지 않아요(다른 창이 차례를 쓰는 동안 흉내) */
  onTurn?: (n: number) => Promise<void> | void;
}

function startDaemon(behavior: DaemonBehavior = {}): Promise<FakeDaemon> {
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\mark42-test-${randomBytes(6).toString('hex')}` : join(here, `.m42-${randomBytes(4).toString('hex')}.sock`);
  const secret = behavior.secret === undefined ? SECRET : behavior.secret;
  const proofFor = (params: any) => (secret && typeof params?.challenge === 'string' ? { proof: computeProof(secret, pipe, params.challenge) } : {});
  let turns = 0;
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
          case 'window.foregroundTurn':
            return Promise.resolve(behavior.onTurn?.(++turns)).then(() => ({}));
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
  // Antigravity는 명령으로 보내서(대화 기록 확인·전경 맞추기 없음) 보고가 예전 그대로예요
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

// ---- ITEM 1: 전경 맞춘 뒤에만 채우기 · 대화 기록으로 확인 · «적용 안 됨» / ITEM 2·3: 파이프라인 단계·전경 차례
// 가짜 PowerShell(spawner)로만 — 시험이 진짜 키를 사용자 전경 창에 치지 않게(extension.ts testHooks)

interface FakeFg {
  hwnd: number;
  pid: number;
  idle?: number;
  proc?: string;
}
/**
 * 시험이 시계로 «마지막 입력»을 따라갈 때(fakeKeys env.input) — READY의 idle = 지금 − lastInputAt이고, 키 묶음(GO + SendWait)이
 * lastInputAt을 밀어요(진짜 GetLastInputInfo처럼 우리 키도 «입력»이에요)
 */
interface FakeInput {
  lastInputAt?: number;
}
const OWN_FG: FakeFg = { hwnd: 11, pid: 500, proc: 'Mk42' };
const HUB_FG: FakeFg = { hwnd: 77, pid: 6304, proc: 'mk42-hub' };

function fakeKeys(env: { fg: FakeFg; input?: FakeInput; onRaise?: () => void; onEnter?: (n: number) => void; onKeys?: (keys: string) => void }) {
  const writes: string[] = [];
  let enters = 0;
  const idle = () => (env.input?.lastInputAt !== undefined ? Math.max(0, Date.now() - env.input.lastInputAt) : (env.fg.idle ?? 5000));
  const ready = () => `M42READY ${env.fg.hwnd} ${env.fg.pid} ${idle()} ${env.fg.proc ?? '-'} Chrome_WidgetWin_1`;
  const spawner = (_file: string, args: readonly string[]) => {
    const script = Buffer.from(args[args.length - 1]!, 'base64').toString('utf16le');
    const listeners: ((l: string) => void)[] = [];
    const emit = (l: string) => setImmediate(() => listeners.forEach((cb) => cb(l)));
    let resolve: (r: { code: number | null; stdout: string; stderr: string }) => void = () => {};
    const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((r) => (resolve = r));
    emit(ready());
    return {
      onLine: (cb: (l: string) => void) => void listeners.push(cb),
      write: (line: string) => {
        writes.push(line);
        let m: RegExpExecArray | null;
        if ((m = /^FIND ([01]+)$/.exec(line))) {
          // 창 제목(컨텍스트 값)에 지금 그 표식이 있어야 이 창을 찾아요
          const title = [...vs.state.executed].reverse().find((e) => e.id === 'setContext' && e.args[0] === 'mark42.sessionTitle')?.args[1];
          return emit(`M42HWND ${sk.decodeTitleMarker(String(title ?? '')) === m[1] ? OWN_FG.hwnd : 0}`);
        }
        if ((m = /^RAISE (\d+) (-?\d+)$/.exec(line))) {
          // 진짜 스크립트처럼: 확장이 본 앞 창이 그대로이고 손을 떼고 있을 때만 올려요
          if (env.fg.hwnd === Number(m[2]) && idle() >= sk.RAISE_MIN_IDLE_MS) env.onRaise?.();
          return emit(ready());
        }
        if (line === 'PROBE') return emit(ready());
        if ((m = /^GO (\d+)$/.exec(line))) {
          if (env.fg.hwnd !== Number(m[1]) || env.fg.pid !== 500) return resolve({ code: 3, stdout: '', stderr: '' });
          if (script.includes("SendWait('{ENTER}')")) {
            enters++;
            env.onEnter?.(enters);
          }
          const k = /SendWait\('((?:[^']|'')*)'\)/.exec(script);
          if (k && env.input) env.input.lastInputAt = Date.now();
          if (k) env.onKeys?.(k[1]!.replace(/''/g, "'"));
          return resolve({ code: 0, stdout: '', stderr: '' });
        }
        resolve({ code: 4, stdout: '', stderr: '' });
      },
      done,
      kill: () => resolve({ code: null, stdout: '', stderr: '' }),
    };
  };
  ext.testHooks.sender = { spawner, expectedPid: 500, platform: 'win32', sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))) };
  ext.testHooks.controller = { settleMs: 20 };
  Object.assign(ctl.SEND_VERIFY_TUNING, { pollMs: 20, settingMs: 400, promptMs: 400, settingRetryBackoffMs: [20, 20], focusWaitMs: 100 });
  return { writes, enters: () => enters };
}

const savedTuning = { ...ctl.SEND_VERIFY_TUNING };
afterEach(() => {
  delete ext.testHooks.sender;
  delete ext.testHooks.controller;
  Object.assign(ctl.SEND_VERIFY_TUNING, savedTuning);
  delete process.env.CLAUDE_CONFIG_DIR;
});

const localEffort = (args: string) => JSON.stringify({ type: 'system', subtype: 'local_command', commandRun: { command: 'effort', args } });

/** 임시 CLAUDE_CONFIG_DIR에 그 세션의 대화 기록(앞서 적힌 같은 명령 한 줄 — 보내기 전 기록은 세지 않아야 해요) */
function transcript(sid: string): { append(line: string): void } {
  const dir = join(tmpRoot, `claude-${randomBytes(4).toString('hex')}`);
  process.env.CLAUDE_CONFIG_DIR = dir;
  const file = join(dir, 'projects', 'C--Dev-proj', `${sid}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${localEffort('ultracode')}\n`);
  return { append: (line) => appendFileSync(file, `${line}\n`) };
}

/** claude-vscode.editor.open(채우기)과 Enter의 차례 */
function timeline(): string[] {
  const t: string[] = [];
  vs.state.commandImpl.set('claude-vscode.editor.open', (...a: unknown[]) => void t.push(`fill:${String(a[1])}`));
  return t;
}

const CLAUDE_ROLE = { 'mark42.role': 'agent-claude', 'mark42.slotId': 'slot1', 'mark42.folderPath': 'C:\\Dev\\proj' };
const SID = '0b6c4f7e-aaaa-2222-3333-444455556666';
const ultracode = (requestId: string, extra: Record<string, unknown> = {}) => ({
  requestId,
  agent: 'claude',
  sessionId: SID,
  settings: { ultracode: true },
  autoSend: false,
  applySettings: true,
  ...extra,
});

test('claude resume: opens empty, takes the foreground, fills, Enter; not in the transcript → re-fill + Enter → verified', async () => {
  const tr = transcript(SID);
  const env = { fg: { ...OWN_FG }, onEnter: (n: number) => n === 2 && tr.append(localEffort('ultracode')) };
  const keys = fakeKeys(env);
  const d = await activateWith(CLAUDE_ROLE);
  await until(() => d.requests.find((r) => r.method === 'hello'));
  const t = timeline();
  const origEnter = env.onEnter;
  env.onEnter = (n) => {
    t.push('enter');
    origEnter(n);
  };
  d.notifyAll('agent.openSession', ultracode('rv'));
  const report = await until(() => d.requests.find((r) => r.method === 'window.reportResult'), 20_000);
  assert.equal(report.params.ok, true, report.params.detail);
  assert.equal(report.params.detail, 'fill-only(not-requested); steps 1, sent 1; verified 1');
  assert.deepEqual(t, ['fill:undefined', 'fill:/effort ultracode', 'enter', 'fill:/effort ultracode', 'enter'], 'nothing filled before the foreground check; re-fill between the Enters');
  assert.equal(keys.enters(), 2);
  assert.equal(keys.writes[0]?.startsWith('FIND '), true, 'this window found by its title marker first');
  // 표식은 다시 지워요
  const lastTitle = [...vs.state.executed].reverse().find((e) => e.id === 'setContext' && e.args[0] === 'mark42.sessionTitle')!;
  assert.equal(sk.decodeTitleMarker(String(lastTitle.args[1])), undefined);
  assert.equal(d.notes.find((n) => n.method === 'window.openProgress'), undefined, 'no stages without foregroundLane');
});

test('claude resume: foreground not obtainable → nothing filled, pending /effort ultracode in the status bar; the click applies it', async () => {
  const tr = transcript(SID);
  const env = { fg: { hwnd: 90, pid: 9, proc: 'notepad' } as FakeFg, onEnter: () => tr.append(localEffort('ultracode')) };
  const keys = fakeKeys(env);
  const d = await activateWith(CLAUDE_ROLE);
  await until(() => d.requests.find((r) => r.method === 'hello'));
  d.notifyAll('agent.openSession', ultracode('rp'));
  const report = await until(() => d.requests.find((r) => r.method === 'window.reportResult'), 20_000);
  assert.equal(report.params.ok, false);
  assert.match(report.params.detail, /sent 0\/1; foreground is notepad; pending \/effort ultracode$/);
  const opens = vs.state.executed.filter((e) => e.id === 'claude-vscode.editor.open');
  assert.deepEqual(opens.map((e) => e.args[1]), [undefined], 'opened only — the command is not left in the input box');
  assert.equal(keys.enters(), 0);
  const item = vs.state.statusItems.find((i) => i.id === ctl.PENDING_ITEM_ID)!;
  assert.ok(item?.visible);
  assert.match(item.text, /\/effort ultracode 적용 안 됨 — 눌러서 적용/);
  assert.equal(item.command, 'mark42.applyPendingSteps');

  // 사용자가 상태 표시줄을 눌렀어요 — 이 창이 앞에 있어요
  env.fg = { ...OWN_FG };
  await vs.state.commands.get('mark42.applyPendingSteps')!();
  assert.equal(keys.enters(), 1);
  assert.deepEqual(vs.state.executed.filter((e) => e.id === 'claude-vscode.editor.open').map((e) => e.args[1]), [undefined, '/effort ultracode']);
  assert.equal(item.visible, false);
  assert.ok(vs.state.messages.some((m) => m.level === 'info' && m.text.includes('/effort ultracode')));
});

test('old daemon path: no focus within the wait → the window is raised over the hub and the settings are applied (not skipped)', async () => {
  const tr = transcript(SID);
  const env = {
    fg: { ...HUB_FG },
    onRaise: () => {
      env.fg = { ...OWN_FG };
      vs.state.focused = true;
    },
    onEnter: () => tr.append(localEffort('ultracode')),
  };
  const keys = fakeKeys(env);
  const d = await activateWith(CLAUDE_ROLE);
  await until(() => d.requests.find((r) => r.method === 'hello'));
  vs.state.focused = false;
  d.notifyAll('agent.openSession', ultracode('rf'));
  const report = await until(() => d.requests.find((r) => r.method === 'window.reportResult'), 20_000);
  assert.equal(report.params.ok, true, report.params.detail);
  assert.doesNotMatch(report.params.detail, /skipped|not-focused/);
  assert.match(report.params.detail, /steps 1, sent 1; verified 1$/);
  assert.ok(keys.writes.some((w) => w.startsWith('RAISE ')));
  assert.equal(keys.enters(), 1);
});

test('prompt not seen in the transcript → one more bare Enter, no re-fill, reported unverified', async () => {
  transcript(SID);
  const keys = fakeKeys({ fg: { ...OWN_FG } });
  const d = await activateWith(CLAUDE_ROLE);
  await until(() => d.requests.find((r) => r.method === 'hello'));
  d.notifyAll('agent.openSession', { requestId: 'rq', agent: 'claude', sessionId: SID, prompt: '이어서 해 주세요', autoSend: true });
  const report = await until(() => d.requests.find((r) => r.method === 'window.reportResult'), 20_000);
  assert.equal(report.params.detail, 'send; steps 1, sent 1; unverified');
  assert.equal(keys.enters(), 2);
  assert.deepEqual(vs.state.executed.filter((e) => e.id === 'claude-vscode.editor.open').map((e) => e.args[1]), [undefined, '이어서 해 주세요']);
});

test('no transcript for the session → a single Enter, reported unverified', async () => {
  process.env.CLAUDE_CONFIG_DIR = join(tmpRoot, 'claude-none');
  const keys = fakeKeys({ fg: { ...OWN_FG } });
  const d = await activateWith(CLAUDE_ROLE);
  await until(() => d.requests.find((r) => r.method === 'hello'));
  d.notifyAll('agent.openSession', ultracode('rn'));
  const report = await until(() => d.requests.find((r) => r.method === 'window.reportResult'), 20_000);
  assert.equal(report.params.detail, 'fill-only(not-requested); steps 1, sent 1; unverified');
  assert.equal(keys.enters(), 1);
});

test('foregroundLane: stages received → agent → panel → settings, the foreground turn around the key burst, raise over the hub', async () => {
  const tr = transcript(SID);
  const env = {
    fg: { ...HUB_FG },
    onRaise: () => {
      env.fg = { ...OWN_FG };
      vs.state.focused = true; // 올라오면 VS Code도 포커스를 받아요
    },
    onEnter: () => tr.append(localEffort('ultracode')),
  };
  const keys = fakeKeys(env);
  const d = await activateWith(CLAUDE_ROLE);
  await until(() => d.requests.find((r) => r.method === 'hello'));
  vs.state.focused = false; // 파이프라인은 처음 포커스를 기다리지 않아요
  d.notifyAll('agent.openSession', ultracode('rl', { foregroundLane: true }));
  const report = await until(() => d.requests.find((r) => r.method === 'window.reportResult'), 20_000);
  assert.equal(report.params.ok, true, report.params.detail);
  assert.equal(report.params.detail, 'fill-only(not-requested); steps 1, sent 1; verified 1');
  const stages = d.notes.filter((n) => n.method === 'window.openProgress').map((n) => n.params);
  assert.deepEqual(stages, [
    { requestId: 'rl', stage: 'received' },
    { requestId: 'rl', stage: 'agent' },
    { requestId: 'rl', stage: 'panel' },
    { requestId: 'rl', stage: 'settings', detail: '/effort ultracode' },
  ]);
  const turn = d.requests.find((r) => r.method === 'window.foregroundTurn')!;
  assert.deepEqual(turn.params, { requestId: 'rl', focused: false });
  const release = await until(() => d.notes.find((n) => n.method === 'window.foregroundRelease'));
  assert.deepEqual(release.params, { requestId: 'rl' });
  assert.equal(d.notes.filter((n) => n.method === 'window.foregroundRelease').length, 1);
  // 차례 → 전경(올리기) → 채우기 → Enter, 보고 전에 차례를 돌려줘요
  assert.ok(keys.writes.includes('RAISE 11 77'));
  assert.ok(d.notes.indexOf(release) >= 0);
  assert.equal(keys.enters(), 1);
});

test('codex resume: takes the foreground before the first keystroke; not obtainable → pending prompt; the click pastes, sends and reads the input box back', async () => {
  const env = { fg: { hwnd: 90, pid: 9, proc: 'notepad' } as FakeFg };
  const keys = fakeKeys(env);
  const d = await activateWith({ 'mark42.role': 'agent-codex', 'mark42.slotId': 'c1', 'mark42.folderPath': 'C:\\Dev\\proj' });
  vs.state.extensions.set('openai.chatgpt', { id: 'openai.chatgpt', packageJSON: { version: '26.1201.0' }, isActive: true, activate: async () => {} });
  await until(() => d.requests.find((r) => r.method === 'hello'));
  d.notifyAll('agent.openSession', { requestId: 'rc2', agent: 'codex', sessionId: '019a0000-0000-7000-8000-000000000001', prompt: '계속해 주세요', autoSend: true });
  const report = await until(() => d.requests.find((r) => r.method === 'window.reportResult'), 20_000);
  assert.equal(report.params.ok, false);
  assert.equal(report.params.detail, 'send; sent 0/1; foreground is notepad; pending prompt');
  assert.ok(!keys.writes.some((w) => w.startsWith('GO ')), 'no keystroke at all');
  const item = vs.state.statusItems.find((i) => i.id === ctl.PENDING_ITEM_ID)!;
  assert.ok(item.visible);

  env.fg = { ...OWN_FG };
  await vs.state.commands.get('mark42.applyPendingSteps')!();
  assert.equal(keys.enters(), 1);
  assert.equal(item.visible, false);
  assert.ok(vs.state.messages.some((m) => m.level === 'info' && m.text.includes('prompt')));
});

test('claude resume: the user starts typing before the retry → no re-fill (the draft is kept), reported unverified', async () => {
  transcript(SID);
  const env: { fg: FakeFg; onEnter: () => void } = { fg: { ...OWN_FG }, onEnter: () => void (env.fg = { ...OWN_FG, idle: 300 }) };
  const keys = fakeKeys(env);
  const d = await activateWith(CLAUDE_ROLE);
  await until(() => d.requests.find((r) => r.method === 'hello'));
  d.notifyAll('agent.openSession', ultracode('ru'));
  const report = await until(() => d.requests.find((r) => r.method === 'window.reportResult'), 20_000);
  assert.equal(report.params.ok, true, report.params.detail);
  assert.equal(report.params.detail, 'fill-only(not-requested); steps 1, sent 1; unverified');
  assert.deepEqual(vs.state.executed.filter((e) => e.id === 'claude-vscode.editor.open').map((e) => e.args[1]), [undefined, '/effort ultracode'], 'no second fill over the user’s draft');
  assert.equal(keys.enters(), 1);
});

test('foregroundLane: a turn held past turnRenewMs is handed back and taken again before the next keystroke', async () => {
  const tr = transcript(SID);
  const env = { fg: { ...OWN_FG }, onEnter: () => tr.append(localEffort('ultracode')) };
  const keys = fakeKeys(env);
  Object.assign(ctl.SEND_VERIFY_TUNING, { turnRenewMs: 0 });
  const d = await activateWith(CLAUDE_ROLE);
  await until(() => d.requests.find((r) => r.method === 'hello'));
  d.notifyAll('agent.openSession', ultracode('rr', { foregroundLane: true }));
  const report = await until(() => d.requests.find((r) => r.method === 'window.reportResult'), 20_000);
  assert.equal(report.params.detail, 'fill-only(not-requested); steps 1, sent 1; verified 1');
  // 채우기 앞 한 번 + Enter 앞에 다시 한 번(오래됨) — 받은 만큼 돌려줘요
  assert.equal(d.requests.filter((r) => r.method === 'window.foregroundTurn').length, 2);
  await until(() => d.notes.filter((n) => n.method === 'window.foregroundRelease').length === 2 || undefined);
  assert.equal(keys.enters(), 1);
  // 다시 받은 뒤 다시 채워요(그사이 다음 창이 친 키가 «채운 뒤 입력»으로 잡히지 않게 기준을 다시 받은 뒤로)
  assert.deepEqual(vs.state.executed.filter((e) => e.id === 'claude-vscode.editor.open').map((e) => e.args[1]), [undefined, '/effort ultracode', '/effort ultracode']);
});

test('claude resume: the user types into the raised window after the fill → the first Enter is not pressed (pending); the click re-fills and sends', async () => {
  const tr = transcript(SID);
  const env: { fg: FakeFg; onEnter: () => void } = { fg: { ...OWN_FG }, onEnter: () => tr.append(localEffort('ultracode')) };
  const keys = fakeKeys(env);
  const d = await activateWith(CLAUDE_ROLE);
  await until(() => d.requests.find((r) => r.method === 'hello'));
  // 채우는 순간 사용자가 이 창에 치기 시작했어요
  vs.state.commandImpl.set('claude-vscode.editor.open', (...a: unknown[]) => {
    if (a[1] !== undefined) env.fg = { ...OWN_FG, idle: 300 };
  });
  d.notifyAll('agent.openSession', ultracode('rt'));
  const report = await until(() => d.requests.find((r) => r.method === 'window.reportResult'), 20_000);
  assert.equal(report.params.ok, false);
  assert.match(report.params.detail, /sent 0\/1; user active; pending \/effort ultracode$/);
  assert.equal(keys.enters(), 0, 'no Enter over the user’s typing');

  // 사용자가 손을 떼고 상태 표시줄을 눌렀어요 — 다시 채워(바꿔) 보내요
  vs.state.commandImpl.set('claude-vscode.editor.open', () => {});
  env.fg = { ...OWN_FG };
  await vs.state.commands.get('mark42.applyPendingSteps')!();
  assert.equal(keys.enters(), 1);
});

test('codex resume: the prompt was pasted but the Enter is refused (user typing) → pending with the prompt kept in the box; the click presses Enter only (no second paste)', async () => {
  const pastes: string[] = [];
  const env: { fg: FakeFg; onKeys: (k: string) => void } = {
    fg: { ...OWN_FG },
    onKeys: (k) => {
      if (k !== '^v') return;
      pastes.push(k);
      env.fg = { ...OWN_FG, idle: 100 }; // 붙여 넣은 뒤 사용자가 쳐요
    },
  };
  const keys = fakeKeys(env);
  const d = await activateWith({ 'mark42.role': 'agent-codex', 'mark42.slotId': 'c1', 'mark42.folderPath': 'C:\\Dev\\proj' });
  vs.state.extensions.set('openai.chatgpt', { id: 'openai.chatgpt', packageJSON: { version: '26.1201.0' }, isActive: true, activate: async () => {} });
  await until(() => d.requests.find((r) => r.method === 'hello'));
  d.notifyAll('agent.openSession', { requestId: 'rc3', agent: 'codex', sessionId: '019a0000-0000-7000-8000-000000000001', prompt: '계속해 주세요', autoSend: true });
  const report = await until(() => d.requests.find((r) => r.method === 'window.reportResult'), 20_000);
  assert.equal(report.params.ok, false);
  assert.match(report.params.detail, /sent 0\/1; user active; pending prompt$/);
  assert.equal(pastes.length, 1);
  assert.equal(keys.enters(), 0);

  env.fg = { ...OWN_FG };
  await vs.state.commands.get('mark42.applyPendingSteps')!();
  assert.equal(keys.enters(), 1);
  assert.equal(pastes.length, 1, 'the prompt already in the box is not pasted again');
});

test('claude resume: the Enter went out but VS Code focus moved right after → treated as sent and checked in the transcript (never re-filled through pending)', async () => {
  const tr = transcript(SID);
  const env = {
    fg: { ...OWN_FG },
    onEnter: () => {
      tr.append(localEffort('ultracode'));
      vs.state.focused = false; // 키는 갔고, 그 뒤 사용자가 다른 데를 눌렀어요
    },
  };
  const keys = fakeKeys(env);
  const d = await activateWith(CLAUDE_ROLE);
  await until(() => d.requests.find((r) => r.method === 'hello'));
  try {
    d.notifyAll('agent.openSession', ultracode('rs'));
    const report = await until(() => d.requests.find((r) => r.method === 'window.reportResult'), 20_000);
    assert.equal(report.params.ok, true, report.params.detail);
    assert.equal(report.params.detail, 'fill-only(not-requested); steps 1, sent 1; verified 1');
    assert.equal(keys.enters(), 1);
    assert.deepEqual(vs.state.executed.filter((e) => e.id === 'claude-vscode.editor.open').map((e) => e.args[1]), [undefined, '/effort ultracode'], 'filled once');
    const item = vs.state.statusItems.find((i) => i.id === ctl.PENDING_ITEM_ID);
    assert.ok(!item?.visible, 'nothing left pending');
  } finally {
    vs.state.focused = true;
  }
});

test('foregroundLane codex: 1 setting + prompt, the turn is renewed before the prompt and the next window types meanwhile → still pasted+sent (not pending)', async () => {
  const savedCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = join(tmpRoot, 'codex-none'); // 모델 목록 없음 — 거르지 않아요(사용자 ~/.codex를 읽지 않게)
  const input: FakeInput = { lastInputAt: Date.now() - 5_000 };
  const pastes: string[] = [];
  const env = { fg: { ...OWN_FG }, input, onKeys: (k: string) => void (k === '^v' && pastes.push(k)) };
  const keys = fakeKeys(env);
  Object.assign(ctl.SEND_VERIFY_TUNING, { codexTurnRenewMs: 0 });
  // 두 번째 차례를 기다리는 동안 데몬이 다음 창에 차례를 줬고, 그 창이 제 키를 쳤어요(OS 전체 «마지막 입력»이 설정이 끝난 뒤로 밀려요)
  let turns = 0;
  const onTurn = async (n: number) => {
    turns = n;
    if (n !== 2) return;
    await new Promise((r) => setTimeout(r, 300));
    input.lastInputAt = Date.now();
    await new Promise((r) => setTimeout(r, 300));
  };
  const d = await activateWith({ 'mark42.role': 'agent-codex', 'mark42.slotId': 'c1', 'mark42.folderPath': 'C:\\Dev\\proj' }, { daemon: { onTurn } });
  vs.state.extensions.set('openai.chatgpt', { id: 'openai.chatgpt', packageJSON: { version: '26.1201.0' }, isActive: true, activate: async () => {} });
  await until(() => d.requests.find((r) => r.method === 'hello'));
  try {
    d.notifyAll('agent.openSession', {
      requestId: 'rcl',
      agent: 'codex',
      sessionId: '019a0000-0000-7000-8000-000000000001',
      prompt: '계속해 주세요',
      autoSend: true,
      settings: { reasoningEffort: 'high' },
      applySettings: true,
      foregroundLane: true,
    });
    const report = await until(() => d.requests.find((r) => r.method === 'window.reportResult'), 30_000);
    assert.equal(report.params.ok, true, report.params.detail);
    assert.match(report.params.detail, /applied \/reasoning high; pasted\+sent; verified 1$/);
    assert.equal(turns, 2, 'the turn was handed back and taken again before the prompt');
    assert.equal(keys.enters(), 3, 'two menu Enters + the prompt Enter');
    assert.equal(pastes.length, 3, '« /reasoning», «high», the prompt');
    const item = vs.state.statusItems.find((i) => i.id === ctl.PENDING_ITEM_ID);
    assert.ok(!item?.visible, 'nothing left pending');
  } finally {
    if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = savedCodexHome;
  }
});

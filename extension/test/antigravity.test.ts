// Antigravity(세 번째 에이전트) — 어댑터 명령 호출, 창 동작(열기·채우기·명령 전송·데몬 목록으로 묶기), 자동 확인 스모크, 패널 옮기기
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ErrorCode, RpcError, type DaemonApi, type SessionSummary } from '@mark42/protocol';

const here = dirname(fileURLToPath(import.meta.url));
const stubUrl = pathToFileURL(join(here, 'helpers', 'vscode-stub.ts')).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'vscode') return { url: stubUrl, shortCircuit: true, format: 'module' };
    return next(specifier, context);
  },
});
const vs = (await import(stubUrl)) as typeof import('./helpers/vscode-stub.ts');
const { AntigravityAdapter, ANTIGRAVITY_COMMANDS, PANEL_FOCUS_COMMANDS, createAdapters } = (await import('../src/agents.ts')) as typeof import('../src/agents.ts');
const { AgentController, DAEMON_BIND_TUNING, ON_DEMAND_AGENTS, ON_DEMAND_EXTENSION_TUNING } = (await import('../src/agentController.ts')) as typeof import(
  '../src/agentController.ts'
);
const layout = (await import('../src/agentLayout.ts')) as typeof import('../src/agentLayout.ts');
const { newSessionAgents } = (await import('../src/sessionsView.ts')) as typeof import('../src/sessionsView.ts');
const { readRoleConfig } = (await import('../src/lib/role.ts')) as typeof import('../src/lib/role.ts');
const { smokeKey } = (await import('../src/lib/smoke.ts')) as typeof import('../src/lib/smoke.ts');

const silent = { info() {}, warn() {}, error() {}, debug() {}, show() {} };
const ID = 'google.google-antigravity';
const CONV = '6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab';
const FOLDER = 'C:\\Dev\\proj';

Object.assign(DAEMON_BIND_TUNING, { pollMs: 10, fillOnlyPollMs: 10, sentTimeoutMs: 3000, fillOnlyTimeoutMs: 3000, smokeTimeoutMs: 3000, fillSettleMs: 0 });

/** Antigravity 확장 + 명령(숨은 명령 포함). `without`에 든 명령은 이 판에 없어요 */
function withAntigravity(without: string[] = []): void {
  vs.reset();
  vs.state.extensions.set(ID, { id: ID, packageJSON: { version: '1.14.0' }, isActive: true, activate: async () => {} });
  for (const c of Object.values(ANTIGRAVITY_COMMANDS)) if (!without.includes(c)) vs.state.commandImpl.set(c, () => undefined);
}
/** reset 없이 Antigravity 확장만(판 지정) 넣어요 */
function withAntigravityExt(version: string): void {
  vs.state.extensions.set(ID, { id: ID, packageJSON: { version }, isActive: true, activate: async () => {} });
}
const calls = (id: string) => vs.state.executed.filter((e) => e.id === id).map((e) => e.args);
const ids = () => vs.state.executed.map((e) => e.id);

beforeEach(() => withAntigravity());

test('adapter: new conversation in this folder, then addContext (sendable); by id → openConversation', async () => {
  const a = new AntigravityAdapter(silent, { folder: () => FOLDER, settleMs: 0 });
  assert.equal(a.sendVia, 'command');
  assert.equal(a.version(), '1.14.0');
  assert.deepEqual(await a.open(undefined, 'hello'), { filled: true, sendable: true });
  assert.deepEqual(calls(ANTIGRAVITY_COMMANDS.newConversation), [['file:///C:/Dev/proj']]);
  assert.deepEqual(calls(ANTIGRAVITY_COMMANDS.addContext), [['hello']]);
  assert.deepEqual(await a.open(CONV, undefined), { filled: true });
  assert.deepEqual(calls(ANTIGRAVITY_COMMANDS.openConversation), [[CONV]]);
  await assert.rejects(a.open('../x', undefined), /invalid session id/);
});

test('adapter: send goes through triggerSend only — no OS keys, no clipboard', async () => {
  const a = new AntigravityAdapter(silent, { settleMs: 0 });
  const sender = new Proxy({}, { get: () => assert.fail('osKeys sender must not be used') });
  assert.deepEqual(await a.send(sender as never, undefined), { ok: true, detail: 'triggerSend' });
  assert.deepEqual(await a.send(sender as never, 'late text'), { ok: true, detail: 'triggerSend' });
  assert.deepEqual(ids().filter((i) => i.startsWith('antigravity.')), [
    ANTIGRAVITY_COMMANDS.triggerSend,
    ANTIGRAVITY_COMMANDS.addContext,
    ANTIGRAVITY_COMMANDS.triggerSend,
  ]);
  await a.focusInput();
  assert.deepEqual(calls(ANTIGRAVITY_COMMANDS.toggleChatFocus), [['focus']]);
});

test('adapter: a missing hidden command degrades with antigravity-no-<cmd>', async () => {
  withAntigravity([ANTIGRAVITY_COMMANDS.openConversation, ANTIGRAVITY_COMMANDS.addContext, ANTIGRAVITY_COMMANDS.triggerSend, ANTIGRAVITY_COMMANDS.toggleChatFocus]);
  const a = new AntigravityAdapter(silent, { settleMs: 0 });
  assert.deepEqual(await a.open(CONV, 'x'), { filled: false, opened: false, detail: 'antigravity-no-openConversation' });
  assert.deepEqual(await a.open(undefined, 'x'), { filled: false, detail: 'antigravity-no-addContext' });
  assert.deepEqual(await a.send({} as never, undefined), { ok: false, detail: 'antigravity-no-triggerSend' });
  await a.focusInput();
  assert.ok(ids().includes(ANTIGRAVITY_COMMANDS.panelFocus), 'falls back to the view focus command');
  assert.equal(ids().includes(ANTIGRAVITY_COMMANDS.openConversation), false);
});

test('every agent has an adapter and a panel focus command', () => {
  const all = createAdapters(silent);
  assert.deepEqual(Object.keys(all).sort(), ['antigravity', 'claude', 'codex']);
  assert.equal(all.claude.sendVia, 'osKeys');
  assert.equal(all.codex.sendVia, 'osKeys');
  assert.equal(all.antigravity.sendVia, 'command');
  assert.deepEqual(PANEL_FOCUS_COMMANDS, { claude: 'claudeVSCodeSidebarSecondary.focus', codex: 'chatgpt.openSidebar', antigravity: 'antigravity.panel.focus' });
  assert.deepEqual(newSessionAgents(undefined), ['claude', 'codex', 'antigravity']);
  assert.deepEqual(newSessionAgents('antigravity'), ['antigravity']);
});

// ---- 창 동작(AgentController) — 가짜 데몬

interface FakeDaemon {
  api: DaemonApi;
  requests: { method: string; params: any }[];
  notes: { method: string; params: any }[];
  /** sessions.list 결과 */
  sessions: SessionSummary[];
  /** window.claimSession 판정 — 세션 ID → 쥔 창(여러 창이 나눠 써요) */
  claims: Map<string, string>;
  /** sessions.list가 실패해요 */
  listFails?: boolean;
  /** 옛 데몬(claimSession 없음) */
  noClaim?: boolean;
}

/** 창 하나의 데몬 연결 — shared를 주면 다른 창과 세션 목록·판정을 나눠요 */
function fakeDaemon(windowId = 'w1', shared?: FakeDaemon): FakeDaemon {
  const d: FakeDaemon = { api: undefined as never, requests: [], notes: [], sessions: shared?.sessions ?? [], claims: shared?.claims ?? new Map() };
  d.api = {
    request: async (method: string, params: any) => {
      d.requests.push({ method, params });
      if (method === 'sessions.list') {
        if (d.listFails) throw new Error('daemon busy');
        return d.sessions.filter((s) => s.agent === params.agent);
      }
      if (method === 'window.claimSession') {
        if (d.noClaim) throw new RpcError(ErrorCode.MethodNotFound, method);
        const holder = d.claims.get(params.sessionId);
        if (holder !== undefined && holder !== windowId) return { ok: false };
        d.claims.set(params.sessionId, windowId);
        return { ok: true };
      }
      return {};
    },
    notify: (method: string, params: any) => void d.notes.push({ method, params }),
  } as unknown as DaemonApi;
  return d;
}

function makeController(d: FakeDaemon, config: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>();
  const bound: string[] = [];
  const cfg = readRoleConfig((k) => ({ role: 'agent-antigravity', slotId: 's1', folderPath: FOLDER, ...config })[k]);
  const c = new AgentController({
    context: { globalState: { get: (k: string) => store.get(k), update: async (k: string, v: unknown) => void store.set(k, v) } } as never,
    log: silent,
    adapters: createAdapters(silent, { folder: () => FOLDER }),
    sender: new Proxy({}, { get: () => assert.fail('osKeys sender must not be used') }) as never,
    binder: { snapshotIds: async () => assert.fail('claude binder must not be used') } as never,
    daemon: { api: d.api } as never,
    config: () => cfg,
    hostEnv: () => ({ workspaceFile: undefined, workspaceFolders: [FOLDER], pid: 1, appVersion: '1.142.0', extensions: [] }),
    onBound: (_a, sid) => void bound.push(sid),
    extensionWaitMs: 50,
    settleMs: 0,
  });
  return { c, store, bound };
}

/** triggerSend가 불리면 데몬 목록에 새 대화가 나타나요(첫 프롬프트 = 채운 글) */
function newConversationOnSend(d: FakeDaemon, id = CONV): void {
  let filled = '';
  vs.state.commandImpl.set(ANTIGRAVITY_COMMANDS.addContext, (text: unknown) => void (filled = String(text)));
  vs.state.commandImpl.set(ANTIGRAVITY_COMMANDS.triggerSend, () => {
    d.sessions.push({ agent: 'antigravity', id, cwd: FOLDER, updatedAt: new Date().toISOString(), lastPrompt: filled.slice(0, 200) });
  });
}

const until = async <T>(fn: () => T | undefined, ms = 3000): Promise<T> => {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v !== undefined && v !== false) return v;
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
};

test('openSession new + autoSend: new conversation, addContext, triggerSend (window not focused is fine), bound from the daemon list', async () => {
  const d = fakeDaemon();
  d.sessions.push({ agent: 'antigravity', id: 'older-conversation', cwd: FOLDER, updatedAt: new Date().toISOString() });
  newConversationOnSend(d);
  vs.state.focused = false;
  const { c, bound } = makeController(d);
  await c.handleOpenSession({ requestId: 'r1', agent: 'antigravity', newSession: true, prompt: '이어서 해 주세요', settings: { model: 'x' }, autoSend: true });
  const report = d.requests.find((r) => r.method === 'window.reportResult')!;
  assert.equal(report.params.ok, true, report.params.detail);
  assert.match(report.params.detail, /^send; steps 1, sent 1$/);
  assert.deepEqual(
    ids().filter((i) => i.startsWith('antigravity.')),
    [ANTIGRAVITY_COMMANDS.newConversation, ANTIGRAVITY_COMMANDS.addContext, ANTIGRAVITY_COMMANDS.triggerSend],
  );
  await until(() => bound.length > 0);
  assert.deepEqual(bound, [CONV], 'the pre-existing conversation is never taken');
  // 데몬이 판정해 묶었어요(claimSession) — window.sessionBound는 다시 보내지 않아요
  assert.deepEqual(d.requests.filter((r) => r.method === 'window.claimSession').map((r) => r.params), [{ agent: 'antigravity', sessionId: CONV }]);
  assert.equal(d.notes.some((n) => n.method === 'window.sessionBound'), false);
  assert.equal(d.claims.get(CONV), 'w1');
  assert.equal(c.sessionId, CONV);
  assert.deepEqual(d.requests.find((r) => r.method === 'sessions.list')!.params, { agent: 'antigravity', cwd: FOLDER, limit: 1000, strict: true });
  c.dispose();
});

test('openSession by id: binds that id at once, fills, fill-only when autoSend is off', async () => {
  const d = fakeDaemon();
  const { c, bound } = makeController(d);
  await c.handleOpenSession({ requestId: 'r2', agent: 'antigravity', sessionId: CONV, prompt: 'resume', autoSend: false });
  const report = d.requests.find((r) => r.method === 'window.reportResult')!;
  assert.equal(report.params.ok, true);
  assert.match(report.params.detail, /fill-only\(not-requested\); steps 1, sent 0/);
  assert.deepEqual(bound, [CONV]);
  assert.deepEqual(calls(ANTIGRAVITY_COMMANDS.openConversation), [[CONV]]);
  assert.deepEqual(calls(ANTIGRAVITY_COMMANDS.addContext), [['resume']]);
  assert.equal(ids().includes(ANTIGRAVITY_COMMANDS.triggerSend), false);
  assert.equal(d.requests.some((r) => r.method === 'sessions.list'), false, 'no daemon binding for a known id');
  c.dispose();
});

test('openSession: a failed smoke for this version means fill only; missing openConversation copies the prompt', async () => {
  const d = fakeDaemon();
  const { c, store } = makeController(d);
  store.set(smokeKey(ID, '1.14.0'), { ok: false, at: 'x', sender: 'command' });
  await c.handleOpenSession({ requestId: 'r3', agent: 'antigravity', sessionId: CONV, prompt: 'p', autoSend: true });
  assert.match(d.requests.find((r) => r.params?.requestId === 'r3')!.params.detail, /fill-only\(smoke-failed\)/);
  assert.equal(ids().includes(ANTIGRAVITY_COMMANDS.triggerSend), false);

  withAntigravity([ANTIGRAVITY_COMMANDS.openConversation]);
  let copied = '';
  const clip = vs.env.clipboard as { writeText: (t: string) => Promise<void> };
  const prevWrite = clip.writeText;
  clip.writeText = async (t: string) => void (copied = t);
  await c.handleOpenSession({ requestId: 'r4', agent: 'antigravity', sessionId: CONV, prompt: 'copy me', autoSend: true });
  clip.writeText = prevWrite;
  const r4 = d.requests.find((r) => r.params?.requestId === 'r4')!.params;
  assert.equal(r4.ok, false);
  assert.match(r4.detail, /antigravity-no-openConversation; not opened/);
  assert.equal(copied, 'copy me');
  assert.ok(vs.state.messages.some((m) => m.text.includes('Antigravity') && m.text.includes('클립보드')));
  c.dispose();
});

test('two windows race for the same new conversation: only the window whose claim succeeds binds it', async () => {
  const shared = fakeDaemon('A');
  const dA = shared;
  const dB = fakeDaemon('B', shared);
  shared.sessions.push({ agent: 'antigravity', id: 'older-conversation', cwd: FOLDER, updatedAt: new Date(Date.now() - 60_000).toISOString() });
  // 두 창이 같은 글을 보냈고, 대화는 하나만 생겨요(두 번째 보내기 뒤에 — 두 창 모두 열기 전 목록에 없어요)
  let sends = 0;
  vs.state.commandImpl.set(ANTIGRAVITY_COMMANDS.triggerSend, () => {
    if (++sends === 2) shared.sessions.push({ agent: 'antigravity', id: CONV, cwd: FOLDER, updatedAt: new Date().toISOString(), lastPrompt: '같은 프롬프트' });
  });
  const A = makeController(dA);
  const B = makeController(dB);
  const p = { agent: 'antigravity' as const, newSession: true, prompt: '같은 프롬프트', autoSend: true };
  await Promise.all([A.c.handleOpenSession({ ...p, requestId: 'ra' }), B.c.handleOpenSession({ ...p, requestId: 'rb' })]);
  assert.equal(sends, 2);
  await until(() => (A.bound.length + B.bound.length > 0 ? true : undefined));
  // 진 창이 물어보고 거절당할 때까지
  await until(() => (dA.requests.concat(dB.requests).filter((r) => r.method === 'window.claimSession').length >= 2 ? true : undefined));
  await new Promise((r) => setTimeout(r, 60));
  const winner = shared.claims.get(CONV);
  assert.ok(winner === 'A' || winner === 'B');
  assert.deepEqual(winner === 'A' ? [A.bound, B.bound] : [B.bound, A.bound], [[CONV], []], 'exactly one window binds');
  assert.equal((winner === 'A' ? B : A).c.sessionId, undefined);
  assert.equal(dA.notes.concat(dB.notes).some((n) => n.method === 'window.sessionBound'), false);
  A.c.dispose();
  B.c.dispose();
});

test('new conversation: a failed pre-open session list starts no binder (opened and sent, but not bound)', async () => {
  const d = fakeDaemon();
  d.listFails = true;
  newConversationOnSend(d);
  const { c, bound } = makeController(d);
  await c.handleOpenSession({ requestId: 'rf', agent: 'antigravity', newSession: true, prompt: 'p', autoSend: true });
  const rep = d.requests.find((r) => r.method === 'window.reportResult')!.params;
  assert.equal(rep.ok, true, rep.detail);
  assert.match(rep.detail, /not bound \(session list unavailable\)/);
  assert.ok(ids().includes(ANTIGRAVITY_COMMANDS.triggerSend));
  d.listFails = false;
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(bound, []);
  assert.equal(d.requests.filter((r) => r.method === 'sessions.list').length, 1, 'no polling after the failed snapshot');
  assert.equal(d.requests.some((r) => r.method === 'window.claimSession'), false);
  c.dispose();
});

test('new conversation: the candidate must start with the prompt this window filled (a conversation of another window is skipped)', async () => {
  const d = fakeDaemon();
  const { c, bound } = makeController(d);
  await c.handleOpenSession({ requestId: 'rm', agent: 'antigravity', newSession: true, prompt: '내  프롬프트\n둘째 줄', autoSend: false });
  d.sessions.push({ agent: 'antigravity', id: 'other-window', cwd: FOLDER, updatedAt: new Date().toISOString(), lastPrompt: '남의 프롬프트' });
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(bound, []);
  d.sessions.push({ agent: 'antigravity', id: CONV, cwd: FOLDER, updatedAt: new Date().toISOString(), lastPrompt: '내 프롬프트 둘째 줄' });
  await until(() => bound.length > 0);
  assert.deepEqual(bound, [CONV]);
  assert.deepEqual(d.requests.filter((r) => r.method === 'window.claimSession').map((r) => r.params.sessionId), [CONV]);
  c.dispose();
});

test('new conversation with an old daemon (no window.claimSession): not bound', async () => {
  const d = fakeDaemon();
  d.noClaim = true;
  newConversationOnSend(d);
  const { c, bound } = makeController(d);
  await c.handleOpenSession({ requestId: 'ro', agent: 'antigravity', newSession: true, prompt: 'p', autoSend: true });
  await until(() => (d.requests.some((r) => r.method === 'window.claimSession') ? true : undefined));
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(bound, []);
  assert.equal(c.sessionId, undefined);
  assert.equal(d.notes.some((n) => n.method === 'window.sessionBound'), false);
  c.dispose();
});

test('mark42.sender none: fill only, no triggerSend (also for the command sender)', async () => {
  const d = fakeDaemon();
  d.sessions.push({ agent: 'antigravity', id: CONV, cwd: FOLDER, updatedAt: new Date().toISOString() });
  const { c } = makeController(d, { sender: 'none' });
  await c.handleOpenSession({ requestId: 'rs', agent: 'antigravity', sessionId: CONV, prompt: 'p', autoSend: true });
  const rep = d.requests.find((r) => r.method === 'window.reportResult')!.params;
  assert.equal(rep.ok, true);
  assert.match(rep.detail, /^fill-only\(sender-none\); steps 1, sent 0$/);
  assert.deepEqual(calls(ANTIGRAVITY_COMMANDS.addContext), [['p']]);
  assert.equal(ids().includes(ANTIGRAVITY_COMMANDS.triggerSend), false);
  c.dispose();
});

test('resume by id: sends only when the id is a known conversation of this folder; unknown or unchecked → open + fill only', async () => {
  // 알려진 ID → 보내요
  const d = fakeDaemon();
  d.sessions.push({ agent: 'antigravity', id: CONV, cwd: FOLDER, updatedAt: new Date().toISOString() });
  const { c, bound } = makeController(d);
  await c.handleOpenSession({ requestId: 'k1', agent: 'antigravity', sessionId: CONV, prompt: 'p', autoSend: true });
  assert.match(d.requests.find((r) => r.params?.requestId === 'k1')!.params.detail, /^send; steps 1, sent 1$/);
  assert.deepEqual(d.requests.find((r) => r.method === 'sessions.list')!.params, { agent: 'antigravity', cwd: FOLDER, limit: 1000, strict: true });
  c.dispose();

  // 모르는 ID → 열고 채우기만(그래도 그 ID로 묶어요)
  withAntigravity();
  const d2 = fakeDaemon();
  d2.sessions.push({ agent: 'antigravity', id: 'some-other-conversation', cwd: FOLDER, updatedAt: new Date().toISOString() });
  const x = makeController(d2);
  const unknown = '7a1d2c3b-aaaa-4bbb-8ccc-0123456789ab';
  await x.c.handleOpenSession({ requestId: 'k2', agent: 'antigravity', sessionId: unknown, prompt: 'p', autoSend: true });
  const r2 = d2.requests.find((r) => r.params?.requestId === 'k2')!.params;
  assert.equal(r2.ok, true);
  assert.match(r2.detail, /^fill-only\(unknown-session\); steps 1, sent 0$/);
  assert.deepEqual(calls(ANTIGRAVITY_COMMANDS.openConversation), [[unknown]]);
  assert.deepEqual(calls(ANTIGRAVITY_COMMANDS.addContext), [['p']]);
  assert.equal(ids().includes(ANTIGRAVITY_COMMANDS.triggerSend), false);
  assert.deepEqual(x.bound, [unknown]);
  assert.deepEqual(d2.notes.find((n) => n.method === 'window.sessionBound')?.params, { agent: 'antigravity', sessionId: unknown });
  x.c.dispose();

  // 목록 확인 실패 → 채우기만
  withAntigravity();
  const d3 = fakeDaemon();
  d3.listFails = true;
  const y = makeController(d3);
  await y.c.handleOpenSession({ requestId: 'k3', agent: 'antigravity', sessionId: CONV, prompt: 'p', autoSend: true });
  assert.match(d3.requests.find((r) => r.params?.requestId === 'k3')!.params.detail, /^fill-only\(unknown-session\); steps 1, sent 0$/);
  assert.equal(ids().includes(ANTIGRAVITY_COMMANDS.triggerSend), false);
  y.c.dispose();
  assert.deepEqual(bound, [CONV]);
});

// ---- 따로 깔리는 확장 기다리기

test('on-demand: a missing Antigravity extension is awaited (status message) until it appears — by polling or the change event', async () => {
  assert.deepEqual([...ON_DEMAND_AGENTS], ['antigravity'], 'Claude and Codex keep the 15 s wait');
  const prev = { ...ON_DEMAND_EXTENSION_TUNING };
  Object.assign(ON_DEMAND_EXTENSION_TUNING, { waitMs: 3000, pollMs: 10 });
  try {
    const ext = vs.state.extensions.get(ID)!;
    vs.state.extensions.delete(ID);
    const d = fakeDaemon();
    const { c } = makeController(d);
    const run = c.handleOpenSession({ requestId: 'od', agent: 'antigravity', sessionId: CONV, prompt: 'p', autoSend: false });
    const msg = await until(() => vs.state.statusMessages[0]);
    assert.match(msg.text, /Antigravity 확장 설치가 끝나기를 기다리고 있어요/);
    assert.equal(msg.disposed, false);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(d.requests.some((r) => r.method === 'window.reportResult'), false, 'still waiting, not failed');
    vs.state.extensions.set(ID, ext); // 확장 목록 알림 없이 — 폴링으로 찾아요
    await run;
    const rep = d.requests.find((r) => r.method === 'window.reportResult')!.params;
    assert.equal(rep.ok, true, rep.detail);
    assert.equal(msg.disposed, true);
    assert.deepEqual(calls(ANTIGRAVITY_COMMANDS.openConversation), [[CONV]]);

    // 확장 목록 알림으로도
    Object.assign(ON_DEMAND_EXTENSION_TUNING, { pollMs: 60_000 });
    vs.state.extensions.delete(ID);
    const run2 = c.handleOpenSession({ requestId: 'od2', agent: 'antigravity', sessionId: CONV, prompt: 'p', autoSend: false });
    await until(() => vs.state.statusMessages[1]);
    vs.state.extensions.set(ID, ext);
    vs.state.extensionsChanged.fire();
    await run2;
    assert.equal(d.requests.find((r) => r.params?.requestId === 'od2')!.params.ok, true);
    c.dispose();
  } finally {
    Object.assign(ON_DEMAND_EXTENSION_TUNING, prev);
  }
});

test('on-demand: if the extension never appears the request fails with a clear detail', async () => {
  const prev = { ...ON_DEMAND_EXTENSION_TUNING };
  Object.assign(ON_DEMAND_EXTENSION_TUNING, { waitMs: 60, pollMs: 10 });
  try {
    vs.state.extensions.delete(ID);
    const d = fakeDaemon();
    const { c } = makeController(d);
    await c.handleOpenSession({ requestId: 'nx', agent: 'antigravity', sessionId: CONV, prompt: 'p', autoSend: true });
    const rep = d.requests.find((r) => r.method === 'window.reportResult')!.params;
    assert.equal(rep.ok, false);
    assert.match(rep.detail, /^google\.google-antigravity not installed \(waited 0 s for the on-demand install\)$/);
    assert.equal(vs.state.statusMessages[0]?.disposed, true);
    assert.equal(ids().some((i) => i.startsWith('antigravity.')), false);
    c.dispose();
  } finally {
    Object.assign(ON_DEMAND_EXTENSION_TUNING, prev);
  }
});

test('openSession for another agent in the antigravity window is refused (role mismatch)', async () => {
  const d = fakeDaemon();
  const { c } = makeController(d);
  await c.handleOpenSession({ requestId: 'r5', agent: 'claude', newSession: true, autoSend: false });
  assert.match(d.requests.find((r) => r.params?.requestId === 'r5')!.params.detail, /role mismatch/);
  c.dispose();
});

test('smoke (automatic): sends the marker prompt by command and passes when the daemon lists a new session with it', async () => {
  const d = fakeDaemon();
  newConversationOnSend(d);
  const { c, store } = makeController(d);
  vs.state.answers = [vs.l10n.t('Start test')];
  await c.runSmoke();
  const rec = store.get(smokeKey(ID, '1.14.0')) as { ok: boolean; sender: string; detail: string };
  assert.equal(rec.ok, true, rec.detail);
  assert.equal(rec.sender, 'command');
  assert.match(rec.detail, new RegExp(`verified in session ${CONV}`));
  const added = calls(ANTIGRAVITY_COMMANDS.addContext)[0]![0] as string;
  assert.match(added, /\[m42-smoke-[0-9a-f]{12}\]$/);
  const rep = d.requests.find((r) => r.method === 'window.reportResult')!.params;
  assert.deepEqual([rep.requestId, rep.ok], ['smoke:google.google-antigravity@1.14.0', true]);
  const asked = vs.l10n.t('Was the test prompt sent in the {0} panel?', 'Antigravity');
  assert.equal(vs.state.messages.some((m) => m.text === asked), false, 'never asks the user');
  assert.ok(vs.state.messages.some((m) => m.text.startsWith('스모크 테스트를 통과했어요')));
  c.dispose();
});

test('smoke fails when no new session carries the marker in time', async () => {
  const d = fakeDaemon();
  vs.state.commandImpl.set(ANTIGRAVITY_COMMANDS.triggerSend, () => {
    d.sessions.push({ agent: 'antigravity', id: 'someone-else', cwd: FOLDER, updatedAt: new Date().toISOString(), lastPrompt: 'unrelated' });
  });
  const { c, store } = makeController(d);
  DAEMON_BIND_TUNING.smokeTimeoutMs = 150;
  vs.state.answers = [vs.l10n.t('Start test')];
  await c.runSmoke();
  DAEMON_BIND_TUNING.smokeTimeoutMs = 3000;
  const rec = store.get(smokeKey(ID, '1.14.0')) as { ok: boolean; detail: string };
  assert.equal(rec.ok, false);
  assert.match(rec.detail, /no new session with the smoke marker/);
  c.dispose();
});

// ---- 패널 다시 맞추기(표시 없이 매번 — 2026-12-06 왼쪽 패널 보고)

const MOVE_ARGS = [{ viewIds: ['antigravity.panel'], destinationId: 'workbench.view.extension.mark42-antigravity' }];
const maximizes = () => calls(layout.MAXIMIZE_AUX_COMMAND).length;
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
function placer(o: { antigravity?: () => boolean; warns?: string[] } = {}) {
  const log = { info() {}, warn: (m: string) => void o.warns?.push(m) };
  return new layout.AntigravityPanelPlacer({ isAntigravityWindow: o.antigravity ?? (() => true), log, settleMs: 0 });
}

test('layout: the panel is re-asserted on every start — no once-per-profile flag', async () => {
  for (let i = 1; i <= 3; i++) {
    const p = placer(); // 창이 뜰 때마다 새로(확장 다시 시작 = 다시 활성화)
    assert.equal(await p.reassert('startup'), true);
    assert.equal(calls(layout.MOVE_VIEWS_COMMAND).length, i);
    p.dispose();
  }
  assert.deepEqual(calls(layout.MOVE_VIEWS_COMMAND), [MOVE_ARGS, MOVE_ARGS, MOVE_ARGS]);
});

test('layout: concurrent requests are queued, and a not-yet-started one is coalesced', async () => {
  let release!: () => void;
  let active = 0;
  let maxActive = 0;
  vs.state.commandImpl.set(layout.MOVE_VIEWS_COMMAND, async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise<void>((r) => (release = r));
    active--;
  });
  const p = placer();
  const a = p.reassert('startup');
  await tick();
  const b = p.reassert('extension');
  const c = p.reassert('open');
  release();
  await tick();
  release();
  assert.deepEqual(await Promise.all([a, b, c]), [true, true, true]);
  assert.equal(calls(layout.MOVE_VIEWS_COMMAND).length, 2, 'b and c share one run');
  assert.equal(maxActive, 1, 'never interleaved');
  p.dispose();
});

test('layout: the extension (re)appearing in this window re-asserts every time, then maximizes only without tabs', async () => {
  vs.state.extensions.delete(ID);
  const p = placer();
  vs.state.extensionsChanged.fire(); // 다른 확장 변경 — 아직 없어요
  await tick();
  assert.equal(calls(layout.MOVE_VIEWS_COMMAND).length, 0);

  withAntigravityExt('1.14.0');
  vs.state.extensionsChanged.fire();
  vs.state.extensionsChanged.fire(); // 같은 판이 또 보여도 한 번만
  await until(() => maximizes() === 1 || undefined);
  assert.equal(calls(layout.MOVE_VIEWS_COMMAND).length, 1);

  vs.state.extensionsChanged.fire(); // 판이 그대로면 안 해요
  await tick(20);
  assert.equal(calls(layout.MOVE_VIEWS_COMMAND).length, 1);

  // 업데이트 적용(새 판) — 편집기가 열려 있으면 건너뛰어요(옮기기 명령이 보조 사이드바를 열고 포커스를 가져가요)
  vs.state.tabGroups = [{ tabs: [{}] }];
  withAntigravityExt('1.15.0');
  vs.state.extensionsChanged.fire();
  await tick(40);
  assert.equal(calls(layout.MOVE_VIEWS_COMMAND).length, 1, 'tabs open → not moved');
  assert.equal(maximizes(), 1, 'tabs open → no maximize');
  // 대화를 열기 직전(force)에는 탭이 있어도 옮겨요 — 최대화는 안 해요
  assert.equal(await p.reassert('open', { force: true }), true);
  assert.equal(calls(layout.MOVE_VIEWS_COMMAND).length, 2);
  assert.equal(maximizes(), 1);
  vs.state.tabGroups = [];

  // 빠졌다가 다시 생겨도(사용 안 함 → 사용) 다시 맞춰요
  vs.state.extensions.delete(ID);
  vs.state.extensionsChanged.fire();
  withAntigravityExt('1.15.0');
  vs.state.extensionsChanged.fire();
  await until(() => calls(layout.MOVE_VIEWS_COMMAND).length === 3 || undefined);
  p.dispose();
});

test('layout: setting false → never moved; turning it back on re-asserts at once', async () => {
  vs.state.globalConfig['mark42.antigravity.panelInSecondarySidebar'] = false;
  const p = placer();
  assert.equal(await p.reassert('startup', { maximize: true }), false);
  withAntigravityExt('1.15.0');
  vs.state.extensionsChanged.fire();
  await tick(20);
  assert.equal(calls(layout.MOVE_VIEWS_COMMAND).length, 0);
  assert.equal(maximizes(), 0);

  vs.state.globalConfig['mark42.antigravity.panelInSecondarySidebar'] = true;
  vs.state.configChanged.fire({ affectsConfiguration: (k: string) => 'mark42.antigravity.panelInSecondarySidebar'.startsWith(k) });
  await until(() => maximizes() === 1 || undefined);
  assert.deepEqual(calls(layout.MOVE_VIEWS_COMMAND), [MOVE_ARGS]);
  // 다른 설정이 바뀌면 안 해요
  vs.state.configChanged.fire({ affectsConfiguration: (k: string) => k === 'workbench.colorTheme' });
  await tick(20);
  assert.equal(calls(layout.MOVE_VIEWS_COMMAND).length, 1);
  p.dispose();
});

test('layout: only in Antigravity role windows, only with the extension present', async () => {
  let antigravity = false;
  const p = placer({ antigravity: () => antigravity });
  assert.equal(await p.reassert('startup', { maximize: true }), false);
  withAntigravityExt('1.15.0');
  vs.state.extensionsChanged.fire();
  await tick(20);
  assert.equal(calls(layout.MOVE_VIEWS_COMMAND).length, 0, 'Claude/Codex/editor windows are left alone');
  assert.equal(maximizes(), 0);
  antigravity = true; // 신뢰 허용 뒤 역할이 정해졌어요
  vs.state.extensions.delete(ID);
  assert.equal(await p.reassert('role'), false, 'no extension → nothing to move');
  withAntigravityExt('1.15.0');
  assert.equal(await p.reassert('role'), true);
  p.dispose();
});

test('layout: a missing or failing moveViews command is tolerated and warned once', async () => {
  vs.state.commandImpl.set(layout.MOVE_VIEWS_COMMAND, () => {
    throw new Error('command not found');
  });
  const warns: string[] = [];
  const p = placer({ warns });
  assert.equal(await p.reassert('startup', { maximize: true }), false);
  assert.equal(await p.reassert('open'), false);
  assert.equal(warns.length, 1);
  assert.match(warns[0]!, /command not found/);
  assert.equal(maximizes(), 0, 'not moved → this path does not maximize');
  vs.state.commandImpl.delete(layout.MOVE_VIEWS_COMMAND);
  assert.equal(await p.reassert('open'), true, 'works again once the command is there');
  p.dispose();
  assert.equal(await p.reassert('open'), false, 'disposed');
});

test('layout: the adapter re-asserts the panel before opening a conversation, and opens anyway if that fails', async () => {
  const order: string[] = [];
  const a = new AntigravityAdapter(silent, {
    folder: () => FOLDER,
    settleMs: 0,
    beforeOpen: async () => void order.push('place'),
  });
  vs.state.commandImpl.set(ANTIGRAVITY_COMMANDS.newConversation, () => void order.push('new'));
  await a.open(undefined, undefined);
  assert.deepEqual(order, ['place', 'new']);
  const b = new AntigravityAdapter(silent, {
    settleMs: 0,
    beforeOpen: async () => {
      throw new Error('boom');
    },
  });
  assert.deepEqual(await b.open(CONV, undefined), { filled: true });
  assert.deepEqual(calls(ANTIGRAVITY_COMMANDS.openConversation), [[CONV]]);
});

test('layout: watchAgentLayout runs prepare before the first maximize', async () => {
  const order: string[] = [];
  vs.state.commandImpl.set(layout.MAXIMIZE_AUX_COMMAND, () => void order.push('maximize'));
  const d = layout.watchAgentLayout(() => true, 0, async () => void order.push('prepare'));
  await until(() => order.length >= 2 || undefined);
  assert.deepEqual(order, ['prepare', 'maximize']);
  d.dispose();
});

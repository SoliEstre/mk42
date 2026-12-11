// 에이전트 창 EG 띠(eg/egStrip.ts) — 데몬 eg.status·eg.mailbox·eg.mailboxChanged·eg.open, mark42.egShown, 문서 한 번 + 본문 바꾸기, 높이 맞춤
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ErrorCode, RpcError, type AgentKind } from '@mark42/protocol';
import { egStatus, mailbox } from './helpers/egStripFixtures.ts';

const here = dirname(fileURLToPath(import.meta.url));
const stubUrl = pathToFileURL(join(here, 'helpers', 'vscode-stub.ts')).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'vscode') return { url: stubUrl, shortCircuit: true, format: 'module' };
    return next(specifier, context);
  },
});
const vs = (await import(stubUrl)) as typeof import('./helpers/vscode-stub.ts');
const { EgStrip, EG_VIEW_IDS, EG_SHOWN_CONTEXT, EG_STRIP_TUNING, renderEgStripBody } = (await import('../src/eg/egStrip.ts')) as typeof import('../src/eg/egStrip.ts');
const { FIT_HEIGHT_COMMAND } = (await import('../src/tasksView.ts')) as typeof import('../src/tasksView.ts');

const silent = { info() {}, warn() {}, error() {}, debug() {}, show() {} };
const FOLDER = 'C:\\dev\\proj';
const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));
EG_STRIP_TUNING.throttleMs = 30;
EG_STRIP_TUNING.retryMs = [30];

type Reply = (method: string, params: any) => unknown;

function fakeDaemon(reply: Reply) {
  const calls: [string, any][] = [];
  const stateListeners = new Set<(s: string) => void>();
  const notifListeners = new Set<(m: string, p: unknown) => void>();
  const d = {
    state: 'connected' as string,
    connected: true,
    calls,
    get api() {
      return d.connected
        ? {
            request: async (method: string, params: unknown) => {
              calls.push([method, params]);
              return reply(method, params);
            },
          }
        : undefined;
    },
    onStateChange(cb: (s: string) => void) {
      stateListeners.add(cb);
      return { dispose: () => stateListeners.delete(cb) };
    },
    onNotification(cb: (m: string, p: unknown) => void) {
      notifListeners.add(cb);
      return { dispose: () => notifListeners.delete(cb) };
    },
    setState(s: string) {
      d.state = s;
      d.connected = s === 'connected';
      for (const l of stateListeners) l(s);
    },
    notify(method: string, params: unknown) {
      for (const l of notifListeners) l(method, params);
    },
  };
  return d;
}

const defaultReply: Reply = (method) => {
  if (method === 'eg.status') return egStatus();
  if (method === 'eg.mailbox') return mailbox();
  if (method === 'eg.open') return { status: 'forwarded' };
  throw new Error(`unexpected ${method}`);
};

function strip(o: { agent?: AgentKind; session?: () => string | undefined; folder?: () => string | undefined; reply?: Reply } = {}) {
  vs.reset();
  const daemon = fakeDaemon(o.reply ?? defaultReply);
  const s = new EgStrip({
    daemon: daemon as never,
    log: silent,
    agent: () => o.agent,
    folder: o.folder ?? (() => FOLDER),
    sessionId: o.session ?? (() => 'sid-1'),
  });
  return { s, daemon };
}
const shownCtx = () => vs.state.executed.filter((e) => e.id === 'setContext' && e.args[0] === EG_SHOWN_CONTEXT).map((e) => e.args[1]);
const methods = (d: { calls: [string, any][] }) => d.calls.map((c) => c[0]);

test('eg strip: providers for the three agent views; an EG folder sets mark42.egShown once and subscribes the mailbox', async () => {
  const { s, daemon } = strip({ agent: 'claude' });
  try {
    for (const id of Object.values(EG_VIEW_IDS)) assert.ok(vs.state.webviewViewProviders.has(id), id);
    await settle();
    assert.deepEqual(daemon.calls, [
      ['eg.status', { folderPath: FOLDER }],
      ['eg.mailbox', {}],
    ]);
    assert.deepEqual(shownCtx(), [true]);
    await s.reload();
    assert.deepEqual(shownCtx(), [true], 'setContext only when it changes');
    assert.deepEqual(methods(daemon), ['eg.status', 'eg.mailbox', 'eg.status'], 'mailbox not asked again for the same connection and session');
  } finally {
    s.dispose();
  }
});

test('eg strip: the view is a sandboxed shell written once, then body swaps; counts go to the description, never a badge', async () => {
  const { s, daemon } = strip({ agent: 'claude' });
  try {
    await settle();
    const view = vs.createWebviewView(EG_VIEW_IDS.claude);
    s.resolveWebviewView(view as never);
    assert.deepEqual(view.webview.options, { enableScripts: true, enableCommandUris: false, localResourceRoots: [] });
    const html = view.webview.html;
    assert.match(html, /content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-[A-Za-z0-9+/=]+';"/);
    assert.doesNotMatch(html, /connect-src|frame-src|img-src/);
    assert.equal((html.match(/<script/gi) ?? []).length, 1);
    assert.equal(view.description, 'v2.7.0 · ✉3 · ↗1');
    assert.equal(view.badge, undefined);
    assert.match(html, /data-open="status"/);
    assert.match(html, /data-open="board" data-board="own"/);
    assert.equal(view.writes, 1);
    // 보이는 보기가 생겨서 자기 보드 응답을 물어요(probe)
    await settle(60);
    assert.deepEqual(daemon.calls.at(-1), ['eg.status', { folderPath: FOLDER, probe: true }]);
    // 받은 것 알림 → 본문만 바꿔 끼워요
    daemon.notify('eg.mailboxChanged', { mailbox: mailbox({ flags: ['cursor-unknown'] }, { unread: null }) });
    assert.equal(view.description, 'v2.7.0 · ✉? · ↗1');
    assert.equal(view.writes, 1, 'no full rewrite');
    const last = view.webview.posted.at(-1) as { body: string };
    assert.match(last.body, /<span class="bdg unk">\?<\/span>/);
    assert.equal(view.badge, undefined);
  } finally {
    s.dispose();
  }
});

test('eg strip: a non-EG folder hides the view and does not subscribe; non-agent windows ask nothing', async () => {
  const none = egStatus({ adopted: 'none' });
  none.board = { ...none.board, used: false, own: null, targets: [], declared: 'none-detected' };
  const { s, daemon } = strip({ agent: 'codex', reply: (m) => (m === 'eg.status' ? none : mailbox()) });
  try {
    await settle();
    assert.deepEqual(methods(daemon), ['eg.status']);
    assert.deepEqual(shownCtx(), [false]);
  } finally {
    s.dispose();
  }
  const h = strip({ agent: undefined });
  try {
    await settle();
    assert.deepEqual(h.daemon.calls, []);
    assert.deepEqual(shownCtx(), [false]);
  } finally {
    h.s.dispose();
  }
});

test('eg strip: an old daemon (method not found) hides EG and stops asking until reconnect', async () => {
  let n = 0;
  const { s, daemon } = strip({
    agent: 'claude',
    reply: (m) => {
      if (m === 'eg.status' && n++ === 0) throw new RpcError(ErrorCode.MethodNotFound, m);
      return defaultReply(m, {});
    },
  });
  try {
    await settle();
    assert.deepEqual(shownCtx(), [false]);
    await s.reload();
    assert.deepEqual(methods(daemon), ['eg.status']);
    daemon.setState('disconnected');
    daemon.setState('connected');
    await settle();
    assert.deepEqual(methods(daemon), ['eg.status', 'eg.status', 'eg.mailbox']);
    assert.deepEqual(shownCtx(), [false, true]);
  } finally {
    s.dispose();
  }
});

test('eg strip: the eg topic refreshes (throttled), a session change and a reconnect subscribe the mailbox again', async () => {
  let session = 'sid-1';
  const { s, daemon } = strip({ agent: 'claude', session: () => session });
  try {
    await settle();
    daemon.notify('state.changed', { topics: ['sessions'] });
    await settle(60);
    assert.deepEqual(methods(daemon), ['eg.status', 'eg.mailbox'], 'other topics are not for the strip');
    for (let i = 0; i < 4; i++) daemon.notify('state.changed', { topics: ['eg'] });
    await settle(80);
    assert.deepEqual(methods(daemon), ['eg.status', 'eg.mailbox', 'eg.status'], 'one reload for a burst');
    session = 'sid-2';
    await s.sessionChanged();
    assert.deepEqual(methods(daemon).slice(-2), ['eg.status', 'eg.mailbox']);
    daemon.setState('disconnected');
    assert.equal(s.mailbox, undefined, 'mailbox dropped with the connection');
    daemon.notify('eg.mailboxChanged', { mailbox: mailbox() });
    assert.equal(s.mailbox, undefined, 'no subscription, no push accepted');
    daemon.setState('connected');
    await settle();
    assert.deepEqual(methods(daemon).slice(-2), ['eg.status', 'eg.mailbox']);
    assert.ok(s.mailbox);
  } finally {
    s.dispose();
  }
});

test('eg strip: clicks open in the editor window through eg.open — only known openable board ids, never URLs', async () => {
  const { s, daemon } = strip({ agent: 'claude' });
  try {
    await settle();
    const view = vs.createWebviewView(EG_VIEW_IDS.claude);
    s.resolveWebviewView(view as never);
    view.webview.received.fire({ type: 'open', target: 'board', board: 'own' });
    await settle();
    assert.deepEqual(daemon.calls.filter((c) => c[0] === 'eg.open'), [['eg.open', { folderPath: FOLDER, target: 'board', boardId: 'own' }]]);
    view.webview.received.fire({ type: 'open', target: 'board', board: 'https://evil.example/?key=ck-123456' });
    view.webview.received.fire({ type: 'open', target: 'board', board: 'det-00000000' });
    view.webview.received.fire({ type: 'open', target: 'shell' });
    await settle();
    assert.equal(daemon.calls.filter((c) => c[0] === 'eg.open').length, 1, 'unknown targets and ids are dropped');
    view.webview.received.fire({ type: 'open', target: 'status' });
    await settle();
    assert.deepEqual(daemon.calls.filter((c) => c[0] === 'eg.open').at(-1), ['eg.open', { folderPath: FOLDER, target: 'status' }]);
  } finally {
    s.dispose();
  }
});

test('eg strip: an eg.open failure is shown as a warning', async () => {
  const { s } = strip({
    agent: 'claude',
    reply: (m, p) => {
      if (m === 'eg.open') throw new Error('no editor');
      return defaultReply(m, p);
    },
  });
  try {
    await settle();
    assert.equal(await s.open('status'), false);
    assert.match(vs.state.messages.at(-1)!.text, /편집 창에서 열지 못했어요: no editor/);
  } finally {
    s.dispose();
  }
});

test('eg strip: height is fitted only when the Mk42 fit command exists', async () => {
  const { s } = strip({ agent: 'claude' });
  try {
    await settle();
    const view = vs.createWebviewView(EG_VIEW_IDS.claude);
    s.resolveWebviewView(view as never);
    view.webview.received.fire({ type: 'height', px: 28 });
    await settle(300);
    assert.equal(vs.state.executed.filter((e) => e.id === FIT_HEIGHT_COMMAND).length, 0);
  } finally {
    s.dispose();
  }
  const b = strip({ agent: 'claude' });
  vs.state.commandImpl.set(FIT_HEIGHT_COMMAND, () => undefined);
  try {
    await settle();
    const view = vs.createWebviewView(EG_VIEW_IDS.claude);
    b.s.resolveWebviewView(view as never);
    view.webview.received.fire({ type: 'height', px: 28 });
    view.webview.received.fire({ type: 'height', px: -1 });
    await settle(300);
    assert.deepEqual(vs.state.executed.filter((e) => e.id === FIT_HEIGHT_COMMAND).map((e) => e.args), [[EG_VIEW_IDS.claude, 28]]);
  } finally {
    b.s.dispose();
  }
});

test('eg strip: Codex windows show seat n/a; every value is escaped', async () => {
  const st = egStatus();
  st.board.own!.title = '<img src=x onerror=alert(1)>';
  st.board.targets[0]!.title = st.board.own!.title;
  const { s } = strip({
    agent: 'codex',
    reply: (m) => (m === 'eg.status' ? st : mailbox({ participation: 'unsupported', reason: 'agent-not-supported', channels: [] }, { unread: null, sentBadge: null, pendingOut: null })),
  });
  try {
    await settle();
    const view = vs.createWebviewView(EG_VIEW_IDS.codex);
    s.resolveWebviewView(view as never);
    const html = view.webview.html;
    assert.match(html, /좌석: 해당 없음/);
    assert.doesNotMatch(html, /class="mb in"/);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.doesNotMatch(html, /<img/);
    assert.equal(view.description, 'v2.7.0');
  } finally {
    s.dispose();
  }
  assert.match(renderEgStripBody({ message: 'a <b>' }), /a &lt;b&gt;/);
});

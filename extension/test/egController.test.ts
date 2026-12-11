// 편집 창 EG 현황(eg/egController.ts·egStatusPanel.ts·egView.ts·egBoard.ts) — 가짜 vscode + 가짜 데몬으로:
// 뜰 때 첫 탭 자동 열기·되풀이 없음·닫음 기억·복원 탭·명시적 열기·보드 탭(통합 브라우저/시스템 브라우저)·문맥 키·옛 데몬·'eg' 알림
import { test, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ErrorCode, RpcError, type EgProjectStatus, type WindowRole } from '@mark42/protocol';
import { egBoard, egModel } from './egFixtures.ts';

const here = dirname(fileURLToPath(import.meta.url));
const stubUrl = pathToFileURL(join(here, 'helpers', 'vscode-stub.ts')).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'vscode') return { url: stubUrl, shortCircuit: true, format: 'module' };
    return next(specifier, context);
  },
});

const vs = (await import(stubUrl)) as typeof import('./helpers/vscode-stub.ts');
const { EgController, EG_CONTROLLER_TUNING } = (await import('../src/eg/egController.ts')) as typeof import('../src/eg/egController.ts');
const { EG_PANEL_TUNING } = (await import('../src/eg/egStatusPanel.ts')) as typeof import('../src/eg/egStatusPanel.ts');

EG_CONTROLLER_TUNING.startupCapMs = 60;
EG_CONTROLLER_TUNING.refreshDebounceMs = 10;
EG_CONTROLLER_TUNING.retryDelaysMs = [20, 40];
EG_PANEL_TUNING.closeSettleMs = 30;
EG_PANEL_TUNING.tabWaitMs = 200;

const EG_TAB = 'mainThreadWebview-mark42.egStatus';
const log = { info() {}, warn() {}, error() {}, debug() {}, show() {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(fn: () => T | undefined | false, ms = 3000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v !== undefined && v !== false) return v;
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for condition');
    await sleep(5);
  }
}

interface FakePanel {
  viewType: string;
  column: unknown;
  preserveFocus: unknown;
  title: string;
  disposed: boolean;
  reveals: number;
  webview: { html: string; options?: Record<string, unknown>; postMessage(m: unknown): Promise<boolean>; onDidReceiveMessage: unknown };
  dispose(): void;
  tab: { input: unknown; isActive: boolean };
}

/** 패널 만들기·탭 묶음을 진짜처럼: 새 패널의 탭은 Code-OSS처럼 나중에(다음 틱, $acceptEditorTabModel) 활성 묶음 끝에 붙고, 닫으면 탭도 빠져요 */
let created: FakePanel[] = [];
const origCreate = vs.window.createWebviewPanel;
(vs.window as { createWebviewPanel: unknown }).createWebviewPanel = (
  viewType: string,
  title: string,
  show: { viewColumn?: unknown; preserveFocus?: unknown } | undefined,
) => {
  const p = origCreate(viewType, title) as unknown as FakePanel & { reveal(): void; onDidDispose(l: () => void): unknown };
  const group = vs.state.tabGroups.find((g) => (g as { isActive?: boolean }).isActive) ?? vs.state.tabGroups[0];
  const tab = { input: new vs.TabInputWebview(`mainThreadWebview-${viewType}`), isActive: true };
  const rec = p as FakePanel;
  setImmediate(() => {
    if (rec.disposed) return;
    for (const g of vs.state.tabGroups) for (const x of g.tabs) (x as { isActive?: boolean }).isActive = false;
    group?.tabs.push(tab);
    vs.state.tabsChanged.fire({ opened: [tab], changed: [], closed: [] });
  });
  rec.viewType = viewType;
  rec.column = show?.viewColumn;
  rec.preserveFocus = show?.preserveFocus;
  rec.disposed = false;
  rec.reveals = 0;
  rec.tab = tab;
  const dispose = p.dispose;
  rec.dispose = () => {
    rec.disposed = true;
    let removed = false;
    for (const g of vs.state.tabGroups) {
      const i = g.tabs.indexOf(tab);
      if (i >= 0) (g.tabs.splice(i, 1), (removed = true));
    }
    dispose();
    if (removed) vs.state.tabsChanged.fire({ opened: [], changed: [], closed: [tab] });
  };
  p.reveal = () => void rec.reveals++;
  created.push(rec);
  return p;
};

function textTab(name: string) {
  return { input: new vs.TabInputText(vs.Uri.file(`C:\\Dev\\proj\\${name}`)), isActive: false };
}

function memento(init: Record<string, unknown> = {}) {
  const m = new Map(Object.entries(init));
  return { map: m, get: <T>(k: string) => m.get(k) as T, update: async (k: string, v: unknown) => void (v === undefined ? m.delete(k) : m.set(k, v)), keys: () => [...m.keys()] };
}

type Handler = (method: string, params: any) => unknown;

function fakeDaemon(handler: Handler) {
  const stateLs = new Set<(s: string) => void>();
  const noteLs = new Set<(m: string, p: unknown) => void>();
  const requests: { method: string; params: any }[] = [];
  const api = {
    request: async (method: string, params: any) => {
      requests.push({ method, params });
      return handler(method, params);
    },
    notify() {},
    onNotification: () => () => {},
  };
  const d = {
    state: 'disconnected' as string,
    api: undefined as typeof api | undefined,
    requests,
    onStateChange: (cb: (s: string) => void) => (stateLs.add(cb), { dispose: () => stateLs.delete(cb) }),
    onNotification: (cb: (m: string, p: unknown) => void) => (noteLs.add(cb), { dispose: () => noteLs.delete(cb) }),
    connect() {
      d.state = 'connected';
      d.api = api;
      for (const l of [...stateLs]) l('connected');
    },
    disconnect() {
      d.state = 'disconnected';
      d.api = undefined;
      for (const l of [...stateLs]) l('disconnected');
    },
    note(method: string, params: unknown) {
      for (const l of [...noteLs]) l(method, params);
    },
  };
  return d;
}

let disposables: { dispose(): unknown }[] = [];

function setup(o: { model?: EgProjectStatus | (() => unknown); role?: WindowRole | undefined; handler?: Handler; state?: Record<string, unknown> } = {}) {
  const role = { value: ('role' in o ? o.role : 'editor') as WindowRole | undefined };
  const ws = memento(o.state);
  const model = o.model ?? egModel();
  const daemon = fakeDaemon(
    o.handler ??
      ((method) => {
        if (method === 'eg.status') return typeof model === 'function' ? model() : model;
        return {};
      }),
  );
  const ctl = new EgController({
    context: { subscriptions: [], workspaceState: ws as never },
    daemon: daemon as never,
    log,
    role: () => role.value,
    folder: () => 'C:\\Dev\\proj',
  });
  disposables.push(ctl);
  return { ctl, daemon, ws, role };
}

const egContext = () => vs.state.executed.filter((e) => e.id === 'setContext' && String(e.args[0]).startsWith('mark42.eg.')).map((e) => [e.args[0], e.args[1]]);
const statusRequests = (d: { requests: { method: string; params: any }[] }) => d.requests.filter((r) => r.method === 'eg.status');

beforeEach(() => {
  vs.reset();
  created = [];
  vs.state.tabGroups = [{ tabs: [textTab('a.ts'), textTab('b.ts')], viewColumn: 1, isActive: true } as never];
});
afterEach(() => {
  for (const d of disposables.splice(0)) d.dispose();
});

test('editor + confirmed: one EG panel, moved to the first tab, context keys set; reconnect does not open another', async () => {
  const { daemon } = setup();
  daemon.connect();
  const p = await until(() => created[0]);
  assert.equal(p.viewType, 'mark42.egStatus');
  assert.equal(p.column, vs.ViewColumn.One);
  assert.equal(p.title, 'EG 현황 — proj');
  await until(() => vs.state.executed.find((e) => e.id === 'moveActiveEditor'));
  assert.deepEqual(vs.state.executed.find((e) => e.id === 'moveActiveEditor')!.args, [{ to: 'first', by: 'tab' }]);
  assert.deepEqual(egContext(), [['mark42.eg.adopted', 'confirmed'], ['mark42.eg.hasBoard', true]]);
  assert.deepEqual(statusRequests(daemon)[0]!.params, { folderPath: 'C:\\Dev\\proj' }, 'no probe on start');
  // 웹뷰 옵션·CSP
  assert.deepEqual(p.webview.options, { enableScripts: true, enableCommandUris: false, localResourceRoots: [] });
  assert.match(p.webview.html, /Content-Security-Policy/);
  assert.match(p.webview.html, /확정/);

  daemon.disconnect();
  daemon.connect();
  await until(() => statusRequests(daemon).length === 2);
  await sleep(30);
  assert.equal(created.length, 1, 'reconnect never re-runs auto-open');
});

test('no move when the EG tab is already first; settings, closed flag and existing tabs suppress auto-open', async () => {
  vs.state.tabGroups = [{ tabs: [], viewColumn: 1, isActive: true } as never];
  const a = setup();
  a.daemon.connect();
  await until(() => created[0]);
  await sleep(10);
  assert.equal(vs.state.executed.filter((e) => e.id === 'moveActiveEditor').length, 0);
  for (const d of disposables.splice(0)) d.dispose();

  // 복원된(아직 되살리지 않은) 탭이 있으면 새로 만들지 않아요
  created = [];
  vs.state.tabGroups = [{ tabs: [textTab('a.ts'), { input: new vs.TabInputWebview(EG_TAB), isActive: false }], viewColumn: 1, isActive: true } as never];
  const b = setup();
  b.daemon.connect();
  await until(() => statusRequests(b.daemon).length === 1);
  await sleep(20);
  assert.equal(created.length, 0, 'restored tab');
  assert.deepEqual(egContext().slice(-2), [['mark42.eg.adopted', 'confirmed'], ['mark42.eg.hasBoard', true]]);
  for (const d of disposables.splice(0)) d.dispose();

  vs.state.tabGroups = [{ tabs: [textTab('a.ts')], viewColumn: 1, isActive: true } as never];
  const c = setup({ state: { 'mark42.eg.statusClosedByUser': true } });
  c.daemon.connect();
  await until(() => statusRequests(c.daemon).length === 1);
  await sleep(20);
  assert.equal(created.length, 0, 'closed by the user');
  for (const d of disposables.splice(0)) d.dispose();

  vs.state.config['mark42.eg.openStatusOnStart'] = false;
  const e = setup();
  e.daemon.connect();
  await until(() => statusRequests(e.daemon).length === 1);
  await sleep(20);
  assert.equal(created.length, 0, 'setting off');
});

test('presumed shows the view key but opens nothing; none sets none; context keys only in editor windows', async () => {
  const a = setup({ model: egModel({ adopted: 'presumed', seed: null }) });
  a.daemon.connect();
  await until(() => egContext().length === 2);
  await sleep(20);
  assert.deepEqual(egContext(), [['mark42.eg.adopted', 'presumed'], ['mark42.eg.hasBoard', true]]);
  assert.equal(created.length, 0);
  for (const d of disposables.splice(0)) d.dispose();

  vs.state.executed = [];
  const b = setup({ model: egModel({ adopted: 'none' }) });
  b.daemon.connect();
  await until(() => egContext().length === 2);
  assert.deepEqual(egContext(), [['mark42.eg.adopted', 'none'], ['mark42.eg.hasBoard', false]]);
  assert.equal(created.length, 0);
  for (const d of disposables.splice(0)) d.dispose();

  for (const role of ['hub', 'agent-claude', 'agent-codex', 'agent-antigravity', undefined] as const) {
    vs.state.executed = [];
    const x = setup({ role });
    x.daemon.connect();
    x.daemon.note('state.changed', { topics: ['eg'] });
    x.daemon.note('editor.showEg', { target: 'status' });
    await sleep(30);
    assert.equal(statusRequests(x.daemon).length, 0, `${role} never asks eg.status`);
    assert.deepEqual(egContext(), [], `${role} sets no EG context`);
    assert.equal(created.length, 0);
    for (const d of disposables.splice(0)) d.dispose();
  }
});

test('old daemon (MethodNotFound) or a {} reply hides EG without a toast', async () => {
  const a = setup({
    handler: (m) => {
      if (m === 'eg.status') throw new RpcError(ErrorCode.MethodNotFound, 'eg.status');
      return {};
    },
  });
  a.daemon.connect();
  await until(() => statusRequests(a.daemon).length === 1);
  await sleep(20);
  assert.equal(created.length, 0);
  assert.deepEqual(vs.state.messages, []);
  assert.deepEqual(egContext(), [], 'unset context = empty');
  for (const d of disposables.splice(0)) d.dispose();

  vs.state.executed = [];
  const b = setup({ model: () => ({}) });
  b.daemon.connect();
  await until(() => statusRequests(b.daemon).length === 1);
  await sleep(20);
  assert.equal(created.length, 0);
  assert.deepEqual(vs.state.messages, []);
});

test('restricted mode: role appears after trust and a reconnect → the startup runs exactly once', async () => {
  const { daemon, role } = setup({ role: undefined });
  daemon.connect();
  await sleep(20);
  assert.equal(statusRequests(daemon).length, 0);
  role.value = 'editor';
  daemon.disconnect();
  daemon.connect();
  await until(() => created[0]);
  daemon.disconnect();
  daemon.connect();
  await until(() => statusRequests(daemon).length === 2);
  await sleep(20);
  assert.equal(created.length, 1);
});

test('queued editor.openUri waits for the EG panel; a late eg.status releases it at the cap and still auto-opens once', async () => {
  const order: string[] = [];
  const a = setup();
  a.daemon.connect();
  // 데몬이 hello 뒤에 넘기는 줄 선 알림처럼 — 붙자마자(같은 틱)
  void a.ctl.whenStartupSettled().then(() => order.push(`openUri after ${created.length} panel(s)`));
  await until(() => order.length === 1);
  assert.deepEqual(order, ['openUri after 1 panel(s)']);
  for (const d of disposables.splice(0)) d.dispose();

  created = [];
  // 확장이 내려가도 탭은 남아요(직렬화) — 새 창처럼 탭 묶음을 비워요
  vs.state.tabGroups = [{ tabs: [textTab('a.ts')], viewColumn: 1, isActive: true } as never];
  let answer!: (v: unknown) => void;
  const late = setup({ handler: (m) => (m === 'eg.status' ? new Promise((r) => (answer = r)) : {}) });
  late.daemon.connect();
  const t0 = Date.now();
  await late.ctl.whenStartupSettled();
  assert.ok(Date.now() - t0 >= 40, 'released by the cap');
  assert.equal(created.length, 0);
  answer(egModel());
  await until(() => created[0]);
  assert.equal(created.length, 1, 'late first result still auto-opens');
});

test('user close is remembered after the settle time; moving the tab or shutting down is not a close', async () => {
  const a = setup();
  a.daemon.connect();
  const p = await until(() => created[0]);
  p.dispose();
  await until(() => a.ws.map.get('mark42.eg.statusClosedByUser') === true);

  // 옮기기: 닫힘 뒤 1초 안에 다른 묶음에 우리 탭이 다시 생겨요
  a.ws.map.clear();
  await a.ctl.openStatus();
  const p2 = created[1]!;
  vs.state.tabGroups.push({ tabs: [{ input: new vs.TabInputWebview(EG_TAB), isActive: true }], viewColumn: 2, isActive: false } as never);
  p2.dispose();
  await sleep(60);
  assert.equal(a.ws.map.has('mark42.eg.statusClosedByUser'), false, 'moved, not closed');
  vs.state.tabGroups.pop();

  // 창 끄기: 확장 호스트가 먼저 내려가요
  await a.ctl.openStatus();
  const p3 = created[2]!;
  p3.dispose();
  a.ctl.dispose();
  await sleep(60);
  assert.equal(a.ws.map.has('mark42.eg.statusClosedByUser'), false, 'shutdown is not a user close');
});

test('editor.showEg status clears the closed flag and reveals; an unrevived restored tab is closed and recreated in its group', async () => {
  const a = setup({ state: { 'mark42.eg.statusClosedByUser': true } });
  a.daemon.connect();
  await until(() => statusRequests(a.daemon).length === 1);
  await sleep(10);
  assert.equal(created.length, 0);
  a.daemon.note('editor.showEg', { target: 'status' });
  const p = await until(() => created[0]);
  assert.equal(a.ws.map.has('mark42.eg.statusClosedByUser'), false);
  await until(() => statusRequests(a.daemon).some((r: any) => r.params.probe === true));
  a.daemon.note('editor.showEg', { target: 'status' });
  await until(() => p.reveals === 1);
  assert.equal(created.length, 1);
  for (const d of disposables.splice(0)) d.dispose();

  created = [];
  const restored = { input: new vs.TabInputWebview(EG_TAB), isActive: false };
  vs.state.tabGroups = [
    { tabs: [textTab('a.ts')], viewColumn: 1, isActive: true } as never,
    { tabs: [restored], viewColumn: 2, isActive: false } as never,
  ];
  const b = setup();
  b.daemon.connect();
  await until(() => statusRequests(b.daemon).length === 1);
  await b.ctl.openStatus();
  assert.deepEqual(vs.state.closedTabs, [restored]);
  assert.equal(created.length, 1);
  assert.equal(created[0]!.column, 2, 'recreated where the restored tab was');
  // 잘못된 알림은 무시해요
  b.daemon.note('editor.showEg', { target: 'web', boardId: 'https://evil.example/' });
  await sleep(20);
  assert.equal(created.length, 1);
});

test('restored panel is revived by the serializer with safe options and no duplicate on start', async () => {
  vs.state.tabGroups = [{ tabs: [{ input: new vs.TabInputWebview(EG_TAB), isActive: true }], viewColumn: 1, isActive: true } as never];
  const a = setup();
  const ser = vs.state.panelSerializers.get('mark42.egStatus');
  assert.ok(ser, 'serializer registered synchronously');
  const msgs = new vs.EventEmitter<unknown>();
  const disposed = new vs.EventEmitter<void>();
  const panel = {
    title: '',
    iconPath: undefined as unknown,
    visible: false,
    webview: { options: {} as Record<string, unknown>, html: '', onDidReceiveMessage: msgs.event, postMessage: async () => true },
    reveal() {},
    dispose: () => disposed.fire(),
    onDidDispose: disposed.event,
  };
  await ser.deserializeWebviewPanel(panel, undefined);
  assert.deepEqual(panel.webview.options, { enableScripts: true, enableCommandUris: false, localResourceRoots: [] });
  assert.match(panel.webview.html, /불러오는 중/);
  assert.equal((panel.iconPath as { id: string }).id, 'dashboard');
  a.daemon.connect();
  await until(() => panel.webview.html.includes('확정'));
  await sleep(20);
  assert.equal(created.length, 0, 'no second panel');
  // 웹뷰 → 확장: 허용 목록 안의 문서만 열어요
  msgs.fire({ type: 'openDoc', rel: 'AGENTS.md' });
  msgs.fire({ type: 'openDoc', rel: '../secrets.txt' });
  msgs.fire({ type: 'openDoc', rel: '.agent/decisions.md' });
  await sleep(10);
  const opened = vs.state.executed.filter((e) => e.id === 'vscode.open');
  assert.equal(opened.length, 1);
  assert.equal((opened[0]!.args[0] as { fsPath: string }).fsPath, 'C:\\Dev\\proj\\AGENTS.md');
  msgs.fire({ type: 'revealQuestions' });
  await until(() => vs.state.executed.find((e) => e.id === 'revealInExplorer'));
  assert.equal((vs.state.executed.find((e) => e.id === 'revealInExplorer')!.args[0] as { fsPath: string }).fsPath, 'C:\\Dev\\proj\\.agent\\_questions\\open');
});

test('board tab: integrated browser with an origin/** reuse filter, system browser fallback, unknown ids refused, QuickPick for several', async () => {
  vs.state.commandImpl.set('workbench.action.browser.open', () => undefined);
  const a = setup();
  a.daemon.connect();
  await until(() => statusRequests(a.daemon).length === 1);
  a.daemon.note('editor.showEg', { target: 'board', boardId: 'own' });
  const ex = await until(() => vs.state.executed.find((e) => e.id === 'workbench.action.browser.open'));
  assert.deepEqual(ex.args, [{ url: 'http://127.0.0.1:27878/', reuseUrlFilter: 'http://127.0.0.1:27878/**' }]);
  assert.deepEqual(vs.state.openedExternal, []);

  a.daemon.note('editor.showEg', { target: 'board', boardId: 'nope' });
  await until(() => vs.state.messages.find((m) => m.text === '그 보드는 여기서 열 수 없어요.'));
  assert.equal(vs.state.executed.filter((e) => e.id === 'workbench.action.browser.open').length, 1);

  // 여럿이면 고르기(직접 운영 먼저)
  let offered: { label: string; description: string }[] = [];
  (vs.window as { showQuickPick: unknown }).showQuickPick = async (items: { label: string; description: string }[]) => {
    offered = items;
    return items[1];
  };
  await a.ctl.openBoard();
  assert.deepEqual(offered.map((x) => x.description), ['http://127.0.0.1:27878', 'https://eg.example:8443']);
  assert.deepEqual(vs.state.executed.filter((e) => e.id === 'workbench.action.browser.open').at(-1)!.args, [
    { url: 'https://eg.example:8443/', reuseUrlFilter: 'https://eg.example:8443/**' },
  ]);
  (vs.window as { showQuickPick: unknown }).showQuickPick = async () => undefined;

  // 통합 브라우저가 없는 빌드 → 시스템 브라우저
  vs.state.commandImpl.delete('workbench.action.browser.open');
  await a.ctl.openBoard('upstream');
  assert.deepEqual(vs.state.openedExternal, ['https://eg.example:8443/']);
});

test('board tab: one target opens directly; none tells the user; other-machine targets are not openable', async () => {
  vs.state.commandImpl.set('workbench.action.browser.open', () => undefined);
  const one = egBoard({ joins: [], targets: [egBoard().targets[0]!] });
  const a = setup({ model: egModel({ board: one }) });
  a.daemon.connect();
  await until(() => statusRequests(a.daemon).length === 1);
  await a.ctl.openBoard();
  assert.equal(vs.state.executed.filter((e) => e.id === 'workbench.action.browser.open').length, 1);
  for (const d of disposables.splice(0)) d.dispose();

  vs.state.executed = [];
  const other = egBoard({ machine: 'other', joins: [], targets: [{ ...egBoard().targets[0]!, openable: false, reason: 'other-machine' }] });
  const b = setup({ model: egModel({ board: other }) });
  b.daemon.connect();
  await until(() => egContext().length === 2);
  assert.deepEqual(egContext(), [['mark42.eg.adopted', 'confirmed'], ['mark42.eg.hasBoard', false]]);
  await b.ctl.openBoard();
  await b.ctl.openBoard('own');
  assert.equal(vs.state.executed.filter((e) => e.id === 'workbench.action.browser.open').length, 0);
  assert.ok(vs.state.messages.some((m) => m.text === '열 수 있는 보드 선언·탐지 없음'));
});

test("state.changed 'eg' refreshes (debounced); other topics do not; disconnect keeps the model with a banner", async () => {
  let n = 0;
  const a = setup({ model: () => egModel({ openQuestions: ++n }) });
  a.daemon.connect();
  const p = await until(() => created[0]);
  a.daemon.note('state.changed', { topics: ['tasks'] });
  await sleep(30);
  assert.equal(statusRequests(a.daemon).length, 1);
  a.daemon.note('state.changed', { topics: ['eg'] });
  a.daemon.note('state.changed', { topics: ['eg', 'folders'] });
  await until(() => statusRequests(a.daemon).length === 2);
  await sleep(30);
  assert.equal(statusRequests(a.daemon).length, 2, 'debounced into one');
  await until(() => p.webview.html.includes('열린 질문 2'));
  a.daemon.disconnect();
  await until(() => p.webview.html.includes('데몬 연결 안 됨'));
  assert.match(p.webview.html, /열린 질문 2/, 'last model kept');
});

test('overview view renders the buttons and forwards clicks', async () => {
  const a = setup({ model: egModel({ adopted: 'presumed' }) });
  const provider = vs.state.webviewViewProviders.get('mark42.eg.overview');
  assert.ok(provider);
  const view = vs.createWebviewView('mark42.eg.overview');
  provider.resolveWebviewView(view);
  assert.deepEqual(view.webview.options, { enableScripts: true, enableCommandUris: false, localResourceRoots: [] });
  assert.match(view.webview.html, /불러오는 중/);
  a.daemon.connect();
  await until(() => view.description === '추정');
  assert.equal(view.badge, undefined);
  assert.match(view.webview.posted.map((m) => (m as { body: string }).body).join(''), /EG 현황 열기/);
  view.webview.received.fire({ type: 'openStatus' });
  await until(() => created[0]);
  assert.equal(created.length, 1, 'presumed opens on an explicit click');
});

test('an unrevived restored tab closed by the user is remembered; the next start does not auto-open', async () => {
  const restored = { input: new vs.TabInputWebview(EG_TAB), isActive: false };
  vs.state.tabGroups = [{ tabs: [restored, textTab('a.ts')], viewColumn: 1, isActive: true } as never];
  const a = setup();
  a.daemon.connect();
  await until(() => statusRequests(a.daemon).length === 1);
  await sleep(10);
  assert.equal(created.length, 0, 'restored tab is kept');
  // 한 번도 안 보인 탭이라 패널(onDidDispose)이 없어요 — 탭 모델의 닫힘만 와요
  vs.state.tabGroups[0]!.tabs.splice(0, 1);
  vs.state.tabsChanged.fire({ opened: [], changed: [], closed: [restored] });
  await until(() => a.ws.map.get('mark42.eg.statusClosedByUser') === true);
  const saved = Object.fromEntries(a.ws.map);
  for (const d of disposables.splice(0)) d.dispose();

  const b = setup({ state: saved });
  b.daemon.connect();
  await until(() => statusRequests(b.daemon).length === 1);
  await sleep(30);
  assert.equal(created.length, 0, 'not reopened on the next start');

  // open()이 스스로 닫는 낡은 탭은 사용자 닫음이 아니에요
  for (const d of disposables.splice(0)) d.dispose();
  const stale = { input: new vs.TabInputWebview(EG_TAB), isActive: false };
  vs.state.tabGroups = [{ tabs: [textTab('a.ts'), stale], viewColumn: 1, isActive: true } as never];
  const c = setup();
  c.daemon.connect();
  await until(() => statusRequests(c.daemon).length === 1);
  await c.ctl.openStatus();
  vs.state.tabGroups[0]!.tabs.splice(vs.state.tabGroups[0]!.tabs.indexOf(stale), 1);
  vs.state.tabsChanged.fire({ opened: [], changed: [], closed: [stale] });
  await sleep(60);
  assert.equal(c.ws.map.has('mark42.eg.statusClosedByUser'), false);
});

test('a late first result after a queued openUri keeps focus: preserveFocus, first-tab move, then the file is re-activated', async () => {
  const file = textTab('a.ts');
  file.isActive = true;
  vs.state.tabGroups = [{ tabs: [file], viewColumn: 1, isActive: true } as never];
  let answer!: (v: unknown) => void;
  const late = setup({ handler: (m) => (m === 'eg.status' ? new Promise((r) => (answer = r)) : {}) });
  late.daemon.connect();
  await late.ctl.whenStartupSettled();
  answer(egModel());
  const p = await until(() => created[0]);
  assert.equal(p.preserveFocus, true, 'focus kept');
  await until(() => vs.state.executed.find((e) => e.id === 'vscode.open'));
  const ids = vs.state.executed.map((e) => e.id).filter((id) => id === 'moveActiveEditor' || id === 'vscode.open');
  assert.deepEqual(ids, ['moveActiveEditor', 'vscode.open'], 'EG moved first, then the file is brought back');
  const reopen = vs.state.executed.find((e) => e.id === 'vscode.open')!;
  assert.equal((reopen.args[0] as { fsPath: string }).fsPath, 'C:\\Dev\\proj\\a.ts');
  assert.deepEqual(reopen.args[1], { viewColumn: 1, preserveFocus: false });
  for (const d of disposables.splice(0)) d.dispose();

  // 제때 온 결과는 EG가 활성 첫 탭(포커스 가져감, 다시 앞으로 가져오기 없음)
  created = [];
  vs.state.executed = [];
  const f2 = textTab('a.ts');
  f2.isActive = true;
  vs.state.tabGroups = [{ tabs: [f2], viewColumn: 1, isActive: true } as never];
  const onTime = setup();
  onTime.daemon.connect();
  const p2 = await until(() => created[0]);
  assert.equal(p2.preserveFocus, false);
  await until(() => vs.state.executed.find((e) => e.id === 'moveActiveEditor'));
  await sleep(20);
  assert.equal(vs.state.executed.filter((e) => e.id === 'vscode.open').length, 0);
});

test('a late first result keeps a web or preview tab (no URI) in front: EG moved first, then that tab re-activated by its index', async () => {
  // 줄 선 editor.openUri가 연 통합 브라우저 탭이 활성 — TabInputWebview라 주소가 없어요
  const file = textTab('a.ts');
  const web = { input: new vs.TabInputWebview('mainThreadWebview-simpleBrowser.view'), isActive: true, label: 'localhost:3000' };
  vs.state.tabGroups = [{ tabs: [file, web], viewColumn: 1, isActive: true } as never];
  // moveActiveEditor를 진짜처럼: 활성 탭을 첫 자리로
  vs.state.commandImpl.set('moveActiveEditor', () => {
    const tabs = vs.state.tabGroups[0]!.tabs as { isActive?: boolean }[];
    const i = tabs.findIndex((x) => x.isActive);
    if (i > 0) tabs.unshift(...tabs.splice(i, 1));
  });
  let answer!: (v: unknown) => void;
  const late = setup({ handler: (m) => (m === 'eg.status' ? new Promise((r) => (answer = r)) : {}) });
  late.daemon.connect();
  await late.ctl.whenStartupSettled();
  answer(egModel());
  const p = await until(() => created[0]);
  assert.equal(p.preserveFocus, true);
  const again = await until(() => vs.state.executed.find((e) => e.id === 'workbench.action.openEditorAtIndex'));
  const ids = vs.state.executed.map((e) => e.id).filter((id) => ['moveActiveEditor', 'vscode.open', 'workbench.action.openEditorAtIndex'].includes(id));
  assert.deepEqual(ids, ['moveActiveEditor', 'workbench.action.openEditorAtIndex'], 'no vscode.open for a tab without a URI');
  // EG가 0번으로 옮겨진 뒤 웹 탭의 지금 자리(1 → 2)
  assert.deepEqual(vs.state.tabGroups[0]!.tabs.indexOf(web), 2);
  assert.deepEqual(again.args, [2]);
});

test('a late first result does not re-activate the old tab when a newer tab became active meanwhile', async () => {
  const file = textTab('a.ts');
  file.isActive = true;
  vs.state.tabGroups = [{ tabs: [file], viewColumn: 1, isActive: true } as never];
  // 우리 탭이 붙는 그 갱신에서 줄 선 openUri의 웹 탭이 활성이 돼요
  const web = { input: new vs.TabInputWebview('mainThreadWebview-markdown.preview'), isActive: false, label: 'Preview README.md' };
  const sub = vs.state.tabsChanged.event((e) => {
    const mine = e.opened.find((x) => (x as { input?: { viewType?: string } }).input?.viewType === EG_TAB) as { isActive: boolean } | undefined;
    if (!mine) return;
    mine.isActive = false;
    web.isActive = true;
    vs.state.tabGroups[0]!.tabs.push(web);
  });
  let answer!: (v: unknown) => void;
  const late = setup({ handler: (m) => (m === 'eg.status' ? new Promise((r) => (answer = r)) : {}) });
  late.daemon.connect();
  await late.ctl.whenStartupSettled();
  answer(egModel());
  await until(() => created[0]);
  await sleep(300); // 탭 기다림 상한(200ms) 뒤까지
  sub.dispose();
  const ids = vs.state.executed.map((e) => e.id).filter((id) => ['moveActiveEditor', 'vscode.open', 'workbench.action.openEditorAtIndex'].includes(id));
  assert.deepEqual(ids, [], 'the newer preview tab stays in front');
});

test('the move is skipped when another tab became active before our tab showed up', async () => {
  // 우리 탭이 탭 모델에 붙는 그 갱신에서 다른 파일이 이미 활성이에요(줄 선 openUri 경합) — 먼저 구독해서 패널보다 앞서 바꿔요
  const other = textTab('c.ts');
  const sub = vs.state.tabsChanged.event((e) => {
    const mine = e.opened.find((x) => (x as { input?: unknown }).input instanceof vs.TabInputWebview) as { isActive: boolean } | undefined;
    if (!mine) return;
    mine.isActive = false;
    other.isActive = true;
    vs.state.tabGroups[0]!.tabs.push(other);
  });
  const a = setup();
  a.daemon.connect();
  await until(() => created[0]);
  await sleep(300);
  sub.dispose();
  assert.equal(vs.state.executed.filter((e) => e.id === 'moveActiveEditor').length, 0);
});

test('view-state events rewrite the document only on hidden → visible with a changed body', async () => {
  vs.state.tabGroups = [{ tabs: [{ input: new vs.TabInputWebview(EG_TAB), isActive: true }], viewColumn: 1, isActive: true } as never];
  let n = 0;
  const a = setup({ model: () => egModel({ openQuestions: ++n }) });
  const ser = vs.state.panelSerializers.get('mark42.egStatus')!;
  const viewState = new vs.EventEmitter<{ webviewPanel: unknown }>();
  let writes = 0;
  let html = '';
  const posted: unknown[] = [];
  const panel = {
    title: '',
    iconPath: undefined as unknown,
    visible: true,
    active: true,
    webview: {
      options: {} as Record<string, unknown>,
      get html() {
        return html;
      },
      set html(v: string) {
        writes++;
        html = v;
      },
      onDidReceiveMessage: new vs.EventEmitter<unknown>().event,
      postMessage: async (m: unknown) => (posted.push(m), true),
    },
    reveal() {},
    dispose() {},
    onDidDispose: new vs.EventEmitter<void>().event,
    onDidChangeViewState: viewState.event,
  };
  await ser.deserializeWebviewPanel(panel, undefined);
  assert.equal(writes, 1);
  a.daemon.connect();
  await until(() => posted.length === 1, 1000);
  assert.equal(writes, 1, 'visible: body swapped by message');
  // 활성·열만 바뀜 → 다시 쓰지 않아요
  panel.active = false;
  viewState.fire({ webviewPanel: panel });
  viewState.fire({ webviewPanel: panel });
  assert.equal(writes, 1);
  // 숨음 → 보임: 메시지로만 바꾼 본문이 있으니 한 번 다시 써요
  panel.visible = false;
  viewState.fire({ webviewPanel: panel });
  panel.visible = true;
  viewState.fire({ webviewPanel: panel });
  assert.equal(writes, 2);
  assert.match(html, /열린 질문 1/);
  // 숨어 있는 동안 바뀌면 문서로 쓰고, 다시 보여도 같은 본문이면 또 쓰지 않아요
  panel.visible = false;
  viewState.fire({ webviewPanel: panel });
  a.daemon.note('state.changed', { topics: ['eg'] });
  await until(() => html.includes('열린 질문 2'));
  const w = writes;
  panel.visible = true;
  viewState.fire({ webviewPanel: panel });
  assert.equal(writes, w);
});

test('probe results (live + digest) survive a later non-probe refresh of the same own board', async () => {
  const probed = egBoard();
  probed.own = {
    ...probed.own!,
    live: { reachable: true, recognized: true, loginRequired: false, operatorCount: 0, exposed: false, checkedAt: '2026-12-11T10:00:00.000Z' },
    digest: { updatedAt: '2026-12-11T09:59:00.000Z', counts: { current: 3, planned: 4, done: 5, decisionsOpen: 1 }, current: [{ title: 'x' }] },
  };
  let moved = false;
  const a = setup({
    handler: (m, params) => {
      if (m !== 'eg.status') return {};
      if (params.probe) return egModel({ board: probed });
      return egModel({ board: moved ? egBoard({ own: { ...egBoard().own!, port: 27999 } }) : egBoard() });
    },
  });
  a.daemon.connect();
  const p = await until(() => created[0]);
  await a.ctl.refresh(true);
  await until(() => p.webview.html.includes('진행 3 · 예정 4 · 결정 대기 1'));
  assert.match(p.webview.html, /선언된 포트 응답함/);
  a.daemon.note('state.changed', { topics: ['eg'] });
  await until(() => statusRequests(a.daemon).length === 3);
  await sleep(20);
  assert.match(p.webview.html, /진행 3 · 예정 4 · 결정 대기 1/, 'digest kept');
  assert.match(p.webview.html, /선언된 포트 응답함/, 'live kept');
  // 다른 자기 보드(포트가 바뀜)면 옮기지 않아요
  moved = true;
  a.daemon.note('state.changed', { topics: ['eg'] });
  await until(() => statusRequests(a.daemon).length === 4);
  await sleep(20);
  assert.doesNotMatch(p.webview.html, /진행 3/);
});

test('a failing first eg.status shows «읽지 못함» with a refresh button, retries a bounded number of times, then auto-opens once', async () => {
  let fails = 2;
  const a = setup({
    handler: (m) => {
      if (m !== 'eg.status') return {};
      if (fails-- > 0) throw new RpcError(ErrorCode.Timeout, 'eg.status timed out');
      return egModel();
    },
  });
  const provider = vs.state.webviewViewProviders.get('mark42.eg.overview')!;
  const view = vs.createWebviewView('mark42.eg.overview');
  provider.resolveWebviewView(view);
  a.daemon.connect();
  await until(() => view.webview.posted.some((m) => /읽지 못함/.test((m as { body: string }).body)));
  assert.match((view.webview.posted.at(-1) as { body: string }).body, /data-cmd="refresh"/);
  assert.equal(created.length, 0);
  const p = await until(() => created[0]);
  assert.equal(statusRequests(a.daemon).length, 3, 'two retries');
  assert.equal(p.preserveFocus, true, 'deferred auto-open keeps focus');
  for (const d of disposables.splice(0)) d.dispose();

  // 계속 실패하면 정해진 횟수만 다시 시도하고 멈춰요
  created = [];
  const b = setup({
    handler: (m) => {
      if (m === 'eg.status') throw new RpcError(ErrorCode.InvalidPath, 'not a known folder');
      return {};
    },
  });
  b.daemon.connect();
  await until(() => statusRequests(b.daemon).length === 3);
  await sleep(120);
  assert.equal(statusRequests(b.daemon).length, 3, 'stops after the last retry');
  assert.equal(created.length, 0);
  assert.deepEqual(vs.state.messages, [], 'no toast');
});

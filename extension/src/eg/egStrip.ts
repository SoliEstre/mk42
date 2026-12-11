// 에이전트 창 EG 띠(업데이트 2) — 에이전트 보조 사이드바 컨테이너 맨 위의 한 줄짜리 웹뷰 보기(mark42.eg.<agent>).
// EG 알약 + 시드 판 + 하네스 티어 + 토글 알약 / 보드 라벨 + 응답 점 + 자기·합류 / 받은 것·보낸 것 배지(본문 없음, 툴팁은 네이티브 title).
// 데이터는 데몬이 읽어요: eg.status(폴더, state.changed {topics:['eg']}로 다시) + eg.mailbox(이 창 세션 — 부르면 구독, 바뀌면 eg.mailboxChanged).
// 보기는 EG 폴더(확정·추정)나 보드를 쓰는 폴더에서만 보여요(mark42.egShown) — 다른 폴더는 0px. 보기 배지(view.badge)는 쓰지 않아요
// (컨테이너 아이콘에 «작업» 배지와 섞여요) — 수는 보기 설명(view.description)에 적어요.
// 웹뷰는 그리기만 해요: 문서는 한 번 쓰고 본문만 메시지로 바꿔 끼워요(tasksView.ts와 같아요). CSP는 nonce 스크립트 하나, 연결·프레임 없음,
// 명령 URI 막음, 로컬 파일 없음. 누르기(보드 열기·EG 현황 열기)는 데몬 eg.open으로 그 폴더의 편집 창에서 열려요 — 이 창은 그대로 최대화.
import { randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import * as vscode from 'vscode';
import { EG_BOARD_ID_RE, ErrorCode, RpcError, type AgentKind, type DaemonNotificationMap, type EgBoardLive, type EgMailbox, type EgOpenTarget, type EgProjectStatus } from '@mark42/protocol';
import type { DaemonClient } from '../daemonClient.ts';
import { buildStripModel, egStripShown, type EgStripModel } from '../lib/egStripFormat.ts';
import { t as l10nT } from '../l10n.ts';
import type { Logger } from '../log.ts';
import { esc, FIT_HEIGHT_COMMAND } from '../tasksView.ts';

/** package.json views — 각 에이전트 컨테이너의 맨 앞(이 창 에이전트 것만 when으로, EG·보드 폴더만 mark42.egShown으로) */
export const EG_VIEW_IDS: Record<AgentKind, string> = {
  claude: 'mark42.eg.claude',
  codex: 'mark42.eg.codex',
  antigravity: 'mark42.eg.antigravity',
};
const EG_VIEW_SET = new Set(Object.values(EG_VIEW_IDS));
/** 보기 when 컨텍스트 키 — 이 창 폴더가 EG(확정·추정)거나 보드를 쓰면 true */
export const EG_SHOWN_CONTEXT = 'mark42.egShown';
/**
 * throttleMs: 'eg' 주제가 몰려도 이 간격에 한 번만 다시 읽어요. retryMs: 실패 뒤 다시 읽기(그 수만큼만).
 * probeMinMs: 보기가 보일 때 자기 보드 응답(whoami)을 다시 묻는 최소 간격(데몬도 30초 TTL). 시험에서 줄여 써요.
 */
export const EG_STRIP_TUNING = { throttleMs: 1000, retryMs: [2000, 5000, 15_000] as readonly number[], probeMinMs: 60_000 };
const FIT_DEBOUNCE_MS = 250;

type EgDaemon = Pick<DaemonClient, 'api' | 'state' | 'onStateChange' | 'onNotification'>;

/** 보기에 그릴 것 — 안내 한 줄이거나 띠 */
export type EgStripViewModel = { message: string } | { strip: EgStripModel };

export class EgStrip implements vscode.WebviewViewProvider, vscode.Disposable {
  #daemon: EgDaemon;
  #log: Logger;
  #agent: () => AgentKind | undefined;
  #folder: () => string | undefined;
  #sessionId: () => string | undefined;
  #now: () => number;
  #views = new Map<vscode.WebviewView, { subs: vscode.Disposable[]; body: string; shell: boolean }>();
  #subs: vscode.Disposable[] = [];
  /** 마지막으로 읽은 폴더 현황과 그게 어느 폴더(이 창 설정의 경로) 것인지 */
  #status: EgProjectStatus | undefined;
  #statusFor: string | undefined;
  /** 마지막 probe의 자기 보드 응답 — 다음 상태에 live가 없어도 들고 있어요(폴더가 바뀌면 버려요) */
  #live: EgBoardLive | null = null;
  #lastProbe = 0;
  #mailbox: EgMailbox | undefined;
  /** eg.mailbox를 부른 연결 세대·세션 — 바뀌면 다시 불러 구독해요 */
  #mailboxKey: string | undefined;
  /** 옛 데몬·EG 서비스 없음(METHOD_NOT_FOUND) — 다시 연결될 때까지 묻지 않아요 */
  #unsupported = false;
  #inflight: Promise<void> | undefined;
  #again = false;
  #lastLoad = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #failures = 0;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #epoch = 0;
  /** 마지막으로 setContext한 값(null = 아직 안 함) */
  #shown: boolean | null = null;
  #fitTimers = new Map<vscode.WebviewView, ReturnType<typeof setTimeout>>();
  #canFit: boolean | undefined;
  #disposed = false;

  /** agent·folder·sessionId는 읽을 때마다 — 역할은 신뢰 뒤에, 세션은 창이 세션을 든 뒤에 정해져요 */
  constructor(o: {
    daemon: EgDaemon;
    log: Logger;
    agent: () => AgentKind | undefined;
    folder: () => string | undefined;
    sessionId: () => string | undefined;
    now?: () => number;
  }) {
    this.#daemon = o.daemon;
    this.#log = o.log;
    this.#agent = o.agent;
    this.#folder = o.folder;
    this.#sessionId = o.sessionId;
    this.#now = o.now ?? Date.now;
    this.#subs.push(
      ...Object.values(EG_VIEW_IDS).map((id) => vscode.window.registerWebviewViewProvider(id, this)),
      o.daemon.onStateChange(() => {
        if (!o.daemon.api) {
          // 구독은 연결마다라서 다시 붙으면 eg.mailbox부터 다시 불러요. 현황은 들고 있어요(보기가 깜빡이지 않게)
          this.#epoch++;
          this.#mailbox = undefined;
          this.#mailboxKey = undefined;
          this.#failures = 0;
          if (this.#retry) clearTimeout(this.#retry);
          this.#retry = undefined;
        } else {
          this.#unsupported = false;
        }
        this.#render();
        if (o.daemon.api) void this.reload();
      }),
      o.daemon.onNotification((method, params) => {
        if (method === 'state.changed') {
          const topics = (params as Partial<DaemonNotificationMap['state.changed']> | undefined)?.topics;
          if (Array.isArray(topics) && topics.includes('eg')) this.refresh();
        } else if (method === 'eg.mailboxChanged') {
          const mb = (params as Partial<DaemonNotificationMap['eg.mailboxChanged']> | undefined)?.mailbox;
          if (!this.#agent() || !this.#mailboxKey || !isMailbox(mb)) return;
          this.#mailbox = mb;
          this.#render();
        }
      }),
    );
    void this.reload();
  }

  /** 지금 현황(이 창 폴더 것일 때만) */
  get status(): EgProjectStatus | undefined {
    return this.#statusFor !== undefined && this.#statusFor === this.#folder() ? this.#status : undefined;
  }
  get mailbox(): EgMailbox | undefined {
    return this.#mailbox;
  }

  /** state.changed {topics:['eg']} 등 — 몰려도 1초에 한 번만 */
  refresh(): void {
    if (this.#disposed || this.#timer) return;
    const wait = Math.max(0, this.#lastLoad + EG_STRIP_TUNING.throttleMs - Date.now());
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.reload();
    }, wait);
  }

  /** 창이 세션을 들었거나 바꿨을 때 — 받은 것·보낸 것을 새 세션으로 다시 구독해요 */
  sessionChanged(): Promise<void> {
    return this.reload();
  }

  /** 바로 다시 읽어요. 읽는 중이면 끝난 뒤 한 번 더 */
  reload(): Promise<void> {
    if (this.#disposed) return Promise.resolve();
    if (this.#inflight) {
      this.#again = true;
      return this.#inflight;
    }
    this.#inflight = this.#load().finally(() => {
      this.#inflight = undefined;
      if (this.#again && !this.#disposed) {
        this.#again = false;
        this.refresh();
      }
    });
    return this.#inflight;
  }

  async #load(): Promise<void> {
    this.#lastLoad = Date.now();
    const agent = this.#agent();
    const folder = agent ? this.#folder() : undefined;
    if (folder !== this.#statusFor) {
      this.#statusFor = folder;
      this.#status = undefined;
      this.#live = null;
      this.#lastProbe = 0;
      this.#mailbox = undefined;
      this.#mailboxKey = undefined;
      this.#failures = 0;
    }
    const api = this.#daemon.api;
    if (!agent || !folder) {
      this.#setShown(false);
      this.#render();
      return;
    }
    if (!api) {
      this.#render();
      return;
    }
    if (this.#unsupported) return;
    const epoch = this.#epoch;
    const probe = this.#anyVisible() && this.#now() - this.#lastProbe >= EG_STRIP_TUNING.probeMinMs;
    let status: EgProjectStatus;
    try {
      status = await api.request('eg.status', probe ? { folderPath: folder, probe: true } : { folderPath: folder });
    } catch (e) {
      if (this.#disposed || epoch !== this.#epoch) return;
      if (e instanceof RpcError && e.code === ErrorCode.MethodNotFound) {
        // 옛 데몬 — EG를 숨겨요
        this.#unsupported = true;
        this.#status = undefined;
        this.#setShown(false);
        this.#render();
        return;
      }
      this.#log.warn(`eg strip: status failed: ${e instanceof Error ? e.message : String(e)}`);
      this.#failures++;
      this.#retryLater();
      this.#render();
      return;
    }
    if (this.#disposed || epoch !== this.#epoch) return;
    if (this.#folder() !== folder) {
      this.#again = true; // 읽는 사이 폴더가 바뀌었어요
      return;
    }
    this.#failures = 0;
    this.#status = status;
    if (probe) this.#lastProbe = this.#now();
    const live = status?.board?.own?.live;
    if (live) this.#live = live;
    const shown = egStripShown(status);
    this.#setShown(shown);
    if (shown) await this.#ensureMailbox(agent, epoch);
    else {
      this.#mailbox = undefined;
      this.#mailboxKey = undefined;
    }
    this.#render();
  }

  /** eg.mailbox — 이 연결·세션에서 아직 안 불렀으면 불러서 구독해요(알림은 바뀐 것만 와요) */
  async #ensureMailbox(agent: AgentKind, epoch: number): Promise<void> {
    const key = `${epoch}:${agent}:${this.#sessionId() ?? ''}`;
    if (key === this.#mailboxKey) return;
    const api = this.#daemon.api;
    if (!api) return;
    this.#mailboxKey = key;
    try {
      const mb = await api.request('eg.mailbox', {});
      if (this.#disposed || epoch !== this.#epoch || this.#mailboxKey !== key) return;
      this.#mailbox = isMailbox(mb) ? mb : undefined;
    } catch (e) {
      if (this.#disposed || epoch !== this.#epoch) return;
      if (this.#mailboxKey === key) this.#mailboxKey = undefined; // 다음 읽기에 다시
      this.#log.warn(`eg strip: mailbox failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  #retryLater(): void {
    const wait = EG_STRIP_TUNING.retryMs[this.#failures - 1];
    if (wait === undefined || this.#retry || this.#disposed) return;
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      if (!this.#disposed && this.#failures > 0) void this.reload();
    }, wait);
  }

  /** 보기 when 키 — 바뀔 때만 setContext */
  #setShown(v: boolean): void {
    if (this.#shown === v) return;
    this.#shown = v;
    void vscode.commands.executeCommand('setContext', EG_SHOWN_CONTEXT, v);
  }

  #anyVisible(): boolean {
    return [...this.#views.keys()].some((v) => v.visible);
  }

  model(): EgStripViewModel {
    const agent = this.#agent();
    if (!agent) return { message: vscode.l10n.t('EG status is shown only in agent windows.') };
    const status = this.status;
    if (!this.#daemon.api && !status) {
      return { message: this.#daemon.state === 'connecting' ? vscode.l10n.t('Connecting to the daemon…') : vscode.l10n.t('Not connected to the daemon.') };
    }
    if (!status) return { message: vscode.l10n.t('Loading…') };
    const folder = this.#folder() ?? status.folderPath;
    return {
      strip: buildStripModel({ status, mailbox: this.#mailbox ?? null, agent, folderName: basename(folder) || folder, live: this.#live }, l10nT),
    };
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    if (this.#disposed) return;
    view.webview.options = { enableScripts: true, enableCommandUris: false, localResourceRoots: [] };
    const entry = { subs: [] as vscode.Disposable[], body: '', shell: false };
    this.#views.set(view, entry);
    entry.subs.push(
      view.onDidChangeVisibility(() => {
        if (!view.visible) entry.shell = false;
        else {
          this.#renderView(view, this.model());
          // 다시 보이면 자기 보드 응답을 (간격이 지났으면) 다시 물어요
          if (this.#now() - this.#lastProbe >= EG_STRIP_TUNING.probeMinMs) this.refresh();
        }
      }),
      view.onDidDispose(() => {
        for (const s of entry.subs.splice(0)) s.dispose();
        this.#views.delete(view);
      }),
      view.webview.onDidReceiveMessage((m: unknown) => this.#onMessage(view, m)),
    );
    this.#render();
    if (!this.status || this.#now() - this.#lastProbe >= EG_STRIP_TUNING.probeMinMs) this.refresh();
  }

  #onMessage(view: vscode.WebviewView, m: unknown): void {
    if (!m || typeof m !== 'object') return;
    const msg = m as { type?: unknown; px?: unknown; target?: unknown; board?: unknown };
    if (msg.type === 'height') {
      if (typeof msg.px === 'number' && Number.isFinite(msg.px) && msg.px >= 0) this.#fitHeight(view, msg.px);
      return;
    }
    if (msg.type === 'open' && (msg.target === 'status' || msg.target === 'board')) {
      void this.open(msg.target, typeof msg.board === 'string' ? msg.board : undefined);
    }
  }

  /**
   * 그 폴더의 편집 창에서 EG 현황·보드 탭을 열어요(데몬 eg.open — 편집 창을 앞으로, 없으면 띄워요).
   * 보드 id는 지금 현황의 열 수 있는 대상일 때만 보내요(URL은 오가지 않아요). 없으면 편집 창이 고르게 해요.
   */
  async open(target: EgOpenTarget, boardId?: string): Promise<boolean> {
    const api = this.#daemon.api;
    const status = this.status;
    if (!api || !status) {
      void vscode.window.showWarningMessage(vscode.l10n.t('Not connected to the daemon.'));
      return false;
    }
    let id: string | undefined;
    if (target === 'board') {
      const ok = status.board?.targets?.find((x) => x.id === boardId && x.openable);
      if (boardId !== undefined && (!ok || !EG_BOARD_ID_RE.test(boardId))) return false;
      id = boardId;
    }
    try {
      await api.request('eg.open', { folderPath: status.folderPath, target, ...(id ? { boardId: id } : {}) });
      return true;
    } catch (e) {
      void vscode.window.showWarningMessage(vscode.l10n.t('Could not open it in the editor window: {0}', e instanceof Error ? e.message : String(e)));
      return false;
    }
  }

  /** 보기 높이를 내용에 맞춰요(Mk42 패치 mark42.views.fitHeight). 옛 빌드면 그대로 */
  #fitHeight(view: vscode.WebviewView, px: number): void {
    clearTimeout(this.#fitTimers.get(view));
    this.#fitTimers.set(
      view,
      setTimeout(() => {
        this.#fitTimers.delete(view);
        void (async () => {
          if (this.#canFit === undefined) this.#canFit = (await vscode.commands.getCommands(true)).includes(FIT_HEIGHT_COMMAND);
          if (this.#canFit && view.visible && !this.#disposed) await vscode.commands.executeCommand(FIT_HEIGHT_COMMAND, view.viewType, px);
        })().catch(() => undefined);
      }, FIT_DEBOUNCE_MS),
    );
  }

  #render(): void {
    if (this.#disposed) return;
    const model = this.model();
    const description = 'strip' in model ? model.strip.description : '';
    for (const view of this.#views.keys()) {
      if (!EG_VIEW_SET.has(view.viewType)) continue;
      view.description = description || undefined;
      if (view.visible) this.#renderView(view, model);
    }
  }

  #renderView(view: vscode.WebviewView, model: EgStripViewModel): void {
    const entry = this.#views.get(view);
    if (!entry) return;
    const body = renderEgStripBody(model);
    if (!entry.shell) {
      entry.shell = true;
      entry.body = body;
      view.webview.html = renderEgStripHtml(model, randomBytes(16).toString('base64'));
      return;
    }
    if (body === entry.body) return;
    entry.body = body;
    void view.webview.postMessage({ body });
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#timer) clearTimeout(this.#timer);
    if (this.#retry) clearTimeout(this.#retry);
    for (const t of this.#fitTimers.values()) clearTimeout(t);
    this.#fitTimers.clear();
    this.#timer = undefined;
    this.#retry = undefined;
    for (const e of this.#views.values()) for (const s of e.subs.splice(0)) s.dispose();
    this.#views.clear();
    for (const s of this.#subs.splice(0)) s.dispose();
  }
}

function isMailbox(x: unknown): x is EgMailbox {
  const m = x as Partial<EgMailbox> | undefined;
  return !!m && typeof m === 'object' && Array.isArray(m.channels) && !!m.totals && typeof m.totals === 'object' && Array.isArray(m.flags) && Array.isArray(m.recent) && Array.isArray(m.recentSent);
}

// ---- HTML (모든 데이터는 esc로 — 이름·라벨은 프로젝트 파일에서 온 값이에요)

const CSP = "default-src 'none'; style-src 'unsafe-inline';";

const CSS = `
body { margin: 0; padding: 3px 8px 4px; color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-size: 12px; line-height: 18px; }
.empty { color: var(--vscode-descriptionForeground); margin: 0; }
.strip { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; }
.grp { display: inline-flex; align-items: center; gap: 4px; min-width: 0; flex-wrap: wrap; }
button { font: inherit; color: inherit; background: none; border: 0; padding: 0; margin: 0; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; border-radius: 3px; }
button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
button:hover .lbl, button:hover.egp { text-decoration: underline; }
.egp { font-size: 10px; font-weight: 700; line-height: 14px; padding: 0 5px; border-radius: 7px; color: var(--vscode-badge-foreground); background: var(--vscode-badge-background); }
.egp.presumed { background: none; color: var(--vscode-descriptionForeground); border: 1px dashed currentColor; }
.ver, .tier { color: var(--vscode-descriptionForeground); white-space: nowrap; }
.tg { font-size: 10px; line-height: 14px; padding: 0 4px; border-radius: 3px; border: 1px solid var(--vscode-editorWidget-border, rgba(128,128,128,.45)); white-space: nowrap; }
.tg.default, .tg.resolver { color: var(--vscode-descriptionForeground); }
.tg.unknown { color: var(--vscode-disabledForeground, var(--vscode-descriptionForeground)); border-style: dashed; }
.tg.invalid { color: var(--vscode-errorForeground); border-color: currentColor; }
.tg.stale { font-style: italic; }
.lbl { max-width: 16em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dot { font-size: 10px; }
.dot.up { color: var(--vscode-testing-iconPassed, var(--vscode-charts-green, inherit)); }
.dot.down { color: var(--vscode-errorForeground); }
.dot.unknown { color: var(--vscode-disabledForeground, var(--vscode-descriptionForeground)); }
.tag, .seat { color: var(--vscode-descriptionForeground); white-space: nowrap; }
.warnc { color: var(--vscode-editorWarning-foreground, var(--vscode-charts-yellow, inherit)); }
.mb { white-space: nowrap; }
.bdg { font-size: 10px; font-weight: 600; line-height: 14px; min-width: 8px; padding: 0 4px; border-radius: 7px; text-align: center; color: var(--vscode-badge-foreground); background: var(--vscode-badge-background); }
.bdg.unk { background: none; color: var(--vscode-descriptionForeground); border: 1px solid currentColor; }
.out.warn .bdg { color: var(--vscode-editor-background, #fff); background: var(--vscode-editorWarning-foreground, var(--vscode-charts-yellow, #cca700)); }
`;

const SCRIPT = `const vscode = acquireVsCodeApi();
let last = -1;
let queued = false;
function report() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    const px = Math.ceil(document.body.getBoundingClientRect().height);
    if (Math.abs(px - last) < 2) return;
    last = px;
    vscode.postMessage({ type: 'height', px });
  });
}
document.addEventListener('click', (e) => {
  const t = e.target;
  const el = t && t.closest ? t.closest('[data-open]') : null;
  if (!el) return;
  e.preventDefault();
  const m = { type: 'open', target: el.dataset.open };
  if (el.dataset.board) m.board = el.dataset.board;
  vscode.postMessage(m);
});
window.addEventListener('message', (e) => {
  const m = e.data;
  if (!m || typeof m.body !== 'string') return;
  const a = document.activeElement;
  const f = a && a.dataset ? a.dataset.focus : undefined;
  document.body.innerHTML = m.body;
  if (f) for (const x of document.querySelectorAll('[data-focus]')) if (x.dataset.focus === f) { try { x.focus({ preventScroll: true }); } catch (_) {} break; }
  report();
});
window.addEventListener('resize', report);
report();`;

export function renderEgStripHtml(model: EgStripViewModel, nonce = randomBytes(16).toString('base64')): string {
  return (
    `<!DOCTYPE html><html lang="${esc(vscode.env.language || 'en')}"><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${CSP} script-src 'nonce-${nonce}';">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<style>${CSS}</style></head><body>${renderEgStripBody(model)}<script nonce="${nonce}">${SCRIPT}</script></body></html>`
  );
}

/** 본문 — 문서가 뜬 뒤에는 이것만 메시지로 보내요 */
export function renderEgStripBody(model: EgStripViewModel): string {
  if ('message' in model) return `<p class="empty">${esc(model.message)}</p>`;
  const s = model.strip;
  const groups: string[] = [];
  if (s.eg) {
    const pills = s.eg.pills.map((p) => `<span class="tg ${p.cls}${p.stale ? ' stale' : ''}" title="${esc(p.title)}">${esc(p.text)}</span>`).join('');
    groups.push(
      `<span class="grp eg">` +
        `<button class="egp${s.eg.presumed ? ' presumed' : ''}" data-open="status" data-focus="eg" title="${esc(s.eg.title)}">${esc(s.eg.pill)}</button>` +
        `<span class="ver" title="${esc(s.eg.title)}">${esc(s.eg.version)}</span>` +
        `<span class="tier">${esc(s.eg.tier)}</span>${pills}</span>`,
    );
  }
  const boardOpen = s.board?.openable ? ` data-open="board"${s.board.boardId ? ` data-board="${esc(s.board.boardId)}"` : ''}` : '';
  if (s.board) {
    const b = s.board;
    const inner =
      `<span class="glyph${b.distrusted ? ' warnc' : ''}">${b.distrusted ? '⚠' : '◆'}</span><span class="lbl">${esc(b.label)}</span>` +
      (b.distrusted ? '' : `<span class="dot ${b.dot}">${b.dot === 'up' ? '●' : b.dot === 'down' ? '○' : '◌'}</span>`) +
      (b.tag ? `<span class="tag">${esc(b.tag)}</span>` : '');
    groups.push(
      `<span class="grp board">` +
        (b.openable ? `<button${boardOpen} data-focus="board" title="${esc(b.title)}">${inner}</button>` : `<span class="grp" title="${esc(b.title)}">${inner}</span>`) +
        `</span>`,
    );
  }
  const mail: string[] = [];
  if (s.inbox) {
    const i = s.inbox;
    const badge = i.badge ? `<span class="bdg${i.unknown ? ' unk' : ''}">${esc(i.badge)}</span>` : '';
    const attrs = `class="mb in" data-focus="inbox" title="${esc(i.title)}" aria-label="${esc(i.aria)}"`;
    mail.push(boardOpen ? `<button ${attrs}${boardOpen}>✉${badge}</button>` : `<span ${attrs} role="img">✉${badge}</span>`);
  }
  if (s.sent) {
    const o = s.sent;
    const badge = o.badge ? `<span class="bdg${o.unknown && !o.warn ? ' unk' : ''}">${esc(o.badge)}</span>` : '';
    mail.push(`<span class="mb out${o.warn ? ' warn' : ''}" title="${esc(o.title)}" aria-label="${esc(o.aria)}" role="img">↗${badge}</span>`);
  }
  if (s.seat) mail.push(`<span class="seat" title="${esc(s.seat.title)}">${esc(s.seat.text)}</span>`);
  if (mail.length) groups.push(`<span class="grp mail">${mail.join('')}</span>`);
  return `<div class="strip">${groups.join('')}</div>`;
}

// 에이전트 창의 «작업» 보기 — 이 창 세션의 백그라운드 작업(워크플로우 단계·진행률, 서브에이전트 상태·토큰·걸린 시간)을
// 에이전트 패널과 같은 보조 사이드바 컨테이너(패널 아래)에 보여 줘요. 실행 중이면 상태 표시줄에도 수·토큰을 띄워요.
// 웹뷰는 확장이 만든(모두 이스케이프한) HTML만 그려요. 문서는 보일 때 한 번 쓰고, 그다음엔 본문만 메시지로 바꿔 끼워요 — 통째로
// 다시 쓰면 실행 중 몇 초마다 스크롤이 처음으로 가요. 스크립트는 nonce 하나(본문 바꾸기·펼침 기억·포커스 유지)뿐이고 명령 URI·로컬 파일은 막아요.
// 데이터: 데몬 tasks.list(이 창이 든 세션만) — state.changed {topics:['tasks']}와 세션이 바뀔 때 다시 읽어요.
// 에이전트 창마다 «실행» 보기도 있어요 — 같은 데이터의 터미널 명령(제목·실행 시간, Codex·Antigravity는 명령 첫 줄도)을 보여 줘요.
// 두 보기 모두 높이를 내용에 맞춰요.
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { assertNever, type AgentKind, type BackgroundAgent, type BackgroundRun, type BackgroundTaskStatus, type BackgroundWorkflow, type SessionTasks } from '@mark42/protocol';
import type { DaemonClient } from './daemonClient.ts';
import {
  cliBadges,
  cliBlocks,
  currentPhaseIndex,
  elapsedMs,
  formatDuration,
  formatTokens,
  modelText,
  plainRuns,
  progressRatio,
  runCommand,
  runningRuns,
  sortAgents,
  statusLabel,
  TASK_STATUSES,
  tasksTotals,
  tokensDetail,
  totalsText,
  type TasksTotals,
} from './lib/tasksFormat.ts';
import { t as l10nT } from './l10n.ts';
import type { Logger } from './log.ts';

/** package.json views — 각 에이전트 확장의 보조 사이드바 컨테이너에 넣어요(이 창 에이전트 것만 when으로 보여요) */
export const TASKS_VIEW_IDS: Record<AgentKind, string> = {
  claude: 'mark42.tasks.claude',
  codex: 'mark42.tasks.codex',
  // Antigravity는 보조 사이드바 컨테이너가 없어 Mark42가 만든 컨테이너(mark42-antigravity)에 넣고 패널을 그리로 옮겨요(agentLayout.ts)
  antigravity: 'mark42.tasks.antigravity',
};
/**
 * «실행»(터미널 명령) 보기 — 각 에이전트 컨테이너의 «작업» 바로 아래. 제목: Claude는 명령 설명, Antigravity는 도구 요약(+ 명령 첫 줄),
 * Codex는 설명이 없어 명령 첫 줄(2026-12-06부터 Codex·Antigravity도)
 */
export const RUNS_VIEW_IDS: Record<AgentKind, string> = {
  claude: 'mark42.runs.claude',
  codex: 'mark42.runs.codex',
  antigravity: 'mark42.runs.antigravity',
};
const RUNS_VIEW_SET = new Set(Object.values(RUNS_VIEW_IDS));
/** 보기 종류 — 작업(워크플로우·서브에이전트) / 실행(터미널 명령) */
export type TasksPane = 'tasks' | 'runs';
export const AGENT_KIND_CONTEXT = 'mark42.agentKind';
/** state.changed가 몰려도 1초에 한 번만 다시 읽어요 */
const THROTTLE_MS = 1000;
/**
 * 불러오기에 실패했을 때: 데몬이 잠깐 바빠 한 번 놓친 것(시간 초과)으로는 화면을 비우지 않아요 — 방금 목록을 그대로 두고 곧 다시 읽어요.
 * 이어서 KEEP_FAILURES번 넘게 실패하면 옛 «실행 중»을 붙들고 있지 않게 비우고 알려요. 다시 읽기는 RETRY_MS 간격으로 그 수만큼만
 * (그 뒤로는 데몬의 바뀜 알림·다시 연결을 기다려요). 시험에서 줄여 써요.
 */
export const TASKS_VIEW_TUNING = { keepFailures: 1, retryMs: [2000, 5000, 15_000] as readonly number[] };
/** 실행 중이고 보기가 보이면 걸린 시간을 이 간격으로 다시 그려요 */
const TICK_MS = 5000;

type TasksDaemon = Pick<DaemonClient, 'api' | 'state' | 'onStateChange'>;

/** 보기에 그릴 것 — 안내 한 줄이거나 작업 목록이거나 터미널 명령 목록 */
export type TasksViewModel = { message: string } | { tasks: SessionTasks; now: number } | { runs: readonly BackgroundRun[]; now: number };

export class TasksMonitor implements vscode.WebviewViewProvider, vscode.Disposable {
  #daemon: TasksDaemon;
  #log: Logger;
  #agent: () => AgentKind | undefined;
  #sessionId: () => string | undefined;
  #now: () => number;
  #status: vscode.StatusBarItem;
  #views = new Map<vscode.WebviewView, { subs: vscode.Disposable[]; body: string; shell: boolean }>();
  #subs: vscode.Disposable[] = [];
  /** 이 세션의 작업(마지막으로 읽은 것) */
  #data: SessionTasks | undefined;
  /** #data가 어느 세션 것인지 — 세션이 바뀌면 비워요 */
  #for: string | undefined;
  #loaded = false;
  #error = false;
  #inflight: Promise<void> | undefined;
  #again = false;
  #lastLoad = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** 이어진 불러오기 실패 수와 다시 읽기 타이머 */
  #failures = 0;
  #retry: ReturnType<typeof setTimeout> | undefined;
  /** 연결 세대 — 끊길 때마다 올라가요(끊기며 거절된 요청을 «불러오기 실패»로 세지 않게) */
  #epoch = 0;
  #tick: ReturnType<typeof setInterval> | undefined;
  /** 마지막으로 setContext한 에이전트(null = 아직 안 함) */
  #ctxAgent: AgentKind | '' | null = null;
  #disposed = false;

  /** agent·sessionId는 읽을 때마다 — 역할은 신뢰 뒤에, 세션은 창이 세션을 든 뒤에 정해져요 */
  constructor(o: {
    daemon: TasksDaemon;
    log: Logger;
    agent: () => AgentKind | undefined;
    sessionId: () => string | undefined;
    now?: () => number;
  }) {
    this.#daemon = o.daemon;
    this.#log = o.log;
    this.#agent = o.agent;
    this.#sessionId = o.sessionId;
    this.#now = o.now ?? Date.now;
    this.#status = vscode.window.createStatusBarItem('mark42.tasks.status', vscode.StatusBarAlignment.Left, 95);
    this.#status.name = vscode.l10n.t('Mark42 background tasks');
    this.#subs.push(
      this.#status,
      ...[...Object.values(TASKS_VIEW_IDS), ...RUNS_VIEW_SET].map((id) => vscode.window.registerWebviewViewProvider(id, this)),
      // 끊기면 바로 실행 중 표시를 거두고, 붙으면 다시 읽어요
      o.daemon.onStateChange(() => {
        // 끊긴 사이의 목록은 버려요 — 다시 붙은 뒤 첫 불러오기가 실패해도 끊기기 전 «실행 중»이 되살아나지 않게
        if (!o.daemon.api) {
          this.#data = undefined;
          this.#loaded = false;
          this.#failures = 0;
          // 다시 붙으면 «불러오는 중»부터 — 끊기기 전의 오류 문구·다시 읽기 타이머를 들고 가지 않아요
          this.#error = false;
          this.#epoch++;
          if (this.#retry) clearTimeout(this.#retry);
          this.#retry = undefined;
        }
        this.#render();
        this.refresh();
      }),
    );
    this.#syncContext();
    this.refresh();
  }

  /** 지금 보여 줄 데이터 — 연결돼 있고 이 창이 지금 든 세션 것일 때만 */
  #current(): SessionTasks | undefined {
    if (!this.#daemon.api || !this.#loaded || this.#for === undefined || this.#for !== this.#sessionId()) return undefined;
    return this.#data;
  }

  /** 지금 합계(상태 표시줄·배지와 같은 값) */
  get totals(): TasksTotals {
    return tasksTotals(this.#current());
  }

  /** state.changed {topics:['tasks']} 등 — 몰려도 1초에 한 번만 다시 읽어요 */
  refresh(): void {
    if (this.#disposed || this.#timer) return;
    const wait = Math.max(0, this.#lastLoad + THROTTLE_MS - Date.now());
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.reload();
    }, wait);
  }

  /** 바로 다시 읽어요(창이 세션을 들었을 때). 읽는 중이면 끝난 뒤 한 번 더 */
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
    const agent = this.#syncContext();
    const api = this.#daemon.api;
    const sessionId = agent ? this.#sessionId() : undefined;
    if (sessionId !== this.#for) {
      this.#for = sessionId;
      this.#data = undefined;
      this.#loaded = false;
      this.#error = false;
      this.#failures = 0;
    }
    if (!agent || !api || !sessionId) {
      // 연결이 끊기면 실행 중 표시가 남지 않게 비워요
      this.#data = undefined;
      this.#loaded = false;
      this.#render();
      return;
    }
    if (!this.#loaded) this.#render();
    const epoch = this.#epoch;
    try {
      const list = await api.request('tasks.list', { sessionId, agent, include: ['cliRuns'] });
      if (this.#disposed) return;
      if (this.#sessionId() !== sessionId) {
        this.#again = true; // 읽는 사이 세션이 바뀌었어요 — 옛 답은 버리고 새 세션으로 다시
      } else {
        this.#data = Array.isArray(list) ? list.find((t) => t?.sessionId === sessionId) : undefined;
        this.#loaded = true;
        this.#error = false;
        this.#failures = 0;
      }
    } catch (e) {
      if (this.#disposed) return;
      this.#log.warn(`tasks view load failed: ${e instanceof Error ? e.message : String(e)}`);
      // 요청을 보낸 연결이 끊겨 거절된 것은 실패가 아니에요 — 다시 붙으면 상태 리스너가 다시 읽어요
      if (epoch !== this.#epoch) return;
      this.#failures++;
      // 한 번 놓친 것으로는 방금 목록을 그대로 둬요. 보여 줄 목록이 없거나 이어서 실패하면 옛 «실행 중»을 붙들지 않게 비우고 알려요
      if (!this.#loaded || this.#failures > TASKS_VIEW_TUNING.keepFailures) {
        this.#data = undefined;
        this.#loaded = false;
        this.#error = true;
      }
      this.#retryLater();
    }
    this.#render();
  }

  /** 실패 뒤 다시 읽기 — 데몬의 바뀜 알림이 없어도 스스로 돌아오게(정해진 횟수만) */
  #retryLater(): void {
    const wait = TASKS_VIEW_TUNING.retryMs[this.#failures - 1];
    if (wait === undefined || this.#retry || this.#disposed) return;
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      if (!this.#disposed && this.#failures > 0) void this.reload();
    }, wait);
  }

  /** 에이전트 종류 컨텍스트 키(보기 when)를 맞춰요 */
  #syncContext(): AgentKind | undefined {
    const agent = this.#agent();
    const v = agent ?? '';
    if (v !== this.#ctxAgent) {
      this.#ctxAgent = v;
      void vscode.commands.executeCommand('setContext', AGENT_KIND_CONTEXT, v);
    }
    return agent;
  }

  /** 이 보기가 «실행» 보기인지 */
  #paneOf(view: vscode.WebviewView): TasksPane {
    return RUNS_VIEW_SET.has(view.viewType) ? 'runs' : 'tasks';
  }

  model(pane: TasksPane = 'tasks'): TasksViewModel {
    const agent = this.#agent();
    if (!agent) return { message: vscode.l10n.t('Tasks are shown only in agent windows.') };
    if (!this.#daemon.api) {
      return { message: this.#daemon.state === 'connecting' ? vscode.l10n.t('Connecting to the daemon…') : vscode.l10n.t('Not connected to the daemon.') };
    }
    const sessionId = this.#sessionId();
    if (!sessionId) return { message: vscode.l10n.t('No session is open in this window yet.') };
    if (this.#error && this.#for === sessionId) return { message: vscode.l10n.t('Could not load the task list.') };
    if (!this.#loaded || this.#for !== sessionId) return { message: vscode.l10n.t('Loading…') };
    const t = this.#current();
    if (pane === 'runs') {
      // 에이전트 CLI(claude·codex·grok·agy)를 띄운 명령은 «작업»의 블록으로 가요
      const runs = plainRuns(t);
      if (runs.length === 0) {
        const hint = cliBlocks(t).length > 0 ? `\n${vscode.l10n.t('Agent CLI calls (claude, codex, grok, agy) are listed under Tasks.')}` : '';
        return {
          message: `${vscode.l10n.t('No terminal commands in this session yet.')}\n${runsEmptyHint(agent)}${hint}`,
        };
      }
      return { runs, now: this.#now() };
    }
    if (!t || (t.workflows.length === 0 && t.subagents.length === 0 && cliBlocks(t).length === 0)) {
      return {
        message: `${vscode.l10n.t('This session has no background tasks.')}\n${vscode.l10n.t('Workflows, subagents and agent CLI calls (claude, codex, grok, agy) appear here when you run them.')}`,
      };
    }
    return { tasks: t, now: this.#now() };
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    if (this.#disposed) return;
    view.webview.options = { enableScripts: true, enableCommandUris: false, localResourceRoots: [] };
    // body: 지금 그려진 본문, shell: 이 문서가 살아 있는지(숨기면 웹뷰가 버려져서 다시 보일 때 문서부터 다시 써요)
    const entry = { subs: [] as vscode.Disposable[], body: '', shell: false };
    this.#views.set(view, entry);
    entry.subs.push(
      view.onDidChangeVisibility(() => {
        if (!view.visible) entry.shell = false;
        else this.#renderView(view, this.model(this.#paneOf(view)));
        this.#syncTick();
      }),
      view.onDidDispose(() => {
        for (const s of entry.subs.splice(0)) s.dispose();
        this.#views.delete(view);
        this.#syncTick();
      }),
      view.webview.onDidReceiveMessage((m: unknown) => {
        const px = (m as { type?: unknown; px?: unknown } | undefined)?.type === 'height' ? (m as { px: unknown }).px : undefined;
        if (typeof px === 'number' && Number.isFinite(px) && px >= 0) this.#fitHeight(view, px);
      }),
    );
    this.#render();
    if (!this.#loaded) this.refresh();
  }

  #fitTimers = new Map<vscode.WebviewView, ReturnType<typeof setTimeout>>();
  #canFit: boolean | undefined;

  /** 보기 높이를 내용에 맞춰요(Mk42 패치 mark42.views.fitHeight — 최대 컨테이너의 반). 옛 빌드면 그대로 */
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
    const totals = this.totals;
    const agent = this.#agent();
    if (agent && totals.running > 0) {
      this.#status.text = `$(sync~spin) ${totals.running}${totals.tokens > 0 ? ` · ${formatTokens(totals.tokens)}` : ''}`;
      this.#status.tooltip =
        totals.tokens > 0
          ? vscode.l10n.t('{0} background task(s) running · tokens {1} — click to show tasks', totals.running, formatTokens(totals.tokens))
          : vscode.l10n.t('{0} background task(s) running — click to show tasks', totals.running);
      this.#status.command = `${TASKS_VIEW_IDS[agent]}.focus`;
      this.#status.show();
    } else {
      this.#status.hide();
    }
    const models = new Map<TasksPane, TasksViewModel>();
    const modelFor = (pane: TasksPane) => models.get(pane) ?? models.set(pane, this.model(pane)).get(pane)!;
    const runs = this.#runningRuns();
    for (const view of this.#views.keys()) {
      const pane = this.#paneOf(view);
      const n = pane === 'runs' ? runs : totals.running;
      view.badge = n > 0 ? { value: n, tooltip: l10nT('{0} running', n) } : undefined;
      view.description = (pane === 'runs' ? (runs > 0 ? l10nT('{0} running', runs) : '') : totalsText(totals, l10nT)) || undefined;
      if (view.visible) this.#renderView(view, modelFor(pane));
    }
    this.#syncTick();
  }

  #renderView(view: vscode.WebviewView, model: TasksViewModel): void {
    const entry = this.#views.get(view);
    if (!entry) return;
    const body = renderTasksBody(model);
    if (!entry.shell) {
      entry.shell = true;
      entry.body = body;
      view.webview.html = renderTasksHtml(model, randomBytes(16).toString('base64'));
      return;
    }
    if (body === entry.body) return;
    entry.body = body;
    void view.webview.postMessage({ body });
  }

  /** 이 창 세션에서 실행 중인 터미널 명령 수 */
  #runningRuns(): number {
    return this.#agent() ? runningRuns(this.#current()) : 0;
  }

  /** 실행 중이고 보이는 보기가 있을 때만 걸린 시간을 새로 그려요 */
  #syncTick(): void {
    const need = !this.#disposed && (this.totals.running > 0 || this.#runningRuns() > 0) && [...this.#views.keys()].some((v) => v.visible);
    if (need && !this.#tick) {
      this.#tick = setInterval(() => {
        for (const v of this.#views.keys()) if (v.visible) this.#renderView(v, this.model(this.#paneOf(v)));
      }, TICK_MS);
    } else if (!need && this.#tick) {
      clearInterval(this.#tick);
      this.#tick = undefined;
    }
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#timer) clearTimeout(this.#timer);
    if (this.#retry) clearTimeout(this.#retry);
    if (this.#tick) clearInterval(this.#tick);
    for (const t of this.#fitTimers.values()) clearTimeout(t);
    this.#fitTimers.clear();
    this.#timer = undefined;
    this.#tick = undefined;
    for (const e of this.#views.values()) for (const s of e.subs.splice(0)) s.dispose();
    this.#views.clear();
    for (const s of this.#subs.splice(0)) s.dispose();
  }
}

/** «실행» 보기가 빌 때 둘째 줄 — 에이전트마다 제목이 어디서 오는지가 달라요 */
function runsEmptyHint(agent: AgentKind): string {
  switch (agent) {
    case 'claude':
      return vscode.l10n.t('Commands Claude runs in the terminal appear here with their description and run time.');
    case 'antigravity':
      return vscode.l10n.t('Commands Antigravity runs in the terminal appear here with its summary, the command and run time.');
    case 'codex':
      return vscode.l10n.t('Commands Codex runs in the terminal appear here with the first line of the command and run time.');
    default:
      return assertNever(agent, 'agent kind');
  }
}

// ---- HTML (모든 데이터는 esc로 — 라벨·활동·요약은 세션 기록에서 온 값이에요)

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]!);
}

function statusOf(s: BackgroundTaskStatus | undefined): BackgroundTaskStatus {
  return s && TASK_STATUSES.includes(s) ? s : 'stale';
}

const CSP = "default-src 'none'; style-src 'unsafe-inline';";

const CSS = `
body { margin: 0; padding: 4px 12px 12px; color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); }
.empty { color: var(--vscode-descriptionForeground); margin: 8px 0; line-height: 1.5; }
.empty p { margin: 0 0 4px; }
section { padding: 8px 0; border-bottom: 1px solid var(--vscode-panel-border, transparent); }
section:last-child { border-bottom: 0; }
h2 { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; color: var(--vscode-descriptionForeground); margin: 0 0 4px; }
.head { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
.name { font-weight: 600; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.meta, .l2, .act, summary { color: var(--vscode-descriptionForeground); }
.meta { font-size: 11px; white-space: nowrap; }
.bar { height: 3px; margin: 6px 0 4px; background: var(--vscode-editorWidget-border, rgba(128,128,128,.25)); border-radius: 2px; overflow: hidden; }
.fill { height: 100%; background: var(--vscode-progressBar-background); }
.st-failed .fill { background: var(--vscode-errorForeground); }
.phases { list-style: none; display: flex; flex-wrap: wrap; gap: 4px; margin: 6px 0 2px; padding: 0; }
.phases li { font-size: 11px; padding: 1px 6px; border-radius: 9px; border: 1px solid var(--vscode-editorWidget-border, rgba(128,128,128,.35)); color: var(--vscode-descriptionForeground); }
.phases li.done { color: var(--vscode-foreground); }
.phases li.cur { color: var(--vscode-badge-foreground); background: var(--vscode-badge-background); border-color: transparent; font-weight: 600; }
.phases .n { opacity: .8; margin-left: 3px; }
details { margin-top: 4px; }
summary { cursor: pointer; font-size: 11px; padding: 2px 0; }
ul.agents { list-style: none; margin: 2px 0 0; padding: 0; }
.ag { display: flex; gap: 6px; padding: 4px 0; min-width: 0; }
.ag .main { flex: 1; min-width: 0; }
.l1 { display: flex; gap: 6px; align-items: baseline; min-width: 0; }
.label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kind { font-size: 11px; color: var(--vscode-descriptionForeground); white-space: nowrap; }
.l2, .act, .cmd { font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.act, .cmd { font-family: var(--vscode-editor-font-family, monospace); opacity: .85; }
.cmd { color: var(--vscode-descriptionForeground); }
.mdl { color: var(--vscode-descriptionForeground); }
.cli { font-size: 10px; line-height: 14px; padding: 0 4px; border-radius: 3px; border: 1px solid currentColor; white-space: nowrap; flex: none; }
.cli-claude { color: var(--vscode-charts-orange, #d18616); }
.cli-codex { color: var(--vscode-charts-green, #388a34); }
.cli-grok { color: var(--vscode-charts-purple, #8250df); }
.cli-agy { color: var(--vscode-charts-blue, #1a85ff); }
.badges { display: inline-flex; gap: 3px; flex: none; }
.org { color: var(--vscode-descriptionForeground); }
.el { font-size: 11px; white-space: nowrap; font-variant-numeric: tabular-nums; color: var(--vscode-descriptionForeground); }
.runs .st-running .el, .clis .st-running .el { color: var(--vscode-foreground); }
.ic { width: 14px; flex: none; text-align: center; display: inline-block; }
.ic::before { display: inline-block; }
.st-running > .ic::before, .st-running > .head > .ic::before { content: '\\25D0'; color: var(--vscode-progressBar-background); animation: spin 1.2s linear infinite; }
.st-done > .ic::before, .st-done > .head > .ic::before { content: '\\2713'; color: var(--vscode-testing-iconPassed, var(--vscode-charts-green, inherit)); }
.st-failed > .ic::before, .st-failed > .head > .ic::before { content: '\\2715'; color: var(--vscode-errorForeground); }
.st-stale > .ic::before, .st-stale > .head > .ic::before { content: '\\25CC'; color: var(--vscode-disabledForeground, var(--vscode-descriptionForeground)); }
.ag.st-failed .stl { color: var(--vscode-errorForeground); }
@keyframes spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .ic::before { animation: none !important; } }
`;

/** 본문 — 문서가 뜬 뒤에는 이것만 메시지로 보내요 */
export function renderTasksBody(model: TasksViewModel): string {
  if ('message' in model) {
    return `<div class="empty">${model.message
      .split('\n')
      .map((l) => `<p>${esc(l)}</p>`)
      .join('')}</div>`;
  }
  return 'runs' in model ? renderRuns(model.runs, model.now) : renderTasks(model.tasks, model.now);
}

/**
 * 본문을 바꿔 끼우는 스크립트 — 본문은 확장이 이스케이프해서 만든 것만 와요.
 * - 펼침 기억: 사용자가 <details data-key>의 <summary>를 눌렀을 때(키보드로 열어도 click이 나요)만 기록해요. toggle 이벤트는
 *   처음부터 열린 채 만들어진 details(첫 파싱·본문 바꾸기)에도 나서 기본값을 사용자 선택으로 잘못 기억하니 쓰지 않아요.
 *   보기를 숨기면 웹뷰가 버려지니 setState에 두고, 문서가 뜰 때와 본문을 바꿀 때마다 다시 적용해요.
 * - 포커스: 바꾸기 전에 포커스가 data-focus 요소나 data-key details의 summary에 있었으면 바꾼 뒤 같은 것에 돌려놔요.
 * - 선택: 본문 안에 글자를 선택하고 있으면 바꾸지 않고 마지막 본문만 들고 있다가, 선택이 풀리면(누르던 단추를 뗀 뒤) 적용해요.
 */
/** Mk42 패치(2026-11-02~): 보기 높이를 내용에 맞춰요 */
export const FIT_HEIGHT_COMMAND = 'mark42.views.fitHeight';
const FIT_DEBOUNCE_MS = 250;

const SCRIPT = `const vscode = acquireVsCodeApi();
const MAX_KEYS = 200;
const userOpen = new Map();
try {
  const s = vscode.getState();
  const o = s && s.open;
  if (o && typeof o === 'object') for (const k of Object.keys(o)) if (typeof o[k] === 'boolean') userOpen.set(k, o[k]);
} catch (_) {}
function save() {
  try { vscode.setState({ open: Object.fromEntries(userOpen) }); } catch (_) {}
}
function summaryOf(d) {
  const s = d.firstElementChild;
  return s && s.tagName === 'SUMMARY' ? s : null;
}
function applyOpen() {
  for (const d of document.querySelectorAll('details[data-key]')) {
    const v = userOpen.get(d.dataset.key);
    if (v !== undefined && d.open !== v) d.open = v;
  }
}
document.addEventListener('click', (e) => {
  if (e.defaultPrevented) return;
  const t = e.target;
  const s = t && t.closest ? t.closest('summary') : null;
  const d = s ? s.parentElement : null;
  if (!d || d.tagName !== 'DETAILS' || !d.dataset.key || summaryOf(d) !== s) return;
  const key = d.dataset.key;
  setTimeout(() => {
    userOpen.delete(key);
    userOpen.set(key, d.open);
    while (userOpen.size > MAX_KEYS) userOpen.delete(userOpen.keys().next().value);
    save();
    applyOpen();
  });
});
function focusTarget() {
  const a = document.activeElement;
  if (!a || a === document.body || !document.body.contains(a)) return null;
  if (a.dataset && a.dataset.focus) return { focus: a.dataset.focus };
  const d = a.tagName === 'SUMMARY' ? a.parentElement : null;
  if (d && d.tagName === 'DETAILS' && d.dataset.key && summaryOf(d) === a) return { summary: d.dataset.key };
  return null;
}
function restoreFocus(f) {
  if (!f) return;
  let el = null;
  if (f.focus !== undefined) {
    for (const x of document.querySelectorAll('[data-focus]')) if (x.dataset.focus === f.focus) { el = x; break; }
  } else {
    for (const d of document.querySelectorAll('details[data-key]')) if (d.dataset.key === f.summary) { el = summaryOf(d); break; }
  }
  if (el) try { el.focus({ preventScroll: true }); } catch (_) {}
}
function selecting() {
  const sel = window.getSelection ? window.getSelection() : null;
  if (!sel || sel.isCollapsed || !sel.rangeCount || !String(sel)) return false;
  return document.body.contains(sel.anchorNode) || document.body.contains(sel.focusNode);
}
let pending = null;
let pointerDown = false;
// 내용 높이를 확장에 알려요 — Mk42가 보기 높이를 내용에 맞춰요(최대 컨테이너의 반, mark42.views.fitHeight)
let lastHeight = -1;
let heightQueued = false;
// 맞출 높이: 실행 중인 것 전부 + 그 아래 끝난 것 1건까지(접힌 «N개 끝남»이면 그 줄까지) — 나머지는 보기 안에서 스크롤.
// 실행 중·끝난 항목이 하나도 없으면(빈 안내) 내용 전체
const RUNNING_SEL = 'section.wf.st-running, li.ag.st-running';
const ENDED_SEL = 'section.wf:not(.st-running), li.ag:not(.st-running), details:not([open]) > summary';
function fitBottom() {
  const y = window.scrollY;
  // 접힌 details 안의 것은 Chromium(::details-content)에서도 사각형이 잡혀요 — 조상 details가 접혀 있으면(그 summary 자신은 빼고) 숨은 것
  const shown = (el) => {
    if (!el.getClientRects().length) return false;
    let node = el;
    for (let d = el.closest('details'); d; node = d, d = d.parentElement && d.parentElement.closest('details')) {
      if (!d.open && !(node.tagName === 'SUMMARY' && node.parentElement === d)) return false;
    }
    return true;
  };
  let runBottom = 0;
  let any = false;
  for (const el of document.querySelectorAll(RUNNING_SEL)) {
    if (!shown(el)) continue;
    any = true;
    runBottom = Math.max(runBottom, el.getBoundingClientRect().bottom + y);
  }
  let bottom = runBottom;
  for (const el of document.querySelectorAll(ENDED_SEL)) {
    if (!shown(el)) continue;
    any = true;
    const r = el.getBoundingClientRect();
    // 실행 중 항목 안·위에 있는 끝난 것(실행 중 워크플로우의 끝난 agent 등)은 이미 들어가 있어요
    if (r.top + y < runBottom - 1) continue;
    bottom = Math.max(bottom, r.bottom + y);
    break;
  }
  if (any) return bottom;
  let all = 0;
  for (const el of document.body.children) all = Math.max(all, el.getBoundingClientRect().bottom + y);
  return all;
}
function reportHeight() {
  if (heightQueued) return;
  heightQueued = true;
  requestAnimationFrame(() => {
    heightQueued = false;
    const px = Math.ceil(fitBottom() + 8);
    if (Math.abs(px - lastHeight) < 2) return;
    lastHeight = px;
    vscode.postMessage({ type: 'height', px });
  });
}
document.addEventListener('toggle', reportHeight, true);
window.addEventListener('resize', reportHeight);
function swap(body) {
  if (selecting()) { pending = body; return; }
  pending = null;
  const f = focusTarget();
  document.body.innerHTML = body;
  applyOpen();
  restoreFocus(f);
  reportHeight();
}
function flush() {
  if (pending === null) return;
  setTimeout(() => { if (pending !== null && !pointerDown && !selecting()) swap(pending); });
}
window.addEventListener('pointerdown', () => { pointerDown = true; }, true);
window.addEventListener('pointerup', () => { pointerDown = false; flush(); }, true);
window.addEventListener('pointercancel', () => { pointerDown = false; flush(); }, true);
document.addEventListener('selectionchange', flush);
window.addEventListener('message', (e) => {
  const m = e.data;
  if (!m || typeof m.body !== 'string') return;
  swap(m.body);
});
applyOpen();
reportHeight();`;

export function renderTasksHtml(model: TasksViewModel, nonce = randomBytes(16).toString('base64')): string {
  return (
    `<!DOCTYPE html><html lang="${esc(vscode.env.language || 'en')}"><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${CSP} script-src 'nonce-${nonce}';">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<style>${CSS}</style></head><body>${renderTasksBody(model)}<script nonce="${nonce}">${SCRIPT}</script></body></html>`
  );
}

function renderTasks(t: SessionTasks, now: number): string {
  const out: string[] = [];
  // 세션에 실행 중인 게 하나라도 있으면 끝난 목록은 접어 둬요(아래쪽 실행 중 줄이 끝난 목록 밑으로 밀리지 않게, 높이 맞춤도)
  const anyRunning = t.workflows.some((w) => statusOf(w.status) === 'running') || t.subagents.some((a) => statusOf(a.status) === 'running') || cliBlocks(t).some((r) => statusOf(r.status) === 'running');
  // 실행 중인 워크플로우가 먼저(같으면 데몬이 준 순서)
  const wfs = t.workflows
    .map((w, i) => ({ w, i }))
    .sort((a, b) => Number(b.w.status === 'running') - Number(a.w.status === 'running') || a.i - b.i)
    .map((x) => x.w);
  for (const wf of wfs) out.push(renderWorkflow(wf, now));
  if (t.subagents.length) {
    const subs = sortAgents(t.subagents);
    const running = subs.filter((a) => a.status === 'running');
    const ended = subs.filter((a) => a.status !== 'running');
    let html = `<section class="subs"><h2>${esc(l10nT('Subagents {0}', subs.length))}</h2>`;
    if (running.length) html += `<ul class="agents">${running.map((a) => renderAgent(a, now)).join('')}</ul>`;
    if (ended.length) {
      html +=
        `<details data-key="ended"${anyRunning ? '' : ' open'}><summary>${esc(l10nT('{0} ended', ended.length))}</summary>` +
        `<ul class="agents">${ended.map((a) => renderAgent(a, now)).join('')}</ul></details>`;
    }
    out.push(`${html}</section>`);
  }
  const blocks = cliBlocks(t);
  if (blocks.length) {
    // 명령 하나 = 블록 하나, 호출한 CLI마다 뱃지 — 실행 중 먼저(데몬이 준 순서), 끝난 건 접어요
    const running = blocks.filter((r) => statusOf(r.status) === 'running');
    const ended = blocks.filter((r) => statusOf(r.status) !== 'running');
    let html = `<section class="clis"><h2>${esc(l10nT('Agent CLIs {0}', blocks.length))}</h2>`;
    if (running.length) html += `<ul class="agents">${running.map((r) => renderCliBlock(r, now)).join('')}</ul>`;
    if (ended.length) {
      html +=
        `<details data-key="cli-ended"${anyRunning ? '' : ' open'}><summary>${esc(l10nT('{0} ended', ended.length))}</summary>` +
        `<ul class="agents">${ended.map((r) => renderCliBlock(r, now)).join('')}</ul></details>`;
    }
    out.push(`${html}</section>`);
  }
  return out.join('');
}

/** 에이전트 CLI 블록 한 줄: 설명 + CLI 뱃지 + 걸린 시간 / 모델·effort · 띄운 agent · 백그라운드 · 상태 */
function renderCliBlock(r: BackgroundRun, now: number): string {
  const st = statusOf(r.status);
  const elapsed = st === 'stale' && !r.endedAt ? '' : formatDuration(elapsedMs(r, now), l10nT);
  const label = statusLabel(st, l10nT);
  const badges = cliBadges(r.calls)
    .map((b) => {
      const text = b.count > 1 ? `${b.cli} ×${b.count}` : b.cli;
      const title = [l10nT('Run by this session with the {0} CLI', b.cli), ...b.details].join('\n');
      return `<span class="cli cli-${esc(b.cli)}" title="${esc(title)}">${esc(text)}</span>`;
    })
    .join('');
  const models = [...new Set(cliBadges(r.calls).flatMap((b) => b.details))];
  const l2 = [
    models.length ? `<span class="mdl">${esc(models.join(', '))}</span>` : undefined,
    r.origin ? `<span class="org" title="${esc(l10nT('Started by {0}', r.origin.label ?? r.origin.agentId))}">\u2190 ${esc(r.origin.label ?? r.origin.agentId)}</span>` : undefined,
    r.background ? esc(l10nT('background')) : undefined,
    st !== 'running' ? `<span class="stl">${esc(label)}</span>` : undefined,
  ].filter(Boolean);
  return (
    `<li class="ag st-${st}">` +
    `<span class="ic" title="${esc(label)}"></span><div class="main">` +
    `<div class="l1"><span class="label" title="${esc(runTitle(r))}">${esc(r.label || r.tool)}</span><span class="badges">${badges}</span>${elapsed ? `<span class="el">${esc(elapsed)}</span>` : ''}</div>` +
    (l2.length ? `<div class="l2">${l2.join(' · ')}</div>` : '') +
    commandLine(r) +
    `</div></li>`
  );
}

function renderWorkflow(wf: BackgroundWorkflow, now: number): string {
  const st = statusOf(wf.status);
  const name = wf.name?.trim() || wf.description?.trim() || wf.runId;
  const pct = Math.round(progressRatio(wf) * 1000) / 10;
  const elapsed = formatDuration(elapsedMs(wf, now), l10nT);
  const label = statusLabel(st, l10nT);
  const meta = [
    `${wf.progress.done}/${wf.progress.total}`,
    wf.tokens?.total ? `<span title="${esc(tokensDetail(wf.tokens, l10nT))}">${esc(formatTokens(wf.tokens.total))}</span>` : undefined,
    elapsed ? esc(elapsed) : undefined,
    st !== 'running' ? esc(label) : undefined,
  ].filter(Boolean);
  const cur = currentPhaseIndex(wf);
  const phases = wf.phases.length
    ? `<ol class="phases">${wf.phases
        .map((p, i) => {
          const cls = i === cur ? 'cur' : p.started > 0 && p.done >= p.started ? 'done' : '';
          const n = p.started > 0 ? `<span class="n">${p.done}/${p.started}</span>` : '';
          return `<li${cls ? ` class="${cls}"` : ''} title="${esc(l10nT('{0} started · {1} ended', p.started, p.done))}">${esc(p.title)}${n}</li>`;
        })
        .join('')}</ol>`
    : '';
  const agents = wf.agents.length
    ? `<details data-key="wf:${esc(wf.runId)}"${st === 'running' ? ' open' : ''}><summary>${esc(l10nT('{0} agent(s)', wf.agents.length))}</summary>` +
      `<ul class="agents">${wf.agents.map((a) => renderAgent(a, now)).join('')}</ul></details>`
    : '';
  return (
    `<section class="wf st-${st}">` +
    `<div class="head"><span class="ic" title="${esc(label)}"></span>` +
    `<span class="name"${wf.description ? ` title="${esc(wf.description)}"` : ''}>${esc(name)}</span>` +
    `<span class="meta">${meta.join(' · ')}</span></div>` +
    `<div class="bar" title="${esc(`${wf.progress.done}/${wf.progress.total}`)}"><div class="fill" style="width:${pct}%"></div></div>` +
    phases +
    agents +
    `</section>`
  );
}

function renderAgent(a: BackgroundAgent, now: number): string {
  const st = statusOf(a.status);
  const elapsed = formatDuration(elapsedMs(a, now), l10nT);
  const label = statusLabel(st, l10nT);
  const mt = modelText(a);
  const mtTitle = [a.model, a.effort ? l10nT('effort {0}', a.effort) : undefined].filter(Boolean).join(' · ');
  const l2 = [
    mt ? `<span class="mdl" title="${esc(mtTitle)}">${esc(mt)}</span>` : undefined,
    a.phase ? esc(a.phase) : undefined,
    a.tokens?.total ? `<span title="${esc(tokensDetail(a.tokens, l10nT))}">${esc(formatTokens(a.tokens.total))}</span>` : undefined,
    elapsed ? esc(elapsed) : undefined,
    st !== 'running' ? `<span class="stl">${esc(label)}</span>` : undefined,
  ].filter(Boolean);
  return (
    `<li class="ag st-${st}"${a.summary ? ` title="${esc(a.summary)}"` : ''}>` +
    `<span class="ic" title="${esc(label)}"></span><div class="main">` +
    `<div class="l1"><span class="label">${esc(a.label || a.id)}</span>${a.kind ? `<span class="kind">${esc(a.kind)}</span>` : ''}</div>` +
    (l2.length ? `<div class="l2">${l2.join(' · ')}</div>` : '') +
    (a.activity ? `<div class="act">${esc(a.activity)}</div>` : '') +
    `</div></li>`
  );
}

/** 명령 제목 툴팁 — 제목, 명령 첫 줄이 따로 있으면(Codex·Antigravity) 그 아래 줄에. Claude·옛 데몬은 제목만(예전과 같아요) */
function runTitle(r: BackgroundRun): string {
  const cmd = runCommand(r);
  return cmd ? `${r.label}\n${cmd}` : r.label;
}

/** 명령 첫 줄(흐린 고정폭 한 줄, 넘치면 말줄임) — 없으면 아무것도 그리지 않아요 */
function commandLine(r: BackgroundRun): string {
  const cmd = runCommand(r);
  return cmd ? `<div class="cmd" title="${esc(cmd)}">${esc(cmd)}</div>` : '';
}

/** «실행» 보기 — 실행 중인 명령(위), 끝난 명령(접을 수 있게). 데몬이 실행 중 먼저·최근 순으로 줘요 */
function renderRuns(runs: readonly BackgroundRun[], now: number): string {
  const running = runs.filter((r) => statusOf(r.status) === 'running');
  const ended = runs.filter((r) => statusOf(r.status) !== 'running');
  let html = '<section class="runs">';
  if (running.length) html += `<ul class="agents">${running.map((r) => renderRun(r, now)).join('')}</ul>`;
  if (ended.length) {
    html +=
      `<details data-key="runs-ended"${running.length ? '' : ' open'}><summary>${esc(l10nT('{0} ended', ended.length))}</summary>` +
      `<ul class="agents">${ended.map((r) => renderRun(r, now)).join('')}</ul></details>`;
  }
  return `${html}</section>`;
}

function renderRun(r: BackgroundRun, now: number): string {
  const st = statusOf(r.status);
  // 끝 시각을 모르는 stale은 걸린 시간도 몰라요(«0초»로 보이지 않게)
  const elapsed = st === 'stale' && !r.endedAt ? '' : formatDuration(elapsedMs(r, now), l10nT);
  const label = statusLabel(st, l10nT);
  const l2 = [esc(r.tool), r.background ? esc(l10nT('background')) : undefined, st !== 'running' ? `<span class="stl">${esc(label)}</span>` : undefined].filter(Boolean);
  return (
    `<li class="ag st-${st}">` +
    `<span class="ic" title="${esc(label)}"></span><div class="main">` +
    `<div class="l1"><span class="label" title="${esc(runTitle(r))}">${esc(r.label || r.tool)}</span>${elapsed ? `<span class="el">${esc(elapsed)}</span>` : ''}</div>` +
    `<div class="l2">${l2.join(' · ')}</div>` +
    commandLine(r) +
    `</div></li>`
  );
}

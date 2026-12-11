// 편집 창 EG 현황(업데이트 2) — 모델 캐시·문맥 키·명령·뜰 때 자동 열기·데몬 알림(editor.showEg, state.changed 'eg')을 맡아요.
// 읽기는 모두 데몬(eg.status)이 하고, 여기는 받은 모델을 EG 현황 탭(egStatusPanel)과 활동 막대 보기(egView)에 건네기만 해요.
// 편집 창(mark42.role == editor)에서만 데몬에 물어요 — 통합 창·에이전트 창·관리 안 하는 창에서는 아무것도 하지 않아요.
// 뜰 때(처음 'connected', 제한 모드면 신뢰 허용 뒤 다시 붙을 때) 한 번: eg.status → 문맥 키 → 확정이면 첫 탭으로 열기.
// 데몬이 줄 세워 둔 editor.openUri는 이 시작이 끝나거나 3초가 지날 때까지 기다려서, 파일이 EG 탭 뒤에 열리고 EG가 첫 탭으로 남아요.
import * as vscode from 'vscode';
import { ErrorCode, RpcError, type EgProjectStatus, type WindowRole } from '@mark42/protocol';
import type { DaemonClient } from '../daemonClient.ts';
import { t as l10nT } from '../l10n.ts';
import {
  EG_ADOPTED_CONTEXT,
  EG_HAS_BOARD_CONTEXT,
  EG_OPEN_ON_START_SETTING,
  allowedDocRel,
  egContextValues,
  folderName,
  isEgProjectStatus,
  openableTargets,
  overviewDescription,
  parseShowEg,
  renderOverviewBody,
  renderStatusBody,
  shouldAutoOpen,
  type EgRenderContext,
  type EgWebviewMessage,
} from '../lib/egFormat.ts';
import type { Translate } from '../lib/l10n.ts';
import type { Logger } from '../log.ts';
import { chooseBoardTarget, openBoardTarget } from './egBoard.ts';
import { EgStatusPanel } from './egStatusPanel.ts';
import { EgOverviewView } from './egView.ts';

/** 시험에서 줄여 써요 */
export const EG_CONTROLLER_TUNING = { startupCapMs: 3000, refreshDebounceMs: 500, requestTimeoutMs: 15_000, retryDelaysMs: [5000, 30_000] as number[] };

export const EG_COMMANDS = { openStatus: 'mark42.eg.openStatus', openBoard: 'mark42.eg.openBoard', refresh: 'mark42.eg.refresh' } as const;

type EgDaemon = Pick<DaemonClient, 'api' | 'state' | 'onStateChange' | 'onNotification'>;

export interface EgControllerDeps {
  /** workspaceState는 실제 창에선 늘 있어요(시험 컨텍스트엔 없을 수 있어요) */
  context: { subscriptions: { dispose(): unknown }[]; workspaceState?: vscode.Memento };
  daemon: EgDaemon;
  log: Logger;
  /** 읽을 때마다 — 제한 모드에선 신뢰 허용 뒤에 역할이 정해져요 */
  role: () => WindowRole | undefined;
  folder: () => string | undefined;
  t?: Translate;
}

export class EgController implements vscode.Disposable {
  #d: EgControllerDeps;
  #t: Translate;
  #model: EgProjectStatus | undefined;
  /** undefined = 아직 모름, false = 데몬이 eg.status를 모름(옛 데몬) 또는 모양이 틀림 */
  #supported: boolean | undefined;
  #panel: EgStatusPanel;
  #view: EgOverviewView;
  #subs: vscode.Disposable[] = [];
  /** 뜰 때 시작을 한 폴더 — 다시 붙어도 자동 열기를 되풀이하지 않아요 */
  #startupFor: string | undefined;
  /** 시작이 끝나거나 상한(3초)이 지나면 풀리는 문 — editor.openUri·명시적 열기가 기다려요 */
  #gate: Promise<void> | undefined;
  #gateTimer: ReturnType<typeof setTimeout> | undefined;
  #gateRelease: (() => void) | undefined;
  #inflight: Promise<void> | undefined;
  #again = false;
  #wantProbe = false;
  #debounce: ReturnType<typeof setTimeout> | undefined;
  /** 모델이 아직 없는데 eg.status가 (MethodNotFound 말고) 실패함 — «읽지 못함» + 새로 읽기 단추 */
  #lastError = false;
  /** 첫 읽기 실패 뒤 다시 시도(5초·30초, 그다음 멈춰요) */
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #retryCount = 0;
  /** 이번 시작의 문이 상한(타이머)으로 먼저 풀렸는지 — 그러면 늦은 자동 열기가 사용자가 보던 탭을 빼앗지 않아요 */
  #gateTimedOut = false;
  /** 첫 읽기가 실패해서 미뤄 둔 뜰 때 자동 열기 판단(그 폴더) */
  #pendingStartupOpen: string | undefined;
  /** 마지막으로 setContext한 값(null = 아직 안 함) */
  #ctx: { adopted: string; hasBoard: boolean } | null = null;
  #disposed = false;

  constructor(d: EgControllerDeps) {
    this.#d = d;
    this.#t = d.t ?? l10nT;
    const onMessage = (m: EgWebviewMessage) => void this.#onMessage(m);
    this.#panel = new EgStatusPanel({
      log: d.log,
      memento: () => d.context.workspaceState,
      content: () => ({
        body: renderStatusBody(this.#model, this.#renderContext()),
        title: this.#model ? this.#t('EG status — {0}', folderName(this.#model.folderPath)) : this.#t('EG status'),
      }),
      onMessage,
    });
    this.#view = new EgOverviewView({
      log: d.log,
      content: () => ({ body: renderOverviewBody(this.#model, this.#renderContext()), description: overviewDescription(this.#model, this.#t) }),
      onMessage,
    });
    // 직렬화기는 activate 안에서 바로 등록해야 복원된 탭이 붙어요
    this.#panel.register();
    this.#view.register();
    this.#subs.push(
      vscode.commands.registerCommand(EG_COMMANDS.openStatus, () => this.openStatus()),
      vscode.commands.registerCommand(EG_COMMANDS.openBoard, (boardId?: unknown) => this.openBoard(typeof boardId === 'string' ? boardId : undefined)),
      vscode.commands.registerCommand(EG_COMMANDS.refresh, () => this.refresh(true)),
      d.daemon.onStateChange((s) => {
        if (s === 'connected') this.#onConnected();
        this.#render();
      }),
      // 데몬 알림은 여기서 직접 받아요(extension.ts는 editor.openUri를 시작 뒤로 미루기만 해요)
      d.daemon.onNotification((method, params) => {
        if (method === 'editor.showEg') void this.handleShowEg(params);
        else if (method === 'state.changed') {
          const topics = (params as { topics?: unknown } | undefined)?.topics;
          if (Array.isArray(topics) && topics.includes('eg')) this.onEgChanged();
        }
      }),
    );
  }

  get model(): EgProjectStatus | undefined {
    return this.#model;
  }

  #isEditor(): boolean {
    return this.#d.role() === 'editor';
  }

  #renderContext(): EgRenderContext {
    return {
      t: this.#t,
      connected: this.#d.daemon.state === 'connected',
      loading: this.#model === undefined && this.#supported !== false && !this.#lastError,
      unsupported: this.#supported === false,
      failed: this.#model === undefined && this.#supported !== false && this.#lastError,
      folderPath: this.#d.folder(),
    };
  }

  /** 붙을 때마다 — 편집 창이면 처음 한 번은 시작(자동 열기), 그다음부터는 다시 읽기만 */
  #onConnected(): void {
    // 다시 붙으면 곧 다시 읽으니 다시 시도 차례를 처음으로 돌려요
    this.#clearRetry();
    const folder = this.#d.folder();
    if (!this.#isEditor() || !folder) {
      this.#model = undefined;
      return;
    }
    if (this.#startupFor === folder) {
      void this.refresh(false);
      return;
    }
    this.#startupFor = folder;
    let release!: () => void;
    // 문은 동기로 세워요 — 데몬이 hello 뒤에 넘기는 줄 선 알림(editor.openUri)이 바로 이어서 와요
    this.#gate = new Promise<void>((r) => (release = r));
    this.#gateRelease?.();
    this.#gateRelease = release;
    this.#gateTimedOut = false;
    if (this.#gateTimer) clearTimeout(this.#gateTimer);
    this.#gateTimer = setTimeout(() => {
      this.#gateTimer = undefined;
      this.#gateTimedOut = true;
      release();
    }, EG_CONTROLLER_TUNING.startupCapMs);
    void this.#runStartup(folder)
      .catch((e: unknown) => this.#d.log.warn(`EG startup failed: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => {
        if (this.#gateTimer) clearTimeout(this.#gateTimer);
        this.#gateTimer = undefined;
        release();
      });
  }

  async #runStartup(folder: string): Promise<void> {
    // 늦게 온 첫 결과(3초 넘음)에도 한 번은 자동으로 열어요 — 상한은 기다리는 쪽만 풀어 줘요
    await this.refresh(false);
    if (this.#disposed || !this.#isEditor() || this.#d.folder() !== folder) return;
    if (this.#model === undefined && this.#lastError) {
      // 첫 읽기가 실패했어요 — 다시 시도가 처음 성공할 때 한 번만 자동 열기를 판단해요(이미 늦었으니 포커스는 지켜요)
      this.#pendingStartupOpen = folder;
      return;
    }
    await this.#maybeAutoOpen(folder, this.#gateTimedOut);
  }

  async #maybeAutoOpen(folder: string, late: boolean): Promise<void> {
    if (this.#disposed || !this.#isEditor() || this.#d.folder() !== folder) return;
    const open = shouldAutoOpen({
      role: this.#d.role(),
      adopted: this.#model?.adopted,
      openOnStart: vscode.workspace.getConfiguration('mark42').get<boolean>(EG_OPEN_ON_START_SETTING) !== false,
      closedByUser: this.#panel.closedByUser(),
      tabExists: this.#panel.isOpen || this.#panel.tabExists(),
    });
    // 문이 상한으로 먼저 풀렸으면(줄 선 파일 열기가 이미 지나갔을 수 있어요) 포커스를 지키고 보던 탭을 다시 앞으로 둬요
    if (open && (await this.#panel.autoOpen({ late }))) this.#d.log.info(`EG status tab opened as the first tab${late ? ' (late, focus kept)' : ''}`);
  }

  /** 뜰 때 시작이 끝나거나 상한이 지날 때까지 — 시작 전·편집 창이 아니면 바로 */
  async whenStartupSettled(): Promise<void> {
    if (!this.#isEditor() || !this.#gate) return;
    await this.#gate;
  }

  /** eg.status를 다시 읽어요(겹치면 하나로 모아요). probe = 루프백 whoami·자기 보드 요약까지(사용자가 누를 때만) */
  refresh(probe = false): Promise<void> {
    if (probe) this.#wantProbe = true;
    if (this.#inflight) {
      this.#again = true;
      return this.#inflight;
    }
    this.#inflight = (async () => {
      do {
        this.#again = false;
        const p = this.#wantProbe;
        this.#wantProbe = false;
        await this.#load(p);
      } while (this.#again && !this.#disposed);
    })().finally(() => {
      this.#inflight = undefined;
    });
    return this.#inflight;
  }

  async #load(probe: boolean): Promise<void> {
    const api = this.#d.daemon.api;
    const folder = this.#d.folder();
    if (!api || !this.#isEditor() || !folder || this.#disposed) return;
    try {
      const r: unknown = await api.request('eg.status', probe ? { folderPath: folder, probe: true } : { folderPath: folder }, EG_CONTROLLER_TUNING.requestTimeoutMs);
      if (this.#disposed || !this.#isEditor() || this.#d.folder() !== folder) return;
      this.#lastError = false;
      this.#clearRetry();
      if (isEgProjectStatus(r)) {
        this.#supported = true;
        this.#model = probe ? r : carryProbeResults(this.#model, r);
        if (this.#pendingStartupOpen === folder) {
          this.#pendingStartupOpen = undefined;
          this.#render();
          await this.#maybeAutoOpen(folder, true);
        }
      } else {
        this.#supported = false;
        this.#model = undefined;
        this.#d.log.debug('eg.status returned an unexpected shape — EG view hidden');
      }
    } catch (e) {
      if (this.#disposed) return;
      if (e instanceof RpcError && e.code === ErrorCode.MethodNotFound) {
        // 옛 데몬 — EG를 숨겨요(알림 없음)
        this.#supported = false;
        this.#model = undefined;
        this.#lastError = false;
        this.#clearRetry();
      } else {
        // 잠깐 실패 — 방금 모델을 그대로 둬요. 아직 모델이 없으면 «읽지 못함»을 보이고 몇 번만 다시 시도해요
        this.#d.log.warn(`eg.status failed: ${e instanceof Error ? e.message : String(e)}`);
        if (this.#model === undefined) {
          this.#lastError = true;
          this.#scheduleRetry();
        }
      }
    }
    this.#render();
  }

  #scheduleRetry(): void {
    if (this.#retryTimer || this.#disposed) return;
    const delay = EG_CONTROLLER_TUNING.retryDelaysMs[this.#retryCount];
    if (delay === undefined) return;
    this.#retryCount++;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      if (this.#disposed || this.#model !== undefined || !this.#isEditor() || this.#d.daemon.state !== 'connected') return;
      void this.refresh(false);
    }, delay);
  }

  /** 읽기에 성공하면(또는 옛 데몬으로 판정되면) 다시 시도 차례를 처음으로 돌려요 */
  #clearRetry(): void {
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#retryCount = 0;
  }

  /** state.changed {topics:['eg']} — 몰려 와도 잠깐 모아서 한 번만 */
  onEgChanged(): void {
    if (!this.#isEditor() || this.#disposed) return;
    if (this.#debounce) clearTimeout(this.#debounce);
    this.#debounce = setTimeout(() => {
      this.#debounce = undefined;
      void this.refresh(false);
    }, EG_CONTROLLER_TUNING.refreshDebounceMs);
  }

  /** 데몬 알림 editor.showEg(통합 창·에이전트 창의 eg.open) */
  async handleShowEg(params: unknown): Promise<void> {
    if (!this.#isEditor()) return;
    const p = parseShowEg(params);
    if (!p) {
      this.#d.log.warn('ignored malformed editor.showEg');
      return;
    }
    if (p.target === 'status') await this.openStatus();
    else await this.openBoard(p.boardId);
  }

  /** EG 현황 탭 열기(명시적) — 닫음 기억을 지우고 열거나 앞으로 가져와요 */
  async openStatus(): Promise<void> {
    if (!this.#isEditor()) {
      void vscode.window.showInformationMessage(this.#t('EG status is only available in an editor window of an EG project.'));
      return;
    }
    await this.whenStartupSettled();
    await this.#panel.open();
    void this.refresh(true);
  }

  /** 보드 열기 — boardId가 있으면 그 보드만(모델에 없으면 열지 않아요), 없으면 하나면 바로·여럿이면 고르기 */
  async openBoard(boardId?: string): Promise<void> {
    if (!this.#isEditor()) return;
    await this.whenStartupSettled();
    if (!this.#model) await this.refresh(false);
    const targets = openableTargets(this.#model?.board);
    const target = boardId !== undefined ? targets.find((x) => x.id === boardId) : await chooseBoardTarget(targets, this.#t);
    if (!target) {
      if (boardId !== undefined) {
        this.#d.log.warn(`board ${boardId} is not openable here`);
        void vscode.window.showWarningMessage(this.#t('That board cannot be opened from here.'));
      } else if (targets.length === 0) {
        void vscode.window.showInformationMessage(this.#t('No board declared or detected that can be opened'));
      }
      return;
    }
    try {
      const how = await openBoardTarget(target, this.#d.log);
      this.#d.log.info(`board ${target.id} opened (${how})`);
    } catch (e) {
      void vscode.window.showErrorMessage(this.#t('Could not open the board: {0}', e instanceof Error ? e.message : String(e)));
    }
  }

  async #onMessage(m: EgWebviewMessage): Promise<void> {
    switch (m.type) {
      case 'refresh':
        return this.refresh(true);
      case 'openStatus':
        return this.openStatus();
      case 'openBoard':
        return this.openBoard(m.boardId);
      case 'openDoc': {
        const model = this.#model;
        const rel = allowedDocRel(model, m.rel);
        if (!model || !rel) {
          this.#d.log.debug('ignored doc link outside the allow-list');
          return;
        }
        await vscode.commands.executeCommand('vscode.open', vscode.Uri.joinPath(vscode.Uri.file(model.folderPath), ...rel.split('/')));
        return;
      }
      case 'revealQuestions': {
        const model = this.#model;
        if (!model || typeof model.openQuestions !== 'number') return;
        await Promise.resolve(
          vscode.commands.executeCommand('revealInExplorer', vscode.Uri.joinPath(vscode.Uri.file(model.folderPath), '.agent', '_questions', 'open')),
        ).catch(() => undefined);
        return;
      }
    }
  }

  #render(): void {
    if (this.#disposed) return;
    this.#syncContext();
    this.#panel.update();
    this.#view.update();
  }

  /** 문맥 키 — 편집 창에서만 써요(다른 창은 처음부터 건드리지 않고, 편집 창에서 벗어나면 비워요) */
  #syncContext(): void {
    const isEditor = this.#isEditor();
    const v = egContextValues(this.#supported === false ? undefined : this.#model, isEditor);
    // 아직 아무것도 안 썼으면 빈 값은 쓰지 않아요(문맥 키가 없으면 '' 과 같아요) — 다른 창·EG 아닌 편집 창은 건드리지 않아요
    if (this.#ctx === null && (!isEditor || (v.adopted === '' && !v.hasBoard))) return;
    if (this.#ctx && this.#ctx.adopted === v.adopted && this.#ctx.hasBoard === v.hasBoard) return;
    this.#ctx = { adopted: v.adopted, hasBoard: v.hasBoard };
    void vscode.commands.executeCommand('setContext', EG_ADOPTED_CONTEXT, v.adopted);
    void vscode.commands.executeCommand('setContext', EG_HAS_BOARD_CONTEXT, v.hasBoard);
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#debounce) clearTimeout(this.#debounce);
    if (this.#gateTimer) clearTimeout(this.#gateTimer);
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#debounce = undefined;
    this.#gateTimer = undefined;
    // 기다리는 쪽(editor.openUri)이 매달리지 않게 문을 열어 둬요
    this.#gateRelease?.();
    this.#panel.dispose();
    this.#view.dispose();
    for (const s of this.#subs.splice(0)) s.dispose();
  }
}

/** probe 없이 다시 읽은 결과에는 자기 보드의 루프백 확인(live)·state.json 요약(digest)이 없거나 캐시분만 와요 —
 * 같은 자기 보드(포트·제목 같음)면 바로 전 probe 결과를 그대로 옮겨 둬요(checkedAt·updatedAt은 그때 값이라 보이는 나이가 정직해요) */
export function carryProbeResults(prev: EgProjectStatus | undefined, next: EgProjectStatus): EgProjectStatus {
  const po = prev?.board?.own;
  const no = next.board?.own;
  if (!po || !no || prev!.folderPath !== next.folderPath) return next;
  if (po.port !== no.port || po.title !== no.title) return next;
  // live는 데몬의 whoami 캐시에서 올 수도 있어요 — 둘 다 있으면 더 최근 것
  const live = no.live && po.live ? (String(po.live.checkedAt) > String(no.live.checkedAt) ? po.live : no.live) : (no.live ?? po.live);
  const digest = no.digest ?? po.digest;
  if (live === no.live && digest === no.digest) return next;
  return { ...next, board: { ...next.board, own: { ...no, ...(live ? { live } : {}), ...(digest ? { digest } : {}) } } };
}

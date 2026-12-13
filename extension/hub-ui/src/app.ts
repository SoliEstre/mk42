// hub UI 화면. 상태는 HubStore가 들고, 여기서는 그리기와 입력 연결만 해요.
import type {
  AgentKind,
  BackgroundAgent,
  BackgroundRun,
  BackgroundWorkflow,
  Folder,
  SessionSummary,
  SessionTasks,
  TokenUsage,
} from '@mark42/protocol';
import { layoutTabs, modelEffortText, parseCloneUrl, type HubSharedPrefs } from '@mark42/protocol';
import { ANCHOR_TTL_MS, anchorElement, Bubble, type Anchor } from './bubble.ts';
import {
  clear,
  closeMenusOutside,
  confirmButton,
  el,
  HOLD_SELECTOR,
  isSelectDrag,
  keepScroll,
  SelectionHold,
  selectionInSelectable,
  selectionInside,
  wireDetailsMenu,
} from './dom.ts';
import { canPickFolder, isAbsoluteWinPath, looksLikeRepoAddress, pickFolder, pushRecentFolder } from './host-bridge.ts';
import type { HubUiCommand } from './host-messages.ts';
import { t, t as tr } from './i18n.ts';
import {
  AGENT_LABEL,
  AGENT_ORDER,
  HUB_TABS,
  adjacentTab,
  buildSessionTree,
  chipsFor,
  currentPhaseIndex,
  cwdBasename,
  egActions,
  egBoardTooltip,
  egMenuTargets,
  egStatusTooltip,
  filterTree,
  folderForCwd,
  folderLabel,
  formatDuration,
  formatPercent,
  formatRelativeTime,
  formatTokens,
  groupByAgent,
  type HubTab,
  isOpen,
  newSessionButtons,
  liveStartMs,
  type OpenState,
  parseHubTab,
  parseOpenState,
  type Progress,
  runningTotal,
  sessionProgress,
  sessionRunning,
  cliBlocks,
  cliBadges,
  runCommand,
  runTooltip,
  sortByActivity,
  sortWorkflowAgents,
  taskElapsedMs,
  taskSessionKey,
  taskSessionTitle,
  taskStatusView,
  type TimedTask,
  toggleOpen,
  tokenTooltip,
  workflowKey,
  workflowName,
  type PinnedGroupBy,
  sessionKey,
  sessionTitle,
  statusView,
  windowCountTooltip,
  windowsByFolder,
  type SessionNode,
  type WindowCount,
} from './model.ts';
import {
  activeLayout,
  createPreset,
  deletePreset,
  EMPTY_HUB_PREFS,
  hasPane,
  newPresetId,
  pane,
  paneCount,
  renamePreset,
  selectPreset,
  setActiveLayout,
  dropPane,
  layoutStructureKey,
  movePaneStep,
  togglePane,
  type DropZone,
  type Naming,
} from './layout.ts';
import { parsePinnedPrefs, PinnedPanel, type PinnedPrefs, type ToastAction } from './pinnedView.ts';
import { PresetBar, SplitView } from './splitView.ts';
import type { ChangeKind, HubStore } from './store.ts';
import { formatBytes, updateView } from './update.ts';
import { parseUsageAgentFilter, parseUsageMetric, parseUsagePeriod, parseUsageTable, type UsageAgentFilter, type UsageMetric, type UsagePeriod, type UsageTable } from './usage.ts';
import { UsageView } from './usageView.ts';

export interface UiPrefs {
  query: string;
  expanded: string[];
  collapsedFolders: string[];
  showAll: string[];
  /** «폴더 등록» 칸 드롭다운: 최근 등록한 폴더·클론 위치(최근 것부터) */
  recentFolders?: string[];
  /** 보고 있던 탭(분할 보기면 마지막으로 누른 칸) */
  tab?: HubTab;
  /** 프리셋을 쓰는 중에 분할에 없는 탭을 눌러 그 탭 하나만 보고 있으면 true — 분할은 기억해 두고, 고정한 탭·프리셋을 누르면 돌아와요 */
  single?: boolean;
  /** 분할 보기 프리셋의 이 창 사본(옛 데몬이면 여기가 저장소, 새 데몬이면 시작 화면용 마지막 것) */
  hubShared?: unknown;
  /** 고정 세션 검색·묶어 보기·접은 묶음 */
  pinnedQuery?: string;
  pinnedGroupBy?: PinnedGroupBy;
  collapsedPinnedGroups?: string[];
  /** 작업 탭에서 직접 펼친·접은 세션·워크플로우(고른 적 없으면 실행 중일 때 펼쳐요) */
  openTasks?: string[];
  closedTasks?: string[];
  /** 사용량 탭(D57): 기간·에이전트 필터·차트 지표·표 종류 */
  usagePeriod?: UsagePeriod;
  usageAgent?: UsageAgentFilter;
  usageMetric?: UsageMetric;
  usageTable?: UsageTable;
}

export type { HubTab };
export interface PrefsStore {
  load(): Partial<UiPrefs> | undefined;
  save(p: UiPrefs): void;
}

const ROOT_LIMIT = 10;
/** 폴더 탭 EG ▾ 메뉴가 열려 있어 폴더 목록 그리기를 미루는 최대 시간(이름 고르기를 지키는 SELECTION_HOLD_MS와 같은 생각) */
const FOLDER_MENU_HOLD_MS = 30_000;

function strArr(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

export class HubApp {
  #root: HTMLElement;
  #store: HubStore;
  #prefs: PrefsStore;
  #query = '';
  #expanded = new Set<string>();
  #collapsedFolders = new Set<string>();
  #showAll = new Set<string>();
  #recentFolders: string[] = [];
  #tab: HubTab = 'pinned';
  /** 분할 보기 대신 #tab 하나만 보는 중(UiPrefs.single) */
  #single = false;
  /** UiPrefs.hubShared — store가 읽고 써요(setHubPrefsFallback) */
  #localShared: unknown;
  #hubEl!: HTMLElement;
  #splitView!: SplitView;
  #presetBar!: PresetBar;
  #tabPins = new Map<HubTab, HTMLButtonElement>();
  /** 탭 목록(role=tablist) */
  #tabbar!: HTMLElement;
  /** 지금 보이는 탭(분할이면 여러 개) — 새로 보이게 된 탭만 다시 읽으려고 */
  #shown = new Set<HubTab>();
  #mounted = false;
  /** 고정 세션 탭(pinnedView.ts) — 그리기는 거기서, 여기서는 탭·저장 연결만 */
  #pinnedPrefs: PinnedPrefs;
  #pinnedPanel!: PinnedPanel;
  #taskOpen: OpenState = { open: new Set(), closed: new Set() };
  /** 펼쳐 둔 결과 요약(agent id) — 다시 그려도 열린 채로. 저장하지는 않아요 */
  #openSummaries = new Set<string>();

  #tabButtons = new Map<HubTab, HTMLButtonElement>();
  #tabPanels = new Map<HubTab, HTMLElement>();
  #folderTabCount!: HTMLElement;
  #tasksTabCount!: HTMLElement;
  #tasksList!: HTMLElement;
  #connEl!: HTMLElement;
  #connText!: HTMLElement;
  #connDetail!: HTMLElement;
  #reconnectBtn!: HTMLButtonElement;
  #toastEl!: HTMLElement;
  #searchInput!: HTMLInputElement;
  #searchCount!: HTMLElement;
  /** 머리 줄 오른쪽 «Mk42 업데이트»(update.ts) */
  #updateEl!: HTMLElement;
  #updatePill!: HTMLElement;
  #updateText!: HTMLElement;
  #updateProgress!: HTMLProgressElement;
  #updateCheckBtn!: HTMLButtonElement;
  #updateDownloadBtn!: HTMLButtonElement;
  #updateInstallBtn!: HTMLButtonElement;
  #updateMenu!: HTMLDetailsElement;
  #updateAutoDownload!: HTMLInputElement;
  #updateAutoInstall!: HTMLInputElement;
  #folderList!: HTMLElement;
  #toastTimer: ReturnType<typeof setTimeout> | undefined;
  #toastMs = 3500;
  /** 방금 사용자가 누른 곳 — 그 뒤 온 메시지(창 열기 결과 등)를 그 옆 말풍선으로 */
  #anchor: Anchor | undefined;
  #bubble = new Bubble();
  /**
   * 마우스(포인터)를 누르고 있는 동안은 목록을 다시 그리지 않아요 — 입력칸 A에서 B를 누르면 A의 변경 저장이 그 순간 목록을 다시 그려
   * 막 누른 B가 새 요소로 바뀌고 초점이 풀렸어요(2026-11-02). 손을 떼면(초점이 B로 옮겨진 뒤) 미룬 것을 그려요.
   */
  #pointerHeldAt = 0;
  #heldRenders = new Set<'pinned' | 'folders' | 'tasks' | 'usage'>();
  /** 폴더 탭 EG ▾ 메뉴를 연 시각(닫히면 undefined) — FOLDER_MENU_HOLD_MS가 지나면 더 미루지 않아요 */
  #folderMenuSince: number | undefined;
  /** 마지막으로 누른 자리 — 단추 안 이름을 끌어 고른 것(SELECT_DRAG_PX 넘게 움직임)과 그냥 누르기를 가려요 */
  #downAt: { x: number; y: number } | undefined;
  /**
   * 이름(.selectable)을 고른 채인 동안도 목록을 다시 그리지 않아요 — 다시 그리면 고른 게 지워져요(데몬 알림이 잦아서 손을 떼자마자
   * 지워졌어요). 고르기를 처음 본 때부터 SELECTION_HOLD_MS까지만 — 상태는 dom.ts SelectionHold, 다 미루면 미룬 그리기를 해요.
   */
  #selHold = new SelectionHold(() => this.#scheduleFlush());
  #clock: ReturnType<typeof setInterval> | undefined;
  /** 작업 탭이 보이고 실행 중인 작업이 있을 때만 도는 1초 시계(걸린 시간만 고쳐 써요) */
  #taskClock: ReturnType<typeof setInterval> | undefined;
  /** 사용량 탭(usageView.ts) — 그리기는 거기서, 여기서는 탭 연결만 */
  #usageView!: UsageView;
  #usagePrefs: { period: UsagePeriod; agent: UsageAgentFilter; metric: UsageMetric; table: UsageTable };

  constructor(root: HTMLElement, store: HubStore, prefs: PrefsStore) {
    this.#root = root;
    this.#store = store;
    this.#prefs = prefs;
    const p = prefs.load() ?? {};
    this.#query = typeof p.query === 'string' ? p.query : '';
    this.#expanded = new Set(strArr(p.expanded));
    this.#collapsedFolders = new Set(strArr(p.collapsedFolders));
    this.#showAll = new Set(strArr(p.showAll));
    this.#recentFolders = strArr(p.recentFolders).slice(0, 10);
    this.#tab = parseHubTab(p.tab);
    this.#single = p.single === true;
    this.#localShared = p.hubShared;
    store.setHubPrefsFallback({
      load: () => this.#localShared,
      save: (prefs) => {
        this.#localShared = prefs;
        this.#savePrefs();
      },
    });
    this.#pinnedPrefs = parsePinnedPrefs(p.pinnedQuery, p.pinnedGroupBy, p.collapsedPinnedGroups);
    this.#taskOpen = parseOpenState(p.openTasks, p.closedTasks);
    this.#usagePrefs = {
      period: parseUsagePeriod(p.usagePeriod),
      agent: parseUsageAgentFilter(p.usageAgent),
      metric: parseUsageMetric(p.usageMetric),
      table: parseUsageTable(p.usageTable),
    };
    store.setUsageFilter(this.#usagePrefs, false);
  }

  get #webview(): boolean {
    return this.#store.connection.kind === 'webview';
  }

  mount(): void {
    clear(this.#root);
    this.#root.append(this.#buildShell(), this.#bubble.element);
    this.#watchPointer();
    this.#store.onChange((kinds) => this.#onChange(kinds));
    this.#renderConnection();
    this.#renderAutostart();
    this.#renderUpdate();
    this.#renderPinned();
    this.#renderFolders();
    this.#renderTasks();
    this.#usageView.render();
    this.#mounted = true;
    this.#applyView();
    // 상대 시간 갱신(업데이트의 «마지막 확인»도, 사용량 탭의 «리셋까지»도)
    this.#clock = setInterval(() => {
      this.#renderFolders();
      this.#renderUpdate();
      if (this.#shown.has('usage')) this.#renderUsage();
    }, 60_000);
  }

  dispose(): void {
    if (this.#clock) clearInterval(this.#clock);
    if (this.#taskClock) clearInterval(this.#taskClock);
    this.#taskClock = undefined;
    this.#selHold.dispose();
  }

  /** action이 있으면(예: 고정 해제 «되돌리기») 말풍선(누를 수 없어요) 대신 위쪽 알림에 단추와 함께, 조금 더 오래 띄워요 */
  toast(message: string, kind: 'error' | 'info' = 'info', action?: ToastAction): void {
    // 방금 누른 단추가 있으면 그 옆 말풍선으로(스크롤해도 따라가요), 아니면 위쪽 알림(화면에 고정)
    const a = this.#anchor;
    if (!action && a && Date.now() - a.at <= ANCHOR_TTL_MS) {
      this.#toastEl.hidden = true;
      this.#bubble.show(a, message, kind);
      return;
    }
    if (this.#toastTimer) clearTimeout(this.#toastTimer);
    clear(this.#toastEl);
    // 단추가 있는 알림(«되돌리기»)·안내는 status, 단추 없는 오류만 alert(alert 안의 단추는 읽어 주기만 하고 누를 거리로 알려 주지 않아요)
    this.#toastEl.setAttribute('role', kind === 'error' && !action ? 'alert' : 'status');
    this.#toastEl.append(el('span', { cls: 'toast-text', text: message }));
    if (action) {
      this.#toastEl.append(
        el('button', {
          cls: 'btn small toast-action',
          attrs: { type: 'button' },
          text: action.label,
          on: {
            click: () => {
              if (this.#toastTimer) clearTimeout(this.#toastTimer);
              this.#toastEl.hidden = true;
              action.run();
            },
          },
        }),
      );
    }
    this.#toastEl.dataset.kind = kind;
    this.#toastEl.hidden = false;
    this.#toastMs = kind === 'error' || action ? 8000 : 3500;
    this.#armToast();
  }

  /** 알림을 숨길 시간을 다시 재요 — 포인터를 올려 두거나 초점이 알림 안에 있으면 멈춰요(«되돌리기»를 누르러 가는 동안 사라지지 않게) */
  #armToast(): void {
    if (this.#toastTimer) clearTimeout(this.#toastTimer);
    this.#toastTimer = undefined;
    if (this.#toastEl.hidden || this.#toastEl.matches(':hover') || this.#toastEl.contains(document.activeElement)) return;
    this.#toastTimer = setTimeout(() => {
      this.#toastEl.hidden = true;
    }, this.#toastMs);
  }

  /** 누른 곳 기록 + 누르고 있는 동안 다시 그리기 미루기 */
  #watchPointer(): void {
    document.addEventListener(
      'pointerdown',
      (e) => {
        this.#downAt = { x: e.clientX, y: e.clientY };
        // 폴더 탭의 EG ▾ 메뉴 — 바깥을 누르면 닫아요(듣개는 여기 한 번만. 닫히면 미룬 폴더 그리기를 해요)
        closeMenusOutside(this.#folderList, e.target);
        // 고를 수 있는 글 밖을 누르면 사용자가 다른 일을 해요 — 고른 이름 때문에 미룬 그리기를 풀어요(화면 틀을 눌러도 고른 게 남아 있어서).
        // 글 안을 누르면 새로 고르기 시작일 수 있어서 처음부터 다시 재요(그냥 누르기였으면 아래 click에서 풀어요)
        if (e.target instanceof Element && e.target.closest(HOLD_SELECTOR)) this.#selHold.pressInside();
        else this.#releaseSelectionHold();
        // 칸막이 끌기는 목록 그리기와 상관없어요 — 오래 끌어도 목록이 멈추지 않게 빼요
        if (e.target instanceof Element && e.target.closest('.splitter')) return;
        const target = anchorElement(e.target);
        // 단추·링크를 누를 때만 말풍선 자리로 — 입력칸·빈 곳을 누른 뒤 온 다른 메시지는 위쪽 알림으로
        if (target) {
          const r = target.getBoundingClientRect();
          this.#anchor = {
            el: target,
            key: target.dataset.focusKey,
            rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
            x: e.clientX,
            y: e.clientY,
            at: Date.now(),
          };
        }
        this.#pointerHeldAt = Date.now();
      },
      true,
    );
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        // 키보드로 단추·확인란·목록을 눌렀어요 — 고른 이름이 있어도 그 결과(펼치기 등)를 바로 그려요
        this.#releaseSelectionHold();
        const target = anchorElement(e.target);
        if (!target) return;
        const r = target.getBoundingClientRect();
        this.#anchor = {
          el: target,
          key: target.dataset.focusKey,
          rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
          x: (r.left + r.right) / 2,
          y: r.top,
          at: Date.now(),
        };
      },
      true,
    );
    const release = () => {
      if (!this.#pointerHeldAt) return;
      this.#pointerHeldAt = 0;
      // 초점이 새 입력칸으로 옮겨진 뒤에 그려요
      this.#scheduleFlush();
    };
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', release, true);
    window.addEventListener('blur', release);
    // 단추 안 이름(세션 열기·작업 머리·고정 카드 제목·묶음 머리)을 끌어 골랐으면 그 단추의 click을 삼켜요 — Chromium은 같은 단추 안에서
    // 누르고 떼면 끌어 골라도 click을 내요. 캡처 단계라 단추에 붙은 처리보다 먼저 돌아요. 키보드(Enter·Space, detail 0)는 그대로.
    // 삼키지 않은 포인터 클릭은 진짜 누르기예요 — 이름 위를 눌렀어도(손떨림으로 한 글자 골라졌어도) 미룬 그리기를 풀어 그 결과를 바로 그려요
    document.addEventListener(
      'click',
      (e) => {
        if (e.detail === 0) return;
        const ctl = e.target instanceof Element ? e.target.closest('button, [role="button"], summary') : null;
        if (!ctl) return;
        const sel = document.getSelection();
        if (ctl.querySelector('.selectable') && selectionInside(sel, ctl)) {
          // 끌어 골랐거나 두 번 눌러 낱말을 골랐어요(두 번째 click은 다시 누르기가 아니라 고르기) — 단추 처리를 건너뛰고 고른 걸 지켜요
          if (isSelectDrag(this.#downAt, { x: e.clientX, y: e.clientY }) || e.detail >= 2) {
            e.preventDefault();
            e.stopPropagation();
            return;
          }
          // 그냥 누르기 중 손떨림으로 골라진 한두 글자는 지워요(남아 있으면 다시 그리기가 또 미뤄져요)
          sel?.removeAllRanges();
        }
        this.#releaseSelectionHold();
      },
      true,
    );
    // 값을 바꿨어요(묶음 고르기·확인란·입력칸) — 사용자가 다른 일로 넘어갔어요. 초점을 옮겨도 고른 건 안 풀려서 따로 풀어요
    document.addEventListener('change', () => this.#releaseSelectionHold(), true);
    document.addEventListener('input', () => this.#releaseSelectionHold(), true);
    // 고른 이름이 풀리면(접힘·다른 곳으로) 미뤄 둔 그리기를 해요
    document.addEventListener('selectionchange', () => {
      if (this.#selectionHolding()) return;
      if (this.#heldRenders.size > 0) this.#scheduleFlush();
    });
  }

  /** 이름(.selectable)을 고른 채라 그리기를 미뤄야 하면 true — 처음 본 때부터 SELECTION_HOLD_MS까지만(dom.ts SelectionHold) */
  #selectionHolding(): boolean {
    return this.#selHold.seen(selectionInSelectable(document.getSelection()));
  }

  /** 이번 고르기는 더 지키지 않아요(다른 걸 눌렀어요) — 고르기가 풀리면 SelectionHold가 «없음»으로 돌려요 */
  #releaseSelectionHold(): void {
    this.#selHold.release();
    if (this.#heldRenders.size > 0) this.#scheduleFlush();
  }

  /** 누르고 있는 중이면 미뤄 두고 true(창 밖에서 떼어 pointerup을 못 받는 경우를 생각해 1.5초 넘게 누르고 있으면 그냥 그려요) */
  #holdRender(region: 'pinned' | 'folders' | 'tasks' | 'usage'): boolean {
    // 폴더 탭 EG ▾ 메뉴가 열려 있는 동안은 폴더 목록을 다시 만들지 않아요(누르려던 항목이 바뀌지 않게) — 닫히면(바깥·Esc·항목·초점이 나감) 바로 그려요.
    // 안전망: 폴더 탭이 안 보이거나 FOLDER_MENU_HOLD_MS가 지났으면 메뉴를 닫고 그냥 그려요(못 닫힌 메뉴가 목록을 영영 멈추지 않게)
    if (region === 'folders' && this.#folderMenuOpen()) {
      const since = this.#folderMenuSince ?? (this.#folderMenuSince = Date.now());
      if (this.#shown.has('folders') && Date.now() - since <= FOLDER_MENU_HOLD_MS) {
        this.#heldRenders.add(region);
        return true;
      }
      for (const m of this.#folderList.querySelectorAll<HTMLDetailsElement>('details.menu[open]')) m.open = false;
      this.#folderMenuSince = undefined;
    }
    const pressed = !!this.#pointerHeldAt && Date.now() - this.#pointerHeldAt <= 1500;
    // 이름을 고른 채여도 미뤄요(고른 게 지워지지 않게, 최대 SELECTION_HOLD_MS)
    if (!pressed && !this.#selectionHolding()) return false;
    this.#heldRenders.add(region);
    return true;
  }

  #folderMenuOpen(): boolean {
    return !!this.#folderList.querySelector('details.menu[open]');
  }

  #flushHeldRenders(): void {
    // 아직 누르고 있으면 손을 뗄 때 다시
    if (this.#pointerHeldAt && Date.now() - this.#pointerHeldAt <= 1500) return;
    // 이름을 고른 채면 고르기가 풀릴 때(selectionchange)·다 미룬 때(타이머) 다시
    if (this.#selectionHolding()) return;
    const regions = [...this.#heldRenders];
    this.#heldRenders.clear();
    for (const r of regions) {
      if (r === 'pinned') this.#renderPinned();
      else if (r === 'folders') this.#renderFolders();
      else if (r === 'usage') this.#renderUsage();
      else this.#renderTasks();
    }
  }

  #savePrefs(): void {
    try {
      this.#prefs.save({
        query: this.#query,
        expanded: [...this.#expanded],
        collapsedFolders: [...this.#collapsedFolders],
        showAll: [...this.#showAll],
        recentFolders: this.#recentFolders,
        tab: this.#tab,
        single: this.#single,
        hubShared: this.#localShared,
        pinnedQuery: this.#pinnedPrefs.query,
        pinnedGroupBy: this.#pinnedPrefs.groupBy,
        collapsedPinnedGroups: [...this.#pinnedPrefs.collapsed],
        openTasks: [...this.#taskOpen.open],
        closedTasks: [...this.#taskOpen.closed],
        usagePeriod: this.#usagePrefs.period,
        usageAgent: this.#usagePrefs.agent,
        usageMetric: this.#usagePrefs.metric,
        usageTable: this.#usagePrefs.table,
      });
    } catch {
      // 저장 못 해도 화면은 그대로
    }
  }

  #onChange(kinds: Set<ChangeKind>): void {
    if (kinds.has('update') || kinds.has('connection')) this.#renderUpdate();
    if (kinds.has('connection')) {
      this.#renderConnection();
      // 아직 못 읽은 목록의 안내 문구가 연결 상태를 따라가요.
      if (!this.#store.data.loaded.has('pinned')) this.#renderPinned();
      if (!this.#store.data.loaded.has('folders')) this.#renderFolders();
      if (!this.#store.data.loaded.has('tasks')) this.#renderTasks();
    }
    if (kinds.has('autostart')) this.#renderAutostart();
    if (kinds.has('hubPrefs')) this.#applyView();
    // 데이터가 바뀌어 다시 그리는 건 다음 차례에 — 입력칸의 변경 저장(change)은 초점이 옮겨 가는 도중에 와서, 바로 그리면 옮겨 갈
    // 입력칸(클릭·Tab·터치)이 새 요소로 바뀌어 초점이 풀려요(2026-11-02). 다음 차례면 초점이 이미 내려앉아 있어 그 칸을 지켜요.
    if (kinds.has('pinned') || kinds.has('sessions') || kinds.has('folders')) this.#heldRenders.add('pinned');
    if (kinds.has('folders') || kinds.has('sessions') || kinds.has('windows') || kinds.has('pinned')) this.#heldRenders.add('folders');
    // EG 요약(eg.summary) — 고정 세션 폴더 묶음 머리·폴더 탭 ▾ 메뉴
    if (kinds.has('eg')) {
      this.#heldRenders.add('pinned');
      this.#heldRenders.add('folders');
    }
    // 폴더 이름이 작업 세션 머리에 쓰여서 folders도 봐요.
    if (kinds.has('tasks') || kinds.has('folders')) this.#heldRenders.add('tasks');
    if (kinds.has('usage') || kinds.has('connection')) this.#heldRenders.add('usage');
    this.#scheduleFlush();
  }

  #flushQueued = false;

  #scheduleFlush(): void {
    if (this.#flushQueued) return;
    this.#flushQueued = true;
    setTimeout(() => {
      this.#flushQueued = false;
      this.#flushHeldRenders();
    }, 0);
  }

  // ---- 골격 ----

  #buildShell(): HTMLElement {
    const conn = this.#store.connection;
    this.#connText = el('span', { cls: 'conn-text' });
    this.#connDetail = el('span', { cls: 'conn-detail muted small' });
    this.#reconnectBtn = el('button', {
      cls: 'btn small',
      attrs: { type: 'button', hidden: true },
      text: t('conn.reconnectNow'),
      on: { click: () => conn.reconnectNow?.() },
    });
    this.#connEl = el('div', { cls: 'conn', attrs: { role: 'status' } }, el('span', { cls: 'dot' }), this.#connText);

    const toolbar = this.#webview
      ? el(
          'div',
          { cls: 'toolbar' },
          this.#cmdButton(t('toolbar.reloadWindow'), 'mark42.reloadWindow'),
          this.#cmdButton(t('toolbar.restartExtensionHost'), 'mark42.restartExtensionHost'),
          this.#cmdButton(t('toolbar.theme'), 'mark42.selectTheme'),
        )
      : null;

    this.#toastEl = el('div', {
      cls: 'toast',
      attrs: { role: 'status', hidden: true },
      on: {
        pointerenter: () => this.#armToast(),
        pointerleave: () => setTimeout(() => this.#armToast(), 0),
        focusin: () => this.#armToast(),
        focusout: () => setTimeout(() => this.#armToast(), 0),
      },
    });

    this.#searchInput = el('input', {
      cls: 'search',
      attrs: {
        type: 'search',
        placeholder: t('folders.searchPlaceholder'),
        'aria-label': t('folders.searchLabel'),
        value: this.#query,
      },
      on: {
        input: () => {
          this.#query = this.#searchInput.value;
          this.#savePrefs();
          this.#renderFolders();
        },
        keydown: (ev) => {
          if (ev.key === 'Escape' && this.#searchInput.value) {
            this.#searchInput.value = '';
            this.#query = '';
            this.#savePrefs();
            this.#renderFolders();
          }
        },
      },
    });
    this.#searchCount = el('span', { cls: 'search-count muted' });

    this.#folderList = el('div', { cls: 'folder-list' });

    this.#folderTabCount = el('span', { cls: 'count muted' });

    this.#pinnedPanel = new PinnedPanel({
      store: this.#store,
      prefs: this.#pinnedPrefs,
      onPrefs: (p) => {
        this.#pinnedPrefs = p;
        this.#savePrefs();
      },
      toast: (m, kind, action) => this.toast(m, kind, action),
      holdRender: () => this.#holdRender('pinned'),
      loadingText: () => this.#loadingText(),
      statusBadge: (s) => this.#statusBadge(s),
    });
    const pinnedPanel = this.#pinnedPanel.element;
    const foldersPanel = el(
      'section',
      { cls: 'section folders-section', attrs: { role: 'tabpanel', id: 'tab-folders', 'aria-labelledby': 'tabbtn-folders' } },
      el(
        'div',
        { cls: 'pane-toolbar' },
        el('div', { cls: 'searchbar' }, this.#searchInput, this.#searchCount),
        el('div', { cls: 'section-head' }, this.#buildAddFolder()),
      ),
      el('div', { cls: 'pane-body' }, this.#folderList),
    );
    this.#tasksTabCount = el('span', { cls: 'count tab-running' });
    this.#tasksList = el('div', { cls: 'task-list' });
    // 결과 요약을 펼친 채로 두려고 기억해요(toggle은 거품이 안 일어서 capture로 받아요).
    this.#tasksList.addEventListener(
      'toggle',
      (ev) => {
        const t = ev.target;
        if (!(t instanceof HTMLDetailsElement) || !t.dataset.summaryKey) return;
        if (t.open) this.#openSummaries.add(t.dataset.summaryKey);
        else this.#openSummaries.delete(t.dataset.summaryKey);
      },
      true,
    );
    const tasksPanel = el(
      'section',
      { cls: 'section tasks-section', attrs: { role: 'tabpanel', id: 'tab-tasks', 'aria-labelledby': 'tabbtn-tasks' } },
      el(
        'div',
        { cls: 'pane-toolbar' },
        el(
          'div',
          { cls: 'section-head' },
          el('span', { cls: 'muted small tasks-hint', text: t('tasks.hint') }),
          el('button', {
            cls: 'btn small',
            attrs: { type: 'button', title: t('tasks.refreshTitle') },
            text: t('tasks.refresh'),
            on: { click: () => void this.#store.refreshTasks() },
          }),
        ),
      ),
      el('div', { cls: 'pane-body' }, this.#tasksList),
    );
    const usagePanel = el('section', {
      cls: 'section usage-section-panel',
      attrs: { role: 'tabpanel', id: 'tab-usage', 'aria-labelledby': 'tabbtn-usage' },
    });
    this.#usageView = new UsageView(usagePanel, this.#store, this.#usagePrefs, (p) => {
      this.#usagePrefs = p;
      this.#savePrefs();
    });
    this.#tabPanels.set('pinned', pinnedPanel);
    this.#tabPanels.set('folders', foldersPanel);
    this.#tabPanels.set('tasks', tasksPanel);
    this.#tabPanels.set('usage', usagePanel);
    const tabButton = (tab: HubTab, label: string, count: HTMLElement) => {
      const b = el(
        'button',
        {
          cls: 'tab',
          attrs: { type: 'button', role: 'tab', id: `tabbtn-${tab}`, 'aria-controls': `tab-${tab}` },
          on: {
            click: () => this.#selectTab(tab),
            // 탭 단추를 아래 영역으로 끌면 그 자리에 분할로 넣어요(조금 움직여야 시작 — 그냥 누르기는 탭 고르기)
            pointerdown: (e) => this.#splitView.beginDrag(tab, e, b),
          },
        },
        label,
        ' ',
        count,
      );
      // 분할 보기에 두기 — 탭 단추 안 오른쪽에 보이는 따로 누르는 단추. 탭 목록(role=tablist)에는 탭만 둘 수 있어서 단추는 목록 밖
      // 묶음에 두고 CSS 앵커로 그 탭 오른쪽 안에 겹쳐 보여요(단추 안에 단추는 못 넣어요). 앵커 이름은 CSSOM으로(엄격한 CSP에서도 돼요)
      const anchor = `--m42-tab-${tab}`;
      b.style.setProperty('anchor-name', anchor);
      const pin = el(
        'button',
        {
          cls: 'tab-pin',
          attrs: { type: 'button', 'aria-pressed': 'false', 'aria-label': t('tabs.splitAria', label), title: t('tabs.splitOn'), 'data-tab': tab },
          on: { click: () => this.#togglePin(tab) },
        },
        el('span', { cls: 'split-icon', attrs: { 'aria-hidden': 'true' } }),
      );
      pin.style.setProperty('position-anchor', anchor);
      this.#tabButtons.set(tab, b);
      this.#tabPins.set(tab, pin);
      return b;
    };
    const tabbar = el(
      'div',
      {
        cls: 'tabbar',
        attrs: { role: 'tablist', 'aria-label': t('tabs.label') },
        on: {
          keydown: (ev) => {
            if (!(ev.target instanceof HTMLElement) || !ev.target.matches('[role="tab"]')) return;
            const next =
              ev.key === 'ArrowRight'
                ? adjacentTab(this.#tab, 1)
                : ev.key === 'ArrowLeft'
                  ? adjacentTab(this.#tab, -1)
                  : ev.key === 'Home'
                    ? HUB_TABS[0]
                    : ev.key === 'End'
                      ? HUB_TABS[HUB_TABS.length - 1]
                      : undefined;
            if (!next) return;
            ev.preventDefault();
            this.#selectTab(next);
            this.#tabButtons.get(this.#tab)?.focus();
          },
        },
      },
      tabButton('pinned', t('tabs.pinned'), this.#pinnedPanel.countEl),
      tabButton('folders', t('tabs.folders'), this.#folderTabCount),
      tabButton('tasks', t('tabs.tasks'), this.#tasksTabCount),
      tabButton('usage', t('tabs.usage'), el('span', { cls: 'count muted' })),
    );
    this.#tabbar = tabbar;
    const tabPins = el('div', { cls: 'tab-pins', attrs: { role: 'group', 'aria-label': t('tabs.splitGroup') } }, ...this.#tabPins.values());
    const tabstrip = el('div', { cls: 'tabstrip' }, tabbar, tabPins);
    this.#splitView = new SplitView({
      panels: this.#tabPanels,
      label: (tab) => this.#tabLabel(tab),
      onPaneFocus: (tab) => this.#focusPane(tab),
      onClose: (tab) => this.#closePane(tab),
      onDrop: (dragged, target, zone) => this.#dropPane(dragged, target, zone),
      onMoveStep: (tab, step) => this.#editLayout((l) => movePaneStep(l, tab, step)),
      onResize: (layout, delayMs) => this.#editLayout(() => layout, delayMs),
      onDragging: (d) => this.#store.holdHubPrefs(d),
    });
    this.#presetBar = new PresetBar({
      naming: this.#naming,
      onSelect: (id) => this.#selectPreset(id),
      onNew: () => this.#newPreset(),
      onRename: (id, name) => this.#setShared(renamePreset(this.#shared(), id, name, this.#naming)),
      onDelete: (id) => this.#setShared(deletePreset(this.#shared(), id)),
    });

    this.#hubEl = el(
      'div',
      { cls: 'hub' },
      el(
        'header',
        { cls: 'topbar' },
        el('div', { cls: 'brand' }, el('strong', { text: 'Mk42' }), el('span', { cls: 'muted', text: t('app.brandSub') })),
        el('div', { cls: 'conn-wrap' }, this.#connEl, this.#connDetail, this.#reconnectBtn),
        this.#buildUpdate(),
        toolbar,
      ),
      this.#toastEl,
      el('div', { cls: 'tabrow' }, tabstrip, this.#presetBar.element),
      this.#splitView.element,
      this.#splitView.stash,
    );
    return this.#hubEl;
  }

  /** 머리 줄 오른쪽: 판·상태(진행 막대), [확인]·[받기]·[설치(두 번 눌러 확정)], ⚙ 자동 받기·자동 설치 */
  #buildUpdate(): HTMLElement {
    const store = this.#store;
    this.#updateText = el('span', { cls: 'update-text' });
    this.#updateProgress = el('progress', { cls: 'update-progress', attrs: { max: 1, value: 0, hidden: true } });
    this.#updatePill = el(
      'span',
      { cls: 'update-pill', attrs: { role: 'status', 'aria-live': 'polite' } },
      el('span', { cls: 'dot' }),
      this.#updateText,
      this.#updateProgress,
    );
    this.#updateCheckBtn = el('button', {
      cls: 'btn small',
      attrs: { type: 'button', title: t('update.btn.checkTitle') },
      text: t('update.btn.check'),
      on: { click: () => void store.checkUpdate() },
    });
    this.#updateDownloadBtn = el('button', {
      cls: 'btn small primary',
      attrs: { type: 'button', hidden: true },
      text: t('update.btn.download'),
      on: { click: () => void store.downloadUpdate() },
    });
    this.#updateInstallBtn = confirmButton(t('update.btn.install'), t('update.btn.installConfirm'), () => void store.installUpdate(), 'small primary');
    this.#updateInstallBtn.hidden = true;
    this.#updateAutoDownload = el('input', {
      attrs: { type: 'checkbox' },
      on: { change: () => void store.setUpdateAuto({ download: this.#updateAutoDownload.checked }) },
    });
    this.#updateAutoInstall = el('input', {
      attrs: { type: 'checkbox' },
      on: { change: () => void store.setUpdateAuto({ install: this.#updateAutoInstall.checked }) },
    });
    const summary = el('summary', {
      cls: 'btn small icon',
      attrs: { title: t('update.menu.label'), 'aria-label': t('update.menu.label') },
      text: '⚙',
    });
    this.#updateMenu = el(
      'details',
      { cls: 'update-menu' },
      summary,
      el(
        'div',
        { cls: 'update-menu-panel', attrs: { role: 'group', 'aria-label': t('update.menu.label') } },
        el('label', { cls: 'check' }, this.#updateAutoDownload, el('span', { text: t('update.menu.autoDownload') })),
        el('label', { cls: 'check' }, this.#updateAutoInstall, el('span', { text: t('update.menu.autoInstall') })),
        el('p', { cls: 'muted small', text: t('update.menu.hint') }),
      ),
    );
    // 메뉴 바깥을 누르거나 Esc면 닫아요
    document.addEventListener(
      'pointerdown',
      (e) => {
        if (this.#updateMenu.open && e.target instanceof Node && !this.#updateMenu.contains(e.target)) this.#updateMenu.open = false;
      },
      true,
    );
    this.#updateMenu.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !this.#updateMenu.open) return;
      this.#updateMenu.open = false;
      summary.focus();
    });
    this.#updateEl = el(
      'div',
      { cls: 'update', attrs: { hidden: true } },
      this.#updatePill,
      this.#updateCheckBtn,
      this.#updateDownloadBtn,
      this.#updateInstallBtn,
      this.#updateMenu,
    );
    return this.#updateEl;
  }

  #renderUpdate(): void {
    const s = this.#store.data.update;
    // 옛 데몬(update.* 없음)·아직 못 읽음이면 숨겨요
    this.#updateEl.hidden = !s;
    if (!s) return;
    const connected = this.#store.connection.connected;
    const v = updateView(s, this.#store.data.updateBusy);
    // 보일지는 기다리는 요청과 상관없이(누르는 동안 단추가 사라지지 않게), 켤지는 기다리는 요청·연결까지
    const shown = updateView(s);
    this.#updateEl.dataset.tone = v.tone;
    this.#updateEl.dataset.required = String(v.required);
    this.#updateText.textContent = v.label;
    this.#updatePill.title = v.title;
    this.#updateProgress.hidden = v.progress === undefined;
    if (v.progress !== undefined) this.#updateProgress.value = v.progress;
    this.#updateCheckBtn.hidden = s.state === 'disabled';
    this.#updateCheckBtn.disabled = !connected || !v.canCheck;
    this.#updateDownloadBtn.hidden = !shown.canDownload;
    this.#updateDownloadBtn.disabled = !connected || !v.canDownload;
    this.#updateDownloadBtn.title = t('update.btn.downloadTitle', s.latest ?? '?', formatBytes(s.size) || '?');
    this.#updateInstallBtn.hidden = !shown.canInstall;
    this.#updateInstallBtn.disabled = !connected || !v.canInstall;
    this.#updateInstallBtn.title = t('update.btn.installTitle', s.latest ?? '?');
    this.#updateMenu.hidden = !v.auto;
    if (!v.auto) this.#updateMenu.open = false;
    const menuOff = !connected || this.#store.data.updateBusy !== undefined;
    this.#updateAutoDownload.checked = v.auto?.download ?? true;
    this.#updateAutoInstall.checked = v.auto?.install ?? false;
    this.#updateAutoDownload.disabled = menuOff;
    this.#updateAutoInstall.disabled = menuOff;
  }

  // ---- 탭·분할 보기·프리셋 ----

  readonly #naming: Naming = {
    label: (tab) => this.#tabLabel(tab),
    get empty() {
      return t('presets.emptyName');
    },
  };

  #tabLabel(tab: HubTab): string {
    return t(`tabs.${tab}`);
  }

  #shared(): HubSharedPrefs {
    return this.#store.data.hubPrefs ?? EMPTY_HUB_PREFS;
  }

  #setShared(prefs: HubSharedPrefs, delayMs = 0): void {
    this.#store.setHubPrefs(prefs, delayMs);
  }

  /** 분할을 지금 보여 주는지 — 지금 프리셋에 칸이 둘 이상이고 «이 탭만 보기» 중이 아닐 때 */
  #showingSplit(): boolean {
    return !this.#single && paneCount(activeLayout(this.#shared())) >= 2;
  }

  /** 탭을 누르면: 분할에 있는 탭이면 분할을 보여 주고 그 칸으로, 아니면 그 탭 하나만(분할은 기억해 둬요) */
  #selectTab(tab: HubTab): void {
    const layout = activeLayout(this.#shared());
    const single = !(hasPane(layout, tab) && paneCount(layout) >= 2);
    if (this.#tab === tab && this.#single === single) return;
    this.#tab = tab;
    this.#single = single;
    this.#savePrefs();
    this.#applyView();
  }

  /** 분할 칸을 누르거나 그 안으로 초점이 오면 — 탭 줄의 «지금 탭»만 바꿔요(칸은 그대로) */
  #focusPane(tab: HubTab): void {
    if (this.#tab === tab || !this.#showingSplit()) return;
    this.#tab = tab;
    this.#savePrefs();
    this.#applyView();
  }

  /** 탭을 분할 보기에 두거나 빼요. «단일 뷰»에서 두면 새 프리셋(자동 이름)이 생겨요 */
  #togglePin(tab: HubTab): void {
    const prefs = this.#shared();
    const wasShown = this.#showingSplit();
    // «단일 뷰»에서 다른 탭을 두면 보고 있던 탭과 함께 둘로 나눠요(하나짜리 프리셋이면 화면이 그대로라 눌러도 아무 일 없어 보여요)
    const next = togglePane(prefs, tab, this.#naming, () => newPresetId(prefs.presets.map((p) => p.id)), this.#tab);
    if (!next) {
      this.toast(t('tabs.splitFull', prefs.presets.length), 'error');
      return;
    }
    const after = activeLayout(next);
    if (hasPane(after, tab)) {
      // 새로 둔 칸을 바로 보여 줘요
      this.#single = false;
      if (paneCount(after) >= 2) this.#tab = tab;
    } else if (wasShown && this.#tab === tab) {
      // 보고 있던 분할에서 뺐으면 남은 칸으로
      this.#tab = layoutTabs(after)[0] ?? tab;
    }
    this.#setShared(next);
    this.#savePrefs();
  }

  /** 칸 머리의 ✕ — 분할에서 빼고, 키보드 초점은 남은 지금 칸의 ✕(분할이 끝났으면 탭 줄의 그 탭 분할 단추)로(문서 처음으로 떨어지지 않게) */
  #closePane(tab: HubTab): void {
    const hadFocus = this.#splitView.element.contains(document.activeElement);
    this.#togglePin(tab);
    if (!hadFocus) return;
    const next = this.#showingSplit() ? this.#splitView.element.querySelector<HTMLElement>(`[data-focus-key="pclose:${this.#tab}"]`) : null;
    (next ?? this.#tabPins.get(tab))?.focus({ preventScroll: true });
  }

  /** 지금 프리셋의 배치를 바꿔요(자리 바꾸기·배치 틀·크기). 칸막이는 delayMs 뒤 저장 */
  #editLayout(f: (layout: ReturnType<typeof activeLayout>) => ReturnType<typeof activeLayout>, delayMs = 0): void {
    const prefs = this.#shared();
    const layout = activeLayout(prefs);
    if (!layout) return;
    this.#setShared(setActiveLayout(prefs, f(layout), this.#naming), delayMs);
  }

  /**
   * 끌어 놓기 — 분할을 보고 있으면 지금 프리셋의 배치를, 아니면(단일 뷰·이 탭만 보기) 지금 보이는 탭 하나에서 시작해 새 프리셋(자동 이름)으로.
   * 놓은 칸을 «지금 탭»으로 해요.
   */
  #dropPane(dragged: HubTab, target: HubTab | 'root', zone: DropZone): void {
    const prefs = this.#shared();
    const showing = this.#showingSplit();
    const base = showing ? activeLayout(prefs) : pane(this.#tab);
    const next = dropPane(base, dragged, target, zone);
    if (!next || layoutStructureKey(next) === layoutStructureKey(base)) return;
    let out: HubSharedPrefs | undefined;
    if (showing) out = setActiveLayout(prefs, next, this.#naming);
    else {
      out = createPreset(prefs, next, this.#naming, newPresetId(prefs.presets.map((p) => p.id)));
      if (!out) {
        this.toast(t('tabs.splitFull', prefs.presets.length), 'error');
        return;
      }
    }
    this.#single = false;
    this.#tab = dragged;
    this.#savePrefs();
    this.#setShared(out);
  }

  #selectPreset(id: string | undefined): void {
    const prefs = this.#shared();
    const next = selectPreset(prefs, id);
    this.#single = false;
    const layout = activeLayout(next);
    if (layout && !hasPane(layout, this.#tab)) this.#tab = layoutTabs(layout)[0] ?? this.#tab;
    if (next.activePresetId === prefs.activePresetId) {
      // 같은 프리셋을 다시 누르면 기억해 둔 분할로 돌아와요
      this.#savePrefs();
      this.#applyView();
      return;
    }
    this.#savePrefs();
    this.#setShared(next);
  }

  /** «+» — 지금 보이는 것(분할이면 그 배치, 아니면 지금 탭 하나)에서 시작하는 새 프리셋 */
  #newPreset(): void {
    const prefs = this.#shared();
    const layout = this.#showingSplit() ? activeLayout(prefs) : pane(this.#tab);
    const next = createPreset(prefs, layout, this.#naming, newPresetId(prefs.presets.map((p) => p.id)));
    if (!next) {
      this.toast(t('tabs.splitFull', prefs.presets.length), 'error');
      return;
    }
    this.#single = false;
    this.#savePrefs();
    this.#setShared(next);
  }

  /** 지금 상태(프리셋·#tab·#single)대로 탭 줄·아래 영역·프리셋 칩을 맞춰요 */
  #applyView(): void {
    if (!this.#splitView) return;
    const prefs = this.#shared();
    const layout = activeLayout(prefs);
    const split = this.#showingSplit();
    if (split && layout && !hasPane(layout, this.#tab)) this.#tab = layoutTabs(layout)[0] ?? this.#tab;
    const shown: HubTab[] = split && layout ? layoutTabs(layout) : [this.#tab];
    // 분할로 여러 패널이 보이면 그 탭들이 모두 «고른» 탭이에요(보이는 패널의 탭이 «안 고름»으로 읽히지 않게) — 지금 칸은 roving tabindex로
    this.#tabbar.setAttribute('aria-multiselectable', String(split));
    for (const [tab, b] of this.#tabButtons) {
      const on = tab === this.#tab;
      b.setAttribute('aria-selected', String(on || (split && shown.includes(tab))));
      b.tabIndex = on ? 0 : -1;
      b.classList.toggle('active', on);
      const pinned = hasPane(layout, tab);
      b.classList.toggle('in-view', !on && shown.includes(tab));
      b.classList.toggle('in-split', pinned);
      const pin = this.#tabPins.get(tab);
      if (pin) {
        pin.setAttribute('aria-pressed', String(pinned));
        pin.title = pinned ? t('tabs.splitOff') : t('tabs.splitOn');
        pin.tabIndex = on ? 0 : -1;
      }
    }
    this.#splitView.render(split && layout ? { kind: 'split', layout, current: this.#tab } : { kind: 'single', tab: this.#tab });
    this.#presetBar.render(prefs, split);
    this.#hubEl.classList.toggle('split-on', split);
    const prev = this.#shown;
    this.#shown = new Set(shown);
    if (!this.#mounted) return;
    if (this.#shown.has('usage')) this.#usageView.show();
    // 작업 탭이 새로 보이면 알림을 놓쳤어도 지금 것으로 다시 읽어요.
    if (this.#shown.has('tasks') && !prev.has('tasks')) void this.#store.refreshTasks();
    // 폴더·고정 세션 탭이 새로 보이면 EG 요약도(1분에 한 번까지) — 'eg' 알림을 못 받는 창에서도 단추가 따라오게
    const egShown = (tab: HubTab) => this.#shown.has(tab) && !prev.has(tab);
    if (egShown('folders') || egShown('pinned')) void this.#store.refreshEgIfStale();
    // 사용량 탭이 보이면 요약을 다시 읽고 잔여량을 한 번 물어요(안 보일 때는 읽지 않아요)
    this.#store.setUsageVisible(this.#shown.has('usage'));
    this.#syncTaskClock();
  }

  #renderUsage(): void {
    if (this.#holdRender('usage')) return;
    this.#usageView.render();
  }

  #cmdButton(label: string, command: HubUiCommand): HTMLButtonElement {
    return el('button', {
      cls: 'btn',
      attrs: { type: 'button' },
      text: label,
      on: { click: () => this.#store.connection.hostNotify?.('ui.command', { command }) },
    });
  }

  #buildAddFolder(): HTMLElement {
    const conn = this.#store.connection;
    if (this.#webview) {
      return el('button', {
        cls: 'btn primary',
        attrs: { type: 'button' },
        text: t('folders.add'),
        on: { click: () => conn.hostNotify?.('ui.addFolder', {}) },
      });
    }
    // 별도 창: 경로(최근 폴더 드롭다운) 또는 git 저장소 주소 → 등록 / 클론 후 등록. 폴더 선택은 Mk42 통합 창 exe 안에서만.
    const recent = el('datalist', { attrs: { id: 'm42-recent-folders' } });
    const fillRecent = () => {
      clear(recent);
      for (const r of this.#recentFolders) recent.append(el('option', { attrs: { value: r } }));
    };
    fillRecent();
    const input = el('input', {
      cls: 'path-input',
      attrs: {
        type: 'text',
        list: 'm42-recent-folders',
        placeholder: t('folders.pathPlaceholder'),
        'aria-label': t('folders.pathLabel'),
        spellcheck: 'false',
        autocomplete: 'off',
      },
    });
    const picker = canPickFolder();
    const buttons: HTMLButtonElement[] = [];
    let busy = false;
    const setBusy = (b: boolean) => {
      busy = b;
      input.disabled = b;
      for (const x of buttons) x.disabled = b;
    };
    const remember = (path: string) => {
      this.#recentFolders = pushRecentFolder(this.#recentFolders, path);
      fillRecent();
      this.#savePrefs();
    };
    const register = async (path: string) => {
      if (await this.#store.addFolder(path)) {
        remember(path.trim().replace(/^"(.*)"$/, '$1'));
        input.value = '';
      }
    };
    // git 주소: 클론할 위치(그 아래에 저장소 이름 폴더가 생겨요)를 골라 클론하고 등록
    const clone = async (url: string, name: string) => {
      if (!picker) {
        this.toast(t('clone.needPicker'), 'error');
        return;
      }
      const parent = await pickFolder({ title: t('clone.pickTitle', name), initial: this.#recentFolders[0] });
      if (!parent) return;
      setBusy(true);
      this.toast(t('clone.cloning', name));
      try {
        const folder = await this.#store.cloneFolder(url, parent);
        if (folder) {
          remember(parent);
          input.value = '';
          this.toast(t('clone.done', folder.path));
        }
      } finally {
        setBusy(false);
      }
    };
    // 칸의 글이 저장소 주소면 클론(true), 주소처럼 생겼지만 못 쓰면 알리고 멈춤(true), 아니면 false — 두 단추가 같은 판단을 써요
    const handledAsRepo = (text: string): boolean => {
      const git = parseCloneUrl(text);
      if (git) {
        void clone(git.url, git.name);
        return true;
      }
      if (looksLikeRepoAddress(text)) {
        this.toast(t('clone.badUrl'), 'error');
        return true;
      }
      return false;
    };
    const submit = async () => {
      if (busy || handledAsRepo(input.value)) return;
      return register(input.value);
    };
    const addBtn = el('button', { cls: 'btn primary', attrs: { type: 'submit' }, text: t('folders.add') });
    buttons.push(addBtn);
    const pickBtn = picker
      ? el('button', {
          cls: 'btn',
          attrs: { type: 'button', title: t('folders.pickTitle') },
          text: t('folders.pick'),
          on: {
            click: () => {
              if (busy || handledAsRepo(input.value)) return;
              const typed = input.value.trim().replace(/^"(.*)"$/, '$1');
              void pickFolder({ title: t('folders.pickDialogTitle'), initial: isAbsoluteWinPath(typed) ? typed : this.#recentFolders[0] }).then(
                async (path) => {
                  if (!path) return;
                  setBusy(true);
                  try {
                    await register(path);
                  } finally {
                    setBusy(false);
                  }
                },
              );
            },
          },
        })
      : null;
    if (pickBtn) buttons.push(pickBtn);
    return el(
      'form',
      {
        cls: 'add-folder',
        on: {
          submit: (ev) => {
            ev.preventDefault();
            void submit();
          },
        },
      },
      input,
      recent,
      addBtn,
      pickBtn,
    );
  }

  // ---- 연결 ----

  #renderConnection(): void {
    const conn = this.#store.connection;
    this.#connEl.dataset.status = conn.status;
    const short =
      conn.status === 'connected'
        ? t('conn.connected')
        : conn.status === 'connecting'
          ? t('conn.connecting')
          : conn.status === 'authFailed'
            ? t('conn.authFailed')
            : conn.status === 'superseded'
              ? t('conn.superseded')
              : t('conn.disconnected');
    this.#connText.textContent = short;
    this.#connDetail.textContent = conn.status === 'connected' ? '' : conn.statusDetail;
    this.#connEl.title = conn.statusDetail;
    this.#reconnectBtn.hidden = !(conn.reconnectNow && conn.status === 'disconnected');
    this.#root.classList.toggle('offline', !conn.connected);
  }

  #loadingText(): string {
    return this.#store.connection.connected ? t('loading.connected') : t('loading.waiting');
  }

  #renderAutostart(): void {
    this.#pinnedPanel.renderAutostart();
  }

  // ---- 고정 세션 ----

  /** 고정 세션 탭(pinnedView.ts) — 누르고 있으면 미루고, 글 칸을 고치는 중이면 그 탭이 알아서 미뤄요 */
  #renderPinned(): void {
    this.#pinnedPanel.render();
  }

  // ---- 폴더·세션 ----

  #renderFolders(): void {
    if (this.#holdRender('folders')) return;
    // 다시 그린 뒤 같은 단추로 초점을 돌려줘요(편집기·EG ▾ — 메뉴 항목을 누른 뒤엔 ▾로)
    const active = document.activeElement;
    const focusKey = active instanceof HTMLElement && this.#folderList.contains(active) ? active.dataset.focusKey : undefined;
    // 통째로 다시 그려도 스크롤 자리는 그대로(다른 창 변경·펼치기 뒤 맨 위로 튀지 않게)
    keepScroll(this.#folderList, () => this.#renderFoldersNow());
    if (focusKey) {
      for (const b of this.#folderList.querySelectorAll<HTMLElement>('[data-focus-key]')) {
        if (b.dataset.focusKey === focusKey) {
          b.focus({ preventScroll: true });
          break;
        }
      }
    }
  }

  #renderFoldersNow(): void {
    const store = this.#store;
    const { folders } = store.data;
    const query = this.#query.trim();
    const counts = windowsByFolder(store.data.windows, folders);
    this.#folderTabCount.textContent = folders.length ? String(folders.length) : '';
    clear(this.#folderList);

    if (folders.length === 0) {
      const loaded = store.data.loaded.has('folders');
      this.#folderList.append(
        el('p', {
          cls: 'empty muted',
          text: loaded ? t('folders.empty') : this.#loadingText(),
        }),
      );
      this.#searchCount.textContent = '';
      return;
    }

    let totalMatches = 0;
    let shownFolders = 0;
    for (const f of folders) {
      const sessions = store.data.sessions.get(f.id) ?? [];
      const grouped = groupByAgent(sessions);
      const trees = AGENT_ORDER.map((agent) => {
        const ft = filterTree(buildSessionTree(grouped[agent]), query);
        return { agent, ...ft };
      });
      const matches = trees.reduce((a, t) => a + t.matchCount, 0);
      totalMatches += matches;
      if (query && matches === 0) continue;
      shownFolders++;
      this.#folderList.append(this.#folderSection(f, trees, counts.get(f.id)));
    }

    if (query) {
      this.#searchCount.textContent = t('folders.matches', totalMatches);
      if (shownFolders === 0) this.#folderList.append(el('p', { cls: 'empty muted', text: t('folders.noResults') }));
    } else {
      this.#searchCount.textContent = '';
    }
  }

  #folderSection(
    f: Folder,
    trees: { agent: AgentKind; nodes: SessionNode[]; forceExpanded: Set<string>; matchCount: number }[],
    count: WindowCount | undefined,
  ): HTMLElement {
    const store = this.#store;
    const searching = !!this.#query.trim();
    const collapsed = !searching && this.#collapsedFolders.has(f.id);
    const err = store.data.sessionErrors.get(f.id);

    const toggle = el('button', {
      cls: 'twisty',
      attrs: { type: 'button', 'aria-expanded': String(!collapsed), 'aria-label': collapsed ? t('common.expand') : t('common.collapse') },
      text: collapsed ? '▸' : '▾',
      on: {
        click: () => {
          if (this.#collapsedFolders.has(f.id)) this.#collapsedFolders.delete(f.id);
          else this.#collapsedFolders.add(f.id);
          this.#savePrefs();
          this.#renderFolders();
        },
      },
    });

    const total = count?.total ?? 0;
    const head = el(
      'div',
      { cls: 'folder-head' },
      toggle,
      el(
        'div',
        { cls: 'folder-name' },
        el('span', { cls: 'label selectable', text: folderLabel(f) }),
        el('span', { cls: 'path muted selectable', attrs: { title: f.path }, text: f.path }),
      ),
      count && total > 0
        ? el('span', {
            cls: 'badge windows',
            attrs: { title: windowCountTooltip(count) },
            text: t('folders.windowsBadge', total),
          })
        : null,
      el(
        'div',
        { cls: 'row-actions' },
        newSessionButtons().map((b) =>
          el('button', {
            cls: b.cls,
            attrs: { type: 'button', title: b.title },
            text: b.text,
            on: { click: () => void store.openNewSession(f, b.agent) },
          }),
        ),
        el('button', {
          cls: 'btn',
          attrs: { type: 'button', title: t('folders.editorTitle'), 'data-focus-key': `fed:${f.id}` },
          text: t('folders.editor'),
          on: { click: () => void store.openEditor(f) },
        }),
        this.#folderEgMenu(f),
        confirmButton(t('folders.remove'), t('folders.removeConfirm'), () => void store.removeFolder(f.id), 'danger subtle'),
      ),
    );

    const body = el('div', { cls: 'folder-body', attrs: { hidden: collapsed } });
    if (err) body.append(el('p', { cls: 'error-line', text: t('folders.sessionListError', err) }));
    const loadedSessions = store.data.sessions.has(f.id);
    for (const t of trees) {
      if (searching && t.matchCount === 0) continue;
      body.append(this.#agentGroup(f, t, loadedSessions));
    }
    return el('section', { cls: ['folder', collapsed && 'collapsed'], attrs: { 'data-folder-id': f.id } }, head, body);
  }

  /**
   * 편집기 단추 오른쪽 ▾ — «EG 현황»·«보드 열기»(업데이트 2). 둘 다 해당 없으면(EG 아님·보드 없음·옛 데몬·아직 모름) 없어요.
   * <details> 메뉴: Enter·Space로 열고 Tab으로 항목, Esc·바깥 누르기·항목 누르기로 닫혀요. 열려 있는 동안 폴더 목록 그리기를 미뤄요(#holdRender)
   */
  #folderEgMenu(f: Folder): HTMLElement | null {
    const store = this.#store;
    const brief = store.egFor(f.path);
    const a = egActions(brief);
    const targets = egMenuTargets(a);
    if (targets.length === 0) return null;
    const label = t('eg.menu', folderLabel(f));
    // 항목도 ▾와 같은 키 — 누른 뒤 다시 그려지면 초점·말풍선이 ▾로 돌아와요(DOM 순서상 ▾가 먼저 잡혀요)
    const key = `fmenu:${f.id}`;
    const summary = el('summary', {
      cls: 'btn icon eg-menu-toggle',
      attrs: { title: label, 'aria-label': label, 'data-focus-key': key },
      text: '▾',
    });
    const menu = el('details', { cls: 'menu folder-eg-menu', attrs: { 'data-folder-id': f.id } });
    const items = targets.map((target) =>
      el('button', {
        cls: ['btn small', target === 'status' && a.presumed && 'presumed'],
        attrs: {
          type: 'button',
          title: target === 'status' ? egStatusTooltip(f.path, brief) : egBoardTooltip(f.path, brief),
          'data-focus-key': key,
        },
        text: target === 'status' ? t('eg.status') : t('eg.openBoard'),
        on: {
          click: () => {
            menu.open = false;
            summary.focus();
            void store.openEg(f.path, target);
          },
        },
      }),
    );
    menu.append(summary, el('div', { cls: 'menu-panel', attrs: { role: 'group', 'aria-label': label } }, items));
    // 펼침 상태는 <details>/<summary>가 스스로 알려요(aria-expanded를 따로 달지 않아요)
    wireDetailsMenu(menu, summary, () => this.#scheduleFlush());
    // 연 때를 적어 두고(#holdRender 안전망), 그 한도가 지나도 열려 있으면 미룬 그리기를 해요(그때 메뉴를 닫아요)
    menu.addEventListener('toggle', () => {
      if (!menu.open) {
        this.#folderMenuSince = undefined;
        return;
      }
      const opened = (this.#folderMenuSince = Date.now());
      setTimeout(() => {
        if (menu.open && this.#folderMenuSince === opened && this.#heldRenders.size > 0) this.#scheduleFlush();
      }, FOLDER_MENU_HOLD_MS + 50);
    });
    return menu;
  }

  #agentGroup(
    f: Folder,
    t: { agent: AgentKind; nodes: SessionNode[]; forceExpanded: Set<string> },
    loaded: boolean,
  ): HTMLElement {
    const searching = !!this.#query.trim();
    const showKey = `${f.id}:${t.agent}`;
    const showAll = searching || this.#showAll.has(showKey);
    const roots = showAll ? t.nodes : t.nodes.slice(0, ROOT_LIMIT);
    const list = el('ul', { cls: 'session-tree', attrs: { role: 'tree', 'aria-label': tr('sessions.treeLabel', AGENT_LABEL[t.agent]) } });
    for (const n of roots) list.append(this.#sessionItem(f, n, t.forceExpanded, 0));

    const group = el(
      'div',
      { cls: ['agent-group', t.agent] },
      el(
        'div',
        { cls: 'agent-head' },
        el('span', { cls: ['agent-chip', t.agent], text: AGENT_LABEL[t.agent] }),
        el('span', { cls: 'muted count', text: t.nodes.length ? `${t.nodes.length}` : '' }),
      ),
    );
    if (t.nodes.length === 0) {
      group.append(el('p', { cls: 'empty muted small', text: loaded ? tr('sessions.none') : this.#loadingText() }));
      return group;
    }
    group.append(list);
    if (!searching && t.nodes.length > ROOT_LIMIT) {
      group.append(
        el('button', {
          cls: 'link more',
          attrs: { type: 'button' },
          text: showAll ? tr('common.collapse') : tr('sessions.showMore', t.nodes.length - ROOT_LIMIT),
          on: {
            click: () => {
              if (this.#showAll.has(showKey)) this.#showAll.delete(showKey);
              else this.#showAll.add(showKey);
              this.#savePrefs();
              this.#renderFolders();
            },
          },
        }),
      );
    }
    return group;
  }

  #statusBadge(s: SessionSummary): HTMLElement | null {
    const sv = statusView(s.status);
    return sv ? el('span', { cls: ['badge', 'status', sv.cls], text: sv.label }) : null;
  }

  #sessionItem(f: Folder, n: SessionNode, forceExpanded: Set<string>, depth: number): HTMLElement {
    const store = this.#store;
    const s = n.session;
    const key = sessionKey(s);
    const hasKids = n.children.length > 0;
    const expanded = hasKids && (forceExpanded.has(key) || this.#expanded.has(key));
    const pinned = store.isPinned(s);
    const rel = formatRelativeTime(s.updatedAt);

    const twisty = hasKids
      ? el(
          'button',
          {
            cls: 'twisty',
            attrs: {
              type: 'button',
              'aria-expanded': String(expanded),
              title: t('sessions.subagentCount', n.descendantCount),
            },
            on: {
              click: () => {
                if (this.#expanded.has(key)) this.#expanded.delete(key);
                else this.#expanded.add(key);
                this.#savePrefs();
                this.#renderFolders();
              },
            },
          },
          expanded ? '▾' : '▸',
          el('span', { cls: 'kid-count', text: String(n.descendantCount) }),
        )
      : el('span', { cls: 'twisty-spacer' });

    const main = el(
      'button',
      {
        cls: 'session-open',
        attrs: { type: 'button', title: `${s.id}${s.lastPrompt ? `\n${s.lastPrompt}` : ''}` },
        on: { click: () => void store.openSession(f, s) },
      },
      el('span', { cls: 'title selectable', text: sessionTitle(s) }),
      el(
        'span',
        { cls: 'meta' },
        s.isSubagent ? el('span', { cls: 'chip sub', text: t('sessions.subagent') }) : null,
        chipsFor(s).map((c) => el('span', { cls: 'chip', text: c })),
        rel ? el('time', { cls: 'muted', attrs: { datetime: s.updatedAt, title: s.updatedAt }, text: rel }) : null,
      ),
    );

    const pin = el('button', {
      cls: ['pin', pinned && 'on'],
      attrs: {
        type: 'button',
        'aria-pressed': String(!!pinned),
        title: pinned ? t('pinned.unpin') : t('sessions.pinTitle'),
        'aria-label': pinned ? t('pinned.unpin') : t('sessions.pin'),
      },
      text: pinned ? '★' : '☆',
      on: { click: () => void store.togglePin(f, s) },
    });

    const item = el(
      'li',
      {
        cls: ['session', s.isSubagent && 'subagent', depth > 0 && 'child'],
        attrs: { role: 'treeitem', 'aria-expanded': hasKids ? String(expanded) : null, 'data-status': s.status ?? null },
      },
      el('div', { cls: 'session-row' }, twisty, main, this.#statusBadge(s), pin),
    );
    if (expanded) {
      const kids = el('ul', { cls: 'session-tree children', attrs: { role: 'group' } });
      for (const c of n.children) kids.append(this.#sessionItem(f, c, forceExpanded, depth + 1));
      item.append(kids);
    }
    return item;
  }

  // ---- 작업(백그라운드 워크플로우·서브에이전트) ----

  #renderTasks(): void {
    if (this.#holdRender('tasks')) return;
    const { tasks, tasksError } = this.#store.data;
    const running = runningTotal(tasks);
    this.#tasksTabCount.textContent = running ? `⟳ ${running}` : '';
    this.#tasksTabCount.title = running ? t('tasks.runningCount', running) : '';
    this.#tasksTabCount.classList.toggle('on', running > 0);

    // 머리 단추에 있던 초점을 다시 그린 뒤 같은 단추로 돌려줘요.
    const active = document.activeElement;
    const focusKey = active instanceof HTMLElement && this.#tasksList.contains(active) ? active.dataset.focusKey : undefined;
    clear(this.#tasksList);
    if (tasksError) this.#tasksList.append(el('p', { cls: 'error-line', text: tasksError }));
    if (tasks.length === 0) {
      if (!tasksError) {
        const loaded = this.#store.data.loaded.has('tasks');
        this.#tasksList.append(
          el('p', {
            cls: 'empty muted',
            text: loaded ? t('tasks.empty') : this.#loadingText(),
          }),
        );
      }
    } else {
      for (const st of tasks) this.#tasksList.append(this.#taskSession(st));
    }
    if (focusKey) {
      for (const b of this.#tasksList.querySelectorAll<HTMLElement>('[data-focus-key]')) {
        if (b.dataset.focusKey === focusKey) {
          b.focus({ preventScroll: true });
          break;
        }
      }
    }
    this.#syncTaskClock();
  }

  /** 작업 탭이 보이고 실행 중인 것이 있을 때만 1초마다 걸린 시간을 고쳐 써요(다시 읽지 않아요). */
  #syncTaskClock(): void {
    const want = this.#shown.has('tasks') && runningTotal(this.#store.data.tasks) > 0;
    if (want && !this.#taskClock) this.#taskClock = setInterval(() => this.#tickTasks(), 1000);
    else if (!want && this.#taskClock) {
      clearInterval(this.#taskClock);
      this.#taskClock = undefined;
    }
  }

  #tickTasks(): void {
    const now = Date.now();
    for (const e of this.#tasksList.querySelectorAll<HTMLElement>('[data-live-start]')) {
      const start = Number(e.dataset.liveStart);
      if (Number.isFinite(start)) e.textContent = formatDuration(Math.max(0, now - start));
    }
  }

  #toggleTask(key: string, defaultOpen: boolean): void {
    toggleOpen(this.#taskOpen, key, defaultOpen);
    this.#savePrefs();
    this.#renderTasks();
  }

  #tokens(t: TokenUsage | undefined): HTMLElement | null {
    const text = formatTokens(t?.total);
    if (!t || !text || t.total <= 0) return null;
    return el('span', { cls: 'task-tokens muted', attrs: { title: tokenTooltip(t) }, text: tr('tasks.tokens', text) });
  }

  #elapsed(t: TimedTask): HTMLElement | null {
    const ms = taskElapsedMs(t);
    if (ms === undefined) return null;
    const live = liveStartMs(t);
    return el('span', {
      cls: 'task-elapsed muted',
      attrs: { title: live !== undefined ? tr('tasks.sinceStart') : tr('tasks.elapsed'), 'data-live-start': live },
      text: formatDuration(ms),
    });
  }

  #progress(p: Progress, label: string): HTMLElement {
    const pct = formatPercent(p);
    return el(
      'span',
      { cls: 'task-progress', attrs: { title: `${label}: ${p.done} / ${p.total}${pct ? ` (${pct})` : ''}` } },
      el('progress', { attrs: { max: Math.max(1, p.total), value: Math.min(p.done, Math.max(1, p.total)), 'aria-label': label } }),
      el('span', { cls: 'muted small', text: `${p.done}/${p.total}` }),
    );
  }

  #statusIcon(status: BackgroundAgent['status']): HTMLElement {
    const sv = taskStatusView(status);
    return el('span', { cls: ['task-status', sv.cls], attrs: { title: sv.label, role: 'img', 'aria-label': sv.label }, text: sv.icon });
  }

  #taskSession(st: SessionTasks): HTMLElement {
    const key = taskSessionKey(st);
    const running = sessionRunning(st);
    const defaultOpen = running > 0;
    const open = isOpen(this.#taskOpen, key, defaultOpen);
    // 세션 cwd가 등록 폴더의 하위 폴더여도 그 등록 폴더 이름으로 보여요
    const folder = folderForCwd(this.#store.data.folders, st.cwd);
    const title = taskSessionTitle(st);
    const bodyId = `task-${key.replace(/[^\w-]/g, '_')}`;

    const head = el(
      'button',
      {
        cls: 'task-head task-session-head',
        attrs: {
          type: 'button',
          'aria-expanded': String(open),
          'aria-controls': bodyId,
          title: `${st.cwd}\n${st.sessionId}`,
          'data-focus-key': key,
        },
        on: { click: () => this.#toggleTask(key, defaultOpen) },
      },
      el('span', { cls: 'task-twisty', attrs: { 'aria-hidden': 'true' }, text: open ? '▾' : '▸' }),
      el('span', { cls: 'task-folder selectable', text: folder ? folderLabel(folder) : cwdBasename(st.cwd) }),
      el('span', { cls: ['agent-chip', st.agent], text: AGENT_LABEL[st.agent] }),
      title ? el('span', { cls: 'task-session-title selectable', text: title }) : el('span', { cls: 'task-session-title selectable' }),
      running > 0 ? el('span', { cls: 'badge task-running', text: t('tasks.running', running) }) : null,
      this.#tokens(st.tokens),
      this.#progress(sessionProgress(st), t('tasks.overallProgress')),
    );

    const body = el('div', { cls: 'task-session-body', attrs: { id: bodyId, hidden: !open } });
    if (open) {
      const workflows = sortByActivity(st.workflows, (w) => w.runId);
      const subagents = sortByActivity(st.subagents, (a) => a.id);
      for (const w of workflows) body.append(this.#taskWorkflow(w));
      if (subagents.length) {
        body.append(
          el(
            'div',
            { cls: 'task-group' },
            el('div', { cls: 'task-group-label muted small', text: t('tasks.subagents', subagents.length) }),
            el('ul', { cls: 'task-agents' }, subagents.map((a) => this.#agentRow(a, true))),
          ),
        );
      }
      const blocks = sortByActivity(cliBlocks(st), (r) => r.id);
      if (blocks.length) {
        body.append(
          el(
            'div',
            { cls: 'task-group' },
            el('div', { cls: 'task-group-label muted small', text: t('tasks.cliAgents', blocks.length) }),
            el('ul', { cls: 'task-agents' }, blocks.map((r) => this.#cliRow(r))),
          ),
        );
      }
      if (!workflows.length && !subagents.length && !blocks.length) body.append(el('p', { cls: 'empty muted small', text: t('tasks.none') }));
    }
    return el('section', { cls: ['task-session', !open && 'collapsed', running > 0 && 'running'] }, head, body);
  }

  /**
   * 에이전트 CLI 블록 한 줄 — 명령 하나, 호출한 CLI마다 뱃지. 명령 전문은 데몬이 싣지 않고, 제목과 다른 명령 첫 줄(가린 것,
   * Antigravity)이 있으면 확장 «작업» 보기처럼 툴팁과 흐린 한 줄로 보여요
   */
  #cliRow(r: BackgroundRun): HTMLElement {
    const badges = cliBadges(r.calls).map((b) =>
      el('span', {
        cls: ['cli-chip', `cli-${b.cli}`],
        attrs: { title: [t('tasks.cliCall', b.cli), ...b.details].join('\n') },
        text: b.count > 1 ? `${b.cli} ×${b.count}` : b.cli,
      }),
    );
    const models = [...new Set(cliBadges(r.calls).flatMap((b) => b.details))];
    const line = el(
      'div',
      { cls: 'task-agent-line' },
      this.#statusIcon(r.status),
      el('span', { cls: 'task-agent-label', attrs: { title: runTooltip(r) }, text: r.label || r.tool }),
      ...badges,
      models.length ? el('span', { cls: 'chip sub', attrs: { title: t('tasks.model') }, text: models.join(', ') }) : null,
      r.background ? el('span', { cls: 'chip sub', text: t('tasks.background') }) : null,
      // 끝 시각을 모르는 stale은 걸린 시간도 몰라요(«0초»로 보이지 않게 — 작업 보기와 같이)
      el('span', { cls: 'task-agent-meta' }, r.status === 'stale' && !r.endedAt ? null : this.#elapsed(r)),
    );
    const cmd = runCommand(r);
    const command = cmd ? el('div', { cls: 'task-activity muted small', attrs: { title: cmd }, text: cmd }) : null;
    const origin = r.origin
      ? el('div', { cls: 'task-activity muted small', text: t('tasks.startedBy', r.origin.label ?? r.origin.agentId) })
      : null;
    return el('li', { cls: 'task-agent', attrs: { 'data-status': r.status } }, line, command, origin);
  }

  #taskWorkflow(w: BackgroundWorkflow): HTMLElement {
    const key = workflowKey(w);
    const defaultOpen = w.status === 'running';
    const open = isOpen(this.#taskOpen, key, defaultOpen);
    const cur = currentPhaseIndex(w.phases, w.status);
    const bodyId = `task-${key.replace(/[^\w-]/g, '_')}`;
    const name = workflowName(w);

    const head = el(
      'button',
      {
        cls: 'task-head task-workflow-head',
        attrs: {
          type: 'button',
          'aria-expanded': String(open),
          'aria-controls': bodyId,
          title: w.description?.trim() ? `${name}\n${w.description.trim()}` : `${name} (${w.runId})`,
          'data-focus-key': key,
        },
        on: { click: () => this.#toggleTask(key, defaultOpen) },
      },
      el('span', { cls: 'task-twisty', attrs: { 'aria-hidden': 'true' }, text: open ? '▾' : '▸' }),
      this.#statusIcon(w.status),
      el('span', { cls: 'chip', text: t('tasks.workflow') }),
      el('span', { cls: 'task-workflow-name', text: name }),
      this.#progress(w.progress, t('tasks.workflowProgress')),
      this.#tokens(w.tokens),
      this.#elapsed(w),
    );

    const phases = w.phases.length
      ? el(
          'ol',
          { cls: 'task-phases', attrs: { 'aria-label': t('tasks.phases') } },
          w.phases.map((p, i) =>
            el(
              'li',
              {
                cls: [
                  'chip',
                  'task-phase',
                  i === cur && 'current',
                  i !== cur && p.started > 0 && p.done >= p.started && 'done',
                  p.started === 0 && 'pending',
                ],
                attrs: { title: t('tasks.phaseTitle', p.title, p.started, p.done), 'aria-current': i === cur ? 'step' : null },
              },
              p.title,
              p.started > 0 ? el('span', { cls: 'task-phase-count', text: ` ${p.done}/${p.started}` }) : null,
            ),
          ),
        )
      : null;

    const body = el('div', { cls: 'task-workflow-body', attrs: { id: bodyId, hidden: !open } });
    if (open) {
      const agents = sortWorkflowAgents(w.agents, w.phases);
      if (agents.length) body.append(el('ul', { cls: 'task-agents' }, agents.map((a) => this.#agentRow(a, w.phases.length > 0))));
      else body.append(el('p', { cls: 'empty muted small', text: t('tasks.noAgents') }));
    }
    return el('div', { cls: ['task-workflow', !open && 'collapsed'], attrs: { 'data-status': w.status } }, head, phases, body);
  }

  #agentRow(a: BackgroundAgent, showPhase: boolean): HTMLElement {
    const line = el(
      'div',
      { cls: 'task-agent-line' },
      this.#statusIcon(a.status),
      el('span', { cls: 'task-agent-label', attrs: { title: `${a.label}\n${a.id}` }, text: a.label || a.id }),
      showPhase && a.phase ? el('span', { cls: 'chip', attrs: { title: t('tasks.phase') }, text: a.phase }) : null,
      a.kind ? el('span', { cls: 'chip sub', attrs: { title: t('tasks.kind') }, text: a.kind }) : null,
      modelEffortText(a)
        ? el('span', { cls: 'chip sub', attrs: { title: [t('tasks.model'), a.model, a.effort].filter(Boolean).join(' · ') }, text: modelEffortText(a) })
        : null,
      el('span', { cls: 'task-agent-meta' }, this.#tokens(a.tokens), this.#elapsed(a)),
    );
    const activity = a.activity?.trim()
      ? el('div', { cls: 'task-activity muted small', attrs: { title: a.activity }, text: a.activity.trim() })
      : null;
    let summary: HTMLElement | null = null;
    const text = a.summary?.trim();
    if (text) {
      summary = el(
        'details',
        { cls: 'task-summary', attrs: { 'data-summary-key': a.id, open: this.#openSummaries.has(a.id) } },
        el('summary', { cls: 'muted small', attrs: { title: text }, text: t('tasks.summary') }),
        el('p', { cls: 'small', text }),
      );
    }
    return el('li', { cls: 'task-agent', attrs: { 'data-status': a.status } }, line, activity, summary);
  }
}

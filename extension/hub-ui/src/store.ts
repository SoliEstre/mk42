// hub UI 데이터 저장소 + 동작. DOM을 모르고 HubTransport만 알아서 가짜 전송으로 시험해요.
import {
  AGENT_ROLES,
  type AgentKind,
  type AutostartState,
  ErrorCode,
  type EgFolderBrief,
  type EgOpenParams,
  type EgOpenTarget,
  type Folder,
  type HubSharedPrefs,
  type Mk42UpdateAuto,
  type Mk42UpdateStatus,
  type PinnedDefaults,
  type PinnedSession,
  type ResumeSessionsParams,
  type SessionSummary,
  type SessionTasks,
  type StateTopic,
  type UsageSummary,
  type UsageSummaryParams,
  type WindowInfo,
  type WindowOpenParams,
  parseHubSharedPrefs,
} from '@mark42/protocol';
import {
  AGENT_LABEL,
  describeError,
  findPinned,
  makePinnedDraft,
  movePinned,
  pathKeyLite,
  resumeSessionsMessage,
  samePathLite,
  sessionPromptsOf,
  sessionKey,
  sortPinned,
  sortSessionTasks,
} from './model.ts';
import { t } from './i18n.ts';
import { EMPTY_HUB_PREFS, samePrefs } from './layout.ts';
import { ALL_TOPICS, defaultTimers, TopicDebouncer, type TimerApi } from './refresh.ts';
import type { HubConnection } from './transport.ts';
import { buildTargetLabel, isMk42UpdateStatus, type UpdateBusy } from './update.ts';
import { filterAgents, mergeQuotas, normalizeUsageSummary, usageSinceMs, type UsageAgentFilter, type UsagePeriod, type UsageShownFor } from './usage.ts';

/** folders.clone 요청 한도 — 데몬의 git clone 한도(10분)보다 조금 길게 */
export const CLONE_REQUEST_TIMEOUT_MS = 11 * 60_000;
/** update.check·update.download — 서명 확인까지 기다려요(받기는 데몬이 이어서). 창(확장)과 같은 90초 */
export const UPDATE_REQUEST_TIMEOUT_MS = 90_000;
/** usage.summary — 데몬은 저장소에서 바로 답하지만, 90일 요약은 조금 걸릴 수 있어요 */
export const USAGE_SUMMARY_TIMEOUT_MS = 30_000;
/** usage.refreshQuota — 데몬이 claude get_usage(30초)·codex app-server(25초)·agy usage(30초)를 물어요 */
export const USAGE_REFRESH_TIMEOUT_MS = 60_000;
/** 사용량 탭이 보이는 동안 잔여량을 다시 묻는 간격 */
export const USAGE_QUOTA_POLL_MS = 5 * 60_000;
/** 사용량 표(프로젝트·세션·워크플로우) 상한 */
export const USAGE_LIST_LIMIT = 30;
/** eg.summary — 데몬은 2초까지만 기다리고 못 잰 폴더는 adopted null로 답해요(끝나면 state.changed {eg}) */
export const EG_SUMMARY_TIMEOUT_MS = 15_000;
/** eg.open — 편집기 창을 띄우는 window.open과 같은 한도 */
export const EG_OPEN_TIMEOUT_MS = 60_000;
/**
 * 아직 못 잰 폴더(adopted null)가 남으면 eg.summary를 다시 묻는 간격(차례대로, 최대 5번). 데몬은 다 재면 state.changed {eg}를 보내지만
 * CAPABILITY_EG를 알리지 않은 창(옛 통합 창 등)에는 안 보내서, 알림만 믿으면 그 폴더 단추가 다시 연결될 때까지 숨어 있어요
 */
export const EG_RETRY_DELAYS_MS: readonly number[] = [3_000, 6_000, 12_000, 30_000, 30_000];
/** 폴더·고정 세션 탭이 보일 때·창 목록이 바뀔 때 eg.summary를 다시 묻는 최소 간격(알림을 못 받는 창·지켜보지 않는 폴더도 굳지 않게) */
export const EG_THROTTLE_MS = 60_000;

export interface HubData {
  folders: Folder[];
  /** folderId → 그 폴더(cwd)의 세션 */
  sessions: Map<string, SessionSummary[]>;
  sessionErrors: Map<string, string>;
  windows: WindowInfo[];
  pinned: PinnedSession[];
  /** 새 고정 세션 기본값(데몬 pinned.defaults — 판마다 달라요). 못 읽었으면 undefined(«기본값으로» 단추를 숨겨요) */
  pinnedDefaults: PinnedDefaults | undefined;
  autostart: AutostartState | undefined;
  /** 최근 세션별 백그라운드 작업(실행 중인 세션 먼저) */
  tasks: SessionTasks[];
  /** 작업 목록을 못 읽은 까닭(작업 탭에 보여요 — 알림 토스트는 띄우지 않아요) */
  tasksError: string | undefined;
  /** 한 번이라도 읽은 주제 */
  loaded: Set<StateTopic | 'autostart'>;
  /** 진행 중인 주제 */
  loading: Set<StateTopic | 'autostart'>;
  /** Mk42 자체 업데이트(update.status·update.changed). 옛 데몬·못 읽음이면 undefined — 오른쪽 위를 숨겨요 */
  update: Mk42UpdateStatus | undefined;
  /** 통합 창이 보내 놓고 기다리는 업데이트 요청(그 동안 단추를 꺼요) */
  updateBusy: UpdateBusy | undefined;
  /** 사용량 요약(usage.summary, D57) — 사용량 탭을 열 때·보이는 동안 바뀔 때만 읽어요 */
  usage: UsageSummary | undefined;
  /** 지금 usage가 어느 기간·필터로 읽은 것인지 — 고른 것과 다르면 화면이 흐리게(읽는 중·못 읽음) 보여요 */
  usageFor: UsageShownFor | undefined;
  /** 사용량을 못 읽은 까닭(사용량 탭에 보여요 — 토스트 없이) */
  usageError: string | undefined;
  /** 사용량 기간·에이전트 필터(화면이 prefs에서 넣어요) */
  usageSince: UsagePeriod;
  usageAgent: UsageAgentFilter;
  /** 한도 새로고침(usage.refreshQuota)을 기다리는 중 */
  refreshing: boolean;
  /** 분할 보기·프리셋(hub.prefs — exe 통합 창과 VS Code 안 통합 창이 같이 써요). 아직 모르면 undefined(«단일 뷰») */
  hubPrefs: HubSharedPrefs | undefined;
  /** 어디에 저장하는지 — 'local' = 옛 데몬(hub.prefs 없음)이라 이 창 저장소에만 */
  hubPrefsMode: 'unknown' | 'daemon' | 'local';
  /** EG 현황 요약(eg.summary, 업데이트 2) — pathKeyLite(folderPath) → 요약. 등록 폴더 + 고정 세션 폴더 */
  eg: Map<string, EgFolderBrief>;
  /** 데몬이 eg.summary를 아는지 — undefined = 아직 모름, false = 옛 데몬(METHOD_NOT_FOUND)이라 EG 단추를 다 숨겨요 */
  egSupported: boolean | undefined;
}

/** 옛 데몬일 때 프리셋을 둘 이 창 저장소(통합 창 UiPrefs). 새 데몬이어도 시작 화면이 바로 뜨게 마지막 것을 여기에 같이 남겨요 */
export interface HubPrefsFallback {
  load(): unknown;
  save(prefs: HubSharedPrefs): void;
}

/** 창(페이지)이 보이는지 — 최소화·숨김이면 잔여량 폴링을 건너뛰어요 */
export interface PageVisibility {
  visible(): boolean;
  /** 보임 여부가 바뀔 때마다 — 끄는 함수를 돌려줘요 */
  onChange(cb: () => void): () => void;
}

/** 기본값: document.visibilityState(문서가 없으면 늘 보임 — 노드 테스트) */
function documentVisibility(): PageVisibility {
  const doc = (globalThis as { document?: Document }).document;
  if (!doc) return { visible: () => true, onChange: () => () => {} };
  return {
    visible: () => doc.visibilityState !== 'hidden',
    onChange: (cb) => {
      doc.addEventListener('visibilitychange', cb);
      return () => doc.removeEventListener('visibilitychange', cb);
    },
  };
}

export interface HubStoreOptions {
  debounceMs?: number;
  timers?: TimerApi;
  /** 창이 보이는지(기본 document.visibilityState) — 테스트가 바꿔 끼워요 */
  pageVisibility?: PageVisibility;
  onError?: (message: string) => void;
  onInfo?: (message: string) => void;
  /** 지금 시각(ms) — 기본 Date.now. 테스트가 바꿔 끼워요(EG 다시 묻기 간격) */
  now?: () => number;
}

export type ChangeKind = StateTopic | 'autostart' | 'connection' | 'update';

export class HubStore {
  readonly data: HubData = {
    folders: [],
    sessions: new Map(),
    sessionErrors: new Map(),
    windows: [],
    pinned: [],
    pinnedDefaults: undefined,
    autostart: undefined,
    tasks: [],
    tasksError: undefined,
    loaded: new Set(),
    loading: new Set(),
    update: undefined,
    updateBusy: undefined,
    usage: undefined,
    usageFor: undefined,
    usageError: undefined,
    usageSince: '7d',
    usageAgent: 'all',
    refreshing: false,
    hubPrefs: undefined,
    hubPrefsMode: 'unknown',
    eg: new Map(),
    egSupported: undefined,
  };
  #conn: HubConnection;
  #opts: HubStoreOptions;
  #debouncer: TopicDebouncer;
  #gen = new Map<string, number>();
  #listeners = new Set<(kinds: Set<ChangeKind>) => void>();
  #unsubs: (() => void)[] = [];
  /** «새 판을 받았어요»를 이미 알린 판 */
  #toldReady = new Set<string>();
  /** update.changed를 받을 때마다 +1 — 요청을 보낸 뒤 알림이 왔으면 그 응답(더 옛 상태일 수 있어요)으로 덮지 않아요 */
  #updateSeq = 0;
  /** 사용량 탭이 보이는지 — 안 보이면 'usage' 알림이 와도 읽지 않고 미뤄요(큰 요약을 자주 읽지 않게) */
  #usageVisible = false;
  /** 안 보일 때 온 'usage' 알림(탭을 열 때 어차피 다시 읽어서 표시만 해 둬요) */
  #usageStale = false;
  /** 읽는 중인 usage.summary — 그 사이 또 오면 끝난 뒤 한 번 더(뒤따르는 읽기) */
  #usageInflight: Promise<void> | undefined;
  #usageAgain = false;
  /** 사용량 탭이 보이는 동안 잔여량을 다시 묻는 타이머(USAGE_QUOTA_POLL_MS마다) */
  #usagePoll: unknown = undefined;
  /** 창이 안 보여서(최소화·숨김) 잔여량 묻기를 건너뛰었는지 — 다시 보이면 한 번 물어요 */
  #usagePollMissed = false;
  #page: PageVisibility;
  /** 옛 데몬(resume.sessions 없음)이라 resume.runNow로 물러났다고 이미 알렸는지 — 한 번만 */
  #toldOldResume = false;
  /** 옛 데몬이 세션 재개 프롬프트를 버린다고 이미 알렸는지 — 한 번만 */
  #toldOldPrompts = false;
  /** hub.prefs — 이 창 저장소·고친 횟수(읽는 동안 고쳤으면 읽은 것을 버려요)·미룬 저장·보내는 중·다시 읽을 것·멈춤(칸막이 끄는 중) */
  #hubFallback: HubPrefsFallback | undefined;
  #hubSeq = 0;
  #hubSaveTimer: unknown = undefined;
  #hubSending = false;
  #hubSendAgain = false;
  /** 이 창에서 고쳤는데 데몬에 아직 저장되지 않음(끊긴 동안·첫 연결 전) — 다시 연결되면 데몬 것을 받지 않고 이걸 보내요 */
  #hubUnsent = false;
  #hubStale = false;
  #hubHold = false;
  #toldLocalPrefs = false;
  /** 못 잰 폴더 때문에 eg.summary를 다시 묻는 타이머·이번에 몇 번째인지(EG_RETRY_DELAYS_MS) */
  #egRetry: unknown = undefined;
  #egRetryCount = 0;
  /** 마지막으로 eg.summary를 보낸 시각 — EG_THROTTLE_MS 안이면 탭·창 목록 때문에는 다시 묻지 않아요 */
  #egLastAsk = -Infinity;

  constructor(conn: HubConnection, opts: HubStoreOptions = {}) {
    this.#conn = conn;
    this.#opts = opts;
    this.#page = opts.pageVisibility ?? documentVisibility();
    this.#debouncer = new TopicDebouncer((t) => void this.refresh(t), opts.debounceMs ?? 150, opts.timers);
  }

  get connection(): HubConnection {
    return this.#conn;
  }

  onChange(cb: (kinds: Set<ChangeKind>) => void): () => void {
    this.#listeners.add(cb);
    return () => {
      this.#listeners.delete(cb);
    };
  }

  start(): void {
    this.#unsubs.push(
      this.#conn.onNotification((method, params) => {
        if (method === 'update.changed') {
          this.#updateSeq++;
          this.#applyUpdate(params, true);
          return;
        }
        if (method !== 'state.changed') return;
        const topics = (params as { topics?: unknown }).topics;
        // 다른 통합 창(exe ↔ VS Code)이 프리셋을 바꿨어요 — 목록 주제와 따로 다시 읽어요
        if (!Array.isArray(topics) || topics.includes('hubPrefs')) this.#onHubPrefsChanged();
        // 데몬이 EG 바뀜을 알려 왔으면 기다리던 다시 묻기는 그만 — 이 알림으로 읽은 결과가 아직 못 잰 폴더를 남기면 그때 다시 걸어요
        if (!Array.isArray(topics) || topics.includes('eg')) this.#stopEgRetry();
        this.#debouncer.push(Array.isArray(topics) ? (topics as StateTopic[]) : ALL_TOPICS);
      }),
      this.#conn.onConnectionChange((connected) => {
        // 끊기면 «옛 데몬(이 창 저장소)» 판정을 잊어요 — 다시 붙은 데몬이 새 판(hub.prefs 있음)일 수 있어요(업데이트로 데몬만 바뀜)
        if (!connected && this.data.hubPrefsMode === 'local') this.data.hubPrefsMode = 'unknown';
        // EG도 같아요 — 업데이트로 데몬만 바뀌었을 수 있어서 «옛 데몬» 판정을 잊고 다시 물어요
        if (!connected && this.data.egSupported === false) this.data.egSupported = undefined;
        // 끊기면 다시 묻기도 처음부터(다시 붙으면 refreshAll이 eg.summary를 읽어요)
        if (!connected) {
          this.#stopEgRetry();
          this.#egRetryCount = 0;
          this.#egLastAsk = -Infinity;
        }
        this.#emit(['connection']);
        if (connected) void this.refreshAll();
      }),
      this.#conn.onStatusChange(() => this.#emit(['connection'])),
      this.#page.onChange(() => this.#onPageVisibility()),
    );
    if (this.#conn.connected) void this.refreshAll();
  }

  dispose(): void {
    this.#debouncer.dispose();
    this.#stopUsagePoll();
    this.#stopEgRetry();
    for (const u of this.#unsubs.splice(0)) u();
  }

  refreshAll(): Promise<void> {
    return this.refresh(new Set(ALL_TOPICS), true);
  }

  /** 주제별로 다시 읽어요. folders가 있으면 폴더를 먼저 읽고 그 폴더들의 세션을 읽어요. */
  async refresh(topics: Set<StateTopic>, includeAutostart = false): Promise<void> {
    if (!this.#conn.connected) return;
    const jobs: Promise<void>[] = [];
    const foldersJob = topics.has('folders') ? this.#loadFolders() : Promise.resolve();
    jobs.push(foldersJob);
    if (topics.has('sessions')) jobs.push(foldersJob.then(() => this.#loadSessions()));
    if (topics.has('windows')) jobs.push(this.#loadWindows());
    const pinnedJob = topics.has('pinned') ? this.#loadPinned() : Promise.resolve();
    jobs.push(pinnedJob);
    // EG 요약 — 'eg' 알림이면 다시 읽고, 폴더·고정 세션이 바뀌었으면 요약에 없는(또는 아직 못 잰) 폴더가 있을 때만(데몬은 캐시에서
    // 답해도 2초까지 기다릴 수 있어요). 창 목록이 바뀌면 EG_THROTTLE_MS에 한 번까지 — 'eg' 알림을 못 받는 창·지켜보지 않는 폴더도 굳지 않게
    if (topics.has('eg')) jobs.push(this.#loadEg());
    else {
      const listChanged = topics.has('folders') || topics.has('pinned');
      const windowsChanged = topics.has('windows');
      if (listChanged || windowsChanged) {
        jobs.push(
          Promise.all([foldersJob, pinnedJob]).then(() => {
            if (listChanged && this.#egMissing()) return this.#loadEg();
            if (windowsChanged) return this.#loadEgThrottled();
          }),
        );
      }
    }
    if (topics.has('tasks')) jobs.push(this.#loadTasks());
    if (topics.has('usage')) {
      // 사용량 탭이 보일 때만. 연결될 때(전부 읽기)는 탭을 연 것처럼 잔여량도 한 번 물어요 — 창이 안 보이면 다시 보일 때로 미뤄요
      if (!this.#usageVisible) this.#usageStale = true;
      else if (!includeAutostart) jobs.push(this.refreshUsage());
      else if (this.#page.visible()) jobs.push(this.openUsage());
      else {
        this.#usagePollMissed = true;
        jobs.push(this.refreshUsage());
      }
    }
    if (includeAutostart) jobs.push(this.#loadAutostart());
    if (includeAutostart) jobs.push(this.#loadUpdate());
    if (includeAutostart && !this.data.pinnedDefaults) jobs.push(this.#loadPinnedDefaults());
    if (includeAutostart) jobs.push(this.#loadHubPrefs());
    await Promise.all(jobs);
  }

  /** 작업 탭을 열 때 — 알림을 놓쳤어도 지금 것으로 */
  refreshTasks(): Promise<void> {
    return this.refresh(new Set(['tasks']));
  }

  // ---- 사용량(D57) ----

  /**
   * 사용량 탭이 보이는지 알려 줘요(칸막이에 보이는 칸 포함). 보이게 되면 요약을 다시 읽고 잔여량을 한 번 물어요.
   * 보이는 동안은 USAGE_QUOTA_POLL_MS마다 refreshQuota(false) — 데몬이 에이전트별 간격(Claude 5분·나머지 10분)으로 다시 걸러요. 안 보이면 멈춰요.
   * 탭이 보여도 창이 최소화·숨김이면(document.visibilityState) 차례를 건너뛰고, 창이 다시 보이면 한 번 물어요(아무도 안 볼 때 claude.exe를 띄우지 않게)
   */
  setUsageVisible(visible: boolean): void {
    if (this.#usageVisible === visible) return;
    this.#usageVisible = visible;
    this.#usagePollMissed = false;
    if (visible) {
      void this.openUsage();
      this.#scheduleUsagePoll();
    } else this.#stopUsagePoll();
  }

  #scheduleUsagePoll(): void {
    this.#stopUsagePoll();
    const timers = this.#opts.timers ?? defaultTimers;
    this.#usagePoll = timers.setTimeout(() => {
      this.#usagePoll = undefined;
      if (!this.#usageVisible) return;
      // 창이 안 보이면 건너뛰고 표시만(다시 보이면 한 번). 끊긴 동안도 묻지 않아요(다시 연결되면 refresh가 탭을 연 것처럼 한 번 물어요)
      if (!this.#page.visible()) this.#usagePollMissed = true;
      else if (this.#conn.connected) void this.refreshQuota(false);
      this.#scheduleUsagePoll();
    }, USAGE_QUOTA_POLL_MS);
  }

  /** 창이 다시 보이면 — 안 보이는 동안 건너뛴 차례가 있었을 때만 지금 한 번 묻고 5분을 거기서 다시 세요 */
  #onPageVisibility(): void {
    if (!this.#usageVisible || !this.#usagePollMissed || !this.#page.visible()) return;
    if (!this.#conn.connected) return;
    this.#usagePollMissed = false;
    void this.refreshQuota(false);
    this.#scheduleUsagePoll();
  }

  #stopUsagePoll(): void {
    if (this.#usagePoll === undefined) return;
    (this.#opts.timers ?? defaultTimers).clearTimeout(this.#usagePoll);
    this.#usagePoll = undefined;
  }

  /** 안 보일 때 'usage' 알림이 와서 미룬 읽기가 있는지 */
  get usagePending(): boolean {
    return this.#usageStale;
  }

  /** 탭을 열 때 — 요약을 다시 읽고 refreshQuota({force:false}) 한 번(데몬이 에이전트별 간격으로 걸러요) */
  async openUsage(): Promise<void> {
    if (!this.#conn.connected) return;
    this.#usagePollMissed = false;
    await Promise.all([this.refreshUsage(), this.refreshQuota(false)]);
  }

  /** 기간·에이전트 필터를 바꿔요. reload면(보일 때) 바로 다시 읽어요 */
  setUsageFilter(f: { period?: UsagePeriod; agent?: UsageAgentFilter }, reload = true): void {
    let changed = false;
    if (f.period && f.period !== this.data.usageSince) {
      this.data.usageSince = f.period;
      changed = true;
    }
    if (f.agent && f.agent !== this.data.usageAgent) {
      this.data.usageAgent = f.agent;
      changed = true;
    }
    if (!changed || !reload) return;
    if (this.#usageVisible) void this.refreshUsage();
    else this.#usageStale = true;
  }

  /** 요약을 다시 읽어요 — 읽는 중이면 끝난 뒤 한 번 더(여러 번 불러도 겹쳐 보내지 않아요) */
  refreshUsage(): Promise<void> {
    if (this.#usageInflight) {
      this.#usageAgain = true;
      return this.#usageInflight;
    }
    const run = async () => {
      do {
        this.#usageAgain = false;
        await this.#loadUsage();
      } while (this.#usageAgain && this.#conn.connected);
    };
    this.#usageInflight = run().finally(() => {
      this.#usageInflight = undefined;
    });
    return this.#usageInflight;
  }

  async #loadUsage(): Promise<void> {
    if (!this.#conn.connected) return;
    const period = this.data.usageSince;
    const agent = this.data.usageAgent;
    const params: UsageSummaryParams = { sinceMs: usageSinceMs(period), limit: USAGE_LIST_LIMIT };
    if (agent !== 'all') params.agent = agent;
    this.data.loading.add('usage');
    try {
      const raw = await this.#conn.request('usage.summary', params, USAGE_SUMMARY_TIMEOUT_MS);
      // 기다리는 사이 필터가 바뀌었으면 버려요 — 뒤따르는 읽기가 새 필터로 다시 읽어요
      if (period !== this.data.usageSince || agent !== this.data.usageAgent) {
        this.#usageAgain = true;
        return;
      }
      const s = normalizeUsageSummary(raw);
      if (!s) throw new Error('invalid usage summary');
      this.data.usage = s;
      this.data.usageFor = { period, agent };
      this.data.usageError = undefined;
      this.#usageStale = false;
      this.data.loaded.add('usage');
    } catch (e) {
      // 옛 데몬은 usage.summary를 몰라요. 실패는 탭 안에 적어요(자주 바뀌어서 토스트 없이)
      const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
      if (code === ErrorCode.MethodNotFound) this.data.usageError = t('usage.oldDaemon');
      else {
        console.error('[hub-ui] usage.summary failed', e);
        this.data.usageError = describeError(e, t('action.loadUsage'));
      }
    } finally {
      this.data.loading.delete('usage');
      this.#emit(['usage']);
    }
  }

  /**
   * 한도를 에이전트 자체 로그인으로 다시 물어요(usage.refreshQuota — Claude는 Claude Code CLI). force는 단추, 탭 열기·보이는 동안 5분마다는 false(데몬이 간격으로 걸러요).
   * 결과는 지금 요약에 바로 끼워요. 단추로 누른 것만 결과를 알리고, 탭 열기 때의 실패는 조용히(카드의 error 줄로 보여요).
   */
  async refreshQuota(force: boolean): Promise<void> {
    if (this.data.refreshing || !this.#conn.connected) return;
    this.data.refreshing = true;
    this.#emit(['usage']);
    try {
      const agent = this.data.usageAgent;
      const r = await this.#conn.request('usage.refreshQuota', agent === 'all' ? { force } : { force, agent }, USAGE_REFRESH_TIMEOUT_MS);
      const quotas = Array.isArray(r?.quotas) ? r.quotas : [];
      if (this.data.usage && quotas.length) this.data.usage = { ...this.data.usage, quotas: mergeQuotas(this.data.usage.quotas, quotas) };
      if (force) {
        const refreshed = Array.isArray(r?.refreshed) ? r.refreshed : [];
        const names = (list: readonly string[]) => list.map((a) => AGENT_LABEL[a as keyof typeof AGENT_LABEL] ?? a).join(', ');
        const failed = quotas.filter((q) => refreshed.includes(q.agent) && q.error).map((q) => q.agent);
        if (failed.length) this.#opts.onError?.(t('usage.info.refreshFailed', names(failed)));
        else if (refreshed.length) this.#opts.onInfo?.(t('usage.info.refreshed', names(refreshed)));
        else this.#opts.onInfo?.(t('usage.info.refreshSkipped', names(filterAgents(agent))));
      }
    } catch (e) {
      const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
      if (!force) console.error('[hub-ui] usage.refreshQuota failed', e);
      else if (code === ErrorCode.MethodNotFound) this.#opts.onError?.(t('usage.oldDaemon'));
      else this.#fail(t('action.refreshQuota'), e);
    } finally {
      this.data.refreshing = false;
      this.#emit(['usage']);
    }
  }

  // ---- 조회 ----

  #begin(topic: string): number {
    const g = (this.#gen.get(topic) ?? 0) + 1;
    this.#gen.set(topic, g);
    this.data.loading.add(topic as StateTopic);
    return g;
  }
  #current(topic: string, g: number): boolean {
    return this.#gen.get(topic) === g;
  }
  #end(topic: StateTopic | 'autostart', g: number, ok: boolean): void {
    if (!this.#current(topic, g)) return;
    this.data.loading.delete(topic);
    if (ok) this.data.loaded.add(topic);
    this.#emit([topic]);
  }

  async #loadFolders(): Promise<void> {
    const g = this.#begin('folders');
    try {
      const folders = await this.#conn.request('folders.list', {});
      if (!this.#current('folders', g)) return;
      this.data.folders = Array.isArray(folders) ? folders : [];
      const ids = new Set(this.data.folders.map((f) => f.id));
      for (const id of [...this.data.sessions.keys()]) if (!ids.has(id)) this.data.sessions.delete(id);
      this.#end('folders', g, true);
    } catch (e) {
      this.#fail(t('action.listFolders'), e, true);
      this.#end('folders', g, false);
    }
  }

  async #loadSessions(): Promise<void> {
    const g = this.#begin('sessions');
    const folders = [...this.data.folders];
    const results = await Promise.all(
      folders.map(async (f) => {
        try {
          const list = await this.#conn.request('sessions.list', { cwd: f.path, includeSubagents: true });
          return { f, list: Array.isArray(list) ? list : [], error: undefined as string | undefined };
        } catch (e) {
          return { f, list: undefined, error: describeError(e) };
        }
      }),
    );
    if (!this.#current('sessions', g)) return;
    for (const r of results) {
      if (r.list) {
        this.data.sessions.set(r.f.id, r.list);
        this.data.sessionErrors.delete(r.f.id);
      } else if (r.error) {
        this.data.sessionErrors.set(r.f.id, r.error);
      }
    }
    this.#end('sessions', g, true);
  }

  async #loadWindows(): Promise<void> {
    const g = this.#begin('windows');
    try {
      const w = await this.#conn.request('windows.list', {});
      if (!this.#current('windows', g)) return;
      this.data.windows = Array.isArray(w) ? w : [];
      this.#end('windows', g, true);
    } catch (e) {
      this.#fail(t('action.listWindows'), e, true);
      this.#end('windows', g, false);
    }
  }

  async #loadPinned(): Promise<void> {
    const g = this.#begin('pinned');
    try {
      const p = await this.#conn.request('pinned.list', {});
      if (!this.#current('pinned', g)) return;
      this.data.pinned = sortPinned(Array.isArray(p) ? p : []);
      this.#end('pinned', g, true);
    } catch (e) {
      this.#fail(t('action.listPinned'), e, true);
      this.#end('pinned', g, false);
    }
  }

  async #loadTasks(): Promise<void> {
    const g = this.#begin('tasks');
    try {
      // 에이전트 CLI 블록(claude·codex·grok·agy를 띄운 명령)도 — 옛 데몬은 모르는 키를 버려요
      const list = await this.#conn.request('tasks.list', { include: ['cliRuns'] });
      if (!this.#current('tasks', g)) return;
      this.data.tasks = sortSessionTasks(Array.isArray(list) ? list : []);
      this.data.tasksError = undefined;
      this.#end('tasks', g, true);
    } catch (e) {
      if (!this.#current('tasks', g)) return;
      // 작업은 자주 바뀌어서 실패할 때마다 토스트를 띄우지 않고 탭 안에 적어요. 옛 데몬은 tasks.list를 몰라요.
      const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
      if (code === ErrorCode.MethodNotFound) {
        this.data.tasksError = t('tasks.oldDaemon');
      } else {
        console.error('[hub-ui] tasks.list failed', e);
        this.data.tasksError = describeError(e, t('action.listTasks'));
      }
      this.#end('tasks', g, false);
    }
  }

  /** 요약에 없거나 아직 못 잰(adopted null) 등록·고정 세션 폴더가 있는지 — 옛 데몬이면 false(묻지 않아요) */
  #egMissing(): boolean {
    if (this.data.egSupported === false) return false;
    const paths = [...this.data.folders.map((f) => f.path), ...this.data.pinned.map((p) => p.folderPath)];
    return paths.some((p) => typeof p === 'string' && this.data.eg.get(pathKeyLite(p))?.adopted == null);
  }

  /**
   * 폴더·고정 세션 탭이 보이게 됐을 때(app.ts) — EG_THROTTLE_MS에 한 번까지 eg.summary를 다시 물어요.
   * 'eg' 알림을 못 받는 창(CAPABILITY_EG를 알리지 않음)이나 지켜보는 창이 없는 폴더도 탭을 열면 따라오게
   */
  refreshEgIfStale(): Promise<void> {
    return this.#loadEgThrottled();
  }

  #loadEgThrottled(): Promise<void> {
    if (this.data.egSupported === false || !this.#conn.connected) return Promise.resolve();
    if (this.#now() - this.#egLastAsk < EG_THROTTLE_MS) return Promise.resolve();
    return this.#loadEg();
  }

  #now(): number {
    return (this.#opts.now ?? Date.now)();
  }

  /** 못 잰 폴더가 남았어요 — 이미 걸려 있지 않으면 다음 간격으로 다시 묻기를 걸어요(EG_RETRY_DELAYS_MS를 다 쓰면 그만) */
  #scheduleEgRetry(): void {
    if (this.#egRetry !== undefined || this.#egRetryCount >= EG_RETRY_DELAYS_MS.length) return;
    const delay = EG_RETRY_DELAYS_MS[this.#egRetryCount++] ?? 30_000;
    this.#egRetry = (this.#opts.timers ?? defaultTimers).setTimeout(() => {
      this.#egRetry = undefined;
      if (this.#conn.connected) void this.#loadEg();
    }, delay);
  }

  #stopEgRetry(): void {
    if (this.#egRetry === undefined) return;
    (this.#opts.timers ?? defaultTimers).clearTimeout(this.#egRetry);
    this.#egRetry = undefined;
  }

  /**
   * eg.summary — 옛 데몬(METHOD_NOT_FOUND)이면 조용히 숨겨요(토스트 없이, 다시 연결될 때까지 묻지 않아요).
   * 다른 실패는 지난 요약을 그대로 둬요(자주 바뀌는 곳이라 토스트 없이). 아직 못 잰 폴더(adopted null)는 지난 요약이 있으면 그걸 지켜요(깜빡이지 않게)
   */
  async #loadEg(): Promise<void> {
    if (this.data.egSupported === false || !this.#conn.connected) return;
    const g = this.#begin('eg');
    this.#egLastAsk = this.#now();
    try {
      const r = await this.#conn.request('eg.summary', {}, EG_SUMMARY_TIMEOUT_MS);
      if (!this.#current('eg', g)) return;
      const prev = this.data.eg;
      const next = new Map<string, EgFolderBrief>();
      const list: unknown[] = Array.isArray(r?.folders) ? r.folders : [];
      for (const b of list) {
        if (typeof b !== 'object' || b === null || typeof (b as EgFolderBrief).folderPath !== 'string') continue;
        const brief = b as EgFolderBrief;
        const key = pathKeyLite(brief.folderPath);
        const old = prev.get(key);
        next.set(key, brief.adopted == null && old && old.adopted != null ? old : brief);
      }
      this.data.eg = next;
      this.data.egSupported = true;
      // 지난 요약으로도 못 채운 폴더가 남았으면 조금 뒤 다시 물어요(데몬의 'eg' 알림이 이 창에 안 올 수 있어요). 다 채웠으면 처음부터
      if ([...next.values()].some((b) => b.adopted == null)) this.#scheduleEgRetry();
      else {
        this.#stopEgRetry();
        this.#egRetryCount = 0;
      }
      this.#end('eg', g, true);
    } catch (e) {
      if (!this.#current('eg', g)) return;
      const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
      if (code === ErrorCode.MethodNotFound) {
        this.data.egSupported = false;
        this.data.eg = new Map();
        this.#stopEgRetry();
      } else console.error('[hub-ui] eg.summary failed', e);
      this.#end('eg', g, false);
    }
  }

  async #loadAutostart(): Promise<void> {
    const g = this.#begin('autostart');
    try {
      const a = await this.#conn.request('autostart.get', {});
      if (!this.#current('autostart', g)) return;
      this.data.autostart = a;
      this.#end('autostart', g, true);
    } catch (e) {
      this.#fail(t('action.autostartStatus'), e, true);
      this.#end('autostart', g, false);
    }
  }

  /** 연결될 때 — 네트워크 없이 마지막 상태. 옛 데몬(update.* 없음)이면 숨겨요. 실패는 토스트 없이(머리 줄 한구석이라) */
  async #loadUpdate(): Promise<void> {
    try {
      const s = await this.#conn.request('update.status', {});
      if (isMk42UpdateStatus(s)) this.#applyUpdate(s, false);
      else if (this.data.update) {
        this.data.update = undefined;
        this.#emit(['update']);
      }
    } catch (e) {
      const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
      if (code !== ErrorCode.MethodNotFound) console.error('[hub-ui] update.status failed', e);
      else if (this.data.update) {
        this.data.update = undefined;
        this.#emit(['update']);
      }
    }
  }

  /** 상태 반영. 알림으로 ready가 되면 한 번 알려요(데몬의 announce는 창 하나에만 가서 통합 창은 스스로) */
  #applyUpdate(v: unknown, fromNotification: boolean): void {
    if (!isMk42UpdateStatus(v)) return;
    const { announce: _announce, ...s } = v as Mk42UpdateStatus & { announce?: boolean };
    const prev = this.data.update;
    this.data.update = s;
    if (fromNotification && s.state === 'ready' && prev?.state !== 'ready') this.#tellReady(s);
    else if (s.state === 'ready' && s.latest) this.#toldReady.add(s.latest);
    this.#emit(['update']);
  }

  #tellReady(s: Mk42UpdateStatus): void {
    if (!s.latest || this.#toldReady.has(s.latest)) return;
    this.#toldReady.add(s.latest);
    this.#opts.onInfo?.(t('update.info.ready', s.latest));
  }

  /** 옛 데몬(pinned.defaults 없음)이면 조용히 넘어가요 */
  async #loadPinnedDefaults(): Promise<void> {
    try {
      this.data.pinnedDefaults = await this.#conn.request('pinned.defaults', {});
      this.#emit(['pinned']);
    } catch {
      // 기본값으로
    }
  }

  // ---- 찾기 ----

  folderForPath(p: string): Folder | undefined {
    return this.data.folders.find((f) => samePathLite(f.path, p));
  }

  /** 모든 폴더에서 세션 찾기 (고정 세션 제목 표시용) */
  findSession(agent: AgentKind, sessionId: string): SessionSummary | undefined {
    const key = sessionKey({ agent, id: sessionId });
    for (const list of this.data.sessions.values()) {
      const s = list.find((x) => sessionKey(x) === key);
      if (s) return s;
    }
    return undefined;
  }

  /** 그 폴더의 EG 요약 — 옛 데몬·아직 모름이면 undefined(단추를 숨겨요) */
  egFor(folderPath: string): EgFolderBrief | undefined {
    if (this.data.egSupported !== true) return undefined;
    return this.data.eg.get(pathKeyLite(folderPath));
  }

  isPinned(s: SessionSummary): PinnedSession | undefined {
    return findPinned(this.data.pinned, s.agent, s.id);
  }

  // ---- 동작 ----

  async openWindow(params: WindowOpenParams): Promise<void> {
    // 누르자마자 알려요 — 창이 뜨기까지 몇 초 걸려서, 눌렸는지 알 수 있게(통합 창이 누른 단추 옆 말풍선으로)
    this.#opts.onInfo?.(t('info.openingWindow'));
    try {
      const r = await this.#conn.request('window.open', params, 60_000);
      this.#opts.onInfo?.(r.status === 'focused' ? t('info.focusedWindow') : t('info.launchingWindow'));
      this.#debouncer.push(['windows']);
    } catch (e) {
      this.#fail(t('action.openWindow'), e);
    }
  }

  openNewSession(folder: Folder, agent: AgentKind): Promise<void> {
    return this.openWindow({ folderPath: folder.path, role: AGENT_ROLES[agent], newSession: true });
  }

  openSession(folder: Folder, s: SessionSummary): Promise<void> {
    return this.openWindow({ folderPath: folder.path, role: AGENT_ROLES[s.agent], sessionId: s.id });
  }

  openEditor(folder: Folder): Promise<void> {
    return this.openWindow({ folderPath: folder.path, role: 'editor' });
  }

  /**
   * 그 폴더의 편집기 창에서 EG 현황 탭·보드 탭을 열어요(eg.open — 데몬이 편집기 창을 앞으로 가져오거나 띄우고 editor.showEg를 보내요).
   * boardId를 안 주면 편집기 창이 골라요(여럿이면 QuickPick). URL·키는 보내지 않아요
   */
  async openEg(folderPath: string, target: EgOpenTarget, boardId?: string): Promise<void> {
    this.#opts.onInfo?.(t('info.openingWindow'));
    const params: EgOpenParams = boardId && target === 'board' ? { folderPath, target, boardId } : { folderPath, target };
    try {
      const r = await this.#conn.request('eg.open', params, EG_OPEN_TIMEOUT_MS);
      this.#opts.onInfo?.(r?.status === 'forwarded' ? t('info.egForwarded') : t('info.egLaunching'));
      this.#debouncer.push(['windows']);
    } catch (e) {
      const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
      if (code === ErrorCode.MethodNotFound) {
        // 단추를 그린 뒤 데몬이 옛 판으로 바뀌었어요 — 숨기고 알려요
        this.data.egSupported = false;
        this.data.eg = new Map();
        this.#stopEgRetry();
        this.#emit(['eg']);
        this.#opts.onError?.(t('eg.oldDaemon'));
        return;
      }
      this.#fail(target === 'board' ? t('action.openBoard') : t('action.openEg'), e);
    }
  }

  /** 별도 창 모드의 «폴더 등록» — 절대 경로 입력. 성공하면 true */
  async addFolder(path: string): Promise<boolean> {
    const p = path.trim().replace(/^"(.*)"$/, '$1');
    if (!p) return false;
    if (!/^([a-zA-Z]:[\\/]|\\\\|\/)/.test(p)) {
      this.#opts.onError?.(t('error.addFolderAbsolute'));
      return false;
    }
    try {
      await this.#conn.request('folders.add', { path: p });
      this.#debouncer.push(['folders']);
      return true;
    } catch (e) {
      this.#fail(t('action.addFolder'), e);
      return false;
    }
  }

  /** git 저장소를 parentDir 아래로 클론하고 등록해요(데몬 folders.clone). 등록한 폴더, 실패하면 null */
  async cloneFolder(url: string, parentDir: string): Promise<Folder | null> {
    try {
      const folder = await this.#conn.request('folders.clone', { url, parentDir }, CLONE_REQUEST_TIMEOUT_MS);
      this.#debouncer.push(['folders']);
      return folder;
    } catch (e) {
      this.#fail(t('action.clone'), e);
      return null;
    }
  }

  async removeFolder(folderId: string): Promise<void> {
    try {
      await this.#conn.request('folders.remove', { folderId });
      this.data.folders = this.data.folders.filter((f) => f.id !== folderId);
      this.data.sessions.delete(folderId);
      this.#emit(['folders']);
      this.#debouncer.push(['folders']);
    } catch (e) {
      this.#fail(t('action.removeFolder'), e);
    }
  }

  async togglePin(folder: Folder, s: SessionSummary): Promise<void> {
    const existing = this.isPinned(s);
    try {
      if (existing) {
        await this.#conn.request('pinned.remove', { pinnedId: existing.id });
        this.data.pinned = this.data.pinned.filter((p) => p.id !== existing.id);
      } else {
        const saved = await this.#conn.request('pinned.upsert', makePinnedDraft(folder.path, s, this.data.pinned));
        this.data.pinned = sortPinned([...this.data.pinned.filter((p) => p.id !== saved.id), saved]);
      }
      this.#emit(['pinned']);
      this.#debouncer.push(['pinned']);
    } catch (e) {
      this.#fail(existing ? t('action.unpin') : t('action.pin'), e);
    }
  }

  async updatePinned(pinnedId: string, patch: Partial<Omit<PinnedSession, 'id'>>): Promise<void> {
    const cur = this.data.pinned.find((p) => p.id === pinnedId);
    if (!cur) return;
    const next: PinnedSession = { ...cur, ...patch };
    this.data.pinned = sortPinned(this.data.pinned.map((p) => (p.id === pinnedId ? next : p)));
    this.#emit(['pinned']);
    try {
      const saved = await this.#conn.request('pinned.upsert', next);
      this.data.pinned = sortPinned(this.data.pinned.map((p) => (p.id === pinnedId ? saved : p)));
      this.#emit(['pinned']);
      // 옛 데몬은 모르는 필드(sessionPrompts)를 버려요 — 적은 게 응답에서 사라지면 한 번 알려요
      if (!this.#toldOldPrompts && sessionPromptsOf(next).length > 0 && saved && !('sessionPrompts' in saved)) {
        this.#toldOldPrompts = true;
        this.#opts.onError?.(t('pinned.oldDaemonPrompts'));
      }
    } catch (e) {
      this.#fail(t('action.savePinned'), e);
      this.#debouncer.push(['pinned']);
    }
  }

  /** `among`: 지금 보이는 같은 묶음의 id(화면 순서) — 그 안의 이웃과 자리를 바꿔요 */
  async movePinned(pinnedId: string, delta: -1 | 1, among?: readonly string[]): Promise<void> {
    const changed = movePinned(this.data.pinned, pinnedId, delta, among);
    if (changed.length === 0) return;
    const byId = new Map(changed.map((p) => [p.id, p]));
    this.data.pinned = sortPinned(this.data.pinned.map((p) => byId.get(p.id) ?? p));
    this.#emit(['pinned']);
    try {
      for (const p of changed) await this.#conn.request('pinned.upsert', p);
    } catch (e) {
      this.#fail(t('action.reorder'), e);
    }
    this.#debouncer.push(['pinned']);
  }

  /** 고정 해제. 지운 기록을 돌려줘요(«되돌리기»로 restorePinned에 다시 넣어요) — 실패하면 undefined */
  async removePinned(pinnedId: string): Promise<PinnedSession | undefined> {
    const prev = this.data.pinned.find((p) => p.id === pinnedId);
    try {
      await this.#conn.request('pinned.remove', { pinnedId });
      this.data.pinned = this.data.pinned.filter((p) => p.id !== pinnedId);
      this.#emit(['pinned']);
      return prev ? { ...prev } : undefined;
    } catch (e) {
      this.#fail(t('action.unpin'), e);
      return undefined;
    }
  }

  /** 지운 고정 세션을 그대로(같은 id·순서·프롬프트·설정) 다시 넣어요 — 고정 해제 «되돌리기» */
  async restorePinned(rec: PinnedSession): Promise<void> {
    try {
      const saved = await this.#conn.request('pinned.upsert', rec);
      this.data.pinned = sortPinned([...this.data.pinned.filter((p) => p.id !== saved.id), saved]);
      this.#emit(['pinned']);
      this.#debouncer.push(['pinned']);
    } catch (e) {
      this.#fail(t('action.pin'), e);
    }
  }

  /** 부팅 재개를 지금(resume.runNow — 부팅 대상·부팅 재개 프롬프트). 통합 창 단추는 resumeSessions를 써요(옛 데몬일 때만 이리로) */
  async runNow(pinnedIds?: string[]): Promise<void> {
    try {
      const n = await this.#runNowRequest(pinnedIds);
      this.#opts.onInfo?.(n > 0 ? t('info.resumeStarted', n) : t('info.nothingToResume'));
    } catch (e) {
      this.#fail(t('action.resumeNow'), e);
    }
  }

  async #runNowRequest(pinnedIds?: string[]): Promise<number> {
    const r = await this.#conn.request('resume.runNow', pinnedIds ? { pinnedIds } : {}, 60_000);
    return Array.isArray(r?.started) ? r.started.length : 0;
  }

  /**
   * 고른 고정 세션들을 세션 재개 프롬프트로 지금 재개해요(resume.sessions) — 카드 «지금 재개»·«이 메시지로 재개», «이 묶음 재개», «선택 세션 재개», «모두 지금 재개».
   * 결과(시작·이미 열림·없음·실패)를 한 줄로 알려요. 옛 데몬(METHOD_NOT_FOUND)이면 resume.runNow({pinnedIds})로 물러나고, 고른 프롬프트가 안 쓰였다고 한 번 알려요.
   */
  async resumeSessions(items: ResumeSessionsParams['items']): Promise<void> {
    if (items.length === 0) {
      this.#opts.onInfo?.(t('info.nothingToResume'));
      return;
    }
    try {
      const r = await this.#conn.request('resume.sessions', { items }, 60_000);
      const m = resumeSessionsMessage({ started: r?.started ?? [], skipped: r?.skipped ?? [] });
      if (m.kind === 'error') this.#opts.onError?.(m.text);
      else this.#opts.onInfo?.(m.text);
    } catch (e) {
      const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
      if (code !== ErrorCode.MethodNotFound) {
        this.#fail(t('action.resumeNow'), e);
        return;
      }
      try {
        const n = await this.#runNowRequest(items.map((i) => i.pinnedId));
        const text = n > 0 ? t('info.resumeStarted', n) : t('info.nothingToResume');
        if (this.#toldOldResume) this.#opts.onInfo?.(text);
        else {
          this.#toldOldResume = true;
          this.#opts.onInfo?.(`${text} — ${t('pinned.oldDaemonResume')}`);
        }
      } catch (e2) {
        this.#fail(t('action.resumeNow'), e2);
      }
    }
  }

  // ---- 분할 보기·프리셋(hub.prefs) ----

  /**
   * 이 창 저장소를 알려 줘요(통합 창이 시작할 때). 마지막으로 본 프리셋을 바로 보여 주고(데몬 것을 읽으면 바꿔요),
   * 옛 데몬(hub.prefs 없음)이면 여기에만 저장해요.
   */
  setHubPrefsFallback(f: HubPrefsFallback): void {
    this.#hubFallback = f;
    if (this.data.hubPrefs) return;
    const cached = parseHubSharedPrefs(f.load());
    if (cached) this.data.hubPrefs = cached;
  }

  /** 프리셋을 바꿔요 — 화면은 바로, 데몬에는 delayMs 뒤 한 번에(칸막이를 끄는 동안 여러 번 바뀌어도) */
  setHubPrefs(prefs: HubSharedPrefs, delayMs = 0): void {
    this.#hubSeq++;
    this.data.hubPrefs = prefs;
    this.#hubFallback?.save(prefs);
    this.#emit(['hubPrefs']);
    if (this.data.hubPrefsMode === 'local') {
      this.#tellLocalPrefs();
      return;
    }
    this.#hubUnsent = true;
    const timers = this.#opts.timers ?? defaultTimers;
    if (this.#hubSaveTimer !== undefined) timers.clearTimeout(this.#hubSaveTimer);
    this.#hubSaveTimer = undefined;
    if (delayMs > 0) {
      this.#hubSaveTimer = timers.setTimeout(() => {
        this.#hubSaveTimer = undefined;
        void this.#sendHubPrefs();
      }, delayMs);
    } else void this.#sendHubPrefs();
  }

  /** 칸막이를 끄는 동안 true — 다른 통합 창이 바꿨다는 알림이 와도 그동안은 다시 읽지 않아요(놓으면 읽어요) */
  holdHubPrefs(hold: boolean): void {
    this.#hubHold = hold;
    if (!hold) this.#maybeReloadHubPrefs();
  }

  #onHubPrefsChanged(): void {
    this.#hubStale = true;
    this.#maybeReloadHubPrefs();
  }

  /** 다른 통합 창이 바꾼 것을 다시 읽어요 — 끄는 중·저장을 기다리는 중·보내는 중이면 끝난 뒤에 */
  #maybeReloadHubPrefs(): void {
    if (!this.#hubStale || this.#hubHold || this.#hubSaveTimer !== undefined || this.#hubSending) return;
    this.#hubStale = false;
    void this.#loadHubPrefs();
  }

  async #loadHubPrefs(): Promise<void> {
    if (this.data.hubPrefsMode === 'local' || !this.#conn.connected) return;
    const seq = this.#hubSeq;
    try {
      const r = await this.#conn.request('hub.prefs.get', {});
      // 읽는 동안 이 창에서 고쳤으면 그쪽이 새것이에요(곧 저장해요)
      if (seq !== this.#hubSeq) return;
      this.data.hubPrefsMode = 'daemon';
      this.data.loaded.add('hubPrefs');
      // 끊긴 동안(또는 첫 연결 전) 고친 것이 아직 저장되지 않았으면 데몬 것으로 덮지 않고 보내요 — 저장을 기다리는 중이면 그 저장이 보내요
      if (this.#hubUnsent && this.data.hubPrefs) {
        if (this.#hubSaveTimer === undefined) void this.#sendHubPrefs();
        return;
      }
      // 데몬에 아직 아무것도 없는데 이 창에 쓰던 프리셋이 있으면(옛 데몬 때 만든 것) 데몬으로 옮겨요
      if (r?.prefs === undefined && this.data.hubPrefs && this.data.hubPrefs.presets.length > 0) {
        this.setHubPrefs(this.data.hubPrefs);
        return;
      }
      const next = parseHubSharedPrefs(r?.prefs) ?? EMPTY_HUB_PREFS;
      if (samePrefs(next, this.data.hubPrefs)) return;
      this.data.hubPrefs = next;
      this.#hubFallback?.save(next);
      this.#emit(['hubPrefs']);
    } catch (e) {
      const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
      if (code === ErrorCode.MethodNotFound) this.#useLocalHubPrefs(false);
      else console.error('[hub-ui] hub.prefs.get failed', e);
    }
  }

  async #sendHubPrefs(): Promise<void> {
    if (this.#hubSending) {
      this.#hubSendAgain = true;
      return;
    }
    const prefs = this.data.hubPrefs;
    if (!prefs || this.data.hubPrefsMode === 'local') return;
    this.#hubSending = true;
    const seq = this.#hubSeq;
    try {
      const r = await this.#conn.request('hub.prefs.set', { prefs });
      this.data.hubPrefsMode = 'daemon';
      // 보낸 뒤 또 고치지 않았으면 다 저장됐어요
      if (seq === this.#hubSeq && !this.#hubSendAgain) this.#hubUnsent = false;
      const saved = parseHubSharedPrefs(r?.prefs);
      // 데몬이 다듬은 것(이름 자르기 등)으로 — 그 사이 또 고쳤으면 그쪽이 새것
      if (saved && seq === this.#hubSeq && !this.#hubSendAgain && !samePrefs(saved, this.data.hubPrefs)) {
        this.data.hubPrefs = saved;
        this.#hubFallback?.save(saved);
        this.#emit(['hubPrefs']);
      }
    } catch (e) {
      const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
      if (code === ErrorCode.MethodNotFound) this.#useLocalHubPrefs(true);
      else this.#fail(t('action.saveHubPrefs'), e, true);
    } finally {
      this.#hubSending = false;
    }
    if (this.#hubSendAgain) {
      this.#hubSendAgain = false;
      void this.#sendHubPrefs();
      return;
    }
    this.#maybeReloadHubPrefs();
  }

  /** 옛 데몬 — 이 창 저장소로. 저장하다 알게 됐으면 한 번 알려요(다른 통합 창과 나누지 못해요) */
  #useLocalHubPrefs(tell: boolean): void {
    const was = this.data.hubPrefsMode;
    this.data.hubPrefsMode = 'local';
    if (was !== 'local') {
      // 이 창 저장소에 남은 것(마지막으로 쓴 것) — 지금 보이는 것이 있으면 그대로
      if (!this.data.hubPrefs) this.data.hubPrefs = parseHubSharedPrefs(this.#hubFallback?.load()) ?? EMPTY_HUB_PREFS;
      this.#emit(['hubPrefs']);
    }
    if (tell) this.#tellLocalPrefs();
  }

  /** 옛 데몬이라 이 창에만 저장한다고 처음 고칠 때 한 번 알려요(읽을 때는 조용히) */
  #tellLocalPrefs(): void {
    if (this.#toldLocalPrefs) return;
    this.#toldLocalPrefs = true;
    this.#opts.onInfo?.(t('presets.localOnly'));
  }

  async setAutostart(enabled: boolean): Promise<void> {
    try {
      const r = await this.#conn.request('autostart.set', { enabled });
      this.data.autostart = { ...(this.data.autostart ?? { method: 'taskScheduler', taskName: '' }), ...r };
      this.#emit(['autostart']);
    } catch (e) {
      this.#fail(t('action.setAutostart'), e);
      void this.#loadAutostart();
    }
  }

  // ---- Mk42 자체 업데이트(통합 창 오른쪽 위) ----

  async #updateAction(busy: UpdateBusy, action: string, run: () => Promise<void>): Promise<void> {
    if (this.data.updateBusy) return;
    this.data.updateBusy = busy;
    this.#emit(['update']);
    try {
      await run();
    } catch (e) {
      this.#fail(action, e);
    } finally {
      this.data.updateBusy = undefined;
      this.#emit(['update']);
    }
  }

  /**
   * 응답 상태를 반영해요 — 단, 요청을 보낸(seq) 뒤 update.changed가 왔으면 그게 더 새것이라 덮지 않아요
   * (웹뷰 중계는 응답을 한 차례 늦게 넘겨서, 바로 뒤의 알림이 먼저 도착할 수 있어요).
   */
  #expectStatus(v: unknown, seq: number): Mk42UpdateStatus {
    if (!isMk42UpdateStatus(v)) throw new Error(t('update.info.oldDaemon'));
    if (seq === this.#updateSeq) this.#applyUpdate(v, false);
    return v;
  }

  /** «확인» — 지금 서버를 확인해요(새 판이면 자동 받기에 따라 downloading 또는 available) */
  checkUpdate(): Promise<void> {
    const action = t('action.updateCheck');
    return this.#updateAction('check', action, async () => {
      const seq = this.#updateSeq;
      const s = this.#expectStatus(await this.#conn.request('update.check', {}, UPDATE_REQUEST_TIMEOUT_MS), seq);
      switch (s.state) {
        case 'idle':
          this.#opts.onInfo?.(s.noBuildFor !== undefined ? t('update.info.noBuild', buildTargetLabel(s.noBuildFor)) : t('update.info.upToDate', s.current));
          return;
        case 'available':
          this.#opts.onInfo?.(t('update.info.available', s.latest ?? '?'));
          return;
        case 'downloading':
          this.#opts.onInfo?.(t('update.info.downloading', s.latest ?? '?'));
          return;
        case 'ready':
          if (s.latest) this.#toldReady.add(s.latest);
          this.#opts.onInfo?.(t('update.info.ready', s.latest ?? '?'));
          return;
        case 'installing':
          this.#opts.onInfo?.(t('update.info.installing'));
          return;
        case 'disabled':
          this.#opts.onInfo?.(t('update.info.noChannel'));
          return;
        case 'error':
          this.#opts.onError?.(`${action}: ${s.error ?? '?'}`);
          return;
        default:
          return;
      }
    });
  }

  /** «받기» — 자동 받기가 꺼져 기다리는 새 판(또는 받기에 실패한 판)을 지금 받아요 */
  downloadUpdate(): Promise<void> {
    const action = t('action.updateDownload');
    return this.#updateAction('download', action, async () => {
      const seq = this.#updateSeq;
      const s = this.#expectStatus(await this.#conn.request('update.download', {}, UPDATE_REQUEST_TIMEOUT_MS), seq);
      if (s.state === 'error') this.#opts.onError?.(`${action}: ${s.error ?? '?'}`);
      else if (s.state === 'downloading') this.#opts.onInfo?.(t('update.info.downloading', s.latest ?? '?'));
    });
  }

  /** «설치» — 받아 둔 판을 조용히 설치해요. 설치 엔진이 데몬을 바꿔 끼우고 창은 그대로(통합 창은 다시 붙어요) */
  installUpdate(): Promise<void> {
    const action = t('action.updateInstall');
    return this.#updateAction('install', action, async () => {
      const r = await this.#conn.request('update.install', {});
      if (r?.started === true) this.#opts.onInfo?.(t('update.info.installing'));
      else this.#opts.onError?.(`${action}: ${r?.error ?? '?'}`);
    });
  }

  /** ⚙ 메뉴 — 자동 받기·자동 설치(registry.json settings.update). 누른 값을 먼저 보이고(응답까지 체크가 되돌아가 보이지 않게), 실패하면 데몬 값으로 */
  setUpdateAuto(patch: Partial<Mk42UpdateAuto>): Promise<void> {
    const action = t('action.updateSettings');
    const cur = this.data.update;
    if (cur?.auto && !this.data.updateBusy) this.data.update = { ...cur, auto: { ...cur.auto, ...patch } };
    return this.#updateAction('auto', action, async () => {
      try {
        const seq = this.#updateSeq;
        this.#expectStatus(await this.#conn.request('update.setAuto', patch, UPDATE_REQUEST_TIMEOUT_MS), seq);
      } catch (e) {
        void this.#loadUpdate();
        throw e;
      }
    });
  }

  #fail(action: string, e: unknown, quietWhenDisconnected = false): void {
    console.error(`[hub-ui] ${action} failed`, e);
    // 조회가 연결 끊김으로 실패한 건 헤더 상태로 이미 보여서 따로 알리지 않아요.
    if (quietWhenDisconnected && !this.#conn.connected) return;
    this.#opts.onError?.(describeError(e, action));
  }

  #emit(kinds: ChangeKind[]): void {
    const set = new Set(kinds);
    for (const l of [...this.#listeners]) l(set);
  }
}

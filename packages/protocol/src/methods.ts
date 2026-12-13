// mk42d 로컬 IPC 메서드(창·통합 창 ↔ 데몬, NDJSON JSON-RPC 2.0)
import type {
  AgentExtensionUpdate,
  AgentKind,
  SessionTasks,
  AgentSettings,
  Folder,
  LinkKind,
  Mk42UpdateAuto,
  Mk42UpdateStatus,
  PinnedDefaults,
  PinnedSession,
  SessionSummary,
  WindowInfo,
  WindowRole,
} from './types.ts';
import type { HubSharedPrefs } from './hubPrefs.ts';
import type { HubTheme } from './theme.ts';
import type { UsageRefreshParams, UsageRefreshResult, UsageSummary, UsageSummaryParams } from './usage.ts';
import type { EditorShowEgParams, EgFolderBrief, EgMailbox, EgMailboxChanged, EgOpenParams, EgOpenResult, EgProjectStatus } from './eg.ts';

export const PROTOCOL_VERSION = 1;

export interface HelloParams {
  protocolVersion: number;
  window: WindowInfo;
  /** 서버 인증용 challenge — base64url(32 랜덤 바이트). 있으면 데몬이 proof로 답해요(@mark42/protocol/auth). */
  challenge?: string;
}
export interface HelloResult {
  protocolVersion: number;
  daemonVersion: string;
  windowId: string;
  /** base64url(HMAC-SHA256(<home>/auth.secret, "m42d-hello-v1" LF 파이프 이름(canonical) LF challenge)) — challenge가 있을 때만 */
  proof?: string;
  /**
   * 에이전트 창: 이 창의 세션 — hello에 실어 보낸 것, 없으면 슬롯에 기록된 것. 확장 호스트만 다시 시작한 창(«확장 다시 시작»·
   * 창 다시 로드)은 재개 요청(agent.openSession) 없이 켜져 자기 세션을 몰라요 — 이걸로 되찾아요(2026-12-02). 옛 데몬은 안 보내요.
   */
  sessionId?: string;
}

/** `$/auth` — 창 등록 없이 서버 인증만(관리하지 않는 창, 데몬 두 번째 실행). proof 식은 HelloResult.proof와 같아요. */
export interface AuthParams {
  challenge: string;
}
export interface AuthResult {
  proof: string;
}

export interface SessionsListParams {
  folderId?: string;
  cwd?: string;
  agent?: AgentKind;
  includeSubagents?: boolean;
  limit?: number;
  /** true면 인덱서 목록 읽기가 실패할 때 빈 목록 대신 오류로 답해요 — «열기 전 목록»을 찍는 묶기(Antigravity)가 실패를 빈 폴더로 오해하지 않게(2026-12-04) */
  strict?: boolean;
}

export interface WindowOpenParams {
  folderPath: string;
  role: WindowRole;
  sessionId?: string;
  newSession?: boolean;
}
export interface WindowOpenResult {
  status: 'focused' | 'launched';
  windowId?: string;
  slotId?: string;
}

export interface Selection {
  startLine: number;
  startColumn?: number;
  endLine?: number;
  endColumn?: number;
}

export interface EditorRouteParams {
  folderPath: string;
  uri: string;
  selection?: Selection;
  kind: LinkKind;
}
export interface EditorRouteResult {
  status: 'forwarded' | 'launched';
}

export interface AutostartState {
  enabled: boolean;
  method: 'taskScheduler';
  taskName: string;
}

export type Empty = Record<string, never>;

/** 확장(창) → 데몬 요청 */
export interface RequestMap {
  hello: { params: HelloParams; result: HelloResult };
  '$/auth': { params: AuthParams; result: AuthResult };
  'folders.list': { params: Empty; result: Folder[] };
  'folders.add': { params: { path: string; label?: string }; result: Folder };
  /** git 저장소를 parentDir 아래 새 폴더로 클론하고 등록해요(통합 창 «폴더 등록» 칸에 주소). 오래 걸려요 — 요청 시간을 넉넉히 */
  'folders.clone': { params: { url: string; parentDir: string; label?: string }; result: Folder };
  'folders.remove': { params: { folderId: string }; result: Empty };
  'sessions.list': { params: SessionsListParams; result: SessionSummary[] };
  'windows.list': { params: Empty; result: WindowInfo[] };
  /**
   * 목록에서 «새로 생긴 세션»을 찾아 묶는 창(Antigravity — 프로세스로 대화를 가릴 수 없어요)이 묶기 전에 묻는 요청(2026-12-04).
   * 데몬이 한 번에 하나씩 판정해요: 다른 연결된 창이 같은 에이전트의 그 세션을 쥐고 있으면 ok:false(묶지 않음),
   * 아니면 window.sessionBound와 똑같이 이 창·슬롯에 묶고 ok:true. 옛 데몬은 METHOD_NOT_FOUND — 창은 묶지 않아요.
   */
  'window.claimSession': { params: { agent: AgentKind; sessionId: string }; result: { ok: boolean } };
  'window.open': { params: WindowOpenParams; result: WindowOpenResult };
  'editor.route': { params: EditorRouteParams; result: EditorRouteResult };
  'pinned.list': { params: Empty; result: PinnedSession[] };
  /** resumePrompt·autoSend를 빼면 새 항목은 판 기본값(pinned.defaults), 있던 항목은 그대로 */
  'pinned.upsert': {
    params: Omit<PinnedSession, 'id' | 'resumePrompt' | 'autoSend'> & { id?: string; resumePrompt?: string; autoSend?: boolean };
    result: PinnedSession;
  };
  'pinned.defaults': { params: Empty; result: PinnedDefaults };
  'pinned.remove': { params: { pinnedId: string }; result: Empty };
  'autostart.get': { params: Empty; result: AutostartState };
  'autostart.set': { params: { enabled: boolean }; result: AutostartState };
  /** 부팅 재개를 지금 해 봐요(부팅 대상·부팅 재개 프롬프트·autoSend) — 통합 창은 2026-12-07부터 resume.sessions를 써요(옛 데몬이면 이걸로 물러남) */
  'resume.runNow': { params: { pinnedIds?: string[] }; result: { started: string[] } };
  /**
   * 고른 고정 세션들을 세션 재개 프롬프트로 지금 재개(2026-12-07) — 카드 «지금 재개»·«이 메시지로 재개»·«이 묶음 재개»·«선택 세션 재개»·«모두 지금 재개».
   * 프롬프트는 데몬이 레지스트리에서 풀어요('default' = 그 세션의 sessionPromptDefault, 없으면 프롬프트 없음). 프롬프트가 있으면 보내요(autoSend와 상관없이).
   * 설정(effort·ultracode·Codex 모델/추론 강도)은 프롬프트를 보내든 안 보내든 적용해요. 이미 창에 열린 세션은 그 창을 앞으로만 — skipped 'open'.
   * 옛 데몬은 METHOD_NOT_FOUND → 통합 창은 resume.runNow로 물러나요.
   */
  'resume.sessions': { params: ResumeSessionsParams; result: ResumeSessionsResult };
  /** 통합 창 공용 설정(분할 배치·핀 프리셋 — exe 통합 창과 VS Code 안 통합 창이 함께 써요). 아직 없으면 prefs 없음. 옛 데몬은 METHOD_NOT_FOUND → 창마다 저장 */
  'hub.prefs.get': { params: Empty; result: { prefs?: HubSharedPrefs } };
  /** 통째로 바꿔요(크기 상한 HUB_PREFS_MAX_BYTES, 모양이 틀리면 InvalidParams). 바뀌면 state.changed {topics:['hubPrefs']} */
  'hub.prefs.set': { params: { prefs: HubSharedPrefs }; result: { prefs: HubSharedPrefs } };
  'window.reportResult': { params: { requestId: string; ok: boolean; detail?: string }; result: Empty };
  /**
   * 재개 열기 파이프라인(CAPABILITY_OPEN_PIPELINE, foregroundLane): 키 입력(설정 명령·프롬프트) 묶음 전에 데몬 전체의 «전경 차례»를 받아요 —
   * 다른 창이 그사이 뜨거나 앞으로 나와 포커스를 빼앗지 않게. 데몬은 창을 앞으로 가져오지 않아요(창이 스스로 올라와요). 묶음이 끝나면
   * window.foregroundRelease, 결과 보고·연결 끊김·상한(30초)에도 풀려요. 부르는 쪽은 timeoutMs를 45초로 — 시간이 지나거나 옛 데몬(METHOD_NOT_FOUND)이면
   * 차례 없이 진행해요(보내는 쪽이 전경을 다시 확인하니 엉뚱한 창으로 가지 않아요)
   */
  'window.foregroundTurn': { params: { requestId: string; focused: boolean }; result: { granted: boolean } };
  /** 가장 최근에 포커스된 Mark42 창의 테마(별도 통합 창이 화면 색을 맞춰요). 아직 없으면 theme 없음 */
  'theme.get': { params: Empty; result: { theme?: HubTheme } };
  /**
   * 데몬이 맡는 에이전트 확장의 새 버전을 지금 확인하고 있으면 Mk42 확장 폴더에 깔아요(떠 있는 창은 «확장 다시 로드» 때). 공개판 = Open VSX 판을
   * 공식 해시 목록과 대조한 뒤에만, 판 덧층은 공급원을 바꿀 수 있어요. 받기가 길어요 — 요청 시간을 넉넉히
   */
  'extensions.checkUpdates': { params: { ids?: string[] }; result: { updates: AgentExtensionUpdate[] } };
  /** 마지막으로 확인한 상태(네트워크 없이) — 창이 단추 모양을 맞출 때 */
  'extensions.status': { params: { ids?: string[] }; result: { updates: AgentExtensionUpdate[] } };
  /**
   * 검증되지 않은 새 버전(status pending)을 사용자가 위험을 감수하고 깔아요 — 그 버전이 지금 기다리는 버전일 때만(갤러리 판이든
   * 사용자가 고른 VSIX든). 공식 판과 달랐던(blocked) 버전은 깔지 않아요.
   */
  'extensions.installUnverified': { params: { id: string; version: string }; result: AgentExtensionUpdate };
  /**
   * 사용자가 고른 VSIX 파일로 에이전트 확장을 깔아요. 데몬이 파일을 제 캐시로 복사해 sha256을 고정하고, 시험 폴더에 깔아 ID·버전·대상
   * 플랫폼을 확인한 뒤 같은 버전의 공식 기준과 대조해요: 같으면 깔고(verified), 다르면 깔지 않고 blocked(source user-vsix)를 돌려주고,
   * 기준이 없으면 pending(source user-vsix) — 사용자가 extensions.installUnverified로 확인해야 깔아요. 낮은 버전은 거절, 같은 버전은 다시 깔기.
   * 창(파이프 연결)만 부를 수 있어요. Codex는 약 600MB라 요청 시간을 넉넉히(20분).
   */
  'extensions.installVsix': { params: { id: string; path: string }; result: AgentExtensionUpdate };
  /**
   * 백그라운드 작업(워크플로우·서브에이전트) — 최근 세션별, 실행 중인 세션이 먼저. sessionId를 주면 그 세션만.
   * 바뀌면 state.changed {topics:['tasks']}.
   */
  'tasks.list': { params: TasksListParams; result: SessionTasks[] };
  /**
   * 사용량 탭(D57) — 데몬이 디스크 색인에서 모은 토큰 사용량(에이전트·날짜·시간대·프로젝트·세션·워크플로우·모델별), 마지막으로 확인된 잔여량·리셋권,
   * 한도에 걸린 기록. 네트워크 없이 답해요. 처음 훑기 중이면 indexing.done false(합계가 아직 모자라요). 바뀌면 state.changed {topics:['usage']}.
   */
  'usage.summary': { params: UsageSummaryParams; result: UsageSummary };
  /**
   * 잔여량·리셋권을 에이전트 자체 로그인으로 서버에 다시 물어요(Codex app-server account/rateLimits/read, `agy usage --json`) — Mark42는 토큰을
   * 읽지 않아요. 에이전트마다 최소 간격이 있어 건너뛴 것은 refreshed에서 빠져요. 리셋권을 쓰는(소비하는) 요청은 없어요. 시간이 걸려요(최대 45초)
   */
  'usage.refreshQuota': { params: UsageRefreshParams; result: UsageRefreshResult };
  /** Mk42 자체 업데이트(계약 C4) — 마지막 상태(네트워크 없이) */
  'update.status': { params: Empty; result: Mk42UpdateStatus };
  /** 지금 서버를 확인해요. 서명 확인까지 기다리고, 새 판 받기는 이어서 백그라운드로(state downloading → ready, update.changed) */
  'update.check': { params: Empty; result: Mk42UpdateStatus };
  /** 받아 둔(ready) 설치 파일을 sha256을 다시 맞춘 뒤 조용한 설치로 띄워요. 설치 엔진이 이 데몬을 껐다 새 판으로 띄워요(창은 그대로) */
  'update.install': { params: Empty; result: Mk42UpdateInstallResult };
  /** 자동 받기가 꺼져 있어 기다리는 새 판(available)을 지금 받아요 — 서명을 다시 확인한 뒤 받기는 백그라운드로(downloading → ready) */
  'update.download': { params: Empty; result: Mk42UpdateStatus };
  /** 자동 받기·자동 설치 설정을 바꿔요(registry.json settings.update). 자동 받기를 켤 때 available이면 바로 받아요 */
  'update.setAuto': { params: Partial<Mk42UpdateAuto>; result: Mk42UpdateStatus };
  /**
   * «다시 시작해서 적용»(Mk42UpdateStatus.appRestart) — 사용자가 확인한 뒤에만 불러요. 옛 판 Mk42 창을 기록하고 닫기를 부탁(app.quitForUpdate)한 뒤
   * 옛 main이 끝나면(파이프가 사라지고, 닫기 부탁 전에 기록한 그 판 설치 폴더의 프로세스도 모두 끝나면) 같은 창을 가장 새 판으로 다시 열어요(에이전트 창은
   * 같은 슬롯·세션, 프롬프트는 보내지 않아요). 통합 창은 그대로. Mk42가 연 창(hello한 창)만 다시 열어요 — Mk42 밖에서 연 창(파일 > 폴더 열기)은 닫히고 다시
   * 열리지 않아요. 옛 판마다 app.quitForUpdate를 아는 창(WindowInfo.capabilities)이 하나도 없으면 시작하지 않아요(started false, appRestart.needsReload).
   * 기다리는 동안 판을 정하지 않은 Mk42 창 띄우기(window.open·editor.route·재개)는 LaunchFailed로 거절돼요.
   * 바로 답하고 진행은 update.changed(appRestart.restarting·failed)로 알려요
   */
  'app.restartToUpdate': { params: AppRestartToUpdateParams; result: AppRestartToUpdateResult };
  /**
   * EG 현황(업데이트 2) — 폴더 하나의 채택·시드·토글·보드(eg-status.json·board.json 계약, 없으면 마커 직접 읽기). folderId(등록 폴더) 또는
   * folderPath(등록·고정 폴더나 연결된 창의 폴더만 — 아니면 InvalidPath). probe = 자기 보드 루프백 whoami·state.json 요약까지(30초 TTL, 최대 1.5초 기다림).
   * 바뀌면 state.changed {topics:['eg']}(hub-ws와 CAPABILITY_EG 창만). 옛 데몬·EG 서비스 없음은 METHOD_NOT_FOUND → UI는 EG를 숨겨요
   */
  'eg.status': { params: EgStatusParams; result: EgProjectStatus };
  /** 통합 창 폴더 탭용 요약 — 등록 폴더 + 고정 세션 폴더(folderIds로 좁혀요). 아직 못 잰 폴더는 adopted null, 끝나면 state.changed {eg} */
  'eg.summary': { params: { folderIds?: string[] }; result: { folders: EgFolderBrief[] } };
  /**
   * 부른 에이전트 창의 받은 것·보낸 것(폴더·세션은 WindowInfo에서 — 인자 없음). 창이 아니면 InvalidRequest. 부른 창을 구독시켜
   * 바뀌면 그 창에만 eg.mailboxChanged. 창은 시작·다시 로드 때 한 번 불러야 해요(알림은 바뀐 것만)
   */
  'eg.mailbox': { params: Empty; result: EgMailbox };
  /** 통합 창·에이전트 창 → 그 폴더의 편집 창을 앞으로(없으면 띄워요) 가져와 editor.showEg를 보내요 */
  'eg.open': { params: EgOpenParams; result: EgOpenResult };
}

export interface EgStatusParams {
  folderPath?: string;
  folderId?: string;
  probe?: boolean;
}

export interface AppRestartToUpdateParams {
  /** 사용자가 확인한 판(appRestart.available) — 그사이 가장 새 판이 바뀌었으면 시작하지 않아요 */
  available?: string;
}
export interface AppRestartToUpdateResult {
  started: boolean;
  /** 닫고 다시 열 창 수 */
  windows?: number;
  /** 시작하지 않은 이유(영어 한 줄) */
  error?: string;
}

/** `app.quitForUpdate` — 이 판(appVersion) 창이면 앱을 끝내요(workbench.action.quit). 데몬이 확인을 받은 다시 시작에서만 보내요 */
export interface AppQuitForUpdateParams {
  /** 끝낼 옛 앱 판(vscode.version) — 다른 판 창은 무시해요 */
  appVersion: string;
  /** 다시 열 새 앱 판 */
  nextVersion: string;
}

export interface Mk42UpdateInstallResult {
  started: boolean;
  error?: string;
}

/** `update.changed` — announce는 데몬이 고른 창 하나에만(가장 최근 포커스, 없으면 처음 붙는 창). 그 창이 «지금 설치할까요?»를 물어요 */
export type Mk42UpdateChanged = Mk42UpdateStatus & { announce?: boolean };

export interface TasksListParams {
  agent?: AgentKind;
  sessionId?: string;
  /** 이 시간 안에 움직인 세션만(기본 12시간) */
  sinceMs?: number;
  /** 세션 수 상한(기본 30) */
  limit?: number;
  /**
   * 세션 전체 목록(sessionId 없음)에 더 실을 것 — 'cliRuns': 에이전트 CLI 블록(runs 중 calls 있는 것)과 그것만 있는 세션 카드.
   * 아는 클라이언트(새 통합 창)만 보내요 — 옛 통합 창이 빈 카드를 그리지 않게. 세션 하나 요청은 늘 모든 runs를 실어요
   */
  include?: 'cliRuns'[];
}
export type RequestMethod = keyof RequestMap;
export type ParamsOf<M extends RequestMethod> = RequestMap[M]['params'];
export type ResultOf<M extends RequestMethod> = RequestMap[M]['result'];

export interface AgentOpenSessionParams {
  requestId: string;
  agent: AgentKind;
  sessionId?: string;
  newSession?: boolean;
  settings?: AgentSettings;
  prompt?: string;
  /** 프롬프트를 보낼지(끄면 채우기만) */
  autoSend: boolean;
  /**
   * 설정 명령(Claude `/effort`·ultracode, Codex 모델·추론 강도)을 프롬프트 전송과 따로 적용할지(2026-12-07). true면 autoSend가 꺼져도 세션을 연 뒤
   * 먼저 적용하고 그다음 프롬프트를 채우거나 보내요. 옛 데몬은 안 보내요 — 없으면 옛 규칙(autoSend일 때만 설정 명령)
   */
  applySettings?: boolean;
  /**
   * 재개 열기 파이프라인(2026-12-11 데몬부터 늘 true). 창(CAPABILITY_OPEN_PIPELINE)은 단계를 window.openProgress로 알리고, 처음 포커스 확인을 미룬 채
   * 패널을 연 뒤 키 입력 직전에 window.foregroundTurn으로 차례를 받아요. 옛 확장은 무시 — 그대로 옛 규칙
   */
  foregroundLane?: boolean;
}

/**
 * window.openProgress 단계 — received(요청 받음) → extension-wait(에이전트 확장 기다림) → agent(확장 준비됨) → panel(패널 열림: 데몬이 다음 창으로
 * 넘어가는 지점) → settings(설정 명령 보냄, detail = 명령) → prompt(프롬프트 보냄). 끝은 window.reportResult
 */
export type OpenProgressStage = 'received' | 'extension-wait' | 'agent' | 'panel' | 'settings' | 'prompt';
export const OPEN_PROGRESS_STAGES: readonly OpenProgressStage[] = ['received', 'extension-wait', 'agent', 'panel', 'settings', 'prompt'];

/** resume.sessions 항목의 프롬프트 — 'default' = 그 세션의 기본값(sessionPromptDefault), 'none' = 열기만, {id} = 그 세션 재개 프롬프트 */
export type ResumePromptChoice = 'default' | 'none' | { id: string };

export interface ResumeSessionsParams {
  items: { pinnedId: string; prompt: ResumePromptChoice }[];
}

export type ResumeSkipReason = 'open' | 'elsewhere' | 'resuming' | 'missing' | 'failed';

export interface ResumeSessionsResult {
  /** 재개를 시작한 pinnedId(순서대로 하나씩 띄워요) */
  started: string[];
  /**
   * open = 이미 Mark42 창에 열려 있어 그 창을 앞으로만, elsewhere = Mark42 창 밖에서 살아 있음(터미널 CLI 등 — 가져올 창이 없어요),
   * resuming = 지금 다른 재개가 그 세션을 띄우는 중, missing = 없는 pinnedId, failed = 띄우기 실패.
   * 모르는 이유(새 데몬)는 받는 쪽이 건너뛰어요.
   */
  skipped: { pinnedId: string; reason: ResumeSkipReason; detail?: string }[];
}

/** 'eg' = EG 현황(폴더 단위)이 바뀜 — hub-ws는 늘, 창은 CAPABILITY_EG를 알린 창만 받아요(옛 창이 알림마다 세션 목록을 다시 읽지 않게) */
export type StateTopic = 'folders' | 'sessions' | 'windows' | 'pinned' | 'theme' | 'tasks' | 'usage' | 'hubPrefs' | 'eg';

/** 데몬 → 창 알림 */
export interface DaemonNotificationMap {
  'agent.openSession': AgentOpenSessionParams;
  'editor.openUri': { uri: string; selection?: Selection; kind: LinkKind };
  'state.changed': { topics: StateTopic[] };
  /** Mk42 확장 폴더에 에이전트 확장 새 버전이 깔렸어요(데몬 업데이트) — 창은 다시 살펴 «업데이트 적용»을 보여요 */
  'extensions.updated': { ids: string[] };
  /** Mk42 자체 업데이트 상태가 바뀌었어요(확인·받기 진행·ready·설치 시작·오류) — 붙은 창 모두 + 통합 창 */
  'update.changed': Mk42UpdateChanged;
  /** «다시 시작해서 적용»을 확인받았어요 — 옛 판 Mark42 창이 앱을 끝내요(app.restartToUpdate) */
  'app.quitForUpdate': AppQuitForUpdateParams;
  /** eg.open — 이 편집 창이 EG 현황 탭이나 보드 탭을 열어요(editor.openUri처럼 hello까지 줄 세워요). 옛 확장은 무시해요 */
  'editor.showEg': EditorShowEgParams;
  /** eg.mailbox를 부른 그 창에만 — 받은 것·보낸 것이 바뀜 */
  'eg.mailboxChanged': EgMailboxChanged;
}
export type DaemonNotification = keyof DaemonNotificationMap;

/** 창 → 데몬 알림 */
export interface WindowNotificationMap {
  'window.status': { focused?: boolean; theme?: string };
  'window.sessionBound': { agent: AgentKind; sessionId: string };
  /** 이 창의 테마 색(창이 붙을 때·테마를 바꿀 때·포커스를 받을 때) */
  'window.theme': HubTheme;
  /** 재개 열기 단계(agent.openSession.foregroundLane일 때만) — 데몬은 다음 창으로 넘어가는 때와 진행 창 목록에 써요. detail은 짧게(설정 명령 등, 40자) */
  'window.openProgress': { requestId: string; stage: OpenProgressStage; detail?: string };
  /** window.foregroundTurn으로 받은 차례를 돌려줘요(두 번 보내도 괜찮아요) */
  'window.foregroundRelease': { requestId: string };
}
export type WindowNotification = keyof WindowNotificationMap;

export const ErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  ProtocolMismatch: -32001,
  NotFound: -32002,
  InvalidPath: -32003,
  LaunchFailed: -32004,
  SessionBusy: -32005,
  Timeout: -32006,
  /** folders.clone: git clone이 실패했어요(메시지에 git의 마지막 오류 줄) */
  CloneFailed: -32007,
} as const;
export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode];

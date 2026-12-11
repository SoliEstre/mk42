// EstreGenesis(EG)·Constellation 현황 — 데몬이 읽고 창·통합 창은 그리기만 해요(업데이트 2).
// 정본 계약: EG `.agent/eg-status.json`·`.agent/board.json` v1(2026-12-11 확정 필드 이름). 계약 파일이 없으면 지금 규칙(마커 직접 읽기)으로 물러나요.
// null = «모름»(꺼짐·없음이 아니에요). 메시지 본문은 어디에도 싣지 않아요 — 이름·상대·시각만, 모두 가림(redact)을 거쳐요.

/** 값의 출처 표지(eg-status v1 `basis`). 모르는 basis 문자열은 데몬이 'unknown'으로 바꿔요 */
export type EgBasis = 'marker' | 'resolver' | 'default' | 'invalid' | 'unknown';

/**
 * {value, basis, source} — eg-status v1 값 칸. basis가 invalid·unknown이면 value는 null.
 * raw = 아는 어휘 밖의 값(«모름(원문)»으로 그려요, 가림·40자). stale = 이 값을 먹인 입력이 계약 뒤에 바뀌었어요(«낡음»).
 */
export interface EgValue<T = string> {
  value: T | null;
  basis: EgBasis;
  /** 프로젝트 상대 경로(+#L줄) — 기계·사용자 정보가 아니에요 */
  source: string | null;
  raw?: string;
  stale?: boolean;
}

/** confirmed = 시드 헤더·마커 주석 있음, presumed = 골격(AGENTS.md + .agent/rules.md)만, none = 둘 다 없음 */
export type EgAdopted = 'confirmed' | 'presumed' | 'none';

export interface EgSeed {
  tier: string | null;
  language: string | null;
  /** 마커가 주장하는 판(vX.Y.Z) — 최신 판이 아니에요 */
  version: string | null;
  date: string | null;
  source: string | null;
}

export interface EgToggles {
  superscalar: EgValue & { demotedFrom: string | null };
  speculation: EgValue;
  subscaler: EgValue<boolean> & { family: string | null; effort: string | null };
}

/** 계약(eg-status.json) 상태 */
export interface EgContractInfo {
  /**
   * present = 읽어서 씀, absent = 파일 없음(계약 없음), invalid = 깨졌고 직전 정상본도 없음, newer-schema = 더 새 스키마라 해석 안 함,
   * last-good = 이번엔 깨져서 직전 정상본을 씀
   */
  egStatus: 'present' | 'absent' | 'invalid' | 'newer-schema' | 'last-good';
  /** 표시만(신선도 근거가 아니에요) */
  asOf: string | null;
  /** writer name@version */
  writer: string | null;
  /** 낡은 입력이 먹이는 섹션(adopted·seed·edition·harnessTier·pace·toggles·corporate·boards) */
  staleSections: string[];
  /** 다시 재지 못한 입력이 먹이는 섹션 */
  unverifiable: string[];
  /** 낡음 판정된 입력(프로젝트 상대 경로) */
  staleInputs: string[];
  /** 낡아서 직접 읽기로 바꾼 섹션(지금은 toggles만) */
  replaced: string[];
}

/** Claude Code 플러그인(이 기계의 하네스 레지스트리) — EG 마켓(@estregenesis-plugins·@eg-os)만. installPath·커밋은 싣지 않아요 */
export interface EgPlugin {
  name: string;
  marketplace: string;
  version: string | null;
  scope: 'user' | 'project' | 'local' | null;
  /** enabledPlugins(사용자 < 프로젝트 < 로컬) — 언급이 없으면 null */
  enabled: boolean | null;
}

/** 보드 하나 — 열기는 id만 IPC로 오가요(URL은 데몬·편집 창이 이 모델에서 풀어요) */
export interface EgBoardTarget {
  /** 'own' 또는 joins[].id(계약) 또는 'det-<8hex>'(탐지 — 입력이 같으면 같은 id) */
  id: string;
  kind: 'own' | 'join';
  title: string | null;
  /** scheme://host[:port] 만 — 경로·질의(키)·userinfo 없음. 모르면 null. 탐지한 주소의 host가 키 모양이면 버려서 null(reason no-url) */
  origin: string | null;
  /** 합류 기대 역할(열린 집합: peer|collab|upstream|local …) */
  role: string | null;
  agentId: string | null;
  /** 열 수 있는지 — board.declared가 'distrusted'면 탐지한 보드도 언제나 false(reason은 비워 둘 수 있어요) */
  openable: boolean;
  /** 못 여는 이유 — other-machine = 다른 기계가 쓴 loopback 주소, unverified-machine = machineTag 없음, no-url = 주소 모름 */
  reason?: 'other-machine' | 'unverified-machine' | 'no-url';
  /** 어디서 알았는지 */
  source: 'contract' | 'server-dir' | 'join-collab-pid' | 'collab-host' | 'start-script' | 'bridge-dir';
}

/** 루프백 /api/whoami(·/api/access) 결과 — eg.status {probe:true}에서만, 30초 TTL. «선언된 포트가 응답함»까지만 뜻해요(그 보드라는 증명 아님) */
export interface EgBoardLive {
  reachable: boolean | null;
  /** 응답 모양이 보드 whoami였는지 */
  recognized: boolean | null;
  loginRequired: boolean | null;
  operatorCount: number | null;
  exposed: boolean | null;
  checkedAt: string;
}

/** 자기 보드 state.json 요약(eg.status {probe:true}, 자기 보드만). 제목은 가림·120자 */
export interface EgBoardDigest {
  updatedAt: string | null;
  counts: { current: number | null; planned: number | null; done: number | null; decisionsOpen: number | null };
  current: { title: string }[];
}

export interface EgOwnBoard {
  title: string | null;
  port: number | null;
  portSource: 'contract' | 'script' | null;
  /** 포트를 못 찾았을 때 서버 기본값(7878) — 가정일 뿐 */
  portIfUnset: number | null;
  bind: string | null;
  exposed: boolean | null;
  primaryAgentId: string | null;
  /** 보드 폴더(프로젝트 상대) — 모르면 null */
  dir: string | null;
  /** state.json이 있는지(같은 기계일 때만 재요) */
  statePresent: boolean | null;
  /** 같은 폴더의 join-local 좌석(.join-local.<id>.pid) — pid 생존은 미검증(pid 재사용 가능) */
  seats: { agentId: string; bridge: 'running' | 'stopped' | 'unknown' }[];
  live?: EgBoardLive;
  digest?: EgBoardDigest;
}

export interface EgJoinInfo {
  id: string;
  origin: string | null;
  role: string | null;
  agentId: string | null;
  title: string | null;
  /** 이 기계의 브리지가 도는지(pid 파일 기준, 미검증) */
  bridge: 'running' | 'stopped' | 'unknown';
  dir: string | null;
  source: EgBoardTarget['source'];
}

export interface EgBoardSummary {
  /**
   * contract = board.json, contract-none = board.json이 «보드 없음»을 선언(정상), detected = 계약 없이 탐지(추정),
   * none-detected = 계약 없고 탐지도 0(«보드 없음»으로 단정하지 않아요), distrusted = board.json에 키 모양이 있어 통째로 불신(작성 도구 결함), unknown = 못 읽음
   */
  declared: 'contract' | 'contract-none' | 'detected' | 'none-detected' | 'distrusted' | 'unknown';
  /** own·joins 중 하나라도 있으면 true, 계약/탐지가 «없음»이면 false, 모르면 null */
  used: boolean | null;
  /** board.json machineTag ↔ 이 기계 — 계약이 없으면 null */
  machine: 'same' | 'other' | 'unknown' | null;
  own: EgOwnBoard | null;
  joins: EgJoinInfo[];
  /** own 먼저, 그다음 joins */
  targets: EgBoardTarget[];
}

/** eg.status 결과 — 폴더 하나의 EG 채택 현황 */
export interface EgProjectStatus {
  folderPath: string;
  folderId: string;
  adopted: EgAdopted;
  /** 판정 근거(고정 어휘: seed-prompt·agents-marker·rules-marker·skeleton·contract) */
  adoptedWhy: string[];
  origin: 'contract' | 'fallback';
  contract: EgContractInfo;
  seed: EgSeed | null;
  edition: EgValue & { hint: 'egos' | null };
  harnessTier: EgValue;
  pace: EgValue;
  toggles: EgToggles;
  /** roster·resolver(열린 enum — 모르면 원문 그대로, 못 재면 null) */
  corporate: { roster: string | null; resolver: string | null } | null;
  /** Claude Code 하네스 데이터(어느 창이 물어도 같아요). 레지스트리를 못 읽으면 null */
  claudePlugins: EgPlugin[] | null;
  /** Codex 등은 해당 없음(지어내지 않아요) */
  codexPlugins: null;
  board: EgBoardSummary;
  /** 공용 문서(프로젝트 상대) — 존재만 재요 */
  docs: { rel: string; exists: boolean }[];
  /** .agent/_questions/open/*.md 수 — 폴더가 없으면 null */
  openQuestions: number | null;
  /** 데몬이 계산한 시각(ISO) */
  computedAt: string;
}

/** eg.summary 항목 — 통합 창 폴더 탭용 요약(경로 말고 다른 파일 경로·포트·주소는 싣지 않아요) */
export interface EgFolderBrief {
  folderId: string;
  folderPath: string;
  /** null = 아직 계산 못 함(시간 초과·오프라인 드라이브) — 받는 쪽은 숨겨요. 끝나면 state.changed {topics:['eg']} */
  adopted: EgAdopted | null;
  origin: 'contract' | 'fallback' | null;
  seedVersion: string | null;
  /** 계약 섹션 중 하나라도 낡음(직접 읽기로 바꾼 contract.replaced 섹션은 빼요) */
  stale: boolean;
  board: {
    used: boolean | null;
    own: boolean | null;
    joined: boolean | null;
    /** 열 수 있는 보드 수 */
    openable: number;
    ownTitle: string | null;
    /** 마지막 probe(30초 TTL)의 whoami — 재지 않았으면 null */
    loginRequired: boolean | null;
  };
}

/** eg.open 대상 — 편집 창의 EG 현황 탭 또는 보드 탭 */
export type EgOpenTarget = 'status' | 'board';

export interface EgOpenParams {
  folderPath: string;
  target: EgOpenTarget;
  /** target 'board'일 때 EgBoardTarget.id('own'·joins[].id·det-…) — URL이 아니에요. 없으면 편집 창이 고르게 해요(여럿이면 QuickPick) */
  boardId?: string;
}
export interface EgOpenResult {
  /**
   * forwarded = 열린 편집 창에 보냄, launched = 편집 창을 띄웠고 hello 때 보내요.
   * 열린 편집 창이 CAPABILITY_EG를 모르면(옛 확장) 보내지 않고 오류 NotFound(data {reason:'editor-unsupported'}) — «창을 다시 시작해야 해요»
   */
  status: 'forwarded' | 'launched';
}

/** 데몬 → 편집 창 `editor.showEg` — editor.openUri처럼 hello까지 줄 세워요 */
export interface EditorShowEgParams {
  target: EgOpenTarget;
  boardId?: string;
}

// ---- 에이전트 창 받은 것·보낸 것(eg.mailbox)

/**
 * 좌석이 없거나 셀 수 없는 이유 — agent-not-supported = Codex·Antigravity(Constellation 좌석 등록이 CLAUDE_CODE_SESSION_ID 전용),
 * no-folder·no-session = 창이 폴더·세션을 모름, no-board = 보드 흔적 없음, no-channel = 보드는 있는데 이 창의 inbox를 못 찾음,
 * not-registered = 레지스트리가 켜졌는데 이 세션이 없음(probe가 SKIP-ALL), owned-elsewhere = inbox를 다른 세션이 가짐, unowned = 소유자 없는 inbox(probe가 건너뜀)
 */
export type EgSeatReason =
  | 'agent-not-supported'
  | 'no-folder'
  | 'no-session'
  | 'no-board'
  | 'no-channel'
  | 'not-registered'
  | 'owned-elsewhere'
  | 'unowned';

/** probe가 이 세션에 대해 그 inbox를 어떻게 다루는지(stop-hook pre-send-probe 라우팅을 그대로 따라요) */
export type EgRouted =
  | 'own'
  | 'shared'
  | 'legacy-shared'
  | 'unknown'
  | 'skip-unregistered'
  | 'skip-owned-elsewhere'
  | 'skip-unowned';

/** 받은 항목 — 본문 없음(이름·보낸 이·시각·판정 이유만) */
export interface EgMailItem {
  name: string;
  from: string | null;
  /** ISO — 모르면 null */
  at: string | null;
  /** listed = 허용 목록 이름, addressed = 나를 지목, ack-with-body = 본문 실린 ack */
  why: 'listed' | 'addressed' | 'ack-with-body';
  /** 커서 뒤(아직 모델에 안 보임)인지 */
  unread: boolean;
}

/**
 * 보낸 항목의 사다리 — sent(에코) → server-ack(Ack) → bridge-ack(AckProcessed: «상대 브리지에 닿음», 처리했다는 뜻이 아니에요)
 * → replied(inReplyTo·replyTo·ackFor로 이어진 회신). unreachable = RelayUnreachable. unknown = msgId 없는 에코(join-local)
 */
export type EgSentState = 'sent' | 'server-ack' | 'bridge-ack' | 'replied' | 'unreachable' | 'unknown';

export interface EgSentItem {
  name: string;
  /** 에코에 대상이 있을 때만(join-collab 에코엔 없어요) */
  to: string | null;
  at: string | null;
  state: EgSentState;
}

export type EgChannelKind = 'join-collab' | 'join-local' | 'local-bridge' | 'bridge-dir' | 'unknown';

export interface EgChannel {
  /** inbox 파일 이름(경로 아님) */
  inbox: string;
  /** 폴더 상대 디렉터리 — 탐지·계약으로 아는 보드·브리지 폴더 안일 때만(설정 값을 그대로 내보내지 않아요, U1). 그 밖이면 null */
  dir: string | null;
  kind: EgChannelKind;
  agentId: string | null;
  agentIdSource: 'declared' | 'filename' | null;
  /** probe의 SELF(SELF_AGENT_ID·CONSTELLATION_AGENT_ID)를 알았는지 — 모르면 허용 목록 이름만 세요(probe와 같아요) */
  selfKnown: boolean;
  /** 이 바인딩을 어디서 알았는지 */
  source: 'channels-file' | 'hook' | 'plugin' | 'convention';
  routed: EgRouted;
  /** 다른 세션이 가진 inbox — 세션 id 앞 8자(비밀 아님)·역할·살아 있는지(모르면 null) */
  owner?: { sid8: string; role: string | null; live: boolean | null };
  /** 배지에 세는 채널(own·shared·legacy-shared·unknown) */
  counted: boolean;
  /** since-last-turn-end = Stop 훅(--rearm)이 턴 끝마다 커서를 끝으로 옮겨요 → «지난 턴 끝 뒤에 온 것» */
  semantics: 'since-last-turn-end' | 'since-cursor';
  /** 커서(빈 줄 뺀 줄 수) — 모르면 null(U3: 배지 «?») */
  cursor: number | null;
  total: number | null;
  unread: number | null;
  /** 커서 뒤 항목이 링 상한을 넘어 셈이 하한 */
  capped: boolean;
  /** 줄 수 < 커서 — 회전 의심, 셈 모름 */
  rotated: boolean;
  /** inbox가 probe runaway 상한(기본 32 MiB)을 넘어 읽지 않았어요 — probe도 이 상태에선 아무것도 드러내지 않아요(stop-hook 사본만 이 상한이 있어요) */
  runaway: boolean;
  /**
   * inbox가 상한을 넘어 Mk42만 읽지 않았어요 — 상한이 없는 probe 사본(플러그인 훅)·모르는 probe(관례)라 probe는 그대로 드러내요.
   * 셈은 모름(«?»). 옛 데몬은 싣지 않아요(없으면 false)
   */
  tooLarge?: boolean;
  /** 1 MiB 넘는 줄(읽지 않고 셈만) */
  unparsedLarge: number;
  /** 커서 뒤 RelayUnreachable 수 — unread의 부분집합(두 번 세지 않아요) */
  failedSinceCursor: number | null;
  /** 최근 의미 있는 항목 ≤3(새것 먼저) */
  recent: EgMailItem[];
  out: EgChannelOut | null;
}

export interface EgChannelOut {
  outbox: string | null;
  /** outbox 줄 수 − 발신 커서. local-bridge는 커서가 메모리라 null */
  pending: number | null;
  cursorKind: 'file' | 'memory' | 'unknown';
  /** <id>-undelivered.jsonl 전체 줄 수 */
  undeliveredTotal: number | null;
  /** 이 세션(폴더 × 세션, 데몬 기준) 동안 새로 생긴 미전달 */
  undeliveredNew: number | null;
  /** outbox·undelivered가 상한(32 MiB)을 넘어 읽지 않았어요 — pending·undelivered가 null(«?»). 옛 데몬은 싣지 않아요 */
  tooLarge?: boolean;
  recentSent: EgSentItem[];
}

export type EgMailboxFlag =
  | 'cursor-unknown'
  | 'self-unknown'
  | 'rotated'
  | 'runaway'
  | 'capped'
  | 'unparsed-large'
  | 'plugin-shared'
  | 'convention-only'
  /** 레지스트리(.agent-sessions.json)를 못 읽었어요(거부·너무 큼·오류) — 이 세션의 소유를 몰라 셈이 «?»(probe는 읽어서 건너뛸 수 있어요) */
  | 'registry-unreadable'
  /** inbox가 상한을 넘어 Mk42만 읽지 않았어요(EgChannel.tooLarge) — probe는 그대로 드러내요 */
  | 'too-large'
  /** outbox·undelivered가 상한을 넘어 읽지 않았어요(EgChannelOut.tooLarge) */
  | 'out-too-large';

/** eg.mailbox 결과 — 부른 에이전트 창(폴더·세션은 데몬이 WindowInfo에서 정해요) */
export interface EgMailbox {
  folderPath: string | null;
  sessionId: string | null;
  /** yes = 이 세션이 소유한 inbox가 있음, shared = 라우팅 없이 같은 inbox를 나눠 씀, no = 좌석 없음(reason), unknown = 모름, unsupported = 이 에이전트는 체계 밖 */
  participation: 'yes' | 'shared' | 'no' | 'unknown' | 'unsupported';
  reason: EgSeatReason | null;
  channels: EgChannel[];
  totals: {
    /** 센 채널의 합 — 하나라도 모르면 null(«?») */
    unread: number | null;
    capped: boolean;
    failedSinceCursor: number | null;
    pendingOut: number | null;
    undeliveredNew: number | null;
    /** 보낸 것 배지 = pendingOut + undeliveredNew(아는 것만 더해요, 둘 다 모르면 null) */
    sentBadge: number | null;
  };
  /** 최근 받은 것 ≤3(센 채널 전체, 새것 먼저) */
  recent: EgMailItem[];
  /** 최근 보낸 것 ≤3 */
  recentSent: EgSentItem[];
  flags: EgMailboxFlag[];
  computedAt: string;
}

/** 데몬 → 그 창 `eg.mailboxChanged` — eg.mailbox를 부른 창에만(바뀐 것만, 1초에 한 번까지) */
export interface EgMailboxChanged {
  mailbox: EgMailbox;
}

/** EG 보드 id 모양('own' 또는 board.json joins[].id 또는 탐지 det-<hex>) */
export const EG_BOARD_ID_RE = /^(?:own|det-[0-9a-f]{8}|[a-z0-9][a-z0-9._-]{0,31})$/;

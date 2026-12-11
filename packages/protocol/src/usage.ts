// 사용량 탭(D57) — 데몬이 에이전트 기록(~/.claude·~/.codex·~/.gemini)을 읽어 모은 토큰 사용량, 마지막으로 확인된 잔여량·리셋 시각, 리셋권.
// 모든 수는 기록에서 읽은 그대로예요(추정은 이름에 estimated). 대화 본문·자격 증명·계정 식별자는 싣지 않아요.
import type { AgentKind } from './types.ts';

/**
 * 토큰 수 — 에이전트마다 기록 방식이 달라 데몬이 같은 뜻으로 맞춰 둬요.
 * input = 캐시에서 읽지 않은 입력(Codex는 input − cached_input), cacheRead = 캐시 읽기, cacheWrite = 캐시 쓰기,
 * output = 출력(생각 포함), reasoning = output 중 생각(추론) 몫, requests = 모델 호출 수.
 * «처리 토큰»(processed) = input + cacheRead + cacheWrite + output.
 */
export interface UsageTokens {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  requests: number;
}

/** 한도 창 종류: fiveHour = 5시간, weekly = 주간 전체, weeklyScoped = 모델·그룹 한정 주간, other = 그 밖(창 길이로 표시) */
export type UsageWindowKind = 'fiveHour' | 'weekly' | 'weeklyScoped' | 'other';

export interface UsageWindow {
  kind: UsageWindowKind;
  /** 한정 대상(모델 이름 «Fable», Antigravity 그룹 «Gemini Models» 등) — 화면에 그대로 */
  scope?: string;
  /** 0~100(소수 가능) */
  usedPercent: number;
  /** ISO-8601. 모르면 없음 */
  resetsAt?: string;
  windowMinutes?: number;
}

/** 리셋권(한도 초기화권) — 보여 주기만 해요. 쓰기(소비)는 Mark42가 하지 않아요 */
export interface UsageResetCredits {
  available: number;
  /** 가장 빨리 만료되는 리셋권의 만료 시각(ISO) */
  nextExpiresAt?: string;
  /** 서버가 준 제목(있을 때만, 앞 80자) */
  titles?: string[];
}

/**
 * 잔여량의 출처: claudeCache = Claude Code가 ~/.claude.json에 남긴 마지막 사용량 조회 결과, codexRollout = Codex 기록 파일의 마지막 한도 스냅숏,
 * codexAccount = codex app-server account/rateLimits/read(Codex 자체 로그인으로 서버 조회), agyUsage = `agy usage --json`(agy 자체 로그인으로 서버 조회),
 * claudeAccount = Claude Code CLI의 get_usage 제어 요청(Claude Code 자체 로그인으로 서버 조회 — 턴 없음, 토큰을 읽지 않아요)
 */
export type QuotaSource = 'claudeCache' | 'codexRollout' | 'codexAccount' | 'agyUsage' | 'claudeAccount';

export interface AgentQuota {
  agent: AgentKind;
  source: QuotaSource;
  /** 이 값을 확인한 시각(ISO) — 화면은 «N분 전 확인»으로 보여요 */
  observedAt?: string;
  /** 플랜·등급(prolite·default_claude_max_5x 등) */
  plan?: string;
  windows: UsageWindow[];
  /** 리셋권 — 모르면 없음(«확인 안 됨»), 0개면 available 0 */
  resetCredits?: UsageResetCredits;
  /** Codex 크레딧 잔액·Claude 추가 사용량처럼 한도 밖 결제 상태(있을 때만) */
  extra?: { kind: 'credits' | 'extraUsage'; enabled?: boolean; balance?: string; usedPercent?: number };
  /** 데몬 판단: 어떤 창의 resetsAt이 지났거나 확인한 지 오래됐어요(값을 그대로 믿지 말 것) */
  stale: boolean;
  /** 마지막 새로고침 실패 한 줄(영어, 자격 증명 없음) */
  error?: string;
}

/** 묶음 하나(에이전트·프로젝트·세션·워크플로우·모델·날짜별 합계) */
export interface UsageBucket {
  /** 묶음 키(cwd·agent:sessionId·runId·모델 id·YYYY-MM-DD) */
  key: string;
  label?: string;
  agent?: AgentKind;
  tokens: UsageTokens;
  /** 기록에 있는 비용 추정(달러, Claude cost-state 등) — 없으면 없음 */
  estimatedCostUsd?: number;
  firstAt?: string;
  lastAt?: string;
}

/** 에이전트별 합계 — 서브에이전트·워크플로우 몫(tokens에 포함된 값)을 기간 전체로 같이 실어요(목록 상한과 상관없는 정확한 비중용) */
export interface UsageAgentBucket extends UsageBucket {
  agent: AgentKind;
  /** 서브에이전트·워크플로우 agent 몫(sub) — 옛 데몬이면 없음 */
  subagentTokens?: UsageTokens;
  /** 그중 워크플로우 agent 몫(run_id 있음) — 옛 데몬이면 없음 */
  workflowTokens?: UsageTokens;
}

export interface UsageProjectBucket extends UsageBucket {
  /** 정규화 경로 */
  cwd: string;
  /** 등록된 Mark42 폴더(그 폴더 또는 그 아래 경로)면 그 폴더 id */
  folderId?: string;
}

export interface UsageSessionBucket extends UsageBucket {
  agent: AgentKind;
  sessionId: string;
  cwd?: string;
  /** 서브에이전트·워크플로우 agent 몫(tokens에 포함된 값) */
  subagentTokens?: UsageTokens;
}

export interface UsageWorkflowBucket extends UsageBucket {
  agent: AgentKind;
  runId: string;
  sessionId: string;
  cwd?: string;
  agentCount?: number;
  durationMs?: number;
  status?: 'completed' | 'killed' | 'failed' | 'running';
}

/** 한도에 걸린 기록(같은 한도·같은 리셋 시각은 한 번) */
export interface UsageLimitEvent {
  agent: AgentKind;
  /** 걸린 시각(ISO) */
  at: string;
  kind: UsageWindowKind;
  resetsAt?: string;
}

/** 플랜 기간(Codex 기록의 plan_type 변화) */
export interface UsagePlanPeriod {
  agent: AgentKind;
  plan: string;
  from: string;
  to: string;
}

/** 한도 창 사용률의 시간 변화(소진 예상용) — 같은 창(kind·scope·resetsAt)의 확인값들 */
export interface UsageQuotaSeries {
  agent: AgentKind;
  kind: UsageWindowKind;
  scope?: string;
  resetsAt?: string;
  /** [ISO 시각, 사용률%] — 시간순 */
  points: [string, number][];
}

export interface UsageSummaryParams {
  /** 이 시간 안의 사용량(기본 7일, 최대 90일) */
  sinceMs?: number;
  agent?: AgentKind;
  /** 목록(세션·워크플로우·프로젝트) 상한(기본 30, 최대 200) */
  limit?: number;
}

export interface UsageIndexing {
  /** 처음 훑기(과거 기록 전체)가 끝났어요 — 아니면 합계가 아직 모자라요 */
  done: boolean;
  filesDone: number;
  filesTotal: number;
  /** 에이전트별 마지막 오류 한 줄(영어) */
  errors?: Partial<Record<AgentKind, string>>;
}

export interface UsageSummary {
  generatedAt: string;
  sinceMs: number;
  indexing: UsageIndexing;
  /** 에이전트별 합계(기간 안) */
  agents: UsageAgentBucket[];
  quotas: AgentQuota[];
  /** 날짜(로컬 YYYY-MM-DD)별·에이전트별 — 차트용 */
  daily: (UsageBucket & { day: string; agent: AgentKind })[];
  /** 로컬 시각(0~23)별 처리 토큰 — 에이전트별 24칸 */
  hourOfDay: { agent: AgentKind; processed: number[] }[];
  projects: UsageProjectBucket[];
  sessions: UsageSessionBucket[];
  workflows: UsageWorkflowBucket[];
  models: (UsageBucket & { agent: AgentKind; model: string })[];
  limitEvents: UsageLimitEvent[];
  planHistory: UsagePlanPeriod[];
  quotaSeries: UsageQuotaSeries[];
}

export interface UsageRefreshParams {
  /** 없으면 서버 조회가 되는 에이전트 모두(Claude CLI get_usage·Codex app-server·agy). 각 에이전트 자체 로그인으로 물어요 */
  agent?: AgentKind;
  /**
   * true면 짧은 최소 간격(30초)만 지켜요 — false면 에이전트별 간격(지난 성공 기준: Claude 5분, 나머지 10분).
   * 통합 창이 탭을 열 때·탭이 보이는 동안 5분마다 false, 단추는 true
   */
  force?: boolean;
}

export interface UsageRefreshResult {
  quotas: AgentQuota[];
  /** 이번에 실제로 서버에 물은 에이전트(간격이 안 돼 건너뛴 것은 빠져요) */
  refreshed: AgentKind[];
}

export function zeroUsageTokens(): UsageTokens {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, requests: 0 };
}

export function addUsageTokens(into: UsageTokens, t: UsageTokens | undefined): UsageTokens {
  if (!t) return into;
  into.input += t.input;
  into.cacheRead += t.cacheRead;
  into.cacheWrite += t.cacheWrite;
  into.output += t.output;
  into.reasoning += t.reasoning;
  into.requests += t.requests;
  return into;
}

/** 처리 토큰 = input + cacheRead + cacheWrite + output */
export function processedTokens(t: UsageTokens): number {
  return t.input + t.cacheRead + t.cacheWrite + t.output;
}

/** 캐시 적중률 = cacheRead / (input + cacheRead + cacheWrite). 입력이 없으면 undefined */
export function cacheHitRatio(t: UsageTokens): number | undefined {
  const denom = t.input + t.cacheRead + t.cacheWrite;
  return denom > 0 ? t.cacheRead / denom : undefined;
}

export const USAGE_DEFAULT_SINCE_MS = 7 * 24 * 60 * 60 * 1000;
export const USAGE_MAX_SINCE_MS = 90 * 24 * 60 * 60 * 1000;
export const USAGE_DEFAULT_LIMIT = 30;
export const USAGE_MAX_LIMIT = 200;

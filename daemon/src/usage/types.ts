// 사용량 수집(D57) 공용 계약 — 에이전트별 스캐너(claudeUsage·codexUsage·antigravityUsage)와 잔여량 리더가 이 모양으로 저장소(store.ts)에 써요.
// 에이전트 홈은 읽기만 해요. 대화 본문·프롬프트·자격 증명·계정 식별자(이메일·org uuid)는 저장소에도 로그에도 넣지 않아요 — 수·id·경로·모델 이름만.
import type { AgentKind, AgentQuota, UsageTokens, UsageWindowKind } from '@mark42/protocol';
import type { UsageStore } from './store.ts';

/** 시간(정시) 단위 묶음 한 줄 — 같은 키는 저장소가 더해요 */
export interface UsageHourRow {
  agent: AgentKind;
  /** epoch ms(어느 시각이든 — 저장소가 정시로 내려요) */
  at: number;
  /**
   * 뿌리 세션 id — 서브에이전트·워크플로우 agent·Codex 하위 스레드·Antigravity 하위 대화는 부모(맨 위) 세션 id로 적어요.
   * 그래야 «세션별»에 서브에이전트 몫이 들어가요(sub로 따로 셀 수 있어요).
   */
  sessionId: string;
  /** Claude 워크플로우 실행 id(wf_…) — 아니면 없음 */
  runId?: string;
  /** 서브에이전트·워크플로우 agent·하위 스레드에서 쓴 것 */
  sub?: boolean;
  /** 모델 id(뒤의 [1m] 같은 꼬리는 빼고) */
  model?: string;
  /** 정규화 경로(작업 폴더) */
  cwd?: string;
  tokens: UsageTokens;
}

export interface UsageSessionMeta {
  agent: AgentKind;
  /** 뿌리 세션 id */
  sessionId: string;
  cwd?: string;
  /** 화면용 제목(앞 120자) — 없으면 없음 */
  title?: string;
  /** 이 세션에서 본 가장 이른·늦은 기록(epoch ms) */
  firstAt?: number;
  lastAt?: number;
  /** 기록에 있는 비용 추정(달러, Claude cost-state 마지막 값) */
  costUsd?: number;
}

export interface UsageWorkflowMeta {
  agent: AgentKind;
  runId: string;
  /** 뿌리 세션 id */
  sessionId: string;
  cwd?: string;
  name?: string;
  agentCount?: number;
  durationMs?: number;
  startedAt?: number;
  status?: 'completed' | 'killed' | 'failed' | 'running';
}

export interface UsageLimitHit {
  agent: AgentKind;
  kind: UsageWindowKind;
  /** 걸린 시각(epoch ms) */
  at: number;
  /** 풀리는 시각(epoch ms) — 같은 kind·resetsAt은 한 번만 세요 */
  resetsAt?: number;
}

/** 파일·DB 하나를 어디까지 읽었는지(저장소에 남아 데몬을 다시 띄워도 이어 읽어요) */
export interface UsageCursor {
  size: number;
  mtimeMs: number;
  /** 다 읽은 바이트 수(줄 경계) */
  offset: number;
  /** 스캐너 전용 작은 상태(최근 메시지 id·직전 누계 등) — JSON으로 저장돼요. 크게 두지 마요(수 KB 이하) */
  state?: unknown;
}

export interface UsageScanProgress {
  filesDone: number;
  filesTotal: number;
}

export interface UsageScanContext {
  store: UsageStore;
  now: number;
  /** 전체 패스 진행 — 처음 훑기 표시용 */
  progress(p: UsageScanProgress): void;
  /** 이벤트 루프를 잠깐 놓아줘요(큰 파일·많은 파일 사이마다 불러요) */
  yieldNow(): Promise<void>;
  /** 멈춰야 하면 true(데몬 종료) */
  readonly aborted: boolean;
  log(m: string): void;
}

/** 에이전트 하나의 사용량 스캐너 — 바뀐 파일만 덧붙은 부분부터 읽어 저장소에 더해요 */
export interface UsageScanner {
  readonly agent: AgentKind;
  /** 증분 훑기. 같은 스캐너는 한 번에 하나만 불려요(서비스가 보장) */
  scan(ctx: UsageScanContext): Promise<void>;
  /** 싼 변화 감지 서명(디렉터리·파일 stat 정도) — 바뀌면 서비스가 scan을 불러요 */
  fingerprint(): Promise<string>;
  /**
   * 저장소를 새로 만들었을 때(깨진 색인 복구) 서비스가 불러요 — 옛 저장소를 비추던 메모리 상태(stamp·전체 훑기 시각 등)를 버려요.
   * 그래야 새 저장소에 커서가 없는 파일을 «안 바뀜»으로 건너뛰지 않아요
   */
  reset?(): void;
}

/** 에이전트 하나의 잔여량 리더 */
export interface QuotaReader {
  readonly agent: AgentKind;
  /** 네트워크 없이 마지막으로 남은 값(Claude ~/.claude.json, Codex 기록 파일). 없으면 undefined */
  passive(): Promise<AgentQuota | undefined>;
  /**
   * 에이전트 자체 로그인으로 서버에 다시 묻기(Claude Code CLI get_usage 제어 요청, Codex app-server account/rateLimits/read, `agy usage --json`)
   * — 사용자가 허용한 2단계(D57). 조회 경로가 없는 에이전트는 없음. 리셋권을 쓰는 요청은 절대 보내지 않아요.
   */
  refresh?(): Promise<AgentQuota>;
}

/** cursorKeyPages 한 번에 읽는 키 수 */
export const CURSOR_KEY_PAGE = 500;

/**
 * 접두사가 같은 커서 키를 몇백 개씩 — 사이마다 이벤트 루프를 놓아줘요(커서는 수천 개예요).
 * 키 순서로 이어 읽어서 도는 중에 지워도(deleteCursor) 건너뛰거나 두 번 나오지 않아요
 */
export async function* cursorKeyPages(ctx: Pick<UsageScanContext, 'store' | 'yieldNow'>, prefix: string, page = CURSOR_KEY_PAGE): AsyncGenerator<string[], void, undefined> {
  let after: string | undefined;
  while (true) {
    const keys = ctx.store.cursorKeys(prefix, after, page);
    if (keys.length === 0) return;
    yield keys;
    if (keys.length < page) return;
    after = keys[keys.length - 1];
    await ctx.yieldNow();
  }
}

/** 모델 id 정리 — `claude-opus-5-5[1m]` → `claude-opus-5-5`, `<synthetic>`은 버려요 */
export function cleanModel(m: string | undefined): string | undefined {
  if (!m) return undefined;
  const s = m.replace(/\[[^\]]*\]$/, '').trim();
  if (!s || s === '<synthetic>') return undefined;
  return s.length > 80 ? s.slice(0, 80) : s;
}

/** 정시로 내린 epoch hour */
export function hourOf(ms: number): number {
  return Math.floor(ms / 3_600_000);
}

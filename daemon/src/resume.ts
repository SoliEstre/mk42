// 고정 세션 재개 (WBS 3.2) + 부팅 재개 모드 골격 (WBS 3.6, D28).
import { execFile } from 'node:child_process';
import {
  AGENT_ROLES,
  CAPABILITY_OPEN_PIPELINE,
  type AgentKind,
  type AgentSettings,
  type PinnedSession,
  type ResumeMode,
  type ResumePromptChoice,
  type ResumeSessionsResult,
  type WindowOpenParams,
  type WindowOpenResult,
} from '@mark42/protocol';
import {
  FOCUS_HOLD_MS,
  FOCUS_RELAUNCH_MAX_MS,
  KEYS_HOLD_MAX_MS,
  SPAWN_HOLD_MAX_MS,
  type ForegroundLane,
  type LaneOwner,
  type LaneRelease,
} from './foregroundLane.ts';
import type { LiveSession } from './indexers/types.ts';
import { errMsg, type Logger } from './log.ts';

/** 띄운 창의 hello를 기다리는 시간(잰 값: 처음 11.2초, 그다음 3.6~4.6초) — 지나면 그 창은 결과만 뒤에서 기다리고 다음 창으로 */
export const HELLO_TIMEOUT_MS = 30_000;
/** hello 뒤 'panel' 단계를 기다리는 시간(보통 0.5~1.5초) — 지나면 다음 창으로 */
export const READY_AFTER_HELLO_TIMEOUT_MS = 10_000;
/** 'panel' 뒤에도 창 띄우기 공유 차례를 잠깐 더 들어요 — 패널을 여는 창이 스스로 앞으로 나오는 것(URI 열기)까지 */
export const PANEL_FOCUS_GRACE_MS = 500;
/** 띄운 뒤 공유 차례를 다시 맞출 때 hello·패널·grace 기다림 위에 더하는 여유 */
const SPAWN_HOLD_MARGIN_MS = 5_000;

/** 진행 창 목록(launchProgress.ts LaunchBatch)에 알리는 쪽 — resume.ts는 이걸로만 알려요 */
export interface ResumeProgress {
  launching(pinId: string): void;
  launched(pinId: string, r: { status: 'launched' | 'focused'; slotId?: string; requestId?: string }): void;
  failed(pinId: string, detail: string): void;
  skipped(pinId: string, reason: ResumeSkip['reason'], detail?: string): void;
  /** 이 재개가 더 띄울 창이 없어요(창들의 끝은 hello·단계·결과로 따로 와요) */
  end(): void;
}

/** window.open에 덧붙이는 재개 정보 → agent.openSession 알림으로 가요. */
export interface OpenExtra {
  settings?: AgentSettings;
  prompt?: string;
  autoSend?: boolean;
  /** 설정 명령을 프롬프트 전송과 따로 적용(2026-12-07) — agent.openSession.applySettings */
  applySettings?: boolean;
}

/** openWindow 내부 결과 — agent.openSession을 보냈거나 대기열에 넣었으면 그 requestId */
export type OpenOutcome = WindowOpenResult & { requestId?: string };

export interface ResumeResultReport {
  ok: boolean;
  detail?: string;
}

export interface ResumeDeps {
  pinned(): readonly PinnedSession[];
  /** 그 에이전트의 살아 있는 세션 (인덱서 live()) */
  live(agent: AgentKind): Promise<LiveSession[]>;
  /** 연결된 Mark42 에이전트 창이 이미 그 세션을 들고 있는지 (Codex live()는 다른 프로세스 스레드를 못 봐요) */
  held?(agent: AgentKind, sessionId: string): boolean;
  /**
   * 그 세션을 든 Mark42 창을 앞으로 가져와요(세션 재개 — 이미 열린 세션은 프롬프트 없이 그 창만). 창이 있었으면 true.
   * Promise면 앞으로 가져오기(exe 다시 실행)가 끝날 때 풀려요 — 'focus' 차례는 그때부터 FOCUS_HOLD_MS 더 들어요.
   * 부팅 재개는 쓰지 않아요.
   */
  focus?(agent: AgentKind, sessionId: string): boolean | Promise<boolean>;
  /**
   * 그 세션을 든 Mark42 창이 있는지만(앞으로 가져오지 않아요). 있으면 세션 재개의 사전 확인은 이걸로 «open»을 정하고,
   * 앞으로 가져오기(focus)는 차례(turn)를 받은 뒤에 해요 — 다른 재개가 키를 보내는 중에 포커스를 뺏지 않게(2026-12-07 검토).
   * 없으면 예전처럼 사전 확인 때 바로 focus.
   */
  windowHolds?(agent: AgentKind, sessionId: string): boolean;
  /**
   * 데몬 전체에서 한 번에 하나씩 — 창을 띄우거나 앞으로 가져오기 전에 차례를 받고, 끝나면 돌려줘요(돌려줄 함수를 줘요).
   * 재개가 겹치면(«모두 지금 재개» 중 카드 «지금 재개», 부팅 재개 중) 새 창이 앞 창의 키 보내기 도중에 포커스를 뺏어서요.
   * 전경 차례(lane)가 있으면 띄우기 차례를 다 돈 뒤(마지막 창의 'panel') 돌려줘요 — 결과 보고까지 붙잡지 않아요(창끼리는 lane이 지켜요).
   */
  turn?(): Promise<() => void>;
  /**
   * 데몬 전체의 전경 차례(foregroundLane.ts, 2026-12-11) — 창 띄우기는 공유 'spawn'(패널 + 0.5초까지), 재개가 창을 앞으로 가져오기는 독점 'focus',
   * 옛 창(CAPABILITY_OPEN_PIPELINE 없음)의 키 입력은 데몬이 대신 독점 'keys'를 들고 결과 보고까지 기다려요.
   */
  lane?: ForegroundLane;
  /**
   * 그 슬롯 창의 hello를 기다려요(이미 붙어 있으면 바로) — 창 기능(capabilities)을 줘요, 시간 초과면 undefined.
   * 없으면 옛 방식(기다릴 창은 결과 보고까지).
   */
  waitHello?(slotId: string, timeoutMs: number): Promise<{ capabilities?: readonly string[] } | undefined>;
  /** 그 요청의 window.openProgress가 stage(또는 그 뒤 단계·결과 보고)에 닿을 때까지 — 닿았으면 true, 시간 초과면 false */
  waitStage?(requestId: string, stage: 'panel', timeoutMs: number): Promise<boolean>;
  /** 진행 창 목록(ITEM 2) — 사전 확인 직후, 차례를 받기 전에 한 번 불러요 */
  progress?(entries: { pin: PinnedSession; skip?: ResumeSkip }[]): ResumeProgress | undefined;
  /** 시험용 상수 바꾸기 */
  helloTimeoutMs?: number;
  readyAfterHelloTimeoutMs?: number;
  panelFocusGraceMs?: number;
  focusHoldMs?: number;
  now?: () => number;
  /** 그 세션의 지금 설정(인덱서가 본 Codex 모델·추론 강도) — 같은 값은 다시 고르지 않아요(Codex 슬래시 메뉴의 «최근» 항목 오선택 방지) */
  currentSettings?(pin: PinnedSession): Promise<{ model?: string; effort?: string } | undefined>;
  open(params: WindowOpenParams, extra: OpenExtra): Promise<OpenOutcome>;
  /**
   * 그 창의 window.reportResult를 기다려요(시간 초과면 undefined).
   * 자동 전송은 전경 포커스가 필요해서(D11), 한 창이 보내기를 끝낸 뒤 다음 창을 띄워요.
   */
  waitResult?(requestId: string, timeoutMs: number): Promise<ResumeResultReport | undefined>;
  /** 기본 120초 */
  resultTimeoutMs?: number;
  log?: Logger;
  /** 창 사이 간격 — 한꺼번에 띄우면 메인 프로세스·확장 호스트가 몰려요 */
  gapMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface ResumeSkip {
  id: string;
  /**
   * open = 세션 재개에서 그 세션을 든 창을 앞으로 가져왔어요(부팅 재개는 alive). resuming = 지금 다른 재개가 그 세션을 띄우는 중.
   * alive = 살아 있음(세션 재개에서는 Mark42 창 밖 — 터미널 CLI 등, 가져올 창이 없어요)
   */
  reason: 'alive' | 'open' | 'resuming' | 'not-found' | 'live-check-failed' | 'launch-failed';
  detail?: string;
}
export interface ResumeOutcome {
  started: string[];
  skipped: ResumeSkip[];
}

export interface ResumeRun {
  /** 사전 확인(살아 있음·창이 들고 있음)을 통과해 열 차례인 항목 */
  planned: Promise<string[]>;
  /** 사전 확인에서 건너뛴 항목(planned와 같은 때) — 띄우는 중에 생긴 건너뜀은 done에만 */
  preSkipped: Promise<ResumeSkip[]>;
  /** 전부 끝났을 때(창마다 보고를 기다린 뒤) */
  done: Promise<ResumeOutcome>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** 재개의 'focus' 차례 이름을 겹치지 않게 */
let focusSeq = 0;

/**
 * 세션을 연 뒤 보낼 설정 명령이 있을 법한지 — 있으면 창이 키를 보내는 동안(전경 포커스, D11) 다음 창을 띄우지 않고 결과 보고를 기다려요.
 * Claude: ultracode 또는 effort(`/effort …`, 모델은 새 세션에만이라 재개와 무관). Codex: 모델·추론 강도. Antigravity: 되살리는 설정 없음(D56).
 * 정확한 명령은 확장(agentPlan)이 정해요 — 여기서는 기다릴지만 가늠해요(모르는 에이전트는 기다려요).
 */
export function hasSettingsToApply(agent: AgentKind, settings: AgentSettings | undefined): boolean {
  const s = (settings ?? {}) as Record<string, unknown>;
  const set = (k: string) => typeof s[k] === 'string' && (s[k] as string).trim() !== '';
  switch (agent) {
    case 'claude':
      return s.ultracode === true || set('effort');
    case 'codex':
      return set('model') || set('reasoningEffort');
    case 'antigravity':
      return false;
    default:
      return true;
  }
}

export interface ResolvedSessionPrompt {
  /** 보낼 프롬프트(없으면 열기만) */
  prompt?: string;
  /** 고른 프롬프트를 찾지 못했을 때(로그용) */
  note?: string;
}

/**
 * resume.sessions 항목의 프롬프트를 레지스트리 기록에서 풀어요. 'default' = sessionPromptDefault(없거나 ''면 프롬프트 없음),
 * {id} = 그 세션 재개 프롬프트, 'none' = 프롬프트 없음. 찾지 못한 id는 프롬프트 없음 + note. 빈 문장도 프롬프트 없음.
 */
export function resolveSessionPrompt(pin: PinnedSession, choice: ResumePromptChoice): ResolvedSessionPrompt {
  if (choice === 'none') return {};
  const id = choice === 'default' ? pin.sessionPromptDefault : choice.id;
  if (!id) return {};
  const found = Array.isArray(pin.sessionPrompts) ? pin.sessionPrompts.find((x) => x && x.id === id) : undefined;
  if (!found || typeof found.text !== 'string') {
    return { note: `${choice === 'default' ? 'default ' : ''}session prompt ${id} not found; opening without a prompt` };
  }
  if (found.text.trim() === '') return {};
  return { prompt: found.text };
}

/** 사전 확인을 통과해 띄울 항목 하나 */
interface ResumeLaunch {
  pin: PinnedSession;
  extra: OpenExtra;
  /**
   * 키를 보낼 창 — 옛 창은 결과 보고를 기다린 뒤 다음 창, 파이프라인 창(CAPABILITY_OPEN_PIPELINE)은 'panel' 단계 뒤 다음 창
   * (키 입력 묶음은 창이 전경 차례로 독점해요). 아니면 간격만 두고 바로 다음 창
   */
  wait: boolean;
}

type ResumeKind = 'boot' | 'session';

interface ResumeTarget {
  pin: PinnedSession;
  launch: ResumeLaunch;
}

/**
 * 공통 실행: 사전 확인(살아 있음·창이 들고 있음) → planned → 하나씩 띄우기(간격, 키를 보낼 창은 'panel' 단계 또는 옛 창이면 보고를 기다림).
 * 띄우기를 다 돌면 재개 차례를 돌려주고, done은 창마다 결과 보고(또는 시간 초과)까지 기다려요.
 * kind 'session'은 이미 Mark42 창에 열린 세션을 그 창만 앞으로 가져오고 'open'으로 건너뛰어요(프롬프트는 보내지 않아요).
 */
function runTargets(deps: ResumeDeps, kind: ResumeKind, targets: ResumeTarget[], preSkips: ResumeSkip[]): ResumeRun {
  let resolvePlanned: (ids: string[]) => void = () => undefined;
  const planned = new Promise<string[]>((r) => {
    resolvePlanned = r;
  });
  let resolvePre: (s: ResumeSkip[]) => void = () => undefined;
  const preSkipped = new Promise<ResumeSkip[]>((r) => {
    resolvePre = r;
  });
  /** 차례를 받은 뒤 앞으로 가져올 창(사전 확인에서 «open»으로 정한 세션) */
  const focusLater: PinnedSession[] = [];
  /**
   * 세션 재개 사전 확인: 그 세션을 든 창이 있으면 건너뛸 이유를, 아니면 undefined. 창을 앞으로 가져오는 건 차례를 받은 뒤로 미뤄요
   * (windowHolds가 있을 때 — 없으면 바로).
   */
  const openSkip = async (pin: PinnedSession): Promise<ResumeSkip | undefined> => {
    if (deps.windowHolds) {
      if (deps.windowHolds(pin.agent, pin.sessionId)) {
        focusLater.push(pin);
        return { id: pin.id, reason: 'open' };
      }
    } else if (await deps.focus?.(pin.agent, pin.sessionId)) {
      deps.log?.info(`resume ${pin.id}: session ${pin.sessionId} is open in a Mark42 window; brought it to the front`);
      return { id: pin.id, reason: 'open' };
    }
    return heldSkip(pin);
  };
  const heldSkip = (pin: PinnedSession): ResumeSkip | undefined => {
    if (deps.held?.(pin.agent, pin.sessionId)) {
      deps.log?.info(`resume ${pin.id}: session ${pin.sessionId} is already being resumed, skipped`);
      return { id: pin.id, reason: 'resuming', detail: 'already being resumed' };
    }
    return undefined;
  };
  /**
   * 그 세션을 든 창을 앞으로 가져와요(있었으면 true). 전경 차례가 있으면 독점 'focus'를 먼저 받아요 — 다른 창(앞선 재개 포함)이 키를
   * 보내는 중에 포커스를 뺏지 않게. 앞으로 가져오기(exe 다시 실행)가 끝날 때까지 들고, 그 뒤 FOCUS_HOLD_MS 더 들다가 풀어요
   * (그 창이 앞으로 나오는 동안). 다시 실행이 FOCUS_RELAUNCH_MAX_MS를 넘기면 상한에서 풀려요.
   */
  const focusGuarded = async (pin: PinnedSession): Promise<boolean> => {
    if (!deps.focus) return false;
    if (deps.windowHolds && !deps.windowHolds(pin.agent, pin.sessionId)) return false;
    const hold = deps.lane ? await deps.lane.acquireExclusive('focus', { requestId: `focus:${pin.id}:${++focusSeq}` }, FOCUS_RELAUNCH_MAX_MS) : undefined;
    let ok = false;
    try {
      ok = await deps.focus(pin.agent, pin.sessionId);
    } finally {
      if (hold) {
        if (ok) setTimeout(hold, deps.focusHoldMs ?? FOCUS_HOLD_MS).unref?.();
        else hold();
      }
    }
    return ok;
  };
  /** 띄우는 중(차례를 받은 뒤)의 다시 확인 — 앞 창을 기다리는 사이 다른 경로(hub 클릭)로 열렸을 수 있어요 */
  const openSkipNow = async (pin: PinnedSession): Promise<ResumeSkip | undefined> => {
    if (await focusGuarded(pin)) {
      deps.log?.info(`resume ${pin.id}: session ${pin.sessionId} is open in a Mark42 window; brought it to the front`);
      return { id: pin.id, reason: 'open' };
    }
    return heldSkip(pin);
  };
  const done = (async (): Promise<ResumeOutcome> => {
    const out: ResumeOutcome = { started: [], skipped: [...preSkips] };
    const liveCache = new Map<AgentKind, Promise<LiveSession[]>>();
    const liveOf = (agent: AgentKind) => {
      let p = liveCache.get(agent);
      if (!p) {
        p = deps.live(agent);
        liveCache.set(agent, p);
      }
      return p;
    };
    const go: ResumeLaunch[] = [];
    for (const { pin, launch } of targets) {
      if (kind === 'session') {
        // Mark42 창에 열린 세션은 live()에도 보여요 — 창을 앞으로 가져오는 확인이 먼저예요
        const skip = await openSkip(pin);
        if (skip) {
          out.skipped.push(skip);
          continue;
        }
      }
      let live: LiveSession[];
      try {
        live = await liveOf(pin.agent);
      } catch (e) {
        deps.log?.warn(`resume ${pin.id}: live check failed: ${errMsg(e)}`);
        out.skipped.push({ id: pin.id, reason: 'live-check-failed', detail: errMsg(e) });
        continue;
      }
      if (live.some((l) => l.agent === pin.agent && l.sessionId === pin.sessionId)) {
        deps.log?.info(`resume ${pin.id}: session ${pin.sessionId} already alive, skipped`);
        out.skipped.push(kind === 'session' ? { id: pin.id, reason: 'alive', detail: 'running outside a Mark42 window' } : { id: pin.id, reason: 'alive' });
        continue;
      }
      if (kind === 'boot' && deps.held?.(pin.agent, pin.sessionId)) {
        deps.log?.info(`resume ${pin.id}: session ${pin.sessionId} is held by a Mark42 window, skipped`);
        out.skipped.push({ id: pin.id, reason: 'alive', detail: 'held by a Mark42 window' });
        continue;
      }
      go.push(launch);
    }
    resolvePre([...out.skipped]);
    resolvePlanned(go.map((l) => l.pin.id));
    if (go.length === 0 && focusLater.length === 0) return out;

    // 진행 창 목록 — 차례를 기다리는 재개도 «대기 중»으로 보이게 차례 전에(사전 확인에서 건너뛴 항목도 그 이유로)
    let prog: ResumeProgress | undefined;
    try {
      const entries: { pin: PinnedSession; skip?: ResumeSkip }[] = [];
      for (const { pin } of targets) {
        if (go.some((l) => l.pin === pin)) entries.push({ pin });
        else {
          const skip = out.skipped.find((s) => s.id === pin.id);
          if (skip) entries.push({ pin, skip });
        }
      }
      prog = deps.progress?.(entries);
    } catch (e) {
      deps.log?.warn(`resume progress list failed: ${errMsg(e)}`);
    }
    const pending: Promise<void>[] = [];
    let release: (() => void) | undefined;
    try {
      // 다른 재개가 창을 띄우는 중이면 그 차례가 끝날 때까지 기다려요(창끼리의 포커스는 전경 차례가 지켜요)
      release = deps.turn ? await deps.turn() : undefined;
      for (const pin of focusLater) {
        if (await focusGuarded(pin)) deps.log?.info(`resume ${pin.id}: session ${pin.sessionId} is open in a Mark42 window; brought it to the front`);
        else deps.log?.info(`resume ${pin.id}: the window holding session ${pin.sessionId} went away before it could be brought to the front`);
      }
      await launchAll(go, out, prog, pending);
    } finally {
      release?.();
      try {
        prog?.end();
      } catch {
        // 진행 창 목록은 재개를 막지 않아요
      }
    }
    // 띄우기 차례는 돌려줬고, 창마다 결과 보고(또는 시간 초과)를 기다려요 — done·#resuming·로그는 예전과 같아요
    await Promise.all(pending);
    return out;
  })();
  async function launchAll(go: ResumeLaunch[], out: ResumeOutcome, prog: ResumeProgress | undefined, pending: Promise<void>[]): Promise<void> {
    const gap = deps.gapMs ?? 1000;
    const sleep = deps.sleep ?? defaultSleep;
    const now = deps.now ?? Date.now;
    const resultTimeout = deps.resultTimeoutMs ?? 120_000;
    const lane = deps.lane;
    const note = (f: () => void) => {
      try {
        f();
      } catch {
        // 진행 창 목록은 재개를 막지 않아요
      }
    };
    /** 그 창의 결과 보고를 기다려요(시간 초과도 로그만) */
    const report = async (pin: PinnedSession, requestId: string): Promise<void> => {
      if (!deps.waitResult) return;
      const rep = await deps.waitResult(requestId, resultTimeout).catch(() => undefined);
      if (!rep) deps.log?.warn(`resume ${pin.id}: no result within ${resultTimeout}ms, continuing`);
      else deps.log?.info(`resume ${pin.id}: window reported ok=${rep.ok} ${rep.detail ?? ''}`);
    };
    let launchedAny = false;
    let lastSpawnAt = -Infinity;
    for (const { pin, extra, wait } of go) {
      if (launchedAny && gap > 0) {
        // 전경 차례가 있으면 간격은 앞 창을 띄운 때부터(패널을 기다린 시간이 간격을 채워요), 없으면 예전처럼 창 사이마다
        const ms = lane ? Math.max(0, gap - (now() - lastSpawnAt)) : gap;
        if (ms > 0) await sleep(ms);
      }
      if (kind === 'session') {
        const skip = await openSkipNow(pin);
        if (skip) {
          out.skipped.push(skip);
          note(() => prog?.skipped(pin.id, skip.reason, skip.detail));
          continue;
        }
      } else if (deps.held?.(pin.agent, pin.sessionId)) {
        out.skipped.push({ id: pin.id, reason: 'alive', detail: 'held by a Mark42 window' });
        note(() => prog?.skipped(pin.id, 'alive', 'held by a Mark42 window'));
        continue;
      }
      note(() => prog?.launching(pin.id));
      // 창 띄우기 공유 차례 — 다른 창이 키를 보내는 중이면(또는 띄우는 창이 꽉 차면) 기다려요. requestId는 띄운 뒤에 채워요(그 창의 키 차례와 겹쳐도 막지 않게)
      const owner: LaneOwner = {};
      const hold: LaneRelease | undefined = lane ? await lane.acquireShared('spawn', owner, SPAWN_HOLD_MAX_MS) : undefined;
      let r: OpenOutcome;
      try {
        const sendExtra = await withoutCurrentSettings(deps, pin, extra);
        r = await deps.open({ folderPath: pin.folderPath, role: AGENT_ROLES[pin.agent], sessionId: pin.sessionId }, sendExtra);
      } catch (e) {
        hold?.();
        deps.log?.warn(`resume ${pin.id}: open failed: ${errMsg(e)}`);
        out.skipped.push({ id: pin.id, reason: 'launch-failed', detail: errMsg(e) });
        note(() => prog?.failed(pin.id, errMsg(e)));
        continue;
      }
      lastSpawnAt = now();
      if (r.requestId) owner.requestId = r.requestId;
      // 띄운 뒤부터 다시 맞춰요 — 상한이 띄우기 준비 시간을 먹어 창이 아직 부팅 중일 때 풀리지 않게(hello·패널·grace를 다 기다려도 남게)
      hold?.extend(
        (deps.helloTimeoutMs ?? HELLO_TIMEOUT_MS) +
          (deps.readyAfterHelloTimeoutMs ?? READY_AFTER_HELLO_TIMEOUT_MS) +
          (deps.panelFocusGraceMs ?? PANEL_FOCUS_GRACE_MS) +
          SPAWN_HOLD_MARGIN_MS,
      );
      try {
        launchedAny = true;
        out.started.push(pin.id);
        deps.log?.info(`resume ${pin.id}: ${r.status} slot=${r.slotId ?? '-'}`);
        note(() => prog?.launched(pin.id, { status: r.status, ...(r.slotId ? { slotId: r.slotId } : {}), ...(r.requestId ? { requestId: r.requestId } : {}) }));
        const requestId = r.requestId;
        if (!requestId) {
          // 그 세션을 이미 든 창을 앞으로만 — 기다릴 보고가 없어요
          hold?.();
          continue;
        }
        if (!deps.waitHello || !r.slotId) {
          // 옛 방식: 키를 보낼 창은 결과 보고까지
          hold?.();
          if (wait) await report(pin, requestId);
          continue;
        }
        const hello = await deps.waitHello(r.slotId, deps.helloTimeoutMs ?? HELLO_TIMEOUT_MS);
        if (!hello) {
          hold?.();
          deps.log?.warn(`resume ${pin.id}: no hello from slot ${r.slotId} within ${deps.helloTimeoutMs ?? HELLO_TIMEOUT_MS}ms, launching the next window`);
          pending.push(report(pin, requestId));
          continue;
        }
        if (!hello.capabilities?.includes(CAPABILITY_OPEN_PIPELINE)) {
          // 옛 확장(단계·키 차례를 모르는 창): 예전처럼 결과 보고까지 기다리되, 그동안 데몬이 대신 독점 'keys'를 들어요(다른 재개의 창이 끼어들지 않게)
          hold?.();
          if (wait) {
            // 키 차례는 KEYS_HOLD_MAX_MS까지만(옛 창의 키 입력은 hello 뒤 8초쯤이면 끝나요) — 보고는 그 뒤에도 resultTimeout까지 차례 밖에서 기다려요.
            // 결과 보고 시간(120초)만큼 들면 다른 재개의 파이프라인 창이 window.foregroundTurn을 45초에 포기하고 스스로 앞으로 나와요
            const keys = lane ? await lane.acquireExclusive('keys', { requestId }, Math.min(resultTimeout, KEYS_HOLD_MAX_MS)) : undefined;
            try {
              await report(pin, requestId);
            } finally {
              keys?.();
            }
          }
          continue;
        }
        // 파이프라인 창: 결과는 뒤에서 기다리고, 'panel'(패널 열림)에서 다음 창으로 — 공유 차례는 panel + 잠깐 뒤에 풀어요
        pending.push(report(pin, requestId));
        const readyMs = deps.readyAfterHelloTimeoutMs ?? READY_AFTER_HELLO_TIMEOUT_MS;
        const advance = deps.waitStage
          ? deps.waitStage(requestId, 'panel', readyMs).then(
              (ok) => {
                if (!ok) deps.log?.warn(`resume ${pin.id}: no 'panel' stage within ${readyMs}ms after hello, launching the next window`);
              },
              () => undefined,
            )
          : Promise.resolve();
        const grace = deps.panelFocusGraceMs ?? PANEL_FOCUS_GRACE_MS;
        void advance.then(() => (grace > 0 ? sleep(grace) : undefined)).then(
          () => hold?.(),
          () => hold?.(),
        );
        // 키를 보낼 창은 그 패널이 열린 뒤에 다음 창 — 키 입력 묶음 자체는 창이 window.foregroundTurn으로 독점해요
        if (wait) await advance;
      } catch (e) {
        // 띄운 뒤 기다리다 던지면(hello·단계 기다림 오류) 띄우기 차례가 상한까지 남지 않게
        hold?.();
        throw e;
      }
    }
  }
  // 사전 확인 전에 실패해도 planned가 매달리지 않게
  done.then(
    () => undefined,
    () => {
      resolvePlanned([]);
      resolvePre([]);
    },
  );
  return { planned, preSkipped, done };
}

/**
 * 부팅 재개(와 resume.runNow). pinnedIds가 있으면 그 항목만(enabled 무시, 수동 실행), 없으면 enabled 항목 전부. order 오름차순.
 * 프롬프트·autoSend는 부팅 재개 세트(resumePrompt·autoSend), 설정 명령은 autoSend와 상관없이 적용(applySettings, 2026-12-07).
 * 이미 살아 있는 세션·Mark42 창이 들고 있는 세션은 건너뛰어요(두 곳에서 열면 메시지가 섞여요, 보고서 4.5).
 * 창은 하나씩: 자동 전송이거나 적용할 설정이 있으면 그 창의 패널이 열린 뒤(옛 창이면 결과 보고 뒤) 다음 창을 띄워요.
 */
export function startResume(deps: ResumeDeps, pinnedIds?: string[]): ResumeRun {
  const all = [...deps.pinned()].sort((a, b) => a.order - b.order);
  const pre: ResumeSkip[] = [];
  let pins: PinnedSession[];
  if (pinnedIds) {
    const wanted = new Set(pinnedIds);
    pins = all.filter((p) => wanted.has(p.id));
    for (const id of pinnedIds) if (!all.some((p) => p.id === id)) pre.push({ id, reason: 'not-found' });
  } else {
    pins = all.filter((p) => p.enabled);
  }
  const targets = pins.map((pin): ResumeTarget => {
    const applySettings = true;
    return {
      pin,
      launch: {
        pin,
        extra: { settings: pin.settings, prompt: pin.resumePrompt, autoSend: pin.autoSend, applySettings },
        wait: pin.autoSend || (applySettings && hasSettingsToApply(pin.agent, pin.settings)),
      },
    };
  });
  return runTargets(deps, 'boot', targets, pre);
}

export function runResume(deps: ResumeDeps, pinnedIds?: string[]): Promise<ResumeOutcome> {
  return startResume(deps, pinnedIds).done;
}

export interface SessionResumeItem {
  pinnedId: string;
  prompt: ResumePromptChoice;
}

/**
 * 세션 재개(resume.sessions, 2026-12-07) — 받은 차례대로(통합 창의 카드 순서), enabled와 상관없이.
 * 프롬프트는 resolveSessionPrompt로 풀고, 있으면 보내요(autoSend = 프롬프트 있음 — 카드의 부팅 autoSend와 무관), 설정 명령은 늘 적용.
 * 이미 Mark42 창에 열린 세션은 그 창만 앞으로(open), 없는 id는 not-found. 같은 id가 두 번 오면 처음 것만.
 */
export function startSessionResume(deps: ResumeDeps, items: readonly SessionResumeItem[]): ResumeRun {
  const all = deps.pinned();
  const pre: ResumeSkip[] = [];
  const seen = new Set<string>();
  const targets: ResumeTarget[] = [];
  for (const item of items) {
    if (seen.has(item.pinnedId)) continue;
    seen.add(item.pinnedId);
    const pin = all.find((p) => p.id === item.pinnedId);
    if (!pin) {
      pre.push({ id: item.pinnedId, reason: 'not-found' });
      continue;
    }
    const r = resolveSessionPrompt(pin, item.prompt);
    if (r.note) deps.log?.warn(`resume ${pin.id}: ${r.note}`);
    const autoSend = r.prompt !== undefined;
    targets.push({
      pin,
      launch: {
        pin,
        extra: { settings: pin.settings, ...(autoSend ? { prompt: r.prompt } : {}), autoSend, applySettings: true },
        wait: autoSend || hasSettingsToApply(pin.agent, pin.settings),
      },
    });
  }
  return runTargets(deps, 'session', targets, pre);
}

/**
 * Codex 설정에서 세션의 지금 값과 같은 것을 빼요 — 같은 모델을 다시 고르면 슬래시 메뉴의 «최근» 항목(이름이 비슷한 다른 모델)이 먼저 골라질 수
 * 있고, 같은 강도는 고를 필요가 없어요. 모델을 바꾸면 강도는 그대로 둬요(모델을 고르면 그 모델 기본 강도로 바뀔 수 있어서).
 */
export function codexSettingsDelta(settings: AgentSettings | undefined, current: { model?: string; effort?: string } | undefined): AgentSettings | undefined {
  if (!settings || !current) return settings;
  const s = { ...(settings as Record<string, unknown>) };
  const same = (a: unknown, b: string | undefined) => typeof a === 'string' && typeof b === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase() && b.trim() !== '';
  const modelSame = same(s.model, current.model);
  if (modelSame) delete s.model;
  const modelSent = typeof s.model === 'string' && s.model.trim() !== '';
  if (!modelSent && same(s.reasoningEffort, current.effort)) delete s.reasoningEffort;
  return s as AgentSettings;
}

async function withoutCurrentSettings(deps: ResumeDeps, pin: PinnedSession, extra: OpenExtra): Promise<OpenExtra> {
  if (pin.agent !== 'codex' || !extra.applySettings || !deps.currentSettings || !hasSettingsToApply('codex', extra.settings)) return extra;
  let cur: { model?: string; effort?: string } | undefined;
  try {
    cur = await deps.currentSettings(pin);
  } catch (e) {
    deps.log?.warn(`resume ${pin.id}: current settings unknown: ${errMsg(e)}`);
    return extra;
  }
  const settings = codexSettingsDelta(extra.settings, cur);
  return settings === extra.settings ? extra : { ...extra, settings };
}

/** 안쪽 건너뜀 이유 → resume.sessions 결과의 이유 */
export function toSessionSkip(s: ResumeSkip): ResumeSessionsResult['skipped'][number] {
  const reason =
    s.reason === 'open'
      ? 'open'
      : s.reason === 'alive'
        ? 'elsewhere'
        : s.reason === 'resuming'
          ? 'resuming'
          : s.reason === 'not-found'
            ? 'missing'
            : 'failed';
  return { pinnedId: s.id, reason, ...(s.detail ? { detail: s.detail } : {}) };
}

/** 프로세스 시작 때의 SESSIONNAME(RDP-…). 세션 재연결은 못 봐요 — 대체 판정용이에요. */
export function isRemoteSessionFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^RDP-/i.test(env.SESSIONNAME ?? '');
}

export interface ProbeResult {
  code: number | null;
  stdout: string;
}
export type ProbeRunner = (file: string, args: string[], timeoutMs: number) => Promise<ProbeResult>;

const defaultProbeRunner: ProbeRunner = (file, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : null) : 0;
      resolve({ code, stdout: String(stdout ?? '') });
    });
  });

/** GetSystemMetrics(SM_REMOTESESSION) — 자식 프로세스는 데몬과 같은 Windows 세션에서 돌아서 «지금» 원격인지 알려 줘요. */
export const REMOTE_SESSION_PROBE_SCRIPT =
  'Add-Type -AssemblyName System.Windows.Forms; [Console]::Out.Write([System.Windows.Forms.SystemInformation]::TerminalServerSession)';

/**
 * 실행 중에 바뀌는 원격 세션 여부. 콘솔에서 로그온한 세션에 나중에 RDP·RemoteApp으로 다시 붙으면(같은 세션) true가 돼요.
 * 조회가 실패하면 환경 변수 판정으로 대신해요.
 */
export function createRemoteSessionProbe(
  run: ProbeRunner = defaultProbeRunner,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): () => Promise<boolean> {
  return async () => {
    if (platform !== 'win32') return isRemoteSessionFromEnv(env);
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', REMOTE_SESSION_PROBE_SCRIPT], 20_000);
    const v = r.stdout.trim().toLowerCase();
    if (r.code === 0 && (v === 'true' || v === 'false')) return v === 'true';
    return isRemoteSessionFromEnv(env);
  };
}

export interface BootResumeOptions {
  mode: ResumeMode;
  run: () => Promise<ResumeOutcome>;
  isRemoteSession?: () => boolean | Promise<boolean>;
  /** firstRemoteApp 대기 중 확인 간격. 기본 10초 */
  pollMs?: number;
  log?: Logger;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}

export interface BootResumeHandle {
  /** 재개를 실행했으면 그 결과, 취소됐으면 undefined */
  done: Promise<ResumeOutcome | undefined>;
  /** 아직 기다리는 중이면 지금 실행해요(다른 세션의 --boot 인스턴스가 넘겨준 경우). 실행했으면 true */
  trigger(reason: string): boolean;
  readonly waiting: boolean;
  cancel(): void;
}

/**
 * D28 부팅 재개 골격.
 * - console: 바로 재개해요.
 * - firstRemoteApp: 지금 원격 세션이면 바로, 아니면 pollMs마다 다시 확인(실행 중 조회라 콘솔 세션에 RDP로 다시 붙는 것도 잡아요).
 *   다른 Windows 세션의 --boot 인스턴스는 파이프가 이미 있어서 `$/bootResume`으로 trigger를 불러요.
 *   한계: 창은 데몬의 Windows 세션에 떠요. 별도 RDP 세션에 창을 띄우려면 세션별 데몬이 필요해요.
 */
export function runBootResume(opts: BootResumeOptions): BootResumeHandle {
  const isRemote = opts.isRemoteSession ?? (() => isRemoteSessionFromEnv());
  const pollMs = opts.pollMs ?? 10_000;
  const setTimer = opts.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms).unref());
  const clearTimer = opts.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  let cancelled = false;
  let ran = false;
  let timer: unknown;
  let settle: (v: ResumeOutcome | undefined) => void = () => undefined;
  let fail: (e: unknown) => void = () => undefined;
  const done = new Promise<ResumeOutcome | undefined>((res, rej) => {
    settle = res;
    fail = rej;
  });
  const runOnce = (why: string) => {
    if (ran || cancelled) return false;
    ran = true;
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
    opts.log?.info(`boot resume: running (mode=${opts.mode}, ${why})`);
    opts.run().then(settle, fail);
    return true;
  };
  if (opts.mode === 'console') {
    runOnce('console');
  } else {
    const check = async () => {
      if (cancelled || ran) return;
      let remote = false;
      try {
        remote = await isRemote();
      } catch (e) {
        opts.log?.warn(`boot resume: remote check failed: ${errMsg(e)}`);
      }
      if (cancelled || ran) return;
      if (remote) runOnce('remote session');
      else timer = setTimer(() => void check(), pollMs);
    };
    opts.log?.info('boot resume: waiting for first RemoteApp session (D28 b)');
    void check();
  }
  return {
    done,
    trigger: (reason) => runOnce(reason),
    get waiting() {
      return !ran && !cancelled;
    },
    cancel() {
      if (cancelled) return;
      cancelled = true;
      if (timer !== undefined) clearTimer(timer);
      if (!ran) settle(undefined);
    },
  };
}

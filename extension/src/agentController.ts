// 에이전트 창 동작: agent.openSession 처리(열기 → 설정 명령 → 재개 프롬프트, D11 채우기+전송), 세션 묶기, 스모크.
// 에이전트마다 길이 달라요(switch — 새 에이전트가 다른 에이전트 길로 새지 않게): Claude = 편집기 명령 채우기 + OS 키 Enter,
// Codex = 열기 + (모델·추론 강도 슬래시 메뉴 고르기) + 붙여 넣기·Enter, Antigravity = 명령으로 채우기·보내기(addContext·triggerSend) + 데몬 세션 목록으로 새 대화 묶기.
// 2026-12-11(ITEM 1): OS 키로 보낼 때는 먼저 이 창을 전경으로 맞추고(sender.ensureForeground — 안전하면 올려요) 그다음에만 채워요. 보낸 뒤
// Claude는 대화 기록에 그 명령·프롬프트가 붙었는지 보고 다시 쳐요(설정 = 다시 채우고 Enter 3번까지, 프롬프트 = Enter만 1번 더).
// 보낼 수 없으면 아무것도 채우지 않고 상태 표시줄에 «적용 안 됨 — 눌러서 적용»(mark42.applyPendingSteps)을 띄워요.
// (ITEM 2/3) agent.openSession.foregroundLane이면 단계를 window.openProgress로 알리고, 키 묶음마다 window.foregroundTurn으로 차례를 받아요.
import { randomBytes } from 'node:crypto';
import { readdir, open as openFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { AGENT_KINDS, assertNever, type AgentKind, type AgentOpenSessionParams, type OpenProgressStage, type SessionSummary } from '@mark42/protocol';
import { claudeConfigDir } from '@mark42/protocol/paths';
import { sleep, type AgentAdapter, type FillResult, type SendOptions } from './agents.ts';
import type { ClaudeSessionBinder } from './claudeSessions.ts';
import type { DaemonClient } from './daemonClient.ts';
import { planAgentSteps, settingCommands, type PromptStep } from './lib/agentPlan.ts';
import { acceptBinding, type BindSource } from './lib/bindSource.ts';
import { DaemonSessionBinder, promptMatches } from './lib/daemonBinding.ts';
import { ForegroundTurn } from './lib/foregroundTurn.ts';
import { stepMatcher, TranscriptTail, waitForRecord } from './lib/transcriptVerify.ts';
import { agentOfRole, resolveFolderPath, type HostEnv, type RoleConfig } from './lib/role.ts';
import {
  SMOKE_MARKER_PREFIX,
  gateSendAndSettings,
  isSmokeRecord,
  smokeKey,
  smokePrompt,
  smokeRequestId,
  type SmokeRecord,
} from './lib/smoke.ts';
import { t } from './l10n.ts';
import type { Logger } from './log.ts';
import type { OsKeySender, SendResult } from './sender.ts';

/** 패널이 열리고 웹뷰가 입력을 받을 때까지 기다리는 시간(실측으로 조정) */
const FIRST_OPEN_SETTLE_MS = 2_500;
/** 창이 막 떴을 때는 에이전트 웹뷰가 처음 만들어져서 더 기다려요 */
const COLD_START_EXTRA_MS = 4_000;
const COLD_START_WINDOW_MS = 30_000;
const FOCUS_WAIT_MS = 10_000;
/** 작업 영역 신뢰를 막 허용했거나 창이 막 떴으면 에이전트 확장이 늦게 나타나요 */
const EXTENSION_WAIT_MS = 15_000;
const FILL_SETTLE_MS = 1_200;

/**
 * `installed()`가 참이 될 때까지(확장 목록이 바뀔 때마다 확인) 최대 `ms` 기다려요.
 * pollMs를 주면 그 간격으로도 봐요(설치 중 확장 목록 알림을 놓쳐도 찾게 — 따로 깔리는 에이전트).
 */
export function waitForExtension(installed: () => boolean, ms: number, pollMs?: number): Promise<boolean> {
  if (installed()) return Promise.resolve(true);
  return new Promise((resolve) => {
    let finished = false;
    const done = (v: boolean) => {
      if (finished) return;
      finished = true;
      sub.dispose();
      clearTimeout(timer);
      if (poll) clearInterval(poll);
      resolve(v);
    };
    const sub = vscode.extensions.onDidChange(() => {
      if (installed()) done(true);
    });
    const poll =
      pollMs !== undefined && pollMs > 0
        ? setInterval(() => {
            if (installed()) done(true);
          }, pollMs)
        : undefined;
    const timer = setTimeout(() => done(installed()), ms);
  });
}

/**
 * 기본 설치가 아니라 그 에이전트 창을 열 때 데몬이 까는 에이전트(설계 결정 2 — Antigravity). 창이 확장보다 먼저 뜰 수 있어서
 * 확장이 없으면 설치가 끝날 때까지 기다려요. 시험에서 줄여요.
 */
export const ON_DEMAND_AGENTS: ReadonlySet<AgentKind> = new Set<AgentKind>(['antigravity']);
export const ON_DEMAND_EXTENSION_TUNING = {
  waitMs: 10 * 60_000,
  pollMs: 2_000,
};
/** 설정 명령을 보낸 뒤(대화 기록으로 확인하지 못했을 때만) 다음 단계 전에 기다리는 시간 */
const AFTER_SETTING_SEND_MS = 2_500;
const BIND_AFTER_SEND_TIMEOUT_MS = 60_000;

/**
 * 보낸 것 확인·다시 치기(ITEM 1) — 시험에서 줄여요.
 * 설정 명령: 기록에 없으면 다시 채우고(입력창을 통째로 바꿔요) backoff 뒤 Enter, 모두 maxSettingEnters번까지(같은 /effort는 두 번 가도 그대로).
 * 프롬프트: 다시 채우지 않고 Enter만 한 번 더(늦게 기록된 첫 전송이 두 번 가지 않게 — 빈 입력창의 Enter는 아무것도 안 해요).
 */
export const SEND_VERIFY_TUNING = {
  pollMs: 250,
  settingMs: 4_000,
  promptMs: 8_000,
  settingRetryBackoffMs: [600, 1_500] as readonly number[],
  maxSettingEnters: 3,
  maxPromptEnters: 2,
  /** 옛 데몬(foregroundLane 없음): 막 뜬 창의 포커스를 기다리는 시간 */
  focusWaitMs: 10_000,
  /** 적용 안 된 단계를 사용자가 손으로 보냈는지 기록을 보는 간격·한도 */
  pendingWatchMs: 3_000,
  pendingWatchForMs: 10 * 60_000,
  /**
   * 파이프라인: 차례를 이만큼 넘게 들고 있으면 다음 키 전에 돌려주고 다시 받아요 — 데몬은 30초(KEYS_HOLD_MAX_MS) 뒤 스스로 풀어서
   * 다음 창에 줘요. 확인 대기 한 번(promptMs 8초)과 전송기(올리기·손 뗌 확인 몇 초)를 더해도 30초 안이 되게 15초
   */
  turnRenewMs: 15_000,
  /**
   * Codex 키 묶음(설정 하나 = PowerShell 6번·쉬기 4초쯤, 13~16초 / 프롬프트 붙여 넣기·Enter·다시 읽기 6~8초)은 확인 대기가 없지만
   * 한 묶음이 길어요 — 설정 사이·프롬프트 앞에서 이만큼 넘게 들고 있었으면 돌려주고 다시 받아요(10초 + 16초 < 데몬 30초)
   */
  codexTurnRenewMs: 10_000,
};

/** 상태 표시줄 «적용 안 됨» 항목 */
export const PENDING_ITEM_ID = 'mark42.pendingSteps';
export const APPLY_PENDING_COMMAND = 'mark42.applyPendingSteps';
const BIND_FILL_ONLY_TIMEOUT_MS = 30 * 60_000;

/** 스모크·세션 고르기 창에 쓰는 이름 */
export const AGENT_DISPLAY_NAMES: Record<AgentKind, string> = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };

/**
 * 데몬 세션 목록으로 새 대화를 묶는 시간(Antigravity). 보냈으면 대화가 곧 기록돼서 2분이면 돼요(설계 8). 채우기만 했으면 사용자가
 * 보낼 때 기록되니 Claude처럼 30분을 기다리되 더 드물게 읽어요. 스모크는 90초 안에 표식이 든 새 대화가 보여야 해요. 시험에서 줄여요.
 */
export const DAEMON_BIND_TUNING = {
  pollMs: 2_000,
  sentTimeoutMs: 120_000,
  fillOnlyPollMs: 10_000,
  fillOnlyTimeoutMs: 30 * 60_000,
  smokeTimeoutMs: 90_000,
  /** 채운 뒤 보내기 전 */
  fillSettleMs: 1_200,
};

export interface AgentControllerDeps {
  context: vscode.ExtensionContext;
  log: Logger;
  adapters: Record<AgentKind, AgentAdapter>;
  sender: OsKeySender;
  binder: ClaudeSessionBinder;
  daemon: DaemonClient;
  config: () => RoleConfig;
  hostEnv: () => HostEnv;
  /** 세션 ID를 알게 됐을 때(다음 hello에 넣고 세션 탭 갱신) */
  onBound: (agent: AgentKind, sessionId: string) => void;
  /** 에이전트 확장이 나타나길 기다리는 시간(기본 15초, 시험에서 줄여요) */
  extensionWaitMs?: number;
  /** 열고 채우기 전 기다리는 시간(기본: 2.5초, 막 뜬 창은 +4초 — 시험에서 줄여요) */
  settleMs?: number;
}

interface Outcome {
  ok: boolean;
  detail: string;
}

/** 요청 하나의 열기 맥락 — 단계 알림·전경 차례(foregroundLane일 때만) */
interface OpenCtx {
  requestId: string;
  lane: boolean;
  turn: ForegroundTurn | undefined;
  /** 이번 키 묶음에서 전경을 맞췄는지(차례를 돌려주면 다시 맞춰요) */
  foreground: boolean;
  /** 차례를 받은 시각(들고 있을 때만) — 오래 들고 있으면 돌려주고 다시 받아요 */
  turnSince?: number | undefined;
}

/** 보내지 못한 단계(상태 표시줄 «적용 안 됨» → mark42.applyPendingSteps가 다시 해요) */
interface PendingWork {
  agent: AgentKind;
  sessionId: string | undefined;
  steps: PromptStep[];
  /** Codex: 프롬프트가 이미 입력창에 있어요 — 다시 붙여 넣지 말고 Enter만 */
  promptFilled?: boolean;
}

/** 보고·상태 표시줄에 쓰는 이름 — 설정 명령은 그대로, 프롬프트는 'prompt'(내용은 적지 않아요). 채우기만 하는 단계는 빼요 */
export function pendingNames(steps: readonly PromptStep[]): string {
  return steps
    .filter((s) => s.send)
    .map((s) => (s.isSetting ? s.text : 'prompt'))
    .join(', ');
}

/** 보낸 수·확인한 수 → 보고 꼬리('verified M' / 'unverified', 보낸 게 없으면 없음) */
export function verifyNote(sent: number, verified: number): string | undefined {
  if (sent === 0) return undefined;
  if (verified === sent) return `verified ${verified}`;
  return verified > 0 ? `verified ${verified}; unverified` : 'unverified';
}

export class AgentController {
  #d: AgentControllerDeps;
  #queue: Promise<void> = Promise.resolve();
  #activatedAt = Date.now();
  #sessionId: string | undefined;
  #source: BindSource | undefined;
  /** 창에서 세션 ID를 알 길이 없는 에이전트(Antigravity)의 새 세션 묶기 */
  #daemonBinder: DaemonSessionBinder;
  #pending: PendingWork | undefined;
  #pendingItem: vscode.StatusBarItem | undefined;
  #pendingTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(deps: AgentControllerDeps) {
    this.#d = deps;
    this.#daemonBinder = new DaemonSessionBinder(() => deps.daemon.api, deps.log);
  }

  dispose(): void {
    this.#daemonBinder.dispose();
    this.#clearPending();
    this.#pendingItem?.dispose();
    this.#pendingItem = undefined;
  }

  /** 보내지 못한 단계가 있는지(시험·진단용) */
  get pendingSteps(): string | undefined {
    return this.#pending ? pendingNames(this.#pending.steps) : undefined;
  }

  #stage(ctx: OpenCtx, stage: OpenProgressStage, detail?: string): void {
    if (!ctx.lane) return;
    try {
      this.#d.daemon.api?.notify('window.openProgress', { requestId: ctx.requestId, stage, ...(detail ? { detail: detail.slice(0, 40) } : {}) });
    } catch {
      // 단계 알림은 덤이에요
    }
  }

  /**
   * 키 묶음 앞: (파이프라인이면) 전경 차례를 받고 이 창을 전경으로 맞춰요(안전하면 올려요).
   * requireIdle = 사용자가 손을 떼고 있을 때만(다시 치기 전 — 사용자가 이 창에 쓰는 글을 덮어쓰지 않게)
   */
  async #acquireForeground(ctx: OpenCtx, o: { requireIdle?: boolean } = {}): Promise<SendResult> {
    if (ctx.turn) {
      const t = await ctx.turn.ensure(vscode.window.state.focused);
      if (t === 'granted' && ctx.turnSince === undefined) ctx.turnSince = Date.now();
    }
    const r = await this.#d.sender.ensureForeground(o);
    ctx.foreground = r.ok;
    return r;
  }

  /** 키 묶음이 끝났어요 — 차례를 돌려줘요 */
  #releaseTurn(ctx: OpenCtx): void {
    ctx.turn?.release();
    ctx.foreground = false;
    ctx.turnSince = undefined;
  }

  /** 차례를 ms(기본 turnRenewMs) 넘게 들고 있어요 — 데몬이 스스로 풀기 전에 돌려주고 다시 받아야 해요 */
  #turnIsOld(ctx: OpenCtx, ms: number = SEND_VERIFY_TUNING.turnRenewMs): boolean {
    return ctx.turnSince !== undefined && Date.now() - ctx.turnSince >= ms;
  }

  /**
   * 다시 채우기·다시 치기 전: 이 창이 아직 앞에 있고 사용자가 손을 떼고 있는지 봐요(키·올리기 없이).
   * 파이프라인에서 차례가 오래됐으면 돌려주고 다시 받아요(그때는 안전하면 올려요). 아니면 까닭과 함께 ok false
   */
  async #retryReady(ctx: OpenCtx): Promise<SendResult> {
    if (this.#turnIsOld(ctx)) {
      this.#releaseTurn(ctx);
      return this.#acquireForeground(ctx, { requireIdle: true });
    }
    return this.#d.sender.probe({ requireIdle: true });
  }

  #setPending(w: PendingWork): void {
    this.#clearPending();
    const names = pendingNames(w.steps);
    if (!names) return;
    this.#pending = w;
    const item = (this.#pendingItem ??= vscode.window.createStatusBarItem(PENDING_ITEM_ID, vscode.StatusBarAlignment.Left, 96));
    item.name = vscode.l10n.t('Mk42 auto-send not applied');
    item.text = `$(warning) ${vscode.l10n.t('Mk42: {0} not applied — click to apply', names)}`;
    item.tooltip = vscode.l10n.t('Mk42 could not send this to the agent input box by itself (this window was not in front). Click to apply it now.');
    item.command = APPLY_PENDING_COMMAND;
    item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    item.show();
    this.#d.log.info(`pending (not applied): ${names}`);
    if (w.agent === 'claude' && w.sessionId) void this.#watchPending(w, w.sessionId);
  }

  #clearPending(): void {
    this.#pending = undefined;
    if (this.#pendingTimer) clearTimeout(this.#pendingTimer);
    this.#pendingTimer = undefined;
    this.#pendingItem?.hide();
  }

  /** 사용자가 손으로 보냈으면(기록에 그 명령·프롬프트가 보이면) «적용 안 됨»을 치워요 */
  async #watchPending(w: PendingWork, sessionId: string): Promise<void> {
    const tail = await TranscriptTail.find(claudeConfigDir(), sessionId);
    if (!tail || this.#pending !== w) return;
    const offset = Math.max(0, await tail.size());
    const matchers = w.steps.filter((s) => s.send).map((s) => stepMatcher(s));
    const until = Date.now() + SEND_VERIFY_TUNING.pendingWatchForMs;
    const tick = async () => {
      this.#pendingTimer = undefined;
      if (this.#pending !== w) return;
      const slice = await tail.readFrom(offset);
      if (this.#pending !== w) return;
      if (matchers.every((m) => m(slice))) {
        this.#d.log.info('pending steps were sent by hand — cleared');
        this.#clearPending();
        return;
      }
      if (Date.now() < until) this.#pendingTimer = setTimeout(() => void tick(), SEND_VERIFY_TUNING.pendingWatchMs);
    };
    this.#pendingTimer = setTimeout(() => void tick(), SEND_VERIFY_TUNING.pendingWatchMs);
  }

  /** 보내지 못했어요 — 남은 단계를 «적용 안 됨»으로 두고 보고해요(채운 게 없거나, 남은 글은 적용할 때 다시 채워 바꿔요) */
  #pendingOutcome(w: PendingWork, notes: string[], progress: string, reason: string): Outcome {
    this.#setPending(w);
    const names = pendingNames(w.steps);
    return { ok: false, detail: notes.concat(progress, reason, ...(names ? [`pending ${names}`] : [])).join('; ') };
  }

  /**
   * 상태 표시줄 «적용 안 됨»을 눌렀어요(mark42.applyPendingSteps) — 남은 단계를 확인하며 보내요. 누른 순간 이 창이 앞에 있어요.
   * 열기 요청과 겹치지 않게 같은 줄에 서요.
   */
  applyPendingSteps(): Promise<void> {
    const run = async () => {
      const w = this.#pending;
      if (!w) return;
      this.#clearPending();
      const adapter = this.#d.adapters[w.agent];
      const ctx: OpenCtx = { requestId: 'pending', lane: false, turn: undefined, foreground: false };
      const names = pendingNames(w.steps);
      let out: Outcome;
      try {
        switch (w.agent) {
          case 'claude':
            out = await this.#claudeSteps(ctx, adapter, w.sessionId ?? this.#sessionId, w.steps, [], {
              opened: true,
              folderPath: resolveFolderPath(this.#d.config(), this.#d.hostEnv()),
            });
            break;
          case 'codex': {
            const settings = w.steps.filter((x) => x.isSetting && x.send);
            const prompt = w.steps.find((x) => !x.isSetting);
            out = await this.#codexSteps(ctx, adapter, w.sessionId, settings, prompt?.text, prompt?.send ?? false, [], { settled: true, promptFilled: w.promptFilled });
            break;
          }
          case 'antigravity':
            out = { ok: false, detail: 'nothing to apply' };
            break;
          default:
            out = assertNever(w.agent, 'agent');
        }
      } catch (e) {
        out = { ok: false, detail: `error: ${e instanceof Error ? e.message : String(e)}` };
      }
      this.#d.log.info(`applyPendingSteps ok=${out.ok} ${out.detail}`);
      if (out.ok) void vscode.window.showInformationMessage(vscode.l10n.t('Mk42 applied: {0}', names));
      else if (!this.#pending) void vscode.window.showWarningMessage(vscode.l10n.t('Mk42 could not apply {0}. ({1})', names, out.detail));
    };
    const next = this.#queue.then(run, run);
    this.#queue = next.catch(() => {});
    return next;
  }

  #settleMs(): number {
    if (this.#d.settleMs !== undefined) return this.#d.settleMs;
    return FIRST_OPEN_SETTLE_MS + (Date.now() - this.#activatedAt < COLD_START_WINDOW_MS ? COLD_START_EXTRA_MS : 0);
  }

  get sessionId(): string | undefined {
    return this.#sessionId;
  }

  getSmoke(adapter: AgentAdapter): SmokeRecord | undefined {
    const v = adapter.version();
    if (!v) return undefined;
    const r = this.#d.context.globalState.get<unknown>(smokeKey(adapter.extensionId, v));
    return isSmokeRecord(r) ? r : undefined;
  }

  /**
   * 받았으면 true. 같은 세션을 다시 명시적으로 열면 출처만 explicit로 올라가요.
   * notifyDaemon false: 데몬이 이미 묶었어요(window.claimSession ok:true) — window.sessionBound를 또 보내지 않아요.
   */
  #bind(agent: AgentKind, sessionId: string, source: BindSource = 'explicit', o: { notifyDaemon?: boolean } = {}): boolean {
    if (!acceptBinding({ sessionId: this.#sessionId, source: this.#source }, { sessionId, source })) return false;
    this.#source = source;
    if (this.#sessionId === sessionId) return true;
    this.#sessionId = sessionId;
    // 데몬이 알려 준 세션은 데몬이 이미 알아요 — 되돌려 보내지 않아요
    if (source !== 'remembered' && o.notifyDaemon !== false) this.#d.daemon.api?.notify('window.sessionBound', { agent, sessionId });
    this.#d.onBound(agent, sessionId);
    return true;
  }

  /**
   * 데몬이 기억하는 이 창의 세션(hello 응답)을 받아요 — 아직 아무것도 안 묶였을 때만.
   * 확장 호스트만 다시 시작한 창(«확장 다시 시작»·창 다시 로드)은 재개 요청 없이 켜져 자기 세션을 몰라요.
   */
  adoptRemembered(agent: AgentKind, sessionId: string): boolean {
    if (agentOfRole(this.#d.config().role) !== agent) return false;
    const ok = this.#bind(agent, sessionId, 'remembered');
    if (ok) this.#d.log.info(`adopted remembered ${agent} session ${sessionId}`);
    return ok;
  }

  /** 데몬 알림 agent.openSession — 맞는 역할 창에서만, 한 번에 하나씩 */
  handleOpenSession(p: AgentOpenSessionParams, report = true): Promise<void> {
    const lane = p.foregroundLane === true;
    const ctx: OpenCtx = {
      requestId: p.requestId,
      lane,
      turn: lane ? new ForegroundTurn(() => this.#d.daemon.api, p.requestId, (m) => this.#d.log.warn(m)) : undefined,
      foreground: false,
    };
    this.#stage(ctx, 'received');
    const run = async () => {
      let out: Outcome;
      try {
        out = await this.#openSession(p, ctx);
      } catch (e) {
        out = { ok: false, detail: `error: ${e instanceof Error ? e.message : String(e)}` };
      } finally {
        this.#releaseTurn(ctx);
      }
      this.#d.log.info(`openSession ${p.requestId} ok=${out.ok} ${out.detail}`);
      if (report) {
        try {
          await this.#d.daemon.api?.request('window.reportResult', { requestId: p.requestId, ok: out.ok, detail: out.detail });
        } catch (e) {
          this.#d.log.warn(`reportResult failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    };
    const next = this.#queue.then(run, run);
    this.#queue = next.catch(() => {});
    return next;
  }

  /**
   * 에이전트 확장이 나타나길 기다려요. 따로 깔리는 에이전트(Antigravity — 기본 설치가 아니라 창을 열 때 데몬이 깔아요)가 아직
   * 없으면 설치가 끝날 때까지 최대 10분, 상태 표시줄에 알리며 기다려요. Claude·Codex는 예전처럼 15초.
   */
  async #waitForAgentExtension(ctx: OpenCtx, agent: AgentKind, adapter: AgentAdapter): Promise<{ ok: boolean; note: string }> {
    if (!adapter.installed()) this.#stage(ctx, 'extension-wait');
    if (!ON_DEMAND_AGENTS.has(agent) || adapter.installed()) {
      return { ok: await waitForExtension(() => adapter.installed(), this.#d.extensionWaitMs ?? EXTENSION_WAIT_MS), note: '' };
    }
    const t = ON_DEMAND_EXTENSION_TUNING;
    this.#d.log.info(`${adapter.extensionId} not installed yet — waiting up to ${Math.round(t.waitMs / 1000)} s for the on-demand install`);
    const status = vscode.window.setStatusBarMessage(
      `$(sync~spin) ${vscode.l10n.t('Waiting for the {0} extension to finish installing…', AGENT_DISPLAY_NAMES[agent])}`,
    );
    try {
      const ok = await waitForExtension(() => adapter.installed(), t.waitMs, t.pollMs);
      return { ok, note: ok ? '' : ` (waited ${Math.round(t.waitMs / 1000)} s for the on-demand install)` };
    } finally {
      status.dispose();
    }
  }

  async #openSession(p: AgentOpenSessionParams, ctx: OpenCtx): Promise<Outcome> {
    const cfg = this.#d.config();
    const myAgent = agentOfRole(cfg.role);
    if (myAgent !== p.agent) return { ok: false, detail: `role mismatch (${cfg.role ?? 'unmanaged'} vs ${p.agent})` };
    const adapter = this.#d.adapters[p.agent];
    const found = await this.#waitForAgentExtension(ctx, p.agent, adapter);
    if (!found.ok) return { ok: false, detail: `${adapter.extensionId} not installed${found.note}` };
    this.#stage(ctx, 'agent');
    const folderPath = resolveFolderPath(cfg, this.#d.hostEnv());
    const sessionId = p.sessionId;
    const newSession = sessionId === undefined;

    // OS 키로 보낼 생각일 때만 포커스를 따져요(명령으로 보내면 포커스가 필요 없어요). 설정 명령(applySettings)도 OS 키로 보내서
    // 프롬프트를 채우기만 할 때도 따져요.
    const wantSettings = p.applySettings === true && settingCommands(p.agent, p.settings, newSession).length > 0;
    const wantKeys = adapter.sendVia === 'osKeys' && (p.autoSend || wantSettings) && cfg.autoSend && cfg.sender !== 'none';
    let windowFocused = vscode.window.state.focused;
    if (wantKeys) {
      if (ctx.lane) {
        // 파이프라인: 처음 포커스 확인은 미뤄요 — 패널을 연 뒤 키 묶음마다 차례를 받고 전경을 맞춰요(못 맞추면 «적용 안 됨»)
        windowFocused = true;
      } else {
        // 막 뜬 창은 포커스가 늦게 올 수 있어요. 끝내 안 오면(통합 창·바탕 화면이 전경을 쥐고 있어요) 안전할 때 이 창을 올려 봐요
        windowFocused = await waitForFocus(SEND_VERIFY_TUNING.focusWaitMs);
        if (!windowFocused) {
          const fg = await this.#d.sender.ensureForeground();
          windowFocused = fg.ok;
          if (!fg.ok) this.#d.log.info(`window not focused and not raised: ${fg.detail}`);
        }
      }
    }
    const gateInput = {
      autoSend: p.autoSend,
      applySettings: p.applySettings,
      settingEnabled: cfg.autoSend,
      sender: cfg.sender,
      smoke: this.getSmoke(adapter),
      sendVia: adapter.sendVia,
    };
    const gates = gateSendAndSettings({ ...gateInput, windowFocused });
    const gate = gates.prompt;
    const planInput = { agent: p.agent, settings: p.settings, prompt: p.prompt, newSession };
    const plan = planAgentSteps({ ...planInput, sendAllowed: gate.send, settingsAllowed: gates.settings.send });
    const notes: string[] = [gate.send ? 'send' : `fill-only(${gate.reason})`];
    // applySettings로 따로 판단했는데 설정이 막혔으면 그 이유도 적어요(옛 데몬이면 프롬프트 쪽 이유와 같아서 안 적어요)
    if (plan.skipped.length && !gates.settings.send && gates.settings !== gate) notes.push(`settings not sent(${gates.settings.reason})`);
    if (plan.skipped.length) notes.push(`skipped ${plan.skipped.join(', ')}`);
    // 포커스 때문에만 막혔으면 조용히 건너뛰지 않아요 — 포커스가 있었다면 보냈을 단계를 «적용 안 됨»으로 남겨요(누르면 적용)
    let pendingFromGate: PendingWork | undefined;
    if (!windowFocused) {
      const ifFocused = gateSendAndSettings({ ...gateInput, windowFocused: true });
      const full = planAgentSteps({ ...planInput, sendAllowed: ifFocused.prompt.send, settingsAllowed: ifFocused.settings.send });
      if (pendingNames(full.steps) !== pendingNames(plan.steps)) {
        pendingFromGate = { agent: p.agent, sessionId, steps: full.steps };
        notes.push(`pending ${pendingNames(full.steps)}`);
      }
    }

    if (sessionId !== undefined) this.#bind(p.agent, sessionId);

    const pendingBefore = this.#pending;
    let out: Outcome;
    switch (p.agent) {
      case 'claude':
        out = await this.#openClaude(ctx, adapter, sessionId, plan.steps, notes, folderPath);
        break;
      case 'codex':
        out = await this.#openCodex(ctx, adapter, sessionId, plan.steps, gate.send, notes);
        break;
      case 'antigravity':
        out = await this.#openAntigravity(ctx, adapter, sessionId, plan.steps, gate.send, notes, folderPath);
        break;
      default:
        return assertNever(p.agent, 'agent');
    }
    // 열기 길이 따로 «적용 안 됨»을 남기지 않았으면(채우기만 했어요) 포커스 때문에 못 보낸 단계를 남겨요
    if (pendingFromGate && this.#pending === pendingBefore) this.#setPending(pendingFromGate);
    return out;
  }

  async #openClaude(
    ctx: OpenCtx,
    adapter: AgentAdapter,
    sessionId: string | undefined,
    steps: PromptStep[],
    notes: string[],
    folderPath: string | undefined,
  ): Promise<Outcome> {
    if (steps.length === 0) {
      const newSession = sessionId === undefined;
      const exclude = newSession ? await this.#d.binder.snapshotIds() : new Set<string>();
      const openedAt = Date.now();
      await adapter.open(sessionId, undefined);
      this.#stage(ctx, 'panel');
      if (newSession && folderPath) this.#watchBinding(folderPath, openedAt, exclude, BIND_FILL_ONLY_TIMEOUT_MS);
      return { ok: true, detail: notes.concat('opened').join('; ') };
    }
    return this.#claudeSteps(ctx, adapter, sessionId, steps, notes, { opened: false, folderPath });
  }

  /**
   * Claude 단계(설정 명령 → 재개 프롬프트). opened = 패널이 이미 열려 있어요(«적용 안 됨» 다시 하기).
   * 보낼 단계는 전경을 맞춘 뒤에만 채우고, 보낸 뒤 대화 기록으로 확인해요. 전경을 못 맞추면 아무것도 채우지 않고 «적용 안 됨».
   */
  async #claudeSteps(
    ctx: OpenCtx,
    adapter: AgentAdapter,
    sessionId: string | undefined,
    steps: PromptStep[],
    notes: string[],
    o: { opened: boolean; folderPath: string | undefined },
  ): Promise<Outcome> {
    const folderPath = o.folderPath;
    const newSession = sessionId === undefined;
    const exclude = newSession ? await this.#d.binder.snapshotIds() : new Set<string>();
    const openedAt = Date.now();
    let current = sessionId;
    let sent = 0;
    let verified = 0;
    /** 보낼 글을 채우기 시작한 시각 — 그 뒤 사용자 입력이 있으면 첫 Enter를 치지 않아요(채운 글에 섞인 사용자 글이 함께 가지 않게) */
    let filledAt: number | undefined;
    const progress = () => `sent ${sent}/${steps.length}`;
    const pending = (from: number, reason: string): Outcome => {
      this.#releaseTurn(ctx);
      return this.#pendingOutcome({ agent: 'claude', sessionId: current, steps: steps.slice(from) }, notes, progress(), reason);
    };
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!;
      let f: FillResult | undefined;
      if (i === 0 && !o.opened) {
        if (!step.send) {
          // 채우기만: 예전처럼 열면서 채워요
          f = await adapter.open(current, step.text);
          this.#stage(ctx, 'panel');
          if (f.detail) notes.push(f.detail);
          await sleep(this.#settleMs());
        } else if (current !== undefined) {
          // 재개: 먼저 열기만 — 보낼 수 있는지(전경) 확인한 뒤에 채워요(아래)
          const opened = await adapter.open(current, undefined);
          this.#stage(ctx, 'panel');
          if (opened.detail) notes.push(opened.detail);
          await sleep(this.#settleMs());
        } else {
          // 새 세션: 빈 새 세션을 따로 열 길이 없어서 열면서 채워요 — 그 전에 전경부터
          const fg = await this.#acquireForeground(ctx);
          if (!fg.ok) {
            await adapter.open(undefined, undefined);
            this.#stage(ctx, 'panel');
            if (folderPath) this.#watchBinding(folderPath, openedAt, exclude, BIND_FILL_ONLY_TIMEOUT_MS);
            return pending(i, fg.detail);
          }
          filledAt = Date.now();
          f = await adapter.open(undefined, step.text);
          this.#stage(ctx, 'panel');
          if (f.detail) notes.push(f.detail);
          await sleep(this.#settleMs());
        }
      }
      if (!f) {
        if (current === undefined && i > 0) {
          // 새 세션: 첫 전송 뒤 세션 ID를 알아야 같은 세션에 이어서 채울 수 있어요. 기다리는 동안 차례는 돌려줘요
          if (!folderPath) return { ok: false, detail: notes.concat('no folder for session binding').join('; ') };
          this.#releaseTurn(ctx);
          current = await this.#d.binder.waitForNewSession({ folderPath, openedAt, excludeSessionIds: exclude, timeoutMs: BIND_AFTER_SEND_TIMEOUT_MS });
          if (current === undefined) return { ok: false, detail: notes.concat(`${progress()}; session id unknown`).join('; ') };
          this.#bind('claude', current);
        }
        // 차례가 오래됐으면 채우기 전에 돌려주고 다시 받아요 — 채운 뒤에 다시 받으면 그사이 다음 창이 친 키(OS에는 «입력»)가
        // filledAt 뒤로 잡혀 첫 Enter가 늘 멈춰요. 다시 받은 뒤 채우니 filledAt은 그 뒤예요
        const renew = this.#turnIsOld(ctx);
        if (step.send && (!ctx.foreground || !vscode.window.state.focused || renew)) {
          if (renew) this.#releaseTurn(ctx);
          const fg = await this.#acquireForeground(ctx);
          if (!fg.ok) return pending(i, fg.detail);
        }
        filledAt = Date.now();
        f = await adapter.fill(current, step.text);
        if (f.detail && f.sendable === false && !notes.includes(f.detail)) notes.push(f.detail);
        await sleep(FILL_SETTLE_MS);
      }
      if (!step.send) continue;
      // 채운 곳이 send()가 포커스하는 사이드바 입력창이 아니면 Enter를 치지 않아요(엉뚱한 입력창 제출 방지)
      if (f.sendable === false) {
        this.#releaseTurn(ctx);
        return { ok: false, detail: notes.concat(`${progress()}; filled but not sent (input location unknown)`).join('; ') };
      }
      // 차례를 오래 들고 있었으면(데몬이 곧 다음 창에 줘요) 돌려주고 다시 받아 전경을 맞춘 뒤 쳐요.
      // 그사이 다음 창이 친 키가 filledAt 뒤로 잡히니 다시 채우고(입력창을 통째로 바꿔요) filledAt을 다시 받은 뒤로 옮겨요.
      // 새 세션 첫 단계(세션 ID 모름)는 다시 채우면 새 세션을 또 열 수 있어서 그대로 둬요 — 첫 Enter가 멈추면 «적용 안 됨»
      if (this.#turnIsOld(ctx)) {
        this.#releaseTurn(ctx);
        const fg = await this.#acquireForeground(ctx);
        if (!fg.ok) return pending(i, fg.detail);
        if (current !== undefined) {
          filledAt = Date.now();
          f = await adapter.fill(current, step.text);
          if (f.sendable === false) {
            this.#releaseTurn(ctx);
            return { ok: false, detail: notes.concat(`${progress()}; filled but not sent (input location unknown)`).join('; ') };
          }
          await sleep(FILL_SETTLE_MS);
        }
      }
      this.#stage(ctx, step.isSetting ? 'settings' : 'prompt', step.isSetting ? step.text : undefined);
      const r = await this.#sendVerified(ctx, adapter, step, current, filledAt);
      // 채운 글이 입력창에 남았어요 — «적용 안 됨»(누르면 다시 채워 바꾸고 보내요)
      if (!r.ok) return pending(i, r.detail);
      sent++;
      if (r.verified === true) verified++;
      // 확인했으면 바로 다음 단계, 확인하지 못했으면 예전처럼 잠깐 기다려요(마지막 단계 뒤는 기다릴 다음이 없어요 — 차례도 바로 돌려줘요)
      else if (step.isSetting && i < steps.length - 1) await sleep(AFTER_SETTING_SEND_MS);
    }
    this.#releaseTurn(ctx);
    if (newSession && current === undefined && folderPath) {
      this.#watchBinding(folderPath, openedAt, exclude, sent > 0 ? BIND_AFTER_SEND_TIMEOUT_MS * 5 : BIND_FILL_ONLY_TIMEOUT_MS);
    }
    const v = verifyNote(sent, verified);
    return { ok: true, detail: notes.concat(`steps ${steps.length}, sent ${sent}`, ...(v ? [v] : [])).join('; ') };
  }

  /**
   * Enter를 치고 그 세션 대화 기록에 붙었는지 봐요(ITEM 1). 기록 파일이 없으면(새 세션이 아직 안 묶임) Enter 한 번, verified 없음.
   * 설정: 안 보이면 다시 채우고 Enter(모두 3번까지). 프롬프트: Enter만 한 번 더. 다시 채우기·치기는 이 창이 앞에 있고 사용자가
   * 손을 떼고 있을 때만 — 아니면 그만두고 «확인 못 함»(첫 Enter는 갔어요. 사용자가 쓰던 글을 덮어쓰지 않아요).
   * 첫 Enter도 사용자가 손을 떼고 있고 채우기 시작(filledAt) 뒤로 입력이 없을 때만 쳐요 — 올린 창에 사용자가 이어 친 글이 채운
   * 명령·프롬프트에 섞여 함께 보내지지 않게. 못 치면 ok false(«적용 안 됨» — 누르면 다시 채워 바꾸고 보내요).
   * Enter 키가 이 창에 갔는데 그 뒤 포커스만 바뀐 경우(sent)는 보낸 것으로 봐요 — «적용 안 됨»으로 두면 다시 채워 두 번 보내요.
   */
  async #sendVerified(ctx: OpenCtx, adapter: AgentAdapter, step: PromptStep, sessionId: string | undefined, filledAt: number | undefined): Promise<SendResult> {
    const T = SEND_VERIFY_TUNING;
    const first: SendOptions = { requireIdle: true, ...(filledAt !== undefined ? { quietSince: filledAt } : {}) };
    const tail = sessionId ? await TranscriptTail.find(claudeConfigDir(), sessionId) : undefined;
    if (!tail) {
      const r = await adapter.send(this.#d.sender, undefined, first);
      return r.ok || r.sent ? { ...r, ok: true, verified: undefined } : r;
    }
    const match = stepMatcher(step);
    const offset = Math.max(0, await tail.size());
    let r = await adapter.send(this.#d.sender, undefined, first);
    if (!r.ok && !r.sent) return r;
    const max = step.isSetting ? T.maxSettingEnters : T.maxPromptEnters;
    for (let enters = 1; ; enters++) {
      const seen = await waitForRecord(tail, offset, match, { timeoutMs: step.isSetting ? T.settingMs : T.promptMs, pollMs: T.pollMs });
      if (seen) return { ok: true, detail: 'sent', verified: true };
      if (enters >= max) {
        this.#d.log.warn(`${step.isSetting ? 'setting command' : 'prompt'} not seen in the session transcript after ${enters} Enter(s)`);
        return { ok: true, detail: 'sent', verified: false };
      }
      // 다시 채우기 전에 봐요 — 다시 채우기(editor.open)는 입력창을 통째로 바꿔서, 사용자가 쓰던 글이 있으면 날아가요
      const ready = await this.#retryReady(ctx);
      if (!ready.ok) {
        this.#d.log.info(`${step.isSetting ? 'setting command' : 'prompt'} not seen in the session transcript yet — not retried (${ready.detail})`);
        return { ok: true, detail: 'sent', verified: false };
      }
      this.#d.log.info(`${step.isSetting ? 'setting command' : 'prompt'} not seen in the session transcript yet — Enter again (${enters + 1}/${max})`);
      const opts: SendOptions = { requireIdle: true };
      if (step.isSetting) {
        // 다시 채워요(입력창을 통째로 바꿔요 — 늦게 왔거나 안 온 처음 채우기도 메워요)
        const f = await adapter.fill(sessionId, step.text);
        if (f.sendable === false) return { ok: false, detail: 'filled but not sent (input location unknown)' };
        await sleep(T.settingRetryBackoffMs[enters - 1] ?? T.settingRetryBackoffMs.at(-1) ?? 1_500);
        r = await adapter.send(this.#d.sender, undefined, opts);
        // 다시 채운 글이 남았어요 — 보고에서 «적용 안 됨»으로(키가 갔으면 기록으로 다시 봐요)
        if (!r.ok && !r.sent) return r;
      } else {
        r = await adapter.send(this.#d.sender, undefined, opts);
        // 첫 Enter는 갔어요 — 입력창이 비었을 수도 있어서 다시 채우지 않고 «확인 못 함»으로(키가 갔으면 기록으로 다시 봐요)
        if (!r.ok && !r.sent) return { ok: true, detail: 'sent', verified: false };
      }
    }
  }

  async #openCodex(
    ctx: OpenCtx,
    adapter: AgentAdapter,
    threadId: string | undefined,
    steps: PromptStep[],
    sendAllowed: boolean,
    notes: string[],
  ): Promise<Outcome> {
    await adapter.open(threadId, undefined);
    this.#stage(ctx, 'panel');
    // TODO(Codex 새 스레드 묶기): 스레드 ID를 창에서 알 공식 경로가 없어요. 데몬 app-server(thread/list cwd·최신)로 묶는 쪽이 맞아요.
    if (threadId === undefined) notes.push('codex new thread not bound');
    // 설정(모델·추론 강도)을 먼저 슬래시 메뉴로 골라요(2026-12-07) — 그다음 프롬프트가 그 설정으로 나가요
    let settings = steps.filter((s) => s.isSetting && s.send);
    // 모델 목록에 없는 모델·그 모델이 안 받는 추론 강도는 메뉴에 맞는 항목이 없어요 — 치지 않고 빼요(2026-12-07 검토)
    if (settings.length > 0 && adapter.vetSettings) {
      const v = await adapter.vetSettings(settings.map((s) => s.text));
      if (v.dropped.length) notes.push(`skipped ${v.dropped.join(', ')}`);
      settings = settings.filter((s) => v.keep.includes(s.text));
    }
    const prompt = steps.find((s) => !s.isSetting);
    return this.#codexSteps(ctx, adapter, threadId, settings, prompt?.text, sendAllowed, notes, { settled: false });
  }

  /**
   * Codex 설정 고르기 → 프롬프트 붙여 넣기·Enter(보낸 뒤 입력창 확인). 첫 키 전에 전경을 맞춰요 — 못 맞추면 «적용 안 됨».
   * promptFilled = 프롬프트가 이미 입력창에 있어요(«적용 안 됨» 다시 하기) — Enter만.
   */
  async #codexSteps(
    ctx: OpenCtx,
    adapter: AgentAdapter,
    threadId: string | undefined,
    settings: PromptStep[],
    prompt: string | undefined,
    sendAllowed: boolean,
    notes: string[],
    o: { settled: boolean; promptFilled?: boolean | undefined },
  ): Promise<Outcome> {
    const promptStep: PromptStep | undefined = prompt !== undefined ? { text: prompt, send: sendAllowed, isSetting: false } : undefined;
    const pending = (rest: PromptStep[], progress: string, reason: string, promptFilled = false): Outcome => {
      this.#releaseTurn(ctx);
      return this.#pendingOutcome({ agent: 'codex', sessionId: threadId, steps: rest, ...(promptFilled ? { promptFilled } : {}) }, notes, progress, reason);
    };
    let settled = o.settled;
    /** 설정 키 묶음이 끝난 시각 — 우리 키(^v·Enter·^a^c)도 OS에는 «입력»이라 프롬프트 붙여 넣기는 이 뒤로 입력이 없는지로 봐요 */
    let settingsDoneAt: number | undefined;
    if (settings.length > 0) {
      if (!settled) await sleep(this.#settleMs());
      settled = true;
      const later = promptStep?.send ? [promptStep] : [];
      const fg = await this.#acquireForeground(ctx);
      if (!fg.ok) return pending([...settings, ...later], `settings 0/${settings.length}`, fg.detail);
      const applied: string[] = [];
      for (const [i, s] of settings.entries()) {
        // 설정 하나가 13~16초 걸려요 — 차례가 오래됐으면(데몬이 30초에 스스로 풀기 전에) 설정 사이에 돌려주고 다시 받아요.
        // 이때 입력창은 처음 글 그대로예요(applySetting이 고른 뒤 확인했어요)
        if (i > 0 && this.#turnIsOld(ctx, SEND_VERIFY_TUNING.codexTurnRenewMs)) {
          this.#releaseTurn(ctx);
          const again = await this.#acquireForeground(ctx);
          if (!again.ok) return pending([...settings.slice(i), ...later], `settings ${applied.length}/${settings.length}`, again.detail);
        }
        this.#stage(ctx, 'settings', s.text);
        const r = adapter.applySetting
          ? await adapter.applySetting(this.#d.sender, s.text)
          : { ok: false, detail: 'no setting route' };
        // 메뉴를 고르다 실패하면 입력창 상태를 알 수 없어요 — 프롬프트를 이어 붙여 보내지 않아요(남은 단계는 «적용 안 됨»)
        if (!r.ok) {
          if (!adapter.applySetting) return { ok: false, detail: notes.concat(`settings ${applied.length}/${settings.length}; ${s.text}: ${r.detail}`).join('; ') };
          return pending([...settings.slice(i), ...later], `settings ${applied.length}/${settings.length}`, `${s.text}: ${r.detail}`);
        }
        applied.push(s.text);
      }
      notes.push(`applied ${applied.join(', ')}`);
      settingsDoneAt = Date.now();
    }
    if (!promptStep) {
      this.#releaseTurn(ctx);
      return { ok: true, detail: notes.concat('opened').join('; ') };
    }
    if (!sendAllowed) {
      this.#releaseTurn(ctx);
      await vscode.env.clipboard.writeText(promptStep.text);
      void vscode.window.showInformationMessage(vscode.l10n.t('Codex has no official way to fill its input box, so the resume prompt was copied to the clipboard. Paste it and send.'));
      return { ok: true, detail: notes.concat('prompt copied to clipboard').join('; ') };
    }
    if (!settled) await sleep(this.#settleMs());
    // 설정을 고르느라 차례를 오래 들고 있었으면 프롬프트 묶음(6~8초) 전에 돌려주고 다시 받아요
    const renew = this.#turnIsOld(ctx, SEND_VERIFY_TUNING.codexTurnRenewMs);
    if (renew) this.#releaseTurn(ctx);
    if (!ctx.foreground || !vscode.window.state.focused) {
      const fg = await this.#acquireForeground(ctx);
      if (!fg.ok) return pending([promptStep], 'sent 0/1', fg.detail, o.promptFilled === true);
      // 차례를 돌려줬다 다시 받았으면 «입력 없음» 기준을 다시 받은 시각으로 옮겨요 — 그사이 다음 창이 친 키(OS에는 «입력»)로
      // 붙여 넣기가 늘 멈추지 않게. 다른 창이 앞에 있는 동안 친 글은 이 입력창에 오지 않았고(올리기·다시 올리기는 키를 치지 않아요,
      // 사용자가 1.5초 넘게 손을 뗐을 때만 올려요), 받은 뒤의 입력은 그대로 잡아요
      if (renew && settingsDoneAt !== undefined) settingsDoneAt = Math.max(settingsDoneAt, ctx.turnSince ?? Date.now());
    }
    this.#stage(ctx, 'prompt');
    // 사용자가 손을 떼고 있을 때만 붙여 넣고, 붙여 넣은 뒤로 입력이 없을 때만 Enter(사용자 글이 섞여 보내지지 않게).
    // 방금 설정 키를 쳤으면 그 키가 «입력»으로 잡혀서 손 뗌 1.5초 대신 «그 뒤로 입력 없음»으로 봐요
    const idle: SendOptions = settingsDoneAt !== undefined ? { quietSince: settingsDoneAt } : { requireIdle: true };
    const r = await adapter.send(this.#d.sender, o.promptFilled ? undefined : promptStep.text, { confirm: true, ...idle });
    this.#releaseTurn(ctx);
    if (r.ok) return { ok: true, detail: notes.concat('pasted+sent', r.verified === true ? 'verified 1' : 'unverified').join('; ') };
    // 글이 입력창에 남았으면 Enter만, 붙여 넣기부터 못 했으면 처음부터 — 어느 쪽이든 «적용 안 됨»
    return pending([promptStep], 'sent 0/1', r.detail, r.leftInInput === true || o.promptFilled === true);
  }

  /**
   * Antigravity: 명령으로 열고(새 대화·ID로 열기) 채우고 보내요. 새 대화는 데몬 세션 목록으로 묶어요(ID로 열면 이미 묶었어요).
   * 숨은 명령이 없는 판이면 Codex처럼 재개 프롬프트를 클립보드에 넣고 알려요.
   */
  async #openAntigravity(
    ctx: OpenCtx,
    adapter: AgentAdapter,
    sessionId: string | undefined,
    steps: PromptStep[],
    sendAllowed: boolean,
    notes: string[],
    folderPath: string | undefined,
  ): Promise<Outcome> {
    const newSession = sessionId === undefined;
    // 설정 복원 명령은 없어요(agentPlan) — 프롬프트 하나만
    const step = steps.find((s) => !s.isSetting);
    // 새 대화 묶기: 열기 전 목록을 못 읽으면 열기 전 대화를 가릴 수 없어서 묶기를 시작하지 않아요
    let exclude: Set<string> | undefined;
    if (newSession && folderPath) {
      exclude = await this.#daemonBinder.snapshot('antigravity', folderPath);
      if (!exclude) {
        this.#d.log.warn('antigravity session list unavailable before opening — the new conversation will not be bound');
        notes.push('not bound (session list unavailable)');
      }
    }
    // ID로 이어 보내기: 이 폴더의 대화 목록에 그 ID가 있을 때만 보내요. 없거나 확인을 못 하면 열고 채우기만(엉뚱한 대화에 보내지 않게)
    if (sessionId !== undefined && sendAllowed && step?.send) {
      const known = await this.#knownConversation(sessionId, folderPath);
      if (known !== true) {
        this.#d.log.warn(`antigravity ${sessionId}: ${known} — filling only, not sending`);
        sendAllowed = false;
        notes[0] = 'fill-only(unknown-session)';
      }
    }
    const openedAt = Date.now();
    const o = await adapter.open(sessionId, undefined);
    this.#stage(ctx, 'panel');
    if (o.opened === false) {
      if (o.detail) notes.push(o.detail);
      if (step) await this.#copyPromptNotice(step.text, 'Antigravity');
      return { ok: false, detail: notes.concat('not opened').join('; ') };
    }
    let f: FillResult = o;
    if (step) {
      // 웹뷰가 그 대화로 바뀔 때까지(막 뜬 창은 더) — 그다음 지금 보이는 대화 입력창에 넣어요
      await sleep(this.#settleMs());
      f = await adapter.fill(sessionId, step.text);
      if (f.detail) notes.push(f.detail);
    }
    let sent = false;
    let result: Outcome;
    if (!step) {
      result = { ok: true, detail: notes.concat('opened').join('; ') };
    } else if (!f.filled) {
      await this.#copyPromptNotice(step.text, 'Antigravity');
      result = { ok: true, detail: notes.concat('prompt copied to clipboard').join('; ') };
    } else if (!sendAllowed || !step.send) {
      result = { ok: true, detail: notes.concat('steps 1, sent 0').join('; ') };
    } else {
      await sleep(DAEMON_BIND_TUNING.fillSettleMs);
      const r = await adapter.send(this.#d.sender, undefined);
      sent = r.ok;
      result = { ok: r.ok, detail: notes.concat(r.ok ? 'steps 1, sent 1' : `sent 0/1; ${r.detail}`).join('; ') };
    }
    if (exclude && folderPath) {
      const t = DAEMON_BIND_TUNING;
      // 이 창이 채운 글을 알면 첫 프롬프트가 그 글로 시작하는 대화만 받아요(같은 폴더 다른 창의 새 대화와 섞이지 않게)
      const text = step && f.filled ? step.text : undefined;
      void this.#daemonBinder
        .waitForNew({
          agent: 'antigravity',
          cwd: folderPath,
          openedAt,
          exclude,
          claim: true,
          ...(text ? { match: (s: SessionSummary) => promptMatches(s.lastPrompt, text), requireMatch: true } : {}),
          pollMs: sent ? t.pollMs : t.fillOnlyPollMs,
          timeoutMs: sent ? t.sentTimeoutMs : t.fillOnlyTimeoutMs,
        })
        .then((s) => {
          // 데몬이 claimSession으로 이미 묶었어요 — window.sessionBound는 다시 보내지 않아요
          if (s) this.#bind('antigravity', s.id, 'explicit', { notifyDaemon: false });
          else this.#d.log.warn('antigravity new conversation not bound (timed out, held elsewhere or claim unsupported)');
        });
    }
    return result;
  }

  /** 이 폴더의 Antigravity 대화 목록에 그 ID가 있는지. 있으면 true, 아니면 왜 아닌지 */
  async #knownConversation(sessionId: string, folderPath: string | undefined): Promise<true | string> {
    if (!folderPath) return 'no folder to check the session list';
    const list = await this.#daemonBinder.list('antigravity', folderPath);
    if (!list) return 'session list unavailable';
    return list.some((s) => s.id === sessionId) ? true : 'not a known conversation in this folder';
  }

  /** 채울 길이 없을 때: 재개 프롬프트를 클립보드에 넣고 알려요 */
  async #copyPromptNotice(text: string, name: string): Promise<void> {
    await vscode.env.clipboard.writeText(text);
    void vscode.window.showInformationMessage(
      vscode.l10n.t('{0} could not fill its input box, so the prompt was copied to the clipboard. Paste it and send.', name),
    );
  }

  #watchBinding(folderPath: string, openedAt: number, exclude: Set<string>, timeoutMs: number): void {
    void this.#d.binder.waitForNewSession({ folderPath, openedAt, excludeSessionIds: exclude, timeoutMs }).then((id) => {
      if (id) this.#bind('claude', id);
      else this.#d.log.warn('claude session binding timed out');
    });
  }

  // ---- 스모크(D11) — 사용자가 직접 부를 때만, 새 임시 세션으로만

  async runSmoke(): Promise<void> {
    const cfg = this.#d.config();
    let agent = agentOfRole(cfg.role);
    if (!agent) {
      const picks = AGENT_KINDS.filter((a) => this.#d.adapters[a].installed()).map((a) => ({ label: AGENT_DISPLAY_NAMES[a], agent: a }));
      if (picks.length === 0) {
        void vscode.window.showWarningMessage(vscode.l10n.t('No agent extension (Claude Code, Codex or Antigravity) is installed.'));
        return;
      }
      const pick = await vscode.window.showQuickPick(picks, { placeHolder: vscode.l10n.t('Choose the extension to smoke-test') });
      if (!pick) return;
      agent = pick.agent;
    }
    const adapter = this.#d.adapters[agent];
    const version = adapter.version();
    if (!adapter.installed() || !version) {
      void vscode.window.showWarningMessage(vscode.l10n.t('Could not find the {0} extension.', adapter.extensionId));
      return;
    }
    const startLabel = vscode.l10n.t('Start test');
    const go = await vscode.window.showWarningMessage(
      vscode.l10n.t('{0} {1} smoke test', adapter.extensionId, version),
      {
        modal: true,
        detail:
          adapter.sendVia === 'command'
            ? vscode.l10n.t('Opens a new temporary session in this window and sends a short test prompt through the extension commands. Existing sessions are not touched. The result is checked in the daemon session list (up to 90 seconds).')
            : vscode.l10n.t('Opens a new temporary session in this window and automatically sends a short test prompt. Existing sessions are not touched. Keep this window in front and do not touch the keyboard during the test.'),
      },
      startLabel,
    );
    if (go !== startLabel) return;
    const nonce = randomBytes(6).toString('hex');
    const prompt = smokePrompt(nonce, t);
    let result: { ok: boolean; detail: string };
    try {
      switch (agent) {
        case 'claude':
          result = await this.#smokeClaude(adapter, prompt, nonce);
          break;
        case 'codex':
          result = await this.#smokeCodex(adapter, prompt);
          break;
        case 'antigravity':
          result = await this.#smokeAntigravity(adapter, prompt, nonce);
          break;
        default:
          result = assertNever(agent, 'agent');
      }
    } catch (e) {
      result = { ok: false, detail: `error: ${e instanceof Error ? e.message : String(e)}` };
    }
    const record: SmokeRecord = {
      ok: result.ok,
      at: new Date().toISOString(),
      sender: adapter.sendVia === 'command' ? 'command' : cfg.sender,
      detail: result.detail,
    };
    await this.#d.context.globalState.update(smokeKey(adapter.extensionId, version), record);
    this.#d.log.info(`smoke ${adapter.extensionId}@${version} ok=${result.ok} ${result.detail}`);
    try {
      await this.#d.daemon.api?.request('window.reportResult', {
        requestId: smokeRequestId(adapter.extensionId, version),
        ok: result.ok,
        detail: result.detail,
      });
    } catch {
      // 데몬이 없어도 결과는 globalState에 남아요
    }
    if (result.ok) void vscode.window.showInformationMessage(vscode.l10n.t('Smoke test passed. Auto-send will be used with this version. ({0})', result.detail));
    else void vscode.window.showWarningMessage(vscode.l10n.t('Smoke test failed. With this version the prompt is only filled in. ({0})', result.detail));
  }

  async #smokeClaude(adapter: AgentAdapter, prompt: string, nonce: string): Promise<{ ok: boolean; detail: string }> {
    const folderPath = resolveFolderPath(this.#d.config(), this.#d.hostEnv());
    const exclude = await this.#d.binder.snapshotIds();
    const openedAt = Date.now();
    const f = await adapter.open(undefined, prompt);
    if (f.sendable === false) return { ok: false, detail: `filled but not sent: ${f.detail ?? 'input location unknown'}` };
    await sleep(this.#settleMs());
    if (!vscode.window.state.focused) return { ok: false, detail: 'window not focused' };
    const r = await adapter.send(this.#d.sender, undefined);
    if (!r.ok) return { ok: false, detail: r.detail };
    if (folderPath) {
      const sid = await this.#d.binder.waitForNewSession({ folderPath, openedAt, excludeSessionIds: exclude, timeoutMs: 45_000 });
      if (sid && (await transcriptHasMarker(sid, `${SMOKE_MARKER_PREFIX}${nonce}`))) return { ok: true, detail: `verified in transcript ${sid}` };
    }
    return askUser('Claude');
  }

  /**
   * Antigravity 스모크(자동 확인): 새 대화를 열어 addContext로 채우고 triggerSend로 보낸 뒤, 데몬 세션 목록에 이 폴더의 새 대화로
   * 표식이 든 첫 프롬프트가 90초 안에 보이면 통과. 사용자에게 묻지 않아요(포커스·키보드와 상관없어요).
   */
  async #smokeAntigravity(adapter: AgentAdapter, prompt: string, nonce: string): Promise<{ ok: boolean; detail: string }> {
    const folderPath = resolveFolderPath(this.#d.config(), this.#d.hostEnv());
    if (!folderPath) return { ok: false, detail: 'no folder to check the session list' };
    if (!this.#d.daemon.api) return { ok: false, detail: 'daemon not connected (cannot verify)' };
    const marker = `${SMOKE_MARKER_PREFIX}${nonce}`;
    const exclude = await this.#daemonBinder.snapshot('antigravity', folderPath);
    if (!exclude) return { ok: false, detail: 'session list unavailable (cannot verify)' };
    const openedAt = Date.now();
    const o = await adapter.open(undefined, undefined);
    if (o.opened === false) return { ok: false, detail: `not opened: ${o.detail ?? 'unknown'}` };
    await sleep(this.#settleMs());
    const f = await adapter.fill(undefined, prompt);
    if (!f.filled) return { ok: false, detail: `not filled: ${f.detail ?? 'unknown'}` };
    await sleep(DAEMON_BIND_TUNING.fillSettleMs);
    const r = await adapter.send(this.#d.sender, undefined);
    if (!r.ok) return { ok: false, detail: r.detail };
    const s = await this.#daemonBinder.waitForNew({
      agent: 'antigravity',
      cwd: folderPath,
      openedAt,
      exclude,
      match: (x) => x.lastPrompt?.includes(marker) === true,
      requireMatch: true,
      pollMs: DAEMON_BIND_TUNING.pollMs,
      timeoutMs: DAEMON_BIND_TUNING.smokeTimeoutMs,
    });
    if (s) return { ok: true, detail: `verified in session ${s.id}` };
    return { ok: false, detail: 'no new session with the smoke marker within 90 s' };
  }

  async #smokeCodex(adapter: AgentAdapter, prompt: string): Promise<{ ok: boolean; detail: string }> {
    await adapter.open(undefined, undefined);
    await sleep(this.#settleMs());
    if (!vscode.window.state.focused) return { ok: false, detail: 'window not focused' };
    const r = await adapter.send(this.#d.sender, prompt);
    if (!r.ok) return { ok: false, detail: r.detail };
    return askUser('Codex');
  }
}

function waitForFocus(ms: number): Promise<boolean> {
  if (vscode.window.state.focused) return Promise.resolve(true);
  return new Promise((resolve) => {
    const sub = vscode.window.onDidChangeWindowState((s) => {
      if (!s.focused) return;
      clearTimeout(t);
      sub.dispose();
      resolve(true);
    });
    const t = setTimeout(() => {
      sub.dispose();
      resolve(false);
    }, ms);
  });
}

async function askUser(name: string): Promise<{ ok: boolean; detail: string }> {
  const sent = vscode.l10n.t('It was sent');
  const notSent = vscode.l10n.t('It was not sent');
  const a = await vscode.window.showInformationMessage(vscode.l10n.t('Was the test prompt sent in the {0} panel?', name), { modal: true }, sent, notSent);
  if (a === sent) return { ok: true, detail: 'confirmed by user' };
  return { ok: false, detail: a === notSent ? 'user reported not sent' : 'not confirmed' };
}

/** 스모크로 만든 임시 세션의 기록에 표식이 있는지만 봐요(앞 2MB, 내용은 로그에 남기지 않아요). */
async function transcriptHasMarker(sessionId: string, marker: string): Promise<boolean> {
  const projects = join(claudeConfigDir(), 'projects');
  let dirs: string[];
  try {
    dirs = await readdir(projects);
  } catch {
    return false;
  }
  for (const d of dirs) {
    const file = join(projects, d, `${sessionId}.jsonl`);
    let fh;
    try {
      fh = await openFile(file, 'r');
    } catch {
      continue;
    }
    try {
      const buf = Buffer.alloc(2 * 1024 * 1024);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return buf.subarray(0, bytesRead).toString('utf8').includes(marker);
    } finally {
      await fh.close();
    }
  }
  return false;
}

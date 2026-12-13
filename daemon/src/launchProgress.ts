// C3(2026-11-05) 창 띄우기 준비 진행 — 첫 실행 때 Mark42 확장·한국어 언어 팩 설치, 창 열기, 에이전트 확장 받기를
// `<home>\run\launch-progress.json`에 써요. 준비가 700ms 넘게 걸리면 작은 진행 창(`mk42-hub.exe --progress <파일>`)을 띄워요.
// 한꺼번에 여러 창을 띄우면(재개) 한 파일에 단계를 합쳐요 — 모두 끝나야 done. 실패는 창을 막지 않아요(실패 단계 + 경고 로그).
// 재개(resume.ts)는 에이전트 창 목록(beginBatch, 2026-12-11)을 더해요 — `window:*` 단계 줄(group 'windows')로 창마다 단계를 보여 주고,
// 한 준비(run)에 재개 창이 둘 이상이면 설치 일이 없어도 바로 진행 창을 띄워요.
import { existsSync, promises as fsp } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, join } from 'node:path';
import type { AgentKind, OpenProgressStage } from '@mark42/protocol';
import { pathKey } from '@mark42/protocol/paths';
import { hubHostExe } from './edge.ts';
import { atomicWriteFile } from './fsutil.ts';
import { defineMessages, osUiLanguage, type UiLanguage } from './i18n.ts';
import { defaultSpawn, sanitizeLaunchEnv } from './launcher.ts';
import { errMsg, type Logger } from './log.ts';

export type LaunchStepId = 'mark42-extension' | 'language-pack' | 'open-window' | 'codex-extension' | 'claude-extension' | 'antigravity-extension';
export type LaunchStepState = 'pending' | 'running' | 'done' | 'failed' | 'skipped';
export type LaunchStepEnd = 'done' | 'failed' | 'skipped';

/** 재개 창 목록 줄 id — `window:<묶음 번호>:<고정 세션 id>`, 넘친 줄은 `window:more` */
export type LaunchWindowStepId = `window:${string}`;

export interface LaunchProgressStep {
  id: LaunchStepId | LaunchWindowStepId;
  label: string;
  state: LaunchStepState;
  detail?: string;
  /** 'windows' = 재개 창 목록 줄(옛 진행 창은 모르는 필드라 무시하고 보통 줄로 그려요) */
  group?: 'windows';
}

/** C3 파일 형식 */
export interface LaunchProgressDoc {
  schema: 1;
  id: string;
  updatedAt: string;
  lang: UiLanguage;
  title: string;
  steps: LaunchProgressStep[];
  done: boolean;
  error: string | null;
}

const t = defineMessages({
  en: {
    title: 'Preparing Mk42',
    'mark42-extension': 'Installing the Mark42 extension',
    'language-pack': 'Installing the Korean language pack',
    'open-window': 'Opening the window',
    'codex-extension': 'Downloading the Codex extension',
    'claude-extension': 'Installing the Claude Code extension',
    'antigravity-extension': 'Antigravity extension',
    error: 'Something went wrong while preparing — log: {0}',
    titleWindows: 'Opening agent windows',
    'w.queued': 'Waiting',
    'w.launching': 'Starting',
    'w.window': 'Window opening',
    'w.session': 'Opening the session',
    'w.extension': 'Waiting for the agent extension',
    'w.agent': 'Agent extension ready',
    'w.panel': 'Opening the panel',
    'w.settings': 'Applying {0}',
    'w.prompt': 'Sending the prompt',
    'w.done': 'Ready',
    'w.filled': 'Filled, not sent',
    'w.open': 'Already open',
    'w.failed': 'Failed',
    'w.alive': 'Running elsewhere',
    'w.resuming': 'Being opened elsewhere',
    'w.notFound': 'Not found',
    'w.noWindow': 'No response',
    'w.noReport': 'No report',
    'w.more': '+{0} more',
    windowsError: '{0} window(s) need attention — log: {1}',
    windowsFilled: "{0} window(s) were only filled — apply from that window's status bar",
  },
  ko: {
    title: 'Mk42 준비 중',
    'mark42-extension': 'Mark42 확장 설치',
    'language-pack': '한국어 언어 팩 설치',
    'open-window': '창 여는 중',
    'codex-extension': 'Codex 확장 받는 중',
    'claude-extension': 'Claude Code 확장 설치',
    'antigravity-extension': 'Antigravity 확장',
    error: '준비하다 문제가 생겼어요 — 로그: {0}',
    titleWindows: '에이전트 창 여는 중',
    'w.queued': '대기 중',
    'w.launching': '창 띄우는 중',
    'w.window': '창 뜨는 중',
    'w.session': '세션 여는 중',
    'w.extension': '에이전트 확장 기다리는 중',
    'w.agent': '에이전트 확장 준비됨',
    'w.panel': '패널 여는 중',
    'w.settings': '설정 적용 중 {0}',
    'w.prompt': '프롬프트 보내는 중',
    'w.done': '준비됨',
    'w.filled': '입력만 됨',
    'w.open': '이미 열려 있어요',
    'w.failed': '실패',
    'w.alive': '다른 곳에서 실행 중',
    'w.resuming': '다른 재개가 여는 중',
    'w.notFound': '찾을 수 없음',
    'w.noWindow': '창이 응답하지 않아요',
    'w.noReport': '보고 없음',
    'w.more': '외 {0}개',
    windowsError: '창 {0}개는 확인이 필요해요 — 로그: {1}',
    windowsFilled: '창 {0}개는 입력만 됐어요 — 그 창 아래 상태 표시줄에서 적용',
  },
});

/** 단계 순서(파일에 이 순서로 써요) */
const STEP_ORDER: readonly LaunchStepId[] = [
  'mark42-extension',
  'language-pack',
  'open-window',
  'codex-extension',
  'claude-extension',
  'antigravity-extension',
];

export function launchProgressPath(home: string): string {
  return join(home, 'run', 'launch-progress.json');
}

/** 받은 바이트 → `120 / 600 MB`(전체를 모르면 `120 MB`) */
export function formatBytesDetail(received: number, total?: number): string {
  const mb = (b: number) => String(Math.round(b / (1024 * 1024)));
  return total && total > 0 ? `${mb(received)} / ${mb(total)} MB` : `${mb(received)} MB`;
}

/**
 * 에이전트 확장 업데이트 결과(agentUpdates.ts status) → 단계 끝 — pending(사용자 확인 대기)은 건너뜀.
 * 갤러리에 이 PC용 판이 없어 실패했고 공식 VSIX 길을 권하면(offer no-gallery-build) 사용자가 할 일이라 실패 대신 건너뜀
 */
export function stepEndOfUpdate(status: string | undefined, offer?: { reason: string }): LaunchStepEnd {
  if (status === 'updated' || status === 'current') return 'done';
  if (status === 'pending') return 'skipped';
  if (status === 'failed' && offer?.reason === 'no-gallery-build') return 'skipped';
  return 'failed';
}

/** 창 띄우기 하나(AppLauncher.launch)의 진행 보고 */
export interface LaunchTicket {
  /** 그 단계 시작(running) */
  start(id: LaunchStepId, detail?: string): void;
  /** 진행 중인 단계의 덧붙임(예: 받은 MB) */
  detail(id: LaunchStepId, detail: string): void;
  /** 받은 바이트 → detail `120 / 600 MB` */
  bytes(id: LaunchStepId, received: number, total?: number): void;
  finish(id: LaunchStepId, end: LaunchStepEnd): void;
  /** 띄운 창의 Mark42 확장이 hello할 때까지 open-window — 이번 준비에 다른 단계가 있을 때만(평소 창 띄우기에는 진행 창이 안 떠요) */
  waitForWindow(workspaceFile: string): void;
  /** 이 띄우기가 더 붙일 단계가 없어요(시작한 단계는 끝날 때까지 남아요) */
  seal(): void;
}

export interface LaunchProgressLike {
  begin(): LaunchTicket;
}

/** 재개 사전 확인에서 건너뛴 이유(resume.ts ResumeSkip['reason']) */
export type WindowSkipReason = 'alive' | 'open' | 'resuming' | 'not-found' | 'live-check-failed' | 'launch-failed';

/** 진행 창 목록에 넣을 재개 창 하나 */
export interface LaunchBatchItem {
  pinId: string;
  folderPath: string;
  agent: AgentKind;
  /** 세션 제목(고정 세션 이름) */
  title?: string;
  /** 사전 확인에서 건너뛰었으면 그 이유 — 목록에 이유와 함께 보여요(창 수에는 안 세요) */
  skip?: { reason: WindowSkipReason; detail?: string };
}

/** 재개 한 번(resume.ts runTargets)의 창 목록 — 창마다 띄우기 단계를 알려요. 창의 hello·단계·결과는 windowHello·windowStage·windowResult로 따로 와요 */
export interface LaunchBatch {
  launching(pinId: string): void;
  launched(pinId: string, r: { status: 'launched' | 'focused'; slotId?: string; requestId?: string }): void;
  failed(pinId: string, detail: string): void;
  skipped(pinId: string, reason: WindowSkipReason, detail?: string): void;
  title(pinId: string, title: string): void;
  /** 이 재개가 더 띄울 창이 없어요 — 모든 창이 끝나면 준비가 끝나요 */
  end(): void;
}

/** 재개 창 하나의 단계(앞으로만 가요) */
type WinStage =
  | 'queued'
  | 'launching'
  | 'window'
  | 'session'
  | 'extension'
  | 'agent'
  | 'panel'
  | 'settings'
  | 'prompt'
  | 'done'
  | 'filled'
  | 'open'
  | 'failed'
  | 'skipped'
  | 'noReport';

const WIN_RANK: Record<WinStage, number> = {
  queued: 0,
  launching: 1,
  window: 2,
  session: 3,
  extension: 4,
  agent: 5,
  panel: 6,
  settings: 7,
  prompt: 8,
  done: 9,
  filled: 9,
  open: 9,
  failed: 9,
  skipped: 9,
  noReport: 9,
};

const WIN_STATE: Record<WinStage, LaunchStepState> = {
  queued: 'pending',
  launching: 'running',
  window: 'running',
  session: 'running',
  extension: 'running',
  agent: 'running',
  panel: 'running',
  settings: 'running',
  prompt: 'running',
  done: 'done',
  filled: 'done',
  open: 'done',
  failed: 'failed',
  skipped: 'skipped',
  noReport: 'skipped',
};

/** 창이 알린 단계(window.openProgress) → 목록 단계 */
const STAGE_OF_OPEN_PROGRESS: Record<OpenProgressStage, WinStage> = {
  received: 'session',
  'extension-wait': 'extension',
  agent: 'agent',
  panel: 'panel',
  settings: 'settings',
  prompt: 'prompt',
};

const isWinTerminal = (s: WinStage) => WIN_RANK[s] >= 9;

/**
 * 결과 보고(window.reportResult detail)가 «입력만 됨»(설정 명령·프롬프트를 채웠지만 보내지 못함)인지 — 확장 결과 문구와 맞춰요.
 * `fill-only(not-requested)`는 자동 전송을 안 한 보통 열기라 빼요.
 */
export const FILLED_RESULT_RE = /pending |fill-only\((?!not-requested)|settings not sent\((?!not-requested)|filled but not sent|copied to clipboard/;
/** ok:false 결과 중 «적용 안 됨»을 남긴 것(확장 #pendingOutcome의 마지막 `pending <단계>` 조각) */
const PENDING_SEGMENT_RE = /(?:^|; )pending /;

/** 진행 창 줄 상한(진행 창이 12줄까지 그려요)·detail 상한(32자) */
const MAX_ROWS = 12;
const DETAIL_MAX = 32;
/** 목록에 나오기 전에 온 hello·결과·단계를 잠깐 들고 있어요 */
const EARLY_MAX = 50;
const EARLY_TTL_MS = 2 * 60_000;
/** 진행 창을 바로 띄우는 재개 창 수(한 준비 안에서, 건너뛴 창은 빼요) */
const BATCH_MIN_WINDOWS = 2;

interface WinItem {
  key: string;
  pinId: string;
  folder: string;
  agent: AgentKind;
  title?: string;
  /** 사전 확인을 통과한 창(목록을 띄울지 셀 때) */
  planned: boolean;
  stage: WinStage;
  detail?: string;
  /** 건너뛴 이유(stage skipped) */
  reason?: WindowSkipReason;
  /** 창이 응답하지 않아 실패 */
  noWindow?: boolean;
  slotId?: string;
  requestId?: string;
  /** launching 때 — 그보다 앞선 hello는 이 창이 아니에요 */
  launchingAt?: number;
  /** hello 뒤 결과 보고 시간 재기를 시작했어요 */
  reporting?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  run: Run;
  resultTimeoutMs: number;
}

export interface LaunchProgressOptions {
  home: string;
  /** 문구 언어(기본 {@link osUiLanguage}) */
  language?: () => Promise<UiLanguage>;
  /** 진행 창 띄우기(기본: `mk42-hub.exe --progress <파일>`, exe가 없으면 안 띄워요) — 시험에서 바꿔요 */
  spawnWindow?: (file: string) => Promise<{ pid?: number } | undefined>;
  /** 기본 진행 창 exe(settings.hubHostPath ?? `<home>\hub\mk42-hub.exe`) */
  hubExe?: () => string;
  isAlive?: (pid: number) => boolean;
  /** 준비가 이만큼 넘게 걸릴 때만 진행 창(기본 700ms) */
  showDelayMs?: number;
  /** open-window 최대 대기(기본 90초) */
  windowTimeoutMs?: number;
  /** 파일 쓰기 몰아 쓰기 간격(기본 150ms) */
  writeDelayMs?: number;
  /** 재개 창의 결과 보고 최대 대기(기본 120초, beginBatch가 주면 그 값) — 지나면 «보고 없음» */
  resultTimeoutMs?: number;
  /** 오류 줄에 보여 줄 로그 파일(기본 `<home>\logs\mk42d.log`) */
  logFile?: string;
  now?: () => number;
  log?: Logger;
}

interface StepHolder {
  state: LaunchStepState;
  detail?: string;
  at: number;
}

interface Run {
  id: string;
  startedAt: number;
  steps: Map<LaunchStepId, Map<number, StepHolder>>;
  /** 아직 seal하지 않은 띄우기 */
  open: Set<number>;
  shown: boolean;
  written: boolean;
  finished: boolean;
  showTimer?: ReturnType<typeof setTimeout>;
  /** 재개 창 목록(재개 한 번 = 묶음 하나, 온 차례대로) */
  batches: { no: number; items: WinItem[] }[];
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const TERMINAL: ReadonlySet<LaunchStepState> = new Set(['done', 'failed', 'skipped']);

/**
 * 한 번 실패·건너뜀으로 끝난 뒤에는 이 데몬 실행 동안 다시 보이지 않는 단계(검토 2026-11-05) — 검증에 막힌 Claude Code·프록시 뒤 Codex 받기·
 * 언어 팩처럼 계속 실패하는 상태면 창을 띄울 때마다 진행·오류 창이 뜨지 않게. 설치 시도는 그대로 해요(로그에 남아요). 성공하면 다시 보여요.
 */
const QUIET_AFTER_FAILURE: ReadonlySet<LaunchStepId> = new Set(['language-pack', 'codex-extension', 'claude-extension', 'antigravity-extension']);
/** 오류 줄은 사용자가 기다리는 단계가 실패했을 때만 — 뒤에서 하는 에이전트 확장 설치 실패는 단계 표시(✕)와 로그로만 */
const ERROR_LINE_STEPS: ReadonlySet<LaunchStepId> = new Set(['mark42-extension', 'language-pack']);

export class LaunchProgress implements LaunchProgressLike {
  readonly file: string;
  #opts: LaunchProgressOptions;
  #run: Run | undefined;
  #seq = 0;
  #windowPid: number | undefined;
  #lang: Promise<UiLanguage> | undefined;
  /** pathKey(워크스페이스 파일) → hello를 기다리는 끝내기 함수들 */
  #waits = new Map<string, Set<() => void>>();
  #writeTimer: ReturnType<typeof setTimeout> | undefined;
  #writing: Promise<void> = Promise.resolve();
  #writeWarned = false;
  /** {@link QUIET_AFTER_FAILURE} 중 이번 데몬 실행에서 실패·건너뜀으로 끝난 단계 */
  #quiet = new Set<LaunchStepId>();
  /** 재개 창 목록 — slotId·requestId → 그 창 줄 */
  #bySlot = new Map<string, WinItem>();
  #byRequest = new Map<string, WinItem>();
  /** 목록 창보다 먼저 온 hello(slotId → 시각)·결과·단계 — 순서와 상관없이 맞춰요 */
  #earlyHello = new Map<string, { at: number }>();
  #earlyResult = new Map<string, { ok: boolean; detail?: string; at: number }>();
  #earlyStage = new Map<string, { stage: OpenProgressStage; detail?: string; at: number }>();

  constructor(opts: LaunchProgressOptions) {
    this.#opts = opts;
    this.file = launchProgressPath(opts.home);
  }

  /** 지난 실행(데몬이 죽었을 때 등)이 남긴 파일을 지워요 — 남은 진행 창은 파일이 없어지면 닫혀요 */
  async clearStale(): Promise<void> {
    if (this.#run) return;
    await fsp.rm(this.file, { force: true }).catch(() => undefined);
  }

  begin(): LaunchTicket {
    const run = this.#currentRun();
    const no = ++this.#seq;
    run.open.add(no);
    const detail = (id: LaunchStepId, text: string) => {
      const h = run.steps.get(id)?.get(no);
      if (h && !TERMINAL.has(h.state)) this.#set(run, no, id, h.state, text);
    };
    const ticket: LaunchTicket = {
      start: (id, text) => {
        if (this.#quiet.has(id) && !run.steps.get(id)?.has(no)) return;
        this.#set(run, no, id, 'running', text);
      },
      detail,
      bytes: (id, received, total) => detail(id, formatBytesDetail(received, total)),
      finish: (id, end) => {
        if (QUIET_AFTER_FAILURE.has(id)) {
          if (end === 'done') this.#quiet.delete(id);
          else this.#quiet.add(id);
        }
        if (run.steps.get(id)?.has(no)) this.#set(run, no, id, end);
      },
      waitForWindow: (workspaceFile) => this.#waitForWindow(run, no, workspaceFile),
      seal: () => {
        if (!run.open.delete(no)) return;
        this.#changed(run);
      },
    };
    return ticket;
  }

  /**
   * 창의 Mark42 확장이 데몬에 hello했어요(server.ts) — 그 워크스페이스의 open-window를 끝내고, 재개 창 목록의 그 슬롯 창을 «세션 여는 중»으로.
   * 옛 호출(워크스페이스 파일 문자열)도 받아요.
   */
  windowHello(info: string | { workspaceFile?: string; slotId?: string } | undefined): void {
    const w = typeof info === 'string' ? { workspaceFile: info } : (info ?? {});
    if (w.slotId) {
      const item = this.#bySlot.get(w.slotId);
      if (item && !item.run.finished) this.#hello(item);
      else this.#remember(this.#earlyHello, w.slotId, {});
    }
    if (!w.workspaceFile) return;
    const key = pathKey(w.workspaceFile);
    const set = this.#waits.get(key);
    if (!set) return;
    this.#waits.delete(key);
    for (const done of set) done();
  }

  /**
   * 재개 한 번의 창 목록을 시작해요(resume.ts가 사전 확인 직후, 차례를 받기 전에). 늘 지금 준비(run)에 붙어서 end() 전에는 준비가 끝나지 않아요.
   * 한 준비에 건너뛰지 않은 창이 둘 이상이면(따로 누른 재개가 차례를 기다리는 것도) 바로 진행 창을 띄워요.
   */
  beginBatch(items: readonly LaunchBatchItem[], o?: { resultTimeoutMs?: number }): LaunchBatch {
    const run = this.#currentRun();
    const no = ++this.#seq;
    run.open.add(no);
    const resultTimeoutMs = o?.resultTimeoutMs ?? this.#opts.resultTimeoutMs ?? 120_000;
    const list: WinItem[] = items.map((it) => ({
      key: `${no}:${it.pinId}`,
      pinId: it.pinId,
      folder: basename(it.folderPath) || it.folderPath,
      agent: it.agent,
      ...(it.title?.trim() ? { title: it.title.trim() } : {}),
      planned: !it.skip,
      stage: 'queued',
      run,
      resultTimeoutMs,
    }));
    run.batches.push({ no, items: list });
    list.forEach((item, i) => {
      const skip = items[i]!.skip;
      if (skip) this.#skip(item, skip.reason, skip.detail, false);
    });
    this.#changed(run);
    this.#reveal(run);
    const find = (pinId: string) => list.find((x) => x.pinId === pinId && !isWinTerminal(x.stage)) ?? list.find((x) => x.pinId === pinId);
    return {
      launching: (pinId) => {
        const item = find(pinId);
        if (!item) return;
        item.launchingAt = this.#now();
        this.#advance(item, 'launching');
        this.#reveal(run);
      },
      launched: (pinId, r) => {
        const item = find(pinId);
        if (item) this.#launched(item, r);
      },
      failed: (pinId, detail) => {
        const item = find(pinId);
        if (item) this.#advance(item, 'failed', detail);
      },
      skipped: (pinId, reason, detail) => {
        const item = find(pinId);
        if (item) this.#skip(item, reason, detail, true);
      },
      title: (pinId, title) => {
        const item = find(pinId);
        if (!item || !title.trim() || run.finished) return;
        item.title = title.trim();
        this.#changed(run);
      },
      end: () => {
        if (!run.open.delete(no)) return;
        // 재개가 도중에 멈췄으면(던짐) 띄우지 못한 창은 실패로 — 따라갈 창(slot·요청)이 없어 저절로 끝나지 않아서 준비가 끝나지 않아요
        for (const item of list) {
          if (isWinTerminal(item.stage) || item.slotId || item.requestId) continue;
          this.#advance(item, 'failed', 'not launched');
        }
        this.#changed(run, true);
      },
    };
  }

  /** 재개 창이 알린 단계(window.openProgress) */
  windowStage(requestId: string, stage: OpenProgressStage, detail?: string): void {
    const item = this.#byRequest.get(requestId);
    if (!item || item.run.finished) {
      this.#remember(this.#earlyStage, requestId, { stage, ...(detail ? { detail } : {}) });
      return;
    }
    this.#stage(item, stage, detail);
  }

  /** 재개 창의 결과 보고(window.reportResult) — 성공이면 «준비됨»(채우기만 했으면 «입력만 됨»), 실패면 실패와 마지막 메모 */
  windowResult(requestId: string, ok: boolean, detail?: string): void {
    const item = this.#byRequest.get(requestId);
    if (!item || item.run.finished) {
      this.#remember(this.#earlyResult, requestId, { ok, ...(detail !== undefined ? { detail } : {}) });
      return;
    }
    this.#result(item, ok, detail);
  }

  /** 지금 상태(시험·진단용) */
  snapshot(lang: UiLanguage = 'en'): LaunchProgressDoc | undefined {
    return this.#run ? this.#doc(this.#run, lang) : undefined;
  }

  #currentRun(): Run {
    if (this.#run && !this.#run.finished) return this.#run;
    const run: Run = {
      id: `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      startedAt: this.#now(),
      steps: new Map(),
      open: new Set(),
      shown: false,
      written: false,
      finished: false,
      batches: [],
    };
    this.#run = run;
    const delay = this.#opts.showDelayMs ?? 700;
    run.showTimer = setTimeout(() => void this.#maybeShow(run), delay);
    run.showTimer.unref?.();
    return run;
  }

  #now(): number {
    return (this.#opts.now ?? Date.now)();
  }

  #language(): Promise<UiLanguage> {
    this.#lang ??= (this.#opts.language ?? osUiLanguage)().catch(() => 'en' as const);
    return this.#lang;
  }

  /** open-window를 뺀 단계가 있나 — 이게 «준비»예요 */
  #hasWork(run: Run): boolean {
    return [...run.steps.keys()].some((id) => id !== 'open-window');
  }

  /** 진행 창을 띄울 만한가 — 준비(설치) 일이 있거나, 재개 창(건너뛰지 않은)이 둘 이상 */
  #visible(run: Run): boolean {
    if (this.#hasWork(run)) return true;
    let n = 0;
    for (const b of run.batches) for (const it of b.items) if (it.planned) n++;
    return n >= BATCH_MIN_WINDOWS;
  }

  /** 재개 창 목록으로 처음 보일 만해졌으면 기다리지 않고 바로 띄워요 */
  #reveal(run: Run): void {
    if (run.finished || run.shown || this.#run !== run || this.#hasWork(run) || !this.#visible(run)) return;
    if (run.showTimer) clearTimeout(run.showTimer);
    run.showTimer = undefined;
    void this.#maybeShow(run);
  }

  #winItems(run: Run): WinItem[] {
    return run.batches.flatMap((b) => b.items);
  }

  #remember<V extends object>(map: Map<string, V & { at: number }>, key: string, v: V): void {
    const now = this.#now();
    map.delete(key);
    map.set(key, { ...v, at: now });
    for (const [k, x] of map) {
      if (map.size <= EARLY_MAX && now - x.at <= EARLY_TTL_MS) break;
      map.delete(k);
    }
  }

  #takeEarly<V extends { at: number }>(map: Map<string, V>, key: string, since = -Infinity): V | undefined {
    const v = map.get(key);
    if (!v) return undefined;
    map.delete(key);
    return this.#now() - v.at <= EARLY_TTL_MS && v.at >= since ? v : undefined;
  }

  #clearTimer(item: WinItem): void {
    if (item.timer) clearTimeout(item.timer);
    item.timer = undefined;
  }

  #startTimer(item: WinItem, ms: number, fire: () => void): void {
    this.#clearTimer(item);
    item.timer = setTimeout(() => {
      item.timer = undefined;
      fire();
    }, ms);
    item.timer.unref?.();
  }

  /** 단계를 앞으로만 옮겨요(끝난 창은 그대로) */
  #advance(item: WinItem, stage: WinStage, detail?: string): void {
    const run = item.run;
    if (run.finished || isWinTerminal(item.stage)) return;
    if (WIN_RANK[stage] < WIN_RANK[item.stage]) return;
    if (stage === item.stage && detail === item.detail) return;
    item.stage = stage;
    if (detail !== undefined) item.detail = detail;
    else delete item.detail;
    const end = isWinTerminal(stage);
    if (end) this.#settle(item);
    this.#changed(run, end);
  }

  /** 끝난 창 — 시계를 멈추고 찾기 표에서 빼요(«보고 없음»은 늦게 온 결과를 받게 남겨요) */
  #settle(item: WinItem): void {
    this.#clearTimer(item);
    if (item.slotId && this.#bySlot.get(item.slotId) === item) this.#bySlot.delete(item.slotId);
    if (item.stage !== 'noReport' && item.requestId && this.#byRequest.get(item.requestId) === item) this.#byRequest.delete(item.requestId);
  }

  #skip(item: WinItem, reason: WindowSkipReason, detail: string | undefined, live: boolean): void {
    if (reason === 'launch-failed' || reason === 'live-check-failed') {
      if (live) this.#advance(item, 'failed', detail);
      else {
        item.stage = 'failed';
        if (detail) item.detail = detail;
      }
      return;
    }
    item.reason = reason;
    if (live) this.#advance(item, 'skipped');
    else item.stage = 'skipped';
  }

  #launched(item: WinItem, r: { status: 'launched' | 'focused'; slotId?: string; requestId?: string }): void {
    if (item.run.finished || isWinTerminal(item.stage)) return;
    // 그 세션을 이미 든 창을 앞으로만(요청 없음) — 기다릴 것이 없어요
    if (r.status === 'focused' && !r.requestId) {
      this.#advance(item, 'open');
      return;
    }
    if (r.slotId) {
      item.slotId = r.slotId;
      this.#bySlot.set(r.slotId, item);
    }
    if (r.requestId) {
      item.requestId = r.requestId;
      this.#byRequest.set(r.requestId, item);
    }
    if (!r.slotId && !r.requestId) {
      this.#advance(item, 'done'); // 따라갈 창·요청이 없어요
      return;
    }
    if (r.status === 'focused') {
      // 이미 붙어 있는 슬롯 창에 요청을 보냈어요 — 바로 세션 여는 중
      this.#hello(item);
    } else {
      this.#advance(item, 'window');
      if (r.slotId && this.#takeEarly(this.#earlyHello, r.slotId, item.launchingAt ?? -Infinity)) this.#hello(item);
      else if (!isWinTerminal(item.stage)) {
        const ms = this.#opts.windowTimeoutMs ?? 90_000;
        this.#startTimer(item, ms, () => {
          this.#opts.log?.warn(`resume window ${item.pinId}: no hello within ${Math.round(ms / 1000)} s`);
          item.noWindow = true;
          this.#advance(item, 'failed');
        });
      }
    }
    if (r.requestId) {
      const st = this.#takeEarly(this.#earlyStage, r.requestId);
      if (st) this.#stage(item, st.stage, st.detail);
      const res = this.#takeEarly(this.#earlyResult, r.requestId);
      if (res) this.#result(item, res.ok, res.detail);
    }
  }

  /** 창이 붙었어요 — 세션 여는 중, 결과 보고 시간 재기 시작 */
  #hello(item: WinItem): void {
    if (item.run.finished || isWinTerminal(item.stage)) return;
    this.#clearTimer(item);
    this.#advance(item, 'session');
    if (!item.requestId) {
      this.#advance(item, 'done'); // 기다릴 결과 보고가 없어요
      return;
    }
    if (item.reporting) return;
    item.reporting = true;
    this.#startTimer(item, item.resultTimeoutMs, () => {
      this.#opts.log?.warn(`resume window ${item.pinId}: no result within ${Math.round(item.resultTimeoutMs / 1000)} s`);
      this.#advance(item, 'noReport');
    });
  }

  #stage(item: WinItem, stage: OpenProgressStage, detail?: string): void {
    if (WIN_RANK[item.stage] < WIN_RANK.session) this.#hello(item); // 단계가 왔으면 창은 붙어 있어요
    const s = STAGE_OF_OPEN_PROGRESS[stage];
    this.#advance(item, s, s === 'settings' ? detail : undefined);
  }

  #result(item: WinItem, ok: boolean, detail?: string): void {
    const run = item.run;
    if (run.finished) return;
    // 끝난 창은 그대로 — 다만 «보고 없음»은 늦게 온 결과를 받아요(준비가 아직 열려 있을 때)
    if (item.stage === 'noReport') {
      item.stage = 'session';
      item.reporting = true;
    }
    if (isWinTerminal(item.stage)) return;
    const d = detail ?? '';
    if (ok) this.#advance(item, FILLED_RESULT_RE.test(d) ? 'filled' : 'done');
    // 확장은 «적용 안 됨»을 남긴 결과(#pendingOutcome)를 ok:false + `pending …` 조각으로 보내요 — 그건 입력만 된 거예요.
    // 다른 ok:false는 앞쪽에 `fill-only(…)` 메모가 있어도 실패로 둬요(그래서 FILLED_RESULT_RE 전체가 아니라 pending 조각만 봐요)
    else if (PENDING_SEGMENT_RE.test(d)) this.#advance(item, 'filled');
    else {
      const last = d.split(';').map((x) => x.trim()).filter(Boolean).at(-1);
      this.#advance(item, 'failed', last);
    }
    if (item.requestId && this.#byRequest.get(item.requestId) === item) this.#byRequest.delete(item.requestId);
  }

  #winLabel(item: WinItem): string {
    const agent = item.agent === 'claude' ? 'Claude Code' : item.agent === 'codex' ? 'Codex' : item.agent === 'antigravity' ? 'Antigravity' : String(item.agent);
    return `${item.folder} · ${agent}${item.title ? ` — ${clip(item.title, 60)}` : ''}`;
  }

  #winDetail(lang: UiLanguage, item: WinItem): string {
    switch (item.stage) {
      case 'settings':
        return clip(item.detail ? t(lang, 'w.settings', clip(item.detail, 24)) : t(lang, 'w.settings', '').trim(), DETAIL_MAX);
      case 'failed':
        if (item.noWindow) return t(lang, 'w.noWindow');
        return clip(item.detail ? `${t(lang, 'w.failed')} · ${item.detail}` : t(lang, 'w.failed'), DETAIL_MAX);
      case 'skipped':
        return t(
          lang,
          item.reason === 'open' ? 'w.open' : item.reason === 'resuming' ? 'w.resuming' : item.reason === 'not-found' ? 'w.notFound' : 'w.alive',
        );
      default:
        return t(lang, `w.${item.stage}`);
    }
  }

  #set(run: Run, no: number, id: LaunchStepId, state: LaunchStepState, detail?: string): void {
    if (run.finished) return;
    let holders = run.steps.get(id);
    if (!holders) {
      holders = new Map();
      run.steps.set(id, holders);
    }
    const prev = holders.get(no);
    holders.set(no, { state, detail: detail ?? (state === 'running' ? prev?.detail : undefined), at: this.#now() });
    if (state === 'running' && id !== 'open-window' && this.#now() - run.startedAt >= (this.#opts.showDelayMs ?? 700)) void this.#maybeShow(run);
    this.#changed(run, TERMINAL.has(state));
  }

  #waitForWindow(run: Run, no: number, workspaceFile: string): void {
    if (run.finished || !this.#hasWork(run)) return;
    const key = pathKey(workspaceFile);
    let finished = false;
    const end = (state: LaunchStepEnd) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      this.#waits.get(key)?.delete(onHello);
      if (this.#waits.get(key)?.size === 0) this.#waits.delete(key);
      this.#set(run, no, 'open-window', state);
    };
    const onHello = () => end('done');
    const timer = setTimeout(() => {
      this.#opts.log?.warn(`no hello from the window of ${workspaceFile} within ${Math.round((this.#opts.windowTimeoutMs ?? 90_000) / 1000)} s`);
      end('skipped');
    }, this.#opts.windowTimeoutMs ?? 90_000);
    timer.unref?.();
    let set = this.#waits.get(key);
    if (!set) {
      set = new Set();
      this.#waits.set(key, set);
    }
    set.add(onHello);
    this.#set(run, no, 'open-window', 'running');
  }

  /** 단계 하나의 모아 본 상태: 하나라도 진행 중이면 running, 아니면 실패가 있으면 failed, 다 건너뛰었으면 skipped, 나머지 done */
  #aggregate(holders: Map<number, StepHolder>): { state: LaunchStepState; detail?: string } {
    const all = [...holders.values()];
    const live = all.filter((h) => !TERMINAL.has(h.state));
    if (live.length > 0) {
      const state = live.some((h) => h.state === 'running') ? 'running' : 'pending';
      const detail = live.filter((h) => h.detail).sort((a, b) => b.at - a.at)[0]?.detail;
      return detail ? { state, detail } : { state };
    }
    if (all.some((h) => h.state === 'failed')) return { state: 'failed' };
    if (all.every((h) => h.state === 'skipped')) return { state: 'skipped' };
    return { state: 'done' };
  }

  #isDone(run: Run): boolean {
    if (run.open.size > 0) return false;
    for (const holders of run.steps.values()) if (!TERMINAL.has(this.#aggregate(holders).state)) return false;
    for (const b of run.batches) for (const it of b.items) if (!isWinTerminal(it.stage)) return false;
    return true;
  }

  #doc(run: Run, lang: UiLanguage): LaunchProgressDoc {
    const steps: LaunchProgressStep[] = [];
    const wins = this.#winItems(run);
    for (const id of STEP_ORDER) {
      // 재개 창 목록이 있으면 창마다 줄이 있으니 모아 본 «창 여는 중» 줄은 빼요
      if (id === 'open-window' && wins.length > 0) continue;
      const holders = run.steps.get(id);
      if (!holders || holders.size === 0) continue;
      const a = this.#aggregate(holders);
      steps.push({ id, label: t(lang, id), state: a.state, ...(a.detail ? { detail: a.detail } : {}) });
    }
    const failed = steps.some((s) => s.state === 'failed' && ERROR_LINE_STEPS.has(s.id as LaunchStepId));
    if (wins.length > 0) {
      const room = Math.max(1, MAX_ROWS - steps.length);
      const shown = wins.length <= room ? wins : wins.slice(0, room - 1);
      for (const it of shown) {
        steps.push({ id: `window:${it.key}`, label: this.#winLabel(it), state: WIN_STATE[it.stage], detail: this.#winDetail(lang, it), group: 'windows' });
      }
      const rest = wins.slice(shown.length);
      if (rest.length > 0) {
        const state: LaunchStepState = rest.every((x) => isWinTerminal(x.stage)) ? 'done' : rest.some((x) => WIN_STATE[x.stage] === 'running') ? 'running' : 'pending';
        steps.push({ id: 'window:more', label: t(lang, 'w.more', rest.length), state, group: 'windows' });
      }
    }
    const done = this.#isDone(run);
    const logFile = this.#opts.logFile ?? join(this.#opts.home, 'logs', 'mk42d.log');
    // 오류 줄(진행 창이 30초 남아요): 준비 단계 실패, 실패한 재개 창, 입력만 된 재개 창
    const errors: string[] = [];
    if (done && failed) errors.push(t(lang, 'error', logFile));
    if (done) {
      const nFailed = wins.filter((x) => x.stage === 'failed').length;
      const nFilled = wins.filter((x) => x.stage === 'filled').length;
      if (nFailed > 0) errors.push(t(lang, 'windowsError', nFailed, logFile));
      if (nFilled > 0) errors.push(t(lang, 'windowsFilled', nFilled));
    }
    return {
      schema: 1,
      id: run.id,
      updatedAt: new Date(this.#now()).toISOString(),
      lang,
      title: t(lang, wins.length > 0 ? 'titleWindows' : 'title'),
      steps,
      done,
      error: errors.length > 0 ? errors.join(' · ') : null,
    };
  }

  #changed(run: Run, urgent = false): void {
    if (this.#isDone(run)) {
      run.finished = true;
      if (run.showTimer) clearTimeout(run.showTimer);
      if (this.#run === run) this.#run = undefined;
      for (const it of this.#winItems(run)) {
        this.#clearTimer(it);
        if (it.slotId && this.#bySlot.get(it.slotId) === it) this.#bySlot.delete(it.slotId);
        if (it.requestId && this.#byRequest.get(it.requestId) === it) this.#byRequest.delete(it.requestId);
      }
      // 아무 준비도 없던(또는 한 번도 쓰기 전에 끝난) 띄우기는 파일을 쓰지 않아요
      if (run.written) void this.#flush(run);
      else if (this.#writeTimer) {
        clearTimeout(this.#writeTimer);
        this.#writeTimer = undefined;
      }
      return;
    }
    if (!run.written && !this.#visible(run)) return;
    if (urgent) {
      void this.#flush(run);
      return;
    }
    if (this.#writeTimer) return;
    this.#writeTimer = setTimeout(() => {
      this.#writeTimer = undefined;
      void this.#flush(run);
    }, this.#opts.writeDelayMs ?? 150);
    this.#writeTimer.unref?.();
  }

  /** 지금 상태를 써요(쓰기는 하나씩 차례로) */
  #flush(run: Run): Promise<void> {
    if (this.#writeTimer) {
      clearTimeout(this.#writeTimer);
      this.#writeTimer = undefined;
    }
    run.written = true;
    // 차례로 쓰니까 끝난 준비의 마지막 쓰기(done)는 다음 준비의 쓰기보다 늘 먼저예요
    this.#writing = this.#writing.then(async () => {
      try {
        const lang = await this.#language();
        await atomicWriteFile(this.file, `${JSON.stringify(this.#doc(run, lang), null, 1)}\n`);
      } catch (e) {
        if (!this.#writeWarned) this.#opts.log?.warn(`launch progress not written (${errMsg(e)}): ${this.file}`);
        this.#writeWarned = true;
      }
    });
    return this.#writing;
  }

  async #maybeShow(run: Run): Promise<void> {
    if (run.finished || run.shown || !this.#visible(run) || this.#run !== run) return;
    run.shown = true; // 사용자가 «숨기기»로 닫은 창을 같은 준비에서 다시 띄우지 않아요
    const alive = this.#opts.isAlive ?? pidAlive;
    if (this.#windowPid !== undefined && alive(this.#windowPid)) return; // 떠 있는 진행 창이 파일을 계속 읽어요
    await this.#flush(run);
    if (run.finished) return;
    try {
      const r = await (this.#opts.spawnWindow ?? ((file) => this.#defaultSpawnWindow(file)))(this.file);
      this.#windowPid = r?.pid;
      if (r) this.#opts.log?.info(`launch progress window pid=${r.pid ?? '?'}`);
    } catch (e) {
      this.#opts.log?.warn(`launch progress window not opened: ${errMsg(e)}`);
    }
  }

  async #defaultSpawnWindow(file: string): Promise<{ pid?: number } | undefined> {
    const exe = this.#opts.hubExe?.() ?? hubHostExe(this.#opts.home);
    if (!existsSync(exe)) return undefined;
    return defaultSpawn(exe, ['--progress', file], sanitizeLaunchEnv(process.env));
  }
}

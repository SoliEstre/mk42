// 전송기(D11): osKeys = 패널 포커스 뒤 PowerShell SendKeys로 Enter, none = 채우기만.
// 2026-12-11(ITEM 1): 이 창을 창 제목 표식으로 찾아(FIND) 다른 창으로 키가 가지 않게 하고, 통합 창·다른 Mk42 창·바탕 화면이 앞에 있고
// 사용자가 손을 떼고 있으면 이 창을 앞으로 올려요(RAISE). ensureForeground = 키 없이 전경만 맞추기(채우기 전에 불러요).
import { execFile, spawn } from 'node:child_process';
import {
  ABORTED_EXIT,
  FOREGROUND_MISMATCH_EXIT,
  MAX_RAISES,
  RAISE_MIN_IDLE_MS,
  escapeSendKeys,
  foregroundName,
  parseHwndLine,
  parseReadyLine,
  powershellArgs,
  raiseBlocker,
  randomMarkerBits,
  sendKeysHandshakeScript,
  type CommandResult,
  type CommandRunner,
  type InteractiveProcess,
  type InteractiveSpawner,
  type ReadyLine,
} from './lib/sendkeys.ts';
import type { Logger } from './log.ts';

export const defaultRunner: CommandRunner = (file, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(file, [...args], { timeout: timeoutMs, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : null) : 0;
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });

export const defaultSpawner: InteractiveSpawner = (file, args, timeoutMs) => {
  const child = spawn(file, [...args], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const listeners: ((l: string) => void)[] = [];
  let stdout = '';
  let stderr = '';
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d: string) => {
    stdout += d;
    buf += d;
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      for (const cb of listeners) cb(line);
    }
  });
  child.stderr.on('data', (d: string) => {
    stderr += d;
  });
  // 프로세스가 먼저 끝난 뒤 쓰면 EPIPE — 결과는 done으로 알아요
  child.stdin.on('error', () => {});
  const timer = setTimeout(() => child.kill(), timeoutMs);
  const done = new Promise<CommandResult>((resolve) => {
    child.once('error', (e) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr + String(e) });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
  const proc: InteractiveProcess = {
    onLine: (cb) => void listeners.push(cb),
    // 여러 줄을 주고받아요(FIND·RAISE·PROBE 뒤 GO/ABORT) — 줄마다 닫지 않아요. 프로세스가 끝나면 함께 닫혀요
    write: (line) => {
      if (!child.stdin.destroyed && child.stdin.writable) child.stdin.write(`${line}\n`);
    },
    done,
    kill: () => void child.kill(),
  };
  return proc;
};

export interface SendResult {
  ok: boolean;
  detail: string;
  /** 보낸 뒤 확인했는지(true = 확인됨, false = 확인 못 함, 없음 = 확인하지 않음) */
  verified?: boolean;
  /** 보내지 못했고 글이 입력창에 남아 있어요(Codex — 다시 붙여 넣지 말고 Enter만) */
  leftInInput?: boolean;
  /**
   * ok가 false여도 키는 이 창에 갔어요(GO 확인 뒤 SendWait까지 끝남 — 그 뒤 VS Code 포커스만 바뀌었어요).
   * 보낸 Enter를 «안 보냄»으로 보고 다시 채우고 보내면 두 번 가요 — 부르는 쪽이 «보냄(확인 못 함)»으로 다뤄요
   */
  sent?: boolean;
}

/** 이 창 알아보기(창 제목 표식, windowTitle.ts withMarker) */
export interface OwnWindowMarker {
  /** 창 제목에 표식(비트 → 폭 없는 글자)을 넣고 되돌리는 함수를 돌려줘요. 넣을 수 없으면 undefined */
  mark(bits: string): Promise<(() => Promise<void>) | undefined>;
}

export interface KeyOptions {
  /** 이 창이 전경이 아니면 올려 봐도 되는지(안전한 전경·사용자 손 뗌일 때만, 최대 2번) */
  raise?: boolean;
  /** 사용자가 RAISE_MIN_IDLE_MS 넘게 손을 떼고 있을 때만 보내요(다시 치기 — 사용자가 쓰는 글을 보내지 않게) */
  requireIdle?: boolean;
  /**
   * 이 시각(epoch ms) 뒤로 사용자 입력이 하나도 없을 때만 보내요(채운 뒤 첫 Enter — 그사이 사용자가 친 글이 채운 글에 섞여 함께
   * 보내지지 않게). 전경 READY 줄의 idleMs를 그 줄을 받은 시각과 견줘요 — 따지는 시각과 견주면 그사이(확인 대기 등) 지난 시간만큼
   * 요구가 늘어 방금 끝낸 우리 키(^v 등)까지 사용자 입력으로 잘못 봐요. 틱 단위·파이프 지연은 QUIET_SLACK_MS만큼 봐줘요
   */
  quietSince?: number;
}

export interface OsKeySenderOptions {
  spawner?: InteractiveSpawner;
  /** VS Code 창(HWND)의 주인 = 메인 프로세스 = 확장 호스트의 부모(실측). 다른 앱으로 가는 것만 막아요 */
  expectedPid?: number;
  /** 이 창이 지금 포커스인지 (vscode.window.state.focused) */
  isFocused?: () => boolean;
  platform?: NodeJS.Platform;
  /** 확인 사이 짧은 대기 */
  sleep?: (ms: number) => Promise<void>;
  /** 준비(READY) 대기 한도 */
  readyTimeoutMs?: number;
  /**
   * 있으면 처음 보낼 때 창 제목 표식으로 이 창 HWND를 찾고(pid가 같은 다른 Mk42 창으로 가지 않게), 아니면 올리기도 해요.
   * 없으면 예전 그대로(포커스가 확인된 순간의 전경 HWND를 이 창으로 배워요)
   */
  ownWindow?: OwnWindowMarker;
  /** 표식 비트(시험용) */
  markerBits?: () => string;
  /** 지금 시각(시험용) — 표식 찾기 다시 하기 간격 */
  now?: () => number;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 사용자가 입력 중이라 올리지 못할 때 손을 뗄 때까지 다시 보는 횟수·간격(250ms × 16 = 4초) */
const IDLE_PROBE_TRIES = 16;
const IDLE_PROBE_MS = 250;
/**
 * quietSince를 따질 때 봐주는 여유 — GetTickCount 단위(최대 약 15.6ms)·READY 줄이 파이프를 거쳐 오는 지연을 흡수해요.
 * 우리 키 묶음(^v)이 끝난 뒤 quietSince를 잡기까지 20-30ms쯤 걸려서, 이 여유가 없으면 우리 키를 사용자 입력으로 볼 수 있어요
 */
const QUIET_SLACK_MS = 50;
/** 전경이 맞은 뒤 VS Code 포커스 이벤트를 기다리는 횟수(50ms 간격) — 올린 뒤는 2초, 아니면 1초 */
const FOCUS_POLL_MS = 50;
const FOCUS_TRIES_AFTER_RAISE = 40;
const FOCUS_TRIES = 20;
/** 표식으로 못 찾았을 때 다시 찾아보는 간격 — 찾기마다 1.5초까지 걸려서 매번 하지는 않아요 */
const FIND_RETRY_MS = 30_000;

/** 스크립트 stdout 줄을 차례로 받아요(조건에 맞는 줄까지 앞 줄은 버려요) */
function lineReader(proc: InteractiveProcess): (match: (l: string) => boolean, ms: number) => Promise<string | undefined> {
  const lines: string[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  proc.onLine((l) => {
    lines.push(l);
    wake?.();
  });
  void proc.done.then(() => {
    closed = true;
    wake?.();
  });
  return async (match, ms) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const i = lines.findIndex(match);
      if (i >= 0) return lines.splice(0, i + 1)[i];
      if (closed) return undefined;
      const left = deadline - Date.now();
      if (left <= 0) return undefined;
      await new Promise<void>((r) => {
        const t = setTimeout(r, left);
        wake = () => {
          clearTimeout(t);
          r();
        };
      });
      wake = undefined;
    }
  };
}

const isReady = (l: string) => l.startsWith('M42READY');
const isHwnd = (l: string) => l.startsWith('M42HWND');

export class OsKeySender {
  #spawner: InteractiveSpawner;
  #log: Logger;
  #expectedPid: number | undefined;
  #isFocused: () => boolean;
  #platform: NodeJS.Platform;
  #sleep: (ms: number) => Promise<void>;
  #readyTimeoutMs: number;
  #ownWindow: OwnWindowMarker | undefined;
  #markerBits: () => string;
  /** 이 창 HWND — 표식으로 찾았거나(ownWindow) 포커스가 확인된 순간의 전경 HWND (한 번 알면 그 창에만 보내요) */
  #ownHwnd: number | undefined;
  /**
   * #ownHwnd를 표식(FIND)으로 찾았는지 — 이때만 올리기(RAISE) 길을 타요. 예전 길로 배운 HWND는 잘못 배웠을 수 있어서
   * (포커스 true인데 다른 Mk42 창이 앞) 올리지 않고, 어긋나면 잊고, 나중에 표식으로 다시 찾아봐요
   */
  #ownHwndFromMarker = false;
  #now: () => number;
  /** 표식 찾기가 마지막으로 실패한 시각(없음 = 실패한 적 없음) */
  #findFailedAt: number | undefined;

  constructor(log: Logger, opts: OsKeySenderOptions = {}) {
    this.#log = log;
    this.#spawner = opts.spawner ?? defaultSpawner;
    this.#platform = opts.platform ?? process.platform;
    this.#expectedPid = this.#platform === 'win32' ? (opts.expectedPid ?? process.ppid) : undefined;
    this.#isFocused = opts.isFocused ?? (() => true);
    this.#sleep = opts.sleep ?? realSleep;
    this.#readyTimeoutMs = opts.readyTimeoutMs ?? 15_000;
    this.#ownWindow = opts.ownWindow;
    this.#markerBits = opts.markerBits ?? (() => randomMarkerBits());
    this.#now = opts.now ?? Date.now;
  }

  get available(): boolean {
    return this.#platform === 'win32';
  }

  /** 배운 이 창 HWND (진단용) */
  get ownHwnd(): number | undefined {
    return this.#ownHwnd;
  }

  /**
   * 키 없이 이 창이 전경인지 맞춰요 — 아니면 안전할 때 올려요. 채우기 전에 불러서, 보낼 수 없으면 아무것도 채우지 않게 해요.
   * 성공하면 detail 'foreground'. requireIdle = 이 창이 이미 앞이어도 사용자가 손을 떼고 있을 때만 성공(다시 채우기 전)
   */
  ensureForeground(o: { requireIdle?: boolean } = {}): Promise<SendResult> {
    return this.keys('', { raise: true, requireIdle: o.requireIdle });
  }

  /**
   * 키 없이, 올리지도 않고 지금 이 창이 전경인지만 봐요(requireIdle이면 사용자가 손을 떼고 있는지도).
   * 다시 채우기 전에 불러서 사용자가 쓰는 글을 덮어쓰지 않게 해요. 맞으면 detail 'foreground'
   */
  probe(o: { requireIdle?: boolean } = {}): Promise<SendResult> {
    return this.keys('', { requireIdle: o.requireIdle });
  }

  async keys(keys: string, o: KeyOptions = {}): Promise<SendResult> {
    if (!this.available) return { ok: false, detail: 'osKeys sender is Windows-only' };
    const proc = this.#spawner('powershell.exe', powershellArgs(sendKeysHandshakeScript(keys, this.#expectedPid)), 20_000);
    const next = lineReader(proc);
    const ready = await next(isReady, this.#readyTimeoutMs);
    const abort = async (detail: string): Promise<SendResult> => {
      proc.write('ABORT');
      await Promise.race([proc.done, this.#sleep(3_000)]);
      proc.kill();
      this.#log.warn(`osKeys not sent: ${detail}`);
      return { ok: false, detail };
    };
    let fg = ready ? parseReadyLine(ready) : undefined;
    // fg(READY 줄)를 받은 시각 — quietSince는 idleMs를 잰 이 순간과 견줘요(따지는 순간이 아니라)
    let readyAt = this.#now();
    if (!fg) {
      proc.kill();
      const r = await proc.done;
      const detail = `powershell not ready (exit ${r.code}): ${r.stderr.trim().slice(0, 200)}`;
      this.#log.warn(`osKeys failed: ${detail}`);
      return { ok: false, detail };
    }
    if (this.#ownWindow && this.#expectedPid !== undefined && !this.#ownHwndFromMarker) {
      // pid가 같아도(다른 Mk42 창) 앞 창을 이 창으로 믿지 않아요 — 표식으로 찾아요(실패했으면 FIND_RETRY_MS 뒤에 다시)
      const failedAt = this.#findFailedAt;
      if (failedAt === undefined || this.#now() - failedAt >= FIND_RETRY_MS) {
        const found = await this.#find(proc, next);
        if (found !== undefined) {
          this.#ownHwnd = found;
          this.#ownHwndFromMarker = true;
          this.#findFailedAt = undefined;
        } else {
          this.#findFailedAt = this.#now();
        }
        // 찾기(제목 표식·1.5초까지 찾기·되돌리기)에 시간이 걸렸어요 — 처음 READY의 전경·손 뗌은 낡았어요. 다시 보고 그걸로 따져요
        // (그사이 사용자가 다른 앱으로 옮겼거나 입력을 시작했으면 올리지도, requireIdle을 통과하지도 않게)
        proc.write('PROBE');
        const again = await next(isReady, 3_000);
        const f = again ? parseReadyLine(again) : undefined;
        if (!f) return abort('powershell did not answer');
        fg = f;
        readyAt = this.#now();
      }
    }
    // 입력이 없어야 하는지(requireIdle·quietSince) — 못 보내면 까닭
    const busy = (r: ReadyLine): string | undefined => {
      if (o.requireIdle && (r.idleMs === undefined || r.idleMs < RAISE_MIN_IDLE_MS)) return 'user active';
      // r은 readyAt에 받은 줄이에요 — 그 순간 기준으로 quietSince 뒤 입력이 없었는지 봐요(그 뒤 대기는 요구를 늘리지 않아요)
      if (o.quietSince !== undefined && (r.idleMs === undefined || r.idleMs + QUIET_SLACK_MS < readyAt - o.quietSince)) return 'user active';
      return undefined;
    };
    const own = this.#ownHwndFromMarker ? this.#ownHwnd : undefined;
    if (own === undefined) {
      // 예전 길: 포커스가 확인된 순간의 전경 HWND를 이 창으로 배워요(표식을 쓸 수 없는 창·시험). 올리지 않아요
      const legacy = await this.#legacyCheck(fg);
      if (legacy) return abort(legacy);
      const b = busy(fg);
      if (b) return abort(b);
    } else {
      let raises = 0;
      for (;;) {
        const mismatch = this.#mismatch(fg, own);
        if (!mismatch) break;
        if (!o.raise) return abort(mismatch);
        let block = raiseBlocker(fg, this.#expectedPid);
        // 사용자가 막 입력했으면(또는 방금 다른 창이 보낸 키) 손을 뗄 때까지 잠깐 다시 봐요
        for (let i = 0; block?.reason === 'busy' && i < IDLE_PROBE_TRIES; i++) {
          await this.#sleep(IDLE_PROBE_MS);
          proc.write('PROBE');
          const again = await next(isReady, 3_000);
          const f = again ? parseReadyLine(again) : undefined;
          if (!f) return abort('powershell did not answer');
          fg = f;
          readyAt = this.#now();
          if (!this.#mismatch(fg, own)) break;
          block = raiseBlocker(fg, this.#expectedPid);
        }
        if (!this.#mismatch(fg, own)) continue;
        if (block) return abort(block.detail);
        if (raises >= MAX_RAISES) return abort(`foreground is ${foregroundName(fg)} (raise failed)`);
        raises++;
        this.#log.info(`osKeys: raising this window over ${foregroundName(fg)} (try ${raises})`);
        // 스크립트는 전경이 아직 이 창(fg.hwnd)이고 사용자가 손을 떼고 있을 때만 올려요 — 아니면 새 READY만, 이 고리가 다시 따져요
        proc.write(`RAISE ${own} ${fg.hwnd}`);
        const after = await next(isReady, 5_000);
        const f = after ? parseReadyLine(after) : undefined;
        if (!f) return abort('powershell did not answer after raise');
        fg = f;
        readyAt = this.#now();
      }
      // OS 전경은 이 창이에요. VS Code 포커스 이벤트가 늦게 올 수 있어서 기다려요(올린 뒤는 더 길게)
      if (!(await this.#waitFocused(raises > 0 ? FOCUS_TRIES_AFTER_RAISE : FOCUS_TRIES))) return abort('window lost focus');
      const b = busy(fg);
      if (b) return abort(b);
    }
    proc.write(`GO ${fg.hwnd}`);
    const r = await proc.done;
    if (r.code === 0) {
      // 키를 쳤다면 이미 이 창에 갔어요(sent) — 포커스만 바뀌었어요
      if (!this.#isFocused()) return keys === '' ? { ok: false, detail: 'focus changed' } : { ok: false, detail: 'sent, but focus changed during send', sent: true };
      return { ok: true, detail: keys === '' ? 'foreground' : 'sent' };
    }
    const detail =
      r.code === FOREGROUND_MISMATCH_EXIT
        ? `foreground changed before send (${r.stdout.replace(/^(?:M42READY|M42HWND).*\r?\n/gm, '').trim()})`
        : r.code === ABORTED_EXIT
          ? 'aborted'
          : `powershell exit ${r.code}: ${r.stderr.trim().slice(0, 200)}`;
    this.#log.warn(`osKeys failed: ${detail}`);
    return { ok: false, detail };
  }

  /** 예전 확인(pid·포커스·배운 HWND) — 맞으면 이 창 HWND를 배우고 undefined, 아니면 까닭 */
  async #legacyCheck(fg: ReadyLine): Promise<string | undefined> {
    if (this.#expectedPid !== undefined && fg.pid !== this.#expectedPid) return `foreground window is not this app (pid ${fg.pid}${fg.procName ? `, ${fg.procName}` : ''})`;
    if (!this.#isFocused()) return 'window lost focus';
    if (this.#ownHwnd !== undefined && fg.hwnd !== this.#ownHwnd) {
      // 다른 VS Code 창이 앞에 있어요. 혹시 잘못 배웠을 수 있으니 다음 번에 다시 배워요
      this.#ownHwnd = undefined;
      return `foreground is another window (hwnd ${fg.hwnd})`;
    }
    // 포커스 이벤트가 늦게 올 수 있어서 잠깐 뒤에 한 번 더 확인해요
    await this.#sleep(120);
    if (!this.#isFocused()) return 'window lost focus';
    this.#ownHwnd = fg.hwnd;
    return undefined;
  }

  /** 이 창(own)이 전경이 아니면 까닭 */
  #mismatch(fg: ReadyLine, own: number): string | undefined {
    if (this.#expectedPid !== undefined && fg.pid !== this.#expectedPid) return `foreground window is not this app (pid ${fg.pid}${fg.procName ? `, ${fg.procName}` : ''})`;
    if (fg.hwnd !== own) return `foreground is another window (hwnd ${fg.hwnd})`;
    return undefined;
  }

  async #waitFocused(tries: number): Promise<boolean> {
    for (let i = 0; i < tries; i++) {
      if (this.#isFocused()) return true;
      await this.#sleep(FOCUS_POLL_MS);
    }
    return this.#isFocused();
  }

  /** 창 제목에 표식을 잠깐 넣고 스크립트가 그 제목의 창(같은 pid)을 찾아요. 못 찾으면 undefined(예전 길로) */
  async #find(proc: InteractiveProcess, next: (m: (l: string) => boolean, ms: number) => Promise<string | undefined>): Promise<number | undefined> {
    const bits = this.#markerBits();
    let restore: (() => Promise<void>) | undefined;
    try {
      restore = await this.#ownWindow!.mark(bits);
    } catch (e) {
      this.#log.debug(`title marker failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!restore) return undefined;
    try {
      proc.write(`FIND ${bits}`);
      const line = await next(isHwnd, 5_000);
      const h = line ? parseHwndLine(line) : undefined;
      if (!h) {
        this.#log.warn('osKeys: this window was not found by its title marker — falling back to the focused-window check');
        return undefined;
      }
      this.#log.info(`osKeys: this window is hwnd ${h}`);
      return h;
    } finally {
      await restore().catch(() => {});
    }
  }

  enter(o?: KeyOptions): Promise<SendResult> {
    return this.keys('{ENTER}', o);
  }

  /** 클립보드 붙여 넣기(+선택적 Enter) — Codex처럼 채우는 공식 경로가 없을 때. o = 손 뗌 조건(requireIdle·quietSince) */
  paste(withEnter: boolean, o?: KeyOptions): Promise<SendResult> {
    return this.keys(withEnter ? '^v{ENTER}' : '^v', o);
  }

  typeLiteral(text: string): Promise<SendResult> {
    return this.keys(escapeSendKeys(text));
  }
}

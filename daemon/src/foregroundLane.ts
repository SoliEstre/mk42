// 재개 열기 파이프라인의 «전경 차례»(2026-12-11) — 데몬 전체의 읽기·쓰기 잠금이에요.
// 공유('spawn'): 창을 띄워 패널이 열릴 때까지(그 창이 스스로 앞으로 나올 수 있는 동안) — 여럿이 같이, 최대 MAX_SHARED_SPAWN개.
// 독점('keys' = 창이 키 입력 묶음을 보내는 동안, 'focus' = 데몬이 재개 중에 창을 앞으로 가져올 때): 다른 차례가 하나도 없을 때만.
// 독점을 기다리는 쪽이 있으면 새 공유는 기다려요(쓰기 우선 — 키 입력이 굶지 않게). 독점끼리는 온 차례대로.
// 모든 차례는 상한(maxHoldMs)이 지나면 저절로 풀려요 — 창이 돌려주지 않아도 줄이 멈추지 않게.
import type { Logger } from './log.ts';

/**
 * 창 띄우기 공유 차례 상한(받은 때부터) — 띄우기 준비(확장 확인·첫 실행 설치)까지 덮어요. 띄운 뒤에는 resume.ts가
 * hello·패널을 기다리는 시간만큼 다시 맞춰요(extend). 패널 단계가 오지 않아도 이만큼 지나면 풀려요
 */
export const SPAWN_HOLD_MAX_MS = 60_000;
/** 키 입력 독점 차례 상한(window.foregroundTurn) */
export const KEYS_HOLD_MAX_MS = 30_000;
/**
 * 재개가 창을 앞으로 가져올 때(데몬 #focus) 독점 차례 — 앞으로 가져오기(exe 다시 실행)가 끝난 뒤에도 이만큼 더 들어요
 * (그 창이 앞으로 나오는 동안 다른 창의 키 입력·띄우기를 미뤄요)
 */
export const FOCUS_HOLD_MS = 1_500;
/** 'focus' 차례 안전 상한 — 앞으로 가져오기(다시 실행 준비 + Code.exe CLI)가 끝나지 않아도 이만큼 지나면 풀려요 */
export const FOCUS_RELAUNCH_MAX_MS = 15_000;
/** window.foregroundTurn을 데몬이 기다려 주는 시간 — 확장은 45초에 포기하니 그보다 먼저 거절해요(포기한 창에 차례가 늦게 가지 않게) */
export const FOREGROUND_TURN_WAIT_MS = 40_000;
/** 패널이 열리기 전까지 함께 뜰 수 있는 창 수(메인 프로세스·확장 호스트가 몰리지 않게) */
export const MAX_SHARED_SPAWN = 3;

export type LaneKind = 'spawn' | 'keys' | 'focus';

/** 차례 주인 — requestId(agent.openSession 요청)·clientId(그 창 연결). requestId는 나중에 채워도 돼요(띄운 뒤에 알게 되는 띄우기) */
export interface LaneOwner {
  requestId?: string;
  clientId?: string;
}

/**
 * 받은 차례를 돌려주는 함수(두 번 불러도 괜찮아요). cancelled = 받기 전에 취소됐어요(연결 끊김·release·signal).
 * extend(ms) = 저절로 풀리는 때를 지금부터 ms 뒤로 다시 맞춰요(이미 풀렸으면 아무것도 안 해요)
 */
export type LaneRelease = (() => void) & {
  readonly owner: LaneOwner;
  readonly kind: LaneKind;
  readonly cancelled: boolean;
  extend(ms: number): void;
};

export interface LaneAcquireOptions {
  /** 받기 전에 abort되면 기다림에서 빠지고 cancelled로 돌아와요(받은 뒤에는 상관없어요) */
  signal?: AbortSignal;
}

export interface ForegroundLaneOptions {
  /** 공유 차례 최대 수(기본 {@link MAX_SHARED_SPAWN}) */
  maxShared?: number;
  log?: Logger;
  now?: () => number;
}

interface Hold {
  id: number;
  kind: LaneKind;
  exclusive: boolean;
  owner: LaneOwner;
  at: number;
  timer?: ReturnType<typeof setTimeout>;
}

interface Waiter {
  id: number;
  kind: LaneKind;
  exclusive: boolean;
  owner: LaneOwner;
  maxHoldMs: number;
  at: number;
  grant: (r: LaneRelease) => void;
}

export interface LaneSnapshot {
  holds: { kind: LaneKind; requestId?: string; clientId?: string }[];
  waiting: { kind: LaneKind; requestId?: string; clientId?: string }[];
}

export class ForegroundLane {
  #opts: ForegroundLaneOptions;
  #holds = new Map<number, Hold>();
  #waiters: Waiter[] = [];
  #seq = 0;

  constructor(opts: ForegroundLaneOptions = {}) {
    this.#opts = opts;
  }

  /** 공유 차례(창 띄우기) — 독점이 있거나 기다리면, 또는 공유가 꽉 차면 기다려요 */
  acquireShared(kind: LaneKind, owner: LaneOwner, maxHoldMs: number, o?: LaneAcquireOptions): Promise<LaneRelease> {
    return this.#acquire(kind, false, owner, maxHoldMs, o?.signal);
  }

  /** 독점 차례(키 입력·앞으로 가져오기) — 다른 차례가 모두 풀릴 때까지(같은 requestId의 차례는 막지 않아요) */
  acquireExclusive(kind: LaneKind, owner: LaneOwner, maxHoldMs: number, o?: LaneAcquireOptions): Promise<LaneRelease> {
    return this.#acquire(kind, true, owner, maxHoldMs, o?.signal);
  }

  /**
   * 그 요청의 차례를 모두 풀고, 기다리던 것도 취소해요(결과 보고). scope.clientId를 주면 그 연결이 든 것만
   * (window.foregroundRelease — 다른 창의 차례나 재개 루프의 띄우기 차례는 건드리지 않게)
   */
  releaseFor(requestId: string, scope?: { clientId: string }): void {
    this.#drop((o) => o.requestId === requestId && (scope === undefined || o.clientId === scope.clientId));
  }

  /** 그 연결의 차례를 모두 풀고, 기다리던 것도 취소해요(창 연결 끊김) */
  releaseClient(clientId: string): void {
    this.#drop((o) => o.clientId === clientId);
  }

  /** 지금 상태(시험·진단용) */
  snapshot(): LaneSnapshot {
    const pick = (x: { kind: LaneKind; owner: LaneOwner }) => ({
      kind: x.kind,
      ...(x.owner.requestId ? { requestId: x.owner.requestId } : {}),
      ...(x.owner.clientId ? { clientId: x.owner.clientId } : {}),
    });
    return { holds: [...this.#holds.values()].map(pick), waiting: this.#waiters.map(pick) };
  }

  #now(): number {
    return (this.#opts.now ?? Date.now)();
  }

  #acquire(kind: LaneKind, exclusive: boolean, owner: LaneOwner, maxHoldMs: number, signal?: AbortSignal): Promise<LaneRelease> {
    return new Promise<LaneRelease>((resolve) => {
      const onAbort = () => {
        const i = this.#waiters.indexOf(w);
        if (i < 0) return; // 이미 받았거나 취소됐어요
        this.#waiters.splice(i, 1);
        w.grant(this.#makeRelease(w, () => undefined, true));
        this.#pump(); // 빠진 독점 뒤에 막혀 있던 공유가 있을 수 있어요
      };
      const w: Waiter = {
        id: ++this.#seq,
        kind,
        exclusive,
        owner,
        maxHoldMs,
        at: this.#now(),
        grant: (r) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(r);
        },
      };
      if (signal?.aborted) {
        w.grant(this.#makeRelease(w, () => undefined, true));
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#waiters.push(w);
      this.#pump();
    });
  }

  /** 같은 요청끼리는 서로 막지 않아요(창 띄우기 공유 차례를 든 채 그 창이 키 차례를 받는 경우) */
  #sameRequest(a: LaneOwner, b: LaneOwner): boolean {
    return a.requestId !== undefined && a.requestId === b.requestId;
  }

  #canGrant(w: Waiter, exclusiveAhead: boolean): boolean {
    const others = [...this.#holds.values()].filter((h) => !this.#sameRequest(h.owner, w.owner));
    if (w.exclusive) return !exclusiveAhead && others.length === 0;
    if (others.some((h) => h.exclusive)) return false;
    // 쓰기 우선: 독점을 기다리는 쪽이 있으면 새 공유는 그 뒤로(같은 요청의 독점은 빼요)
    if (this.#waiters.some((x) => x.exclusive && !this.#sameRequest(x.owner, w.owner))) return false;
    const shared = others.filter((h) => !h.exclusive).length;
    return shared < (this.#opts.maxShared ?? MAX_SHARED_SPAWN);
  }

  #pump(): void {
    let progressed = true;
    while (progressed) {
      progressed = false;
      let exclusiveAhead = false;
      for (const w of this.#waiters) {
        if (this.#canGrant(w, exclusiveAhead)) {
          this.#waiters.splice(this.#waiters.indexOf(w), 1);
          this.#grant(w);
          progressed = true;
          break;
        }
        if (w.exclusive) exclusiveAhead = true; // 독점끼리는 온 차례대로
      }
    }
  }

  #grant(w: Waiter): void {
    const id = w.id;
    const h: Hold = { id, kind: w.kind, exclusive: w.exclusive, owner: w.owner, at: this.#now() };
    this.#holds.set(id, h);
    this.#arm(h, w.maxHoldMs);
    const waited = this.#now() - w.at;
    if (waited >= 1000) this.#opts.log?.info(`foreground lane: ${w.kind} granted to ${w.owner.requestId ?? w.owner.clientId ?? '?'} after ${waited} ms`);
    w.grant(
      this.#makeRelease(w, () => this.#release(id), false, (ms) => {
        if (this.#holds.get(id) === h) this.#arm(h, ms);
      }),
    );
  }

  /** 저절로 풀리는 때를 지금부터 ms 뒤로(상한에서 풀리면 경고 — 정상 경로는 늘 먼저 돌려줘요) */
  #arm(h: Hold, ms: number): void {
    clearTimeout(h.timer);
    h.timer = setTimeout(() => {
      if (this.#holds.get(h.id) !== h) return;
      this.#opts.log?.warn(`foreground lane: ${h.kind} hold of ${h.owner.requestId ?? h.owner.clientId ?? '?'} auto-released after ${Math.round(ms / 100) / 10} s`);
      this.#release(h.id);
    }, Math.max(0, ms));
    h.timer.unref?.();
  }

  #makeRelease(w: Waiter, fn: () => void, cancelled: boolean, extend?: (ms: number) => void): LaneRelease {
    let done = false;
    const r = () => {
      if (done) return;
      done = true;
      fn();
    };
    return Object.assign(r, {
      owner: w.owner,
      kind: w.kind,
      cancelled,
      extend: (ms: number) => {
        if (!done) extend?.(ms);
      },
    });
  }

  #release(id: number): void {
    const h = this.#holds.get(id);
    if (!h) return;
    clearTimeout(h.timer);
    this.#holds.delete(id);
    this.#pump();
  }

  #drop(pred: (o: LaneOwner) => boolean): void {
    const cancelled = this.#waiters.filter((w) => pred(w.owner));
    this.#waiters = this.#waiters.filter((w) => !pred(w.owner));
    for (const h of [...this.#holds.values()]) {
      if (!pred(h.owner)) continue;
      clearTimeout(h.timer);
      this.#holds.delete(h.id);
    }
    for (const w of cancelled) w.grant(this.#makeRelease(w, () => undefined, true));
    this.#pump();
  }
}

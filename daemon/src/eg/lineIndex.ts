// 줄 꼬리 색인 — inbox·outbox·undelivered 파일을 덧붙은 바이트만 증분으로 읽어요(전체를 다시 읽지 않아요).
// 줄 단위는 probe와 같아요: raw.split('\n').filter(Boolean) — 빈 조각만 빼요('\r'만 있는 줄도 한 줄). 끝의 미완성 줄도 total에 들어가요.
// 회전: inode가 바뀌거나(mv 교체) 크기가 읽은 곳보다 작아지면(제자리 truncate) 처음부터 다시.
// runaway: probe 상한(PROBE_RUNAWAY_BYTES, 기본 32 MiB)보다 크면 아예 읽지 않아요 — stop-hook 사본 probe도 그때는 아무것도 드러내지 않고 커서 단위가 달라져요
//   (플러그인 사본은 상한이 없어 그대로 드러내요 — mailbox가 tooLarge로 가려요). outbox·undelivered도 OUT_CAP_BYTES 위는 읽지 않아요.
// 본문은 담지 않아요: 이름·보낸 이·시각·msgId만(모두 safeText).
import { setImmediate as yieldTick } from 'node:timers/promises';
import { ACK_TIER_NAMES, classify } from './classify.ts';
import { openGuarded, statQuiet, type ReadPurpose } from './fsGuard.ts';
import { isoOf, safeText, safeToken } from './redact.ts';

export const DEFAULT_RUNAWAY_BYTES = 32 * 1024 * 1024;
/** outbox·undelivered 상한 — 넘으면 읽지 않고 셈 모름(«?»). 첫 계산이 수십 MB를 훑어 모든 창의 eg.mailbox를 막지 않게 */
export const OUT_CAP_BYTES = 32 * 1024 * 1024;
const CHUNK = 1024 * 1024;
/** 이보다 긴 줄은 파싱하지 않고 셈만(unparsedLarge) */
export const MAX_LINE_BYTES = 1024 * 1024;

export type TailState = 'ok' | 'missing' | 'runaway' | 'denied' | 'error';

/** 증분 줄 읽기 — visit(idx, line|null)은 완성된 비지 않은 줄마다(1부터), null = 너무 긴 줄 */
export class LineTail {
  readonly path: string;
  readonly purpose: ReadPurpose;
  ino: bigint | null = null;
  size = 0;
  consumed = 0;
  completed = 0;
  partialLen = 0;
  #partial: Buffer[] = [];
  #oversize = false;
  state: TailState = 'missing';
  /** 마지막으로 처음부터 다시 읽은 횟수(회전·truncate) */
  resets = 0;
  /** 시험용 — 실제로 읽은 바이트 합 */
  bytesRead = 0;

  constructor(path: string, purpose: ReadPurpose) {
    this.path = path;
    this.purpose = purpose;
  }

  /** 지금 줄 수(미완성 줄 포함) — 모르면 null */
  get lines(): number | null {
    return this.state === 'ok' ? this.completed + (this.partialLen > 0 ? 1 : 0) : null;
  }

  #reset(): void {
    this.consumed = 0;
    this.completed = 0;
    this.partialLen = 0;
    this.#partial = [];
    this.#oversize = false;
  }

  async update(visit: (idx: number, line: string | null) => void, onReset: () => void, runawayBytes = Infinity): Promise<TailState> {
    const st = await statQuiet(this.path);
    if (!st || !st.isFile()) {
      if (this.consumed > 0 || this.state === 'ok') {
        this.#reset();
        onReset();
      }
      this.ino = null;
      this.state = 'missing';
      return this.state;
    }
    const size = Number(st.size);
    this.size = size;
    if (size > runawayBytes) {
      if (this.consumed > 0) {
        this.#reset();
        onReset();
      }
      this.ino = st.ino;
      this.state = 'runaway';
      return this.state;
    }
    const inoChanged = this.ino !== null && st.ino !== 0n && this.ino !== 0n && st.ino !== this.ino;
    if (inoChanged || size < this.consumed) {
      this.#reset();
      this.resets++;
      onReset();
    }
    this.ino = st.ino;
    if (size === this.consumed) {
      this.state = 'ok';
      return this.state;
    }
    const fh = await openGuarded(this.path, this.purpose);
    if (!fh) {
      this.state = 'denied';
      return this.state;
    }
    try {
      const buf = Buffer.alloc(Math.min(CHUNK, size - this.consumed));
      let pos = this.consumed;
      while (pos < size) {
        const want = Math.min(buf.length, size - pos);
        const { bytesRead } = await fh.read(buf, 0, want, pos);
        if (bytesRead <= 0) break;
        this.bytesRead += bytesRead;
        this.#feed(buf.subarray(0, bytesRead), visit);
        pos += bytesRead;
        if (pos < size) await yieldTick();
      }
      this.consumed = pos;
      this.state = 'ok';
    } catch {
      // 반쯤 읽은 상태를 남기지 않아요 — 다음에 처음부터
      this.#reset();
      onReset();
      this.state = 'error';
    } finally {
      await fh.close().catch(() => undefined);
    }
    return this.state;
  }

  #feed(chunk: Buffer, visit: (idx: number, line: string | null) => void): void {
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(0x0a, start);
      if (nl < 0) break;
      const segLen = nl - start;
      const total = this.partialLen + segLen;
      if (total > 0) {
        this.completed++;
        if (this.#oversize || total > MAX_LINE_BYTES) visit(this.completed, null);
        else {
          const line = this.#partial.length > 0 ? Buffer.concat([...this.#partial, chunk.subarray(start, nl)]) : chunk.subarray(start, nl);
          visit(this.completed, line.toString('utf8'));
        }
      }
      this.#partial = [];
      this.partialLen = 0;
      this.#oversize = false;
      start = nl + 1;
    }
    if (start < chunk.length) {
      const rest = chunk.length - start;
      this.partialLen += rest;
      if (this.#oversize || this.partialLen > MAX_LINE_BYTES) {
        this.#oversize = true;
        this.#partial = [];
      } else this.#partial.push(Buffer.from(chunk.subarray(start)));
    }
  }
}

// ---- inbox 색인

export interface InboxHit {
  idx: number;
  name: string;
  why: 'listed' | 'addressed' | 'ack-with-body';
  from: string | null;
  at: string | null;
}
export interface SentEcho {
  idx: number;
  msgId: string | null;
  name: string;
  to: string | null;
  at: string | null;
}
/** msgId에 대해 본 가장 높은 단 */
export type AckRung = 'server-ack' | 'bridge-ack' | 'unreachable' | 'replied';

const HIT_CAP = 2000;
const SENT_CAP = 200;
const ACK_CAP = 500;
const FAIL_CAP = 500;

/** 보낸 것 목록에서 빼는 이름(ack·의례) */
const SENT_META = new Set(['Ack', 'AckProcessed', 'AckCumulative', 'Ping', 'Pong', 'AgentHello', 'Heartbeat', 'HELLO', 'EchoModeState', 'OpsState', 'CapabilityManifest', 'CommandManifest', 'SeatTelemetry', 'RoleState']);

/* eslint-disable @typescript-eslint/no-explicit-any -- 와이어 레코드는 모양이 열려 있어요 */
function msgOf(o: any): any {
  return (o && typeof o === 'object' && o.msg && typeof o.msg === 'object' ? o.msg : o) ?? {};
}
function nameOf(msg: any): string | null {
  const outer = typeof msg.name === 'string' ? msg.name : null;
  const inner = msg.value && typeof msg.value.name === 'string' ? msg.value.name : null;
  return outer && outer !== 'CUSTOM' ? outer : (inner ?? outer);
}
function fromOf(msg: any): string | null {
  return (
    safeToken(msg.agentId, 128) ??
    safeToken(msg.from, 128) ??
    safeToken(msg.value?.from, 128) ??
    (msg.source === 'board' || msg.source === 'server' ? msg.source : null)
  );
}

/** 한 (inbox 파일 × self) — 의미 있는 항목·보낸 에코·ack 사다리 */
export class InboxIndex {
  readonly tail: LineTail;
  readonly self: string | null;
  hits: InboxHit[] = [];
  /** 링에서 떨어진 항목 중 가장 큰 idx — 커서가 이보다 작으면 셈이 하한(capped) */
  droppedMaxIdx = 0;
  failIdx: number[] = [];
  failDroppedMaxIdx = 0;
  sent: SentEcho[] = [];
  acks = new Map<string, AckRung>();
  unparsedLarge = 0;
  lastUsed = 0;

  constructor(path: string, self: string | null) {
    this.tail = new LineTail(path, 'channel');
    this.self = self;
  }

  #clear(): void {
    this.hits = [];
    this.droppedMaxIdx = 0;
    this.failIdx = [];
    this.failDroppedMaxIdx = 0;
    this.sent = [];
    this.acks.clear();
    this.unparsedLarge = 0;
  }

  update(runawayBytes: number): Promise<TailState> {
    return this.tail.update(
      (idx, line) => this.#visit(idx, line),
      () => this.#clear(),
      runawayBytes,
    );
  }

  #setAck(msgId: unknown, rung: AckRung): void {
    const id = safeToken(msgId, 128);
    if (!id) return;
    const order: AckRung[] = ['server-ack', 'bridge-ack', 'unreachable', 'replied'];
    const prev = this.acks.get(id);
    if (prev && order.indexOf(prev) >= order.indexOf(rung)) return;
    this.acks.delete(id);
    this.acks.set(id, rung);
    if (this.acks.size > ACK_CAP) this.acks.delete(this.acks.keys().next().value!);
  }

  #visit(idx: number, line: string | null): void {
    if (line === null) {
      this.unparsedLarge++;
      return;
    }
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      return;
    }
    if (!o || typeof o !== 'object') return;
    const at = isoOf(o.t) ?? isoOf(o.ts) ?? isoOf(msgOf(o).timestamp);
    if (o.ev === 'sent') {
      const name = safeText(o.name, 80);
      if (name && !SENT_META.has(name)) {
        this.sent.push({ idx, msgId: safeToken(o.msgId, 128), name, to: safeToken(o.to ?? o.targetAgentId, 128), at });
        if (this.sent.length > SENT_CAP + 50) this.sent.splice(0, this.sent.length - SENT_CAP);
      }
      return;
    }
    const msg = msgOf(o);
    const name = nameOf(msg);
    const v = msg.value && typeof msg.value === 'object' ? msg.value : {};
    if (name === 'Ack' && v.ackFor) this.#setAck(v.ackFor, 'server-ack');
    else if (name === 'AckProcessed' && v.ackFor) this.#setAck(v.ackFor, 'bridge-ack');
    else if (name === 'RelayUnreachable' && v.msgId) this.#setAck(v.msgId, 'unreachable');
    if (name && !ACK_TIER_NAMES.has(name) && this.self && msg.targetAgentId === this.self) {
      const ref = v.inReplyTo ?? v.replyTo ?? v.ackFor ?? msg.inReplyTo;
      if (ref) this.#setAck(ref, 'replied');
    }
    const hit = classify(o, this.self);
    if (!hit) return;
    const hitName = safeText(typeof hit.name === 'string' ? hit.name : String(hit.name), 80) ?? '?';
    this.hits.push({ idx, name: hitName, why: hit.why, from: fromOf(msg), at });
    if (this.hits.length > HIT_CAP + 500) {
      const drop = this.hits.splice(0, this.hits.length - HIT_CAP);
      this.droppedMaxIdx = Math.max(this.droppedMaxIdx, drop[drop.length - 1]!.idx);
    }
    if (hitName === 'RelayUnreachable') {
      this.failIdx.push(idx);
      if (this.failIdx.length > FAIL_CAP + 100) {
        const drop = this.failIdx.splice(0, this.failIdx.length - FAIL_CAP);
        this.failDroppedMaxIdx = Math.max(this.failDroppedMaxIdx, drop[drop.length - 1]!);
      }
    }
  }

  /** 커서 뒤 항목 수(이진 탐색 — 커서가 바뀌어도 다시 읽지 않아요) */
  unreadAfter(cursor: number): { count: number; capped: boolean; failed: number } {
    const after = (arr: { length: number }, get: (i: number) => number) => {
      let lo = 0;
      let hi = arr.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (get(mid) > cursor) hi = mid;
        else lo = mid + 1;
      }
      return arr.length - lo;
    };
    return {
      count: after(this.hits, (i) => this.hits[i]!.idx),
      capped: cursor < this.droppedMaxIdx,
      failed: after(this.failIdx, (i) => this.failIdx[i]!),
    };
  }
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// ---- 셈만 하는 색인(outbox) · undelivered(최근 3)

export class CountIndex {
  readonly tail: LineTail;
  lastUsed = 0;
  constructor(path: string) {
    this.tail = new LineTail(path, 'channel');
  }
  /** capBytes보다 크면 읽지 않아요(tail.state 'runaway', 줄 수 null) */
  async update(capBytes = OUT_CAP_BYTES): Promise<number | null> {
    await this.tail.update(() => undefined, () => undefined, capBytes);
    return this.tail.lines;
  }
}

export interface UndeliveredItem {
  msgId: string | null;
  to: string | null;
  at: string | null;
}
export class UndeliveredIndex {
  readonly tail: LineTail;
  latest: UndeliveredItem[] = [];
  lastUsed = 0;
  constructor(path: string) {
    this.tail = new LineTail(path, 'channel');
  }
  /** capBytes보다 크면 읽지 않아요(tail.state 'runaway', 줄 수 null) */
  async update(capBytes = OUT_CAP_BYTES): Promise<number | null> {
    await this.tail.update(
      (_idx, line) => {
        if (line === null) return;
        try {
          const o = JSON.parse(line) as Record<string, unknown>;
          const msg = (o.msg && typeof o.msg === 'object' ? o.msg : o) as Record<string, unknown>;
          const v = (msg.value && typeof msg.value === 'object' ? msg.value : {}) as Record<string, unknown>;
          this.latest.push({ msgId: safeToken(v.msgId, 128), to: safeToken(v.targetAgentId, 128), at: isoOf(o.t) });
          if (this.latest.length > 3) this.latest.shift();
        } catch {
          // 셈만
        }
      },
      () => {
        this.latest = [];
      },
      capBytes,
    );
    return this.tail.lines;
  }
}

// protobuf 와이어 형식 최소 디코더(D57) — Antigravity 대화 DB의 BLOB(CortexStepMetadata·ChatModelMetadata)에서 수만 꺼내요.
// 스키마(.proto) 없이 필드 번호로만 읽어요. **부른 쪽이 고른 필드만 모으고 나머지는 길이만큼 건너뛰어요** — 프롬프트 본문이 든
// 필드(ChatModelMetadata 1·2·16 등)는 내용을 문자열로 풀지도, 안으로 내려가지도 않아요. 중첩은 부른 쪽이 필드를 골라 한 단계씩 내려가요.
// 잘렸거나 모양이 틀린 입력은 ProtoWireError를 던져요(부른 쪽이 그 행만 건너뛰어요).

export class ProtoWireError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtoWireError';
  }
}

/** 와이어 타입: 0 varint, 1 fixed64, 2 길이 구분(문자열·바이트·중첩 메시지), 5 fixed32 (3·4 group은 옛 형식이라 받지 않아요) */
export type WireType = 0 | 1 | 2 | 5;

export type WireValue =
  | { wire: 0; value: number }
  | { wire: 1; bytes: Uint8Array }
  | { wire: 2; bytes: Uint8Array }
  | { wire: 5; bytes: Uint8Array };

/** 필드 번호 → 나온 값들(나온 순서). 고르지 않은 필드는 없어요 */
export type WireFields = Map<number, WireValue[]>;

/**
 * pos에서 varint 하나 → [값, 다음 위치]. 2^53을 넘는 값(음수 int64 등)은 정확하지 않은 number가 돼요 — 토큰 수·시각에는 넉넉해요.
 * 10바이트를 넘거나 버퍼가 끝나면 던져요.
 */
export function readVarint(buf: Uint8Array, pos: number): [number, number] {
  let value = 0;
  let mul = 1;
  for (let i = 0; i < 10; i++) {
    if (pos >= buf.length) throw new ProtoWireError('truncated varint');
    const b = buf[pos++]!;
    value += (b & 0x7f) * mul;
    if ((b & 0x80) === 0) return [value, pos];
    mul *= 128;
  }
  throw new ProtoWireError('varint too long');
}

/**
 * 메시지 한 단계를 훑어 want에 든 필드만 모아요. 나머지는 와이어 타입대로 길이만 보고 건너뛰어요(내용을 보지 않아요).
 * 같은 필드가 여러 번 나오면(repeated·병합) 모두 순서대로 담겨요 — 단일 값은 getLast*로 마지막 것을 써요(protobuf 규칙).
 */
export function scanFields(buf: Uint8Array, want: Iterable<number>): WireFields {
  const wanted = want instanceof Set ? (want as Set<number>) : new Set(want);
  const out: WireFields = new Map();
  let pos = 0;
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos);
    pos = p1;
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (field < 1) throw new ProtoWireError('bad field number');
    let v: WireValue | undefined;
    switch (wire) {
      case 0: {
        const [value, p2] = readVarint(buf, pos);
        pos = p2;
        if (wanted.has(field)) v = { wire: 0, value };
        break;
      }
      case 1: {
        if (pos + 8 > buf.length) throw new ProtoWireError('truncated fixed64');
        if (wanted.has(field)) v = { wire: 1, bytes: buf.subarray(pos, pos + 8) };
        pos += 8;
        break;
      }
      case 2: {
        const [len, p2] = readVarint(buf, pos);
        pos = p2;
        if (len > buf.length - pos) throw new ProtoWireError('truncated length-delimited');
        if (wanted.has(field)) v = { wire: 2, bytes: buf.subarray(pos, pos + len) };
        pos += len;
        break;
      }
      case 5: {
        if (pos + 4 > buf.length) throw new ProtoWireError('truncated fixed32');
        if (wanted.has(field)) v = { wire: 5, bytes: buf.subarray(pos, pos + 4) };
        pos += 4;
        break;
      }
      default:
        throw new ProtoWireError(`unsupported wire type ${wire}`);
    }
    if (v) {
      const list = out.get(field);
      if (list) list.push(v);
      else out.set(field, [v]);
    }
  }
  return out;
}

function last(m: WireFields, field: number): WireValue | undefined {
  const list = m.get(field);
  return list?.[list.length - 1];
}

/** 필드의 마지막 varint 값. 없거나 다른 와이어 타입이면 undefined */
export function getVarint(m: WireFields, field: number): number | undefined {
  const v = last(m, field);
  return v?.wire === 0 ? v.value : undefined;
}

/** 필드의 마지막 길이 구분 값(중첩 메시지·바이트). 없으면 undefined */
export function getBytes(m: WireFields, field: number): Uint8Array | undefined {
  const v = last(m, field);
  return v?.wire === 2 ? v.bytes : undefined;
}

/** 필드의 마지막 길이 구분 값을 UTF-8 문자열로(짧은 이름 필드에만 — 본문 필드에는 쓰지 마요). maxBytes 넘으면 undefined */
export function getString(m: WireFields, field: number, maxBytes = 256): string | undefined {
  const b = getBytes(m, field);
  if (!b || b.length > maxBytes) return undefined;
  return new TextDecoder('utf-8', { fatal: false }).decode(b);
}

/** 중첩 메시지 하나를 내려가 그 안의 want 필드를 모아요(없으면 undefined) */
export function getMessage(m: WireFields, field: number, want: Iterable<number>): WireFields | undefined {
  const b = getBytes(m, field);
  return b ? scanFields(b, want) : undefined;
}

/** fixed32 바이트 → 부호 없는 정수(리틀 엔디언) */
export function fixed32(bytes: Uint8Array): number {
  if (bytes.length < 4) throw new ProtoWireError('truncated fixed32');
  return new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
}

/** fixed64 바이트 → 부호 없는 정수(2^53을 넘으면 정확하지 않아요) */
export function fixed64(bytes: Uint8Array): number {
  if (bytes.length < 8) throw new ProtoWireError('truncated fixed64');
  return Number(new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, true));
}

/** fixed64 바이트 → double */
export function float64(bytes: Uint8Array): number {
  if (bytes.length < 8) throw new ProtoWireError('truncated double');
  return new DataView(bytes.buffer, bytes.byteOffset, 8).getFloat64(0, true);
}

// ---- 시험·fixture용 인코더(데몬은 쓰지 않아요)

/** varint 바이트 */
export function encodeVarint(v: number): number[] {
  if (!Number.isFinite(v) || v < 0) throw new ProtoWireError('encodeVarint: non-negative only');
  const out: number[] = [];
  let x = Math.floor(v);
  while (x >= 128) {
    out.push((x % 128) | 0x80);
    x = Math.floor(x / 128);
  }
  out.push(x);
  return out;
}

/** 필드 하나: 숫자면 varint, Uint8Array·문자열이면 길이 구분 */
export function encodeField(field: number, v: number | string | Uint8Array): number[] {
  if (typeof v === 'number') return [...encodeVarint(field * 8), ...encodeVarint(v)];
  const b = typeof v === 'string' ? new TextEncoder().encode(v) : v;
  return [...encodeVarint(field * 8 + 2), ...encodeVarint(b.length), ...b];
}

/** [필드, 값] 목록 → 메시지 바이트(값이 undefined면 빼요) */
export function encodeMessage(fields: [number, number | string | Uint8Array | undefined][]): Uint8Array {
  const out: number[] = [];
  for (const [f, v] of fields) if (v !== undefined) out.push(...encodeField(f, v));
  return Uint8Array.from(out);
}

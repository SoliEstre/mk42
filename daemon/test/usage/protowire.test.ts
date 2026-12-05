// protobuf 와이어 디코더 — 고른 필드만 모으고 나머지는 길이만큼 건너뛰는지, 잘린 입력에서 던지는지 봐요.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ProtoWireError,
  encodeField,
  encodeMessage,
  encodeVarint,
  fixed32,
  fixed64,
  float64,
  getBytes,
  getMessage,
  getString,
  getVarint,
  readVarint,
  scanFields,
} from '../../src/usage/protowire.ts';

describe('protowire varint', () => {
  it('reads small, multi-byte and large values', () => {
    assert.deepEqual(readVarint(Uint8Array.from([0]), 0), [0, 1]);
    assert.deepEqual(readVarint(Uint8Array.from([1]), 0), [1, 1]);
    assert.deepEqual(readVarint(Uint8Array.from([0xac, 0x02]), 0), [300, 2]);
    const big = 2 ** 40 + 12345;
    assert.equal(readVarint(Uint8Array.from(encodeVarint(big)), 0)[0], big);
    // 초 단위 시각(2026년)
    assert.equal(readVarint(Uint8Array.from(encodeVarint(1794551882)), 0)[0], 1794551882);
  });

  it('throws on truncated or overlong varints', () => {
    assert.throws(() => readVarint(Uint8Array.from([0x80, 0x80]), 0), ProtoWireError);
    assert.throws(() => readVarint(Uint8Array.from(new Array(11).fill(0xff)), 0), ProtoWireError);
  });

  it('round-trips through the encoder', () => {
    for (const v of [0, 1, 127, 128, 16383, 16384, 2 ** 31, 2 ** 52]) {
      assert.equal(readVarint(Uint8Array.from(encodeVarint(v)), 0)[0], v);
    }
  });
});

describe('protowire scanFields', () => {
  it('collects only the wanted fields, last value wins for singles', () => {
    const buf = encodeMessage([
      [1, 5],
      [2, 'hello'],
      [3, 7],
      [1, 6],
    ]);
    const m = scanFields(buf, [1, 2]);
    assert.equal(getVarint(m, 1), 6);
    assert.equal(m.get(1)?.length, 2);
    assert.equal(getString(m, 2), 'hello');
    assert.equal(m.has(3), false);
    assert.equal(getVarint(m, 3), undefined);
  });

  it('skips unwanted length-delimited fields without looking inside', () => {
    // 고르지 않은 필드의 내용이 protobuf로 보면 망가진 바이트여도 건너뛰기만 해요(프롬프트 필드를 풀지 않는다는 뜻)
    const garbage = Uint8Array.from([0xff, 0xff, 0xff, 0x0f, 0x07, 0x07]);
    const buf = encodeMessage([
      [1, garbage],
      [9, encodeMessage([[2, 100]])],
    ]);
    const m = scanFields(buf, [9]);
    assert.equal(m.has(1), false);
    assert.equal(getVarint(getMessage(m, 9, [2])!, 2), 100);
    // 고른 필드라도 안으로 내려가지 않으면 그대로예요
    assert.deepEqual([...getBytes(scanFields(buf, [1]), 1)!], [...garbage]);
  });

  it('reads nested messages one level at a time', () => {
    const ts = encodeMessage([
      [1, 1794551882],
      [2, 592049000],
    ]);
    const usage = encodeMessage([
      [1, 1525],
      [2, 13128],
      [3, 249],
      [9, 48],
      [10, 201],
      [11, 'resp-id'],
    ]);
    const buf = encodeMessage([
      [1, ts],
      [3, 2],
      [9, usage],
      [12, 'x'.repeat(36)],
    ]);
    const top = scanFields(buf, [1, 9]);
    const t = getMessage(top, 1, [1, 2])!;
    assert.equal(getVarint(t, 1), 1794551882);
    assert.equal(getVarint(t, 2), 592049000);
    const u = getMessage(top, 9, [2, 3, 9, 10])!;
    assert.equal(getVarint(u, 2), 13128);
    assert.equal(getVarint(u, 3), 249);
    assert.equal(getVarint(u, 9), 48);
    assert.equal(getVarint(u, 10), 201);
    assert.equal(u.has(11), false);
  });

  it('reads fixed32 and fixed64 values', () => {
    const f32 = new Uint8Array(4);
    new DataView(f32.buffer).setUint32(0, 0xdeadbeef, true);
    const f64 = new Uint8Array(8);
    new DataView(f64.buffer).setFloat64(0, 1.5, true);
    const u64 = new Uint8Array(8);
    new DataView(u64.buffer).setBigUint64(0, 123456789012n, true);
    const buf = Uint8Array.from([
      ...encodeVarint(2 * 8 + 5),
      ...f32,
      ...encodeVarint(3 * 8 + 1),
      ...f64,
      ...encodeVarint(4 * 8 + 1),
      ...u64,
      ...encodeField(5, 9),
    ]);
    const m = scanFields(buf, [2, 3, 4, 5]);
    const a = m.get(2)![0]!;
    const b = m.get(3)![0]!;
    const c = m.get(4)![0]!;
    assert.equal(a.wire, 5);
    assert.equal(b.wire, 1);
    assert.equal(fixed32((a as { bytes: Uint8Array }).bytes), 0xdeadbeef);
    assert.equal(float64((b as { bytes: Uint8Array }).bytes), 1.5);
    assert.equal(fixed64((c as { bytes: Uint8Array }).bytes), 123456789012);
    assert.equal(getVarint(m, 5), 9);
    // fixed 값은 varint로 읽히지 않아요
    assert.equal(getVarint(m, 2), undefined);
  });

  it('throws on truncated input of every wire type', () => {
    const full = encodeMessage([[2, 'abcdef']]);
    assert.throws(() => scanFields(full.subarray(0, full.length - 2), [2]), ProtoWireError);
    // 고르지 않은 필드가 잘려도 던져요(건너뛸 길이가 버퍼 밖)
    assert.throws(() => scanFields(full.subarray(0, full.length - 2), []), ProtoWireError);
    assert.throws(() => scanFields(Uint8Array.from([...encodeVarint(1 * 8 + 5), 1, 2]), [1]), ProtoWireError);
    assert.throws(() => scanFields(Uint8Array.from([...encodeVarint(1 * 8 + 1), 1, 2, 3]), [1]), ProtoWireError);
    assert.throws(() => scanFields(Uint8Array.from([...encodeVarint(1 * 8 + 0), 0x80]), [1]), ProtoWireError);
  });

  it('rejects group wire types and field 0', () => {
    assert.throws(() => scanFields(Uint8Array.from([1 * 8 + 3]), [1]), ProtoWireError);
    assert.throws(() => scanFields(Uint8Array.from([0 * 8 + 0, 1]), [1]), ProtoWireError);
  });

  it('returns an empty map for an empty buffer', () => {
    assert.equal(scanFields(new Uint8Array(0), [1]).size, 0);
  });

  it('getString refuses values over maxBytes', () => {
    const m = scanFields(encodeMessage([[19, 'x'.repeat(300)]]), [19]);
    assert.equal(getString(m, 19, 128), undefined);
    assert.equal(getString(m, 19, 512)?.length, 300);
  });
});

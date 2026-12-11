// 줄 꼬리 색인 — probe와 같은 줄 단위, 증분 읽기, 회전·truncate, runaway(읽지 않음), 긴 줄, 커서 바꿔도 다시 읽지 않음.
import assert from 'node:assert/strict';
import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CountIndex, InboxIndex, LineTail, MAX_LINE_BYTES, UndeliveredIndex } from '../../src/eg/lineIndex.ts';
import { spyOpens, tmp } from './helpers.ts';

const SELF = 'me-agent';
const rec = (o: object) => `${JSON.stringify(o)}\n`;
const report = (n: number) => rec({ t: 1765400000000 + n, ev: 'inbound', msg: { type: 'CUSTOM', name: 'Report', agentId: 'peer', value: { text: `secret body ${n}` } } });
const noise = () => rec({ ev: 'inbound', msg: { type: 'CUSTOM', name: 'Heartbeat' } });

async function linesOf(path: string): Promise<number | null> {
  const t = new LineTail(path, 'channel');
  await t.update(() => undefined, () => undefined);
  return t.lines;
}

test('줄 수 = split("\\n").filter(Boolean) — CRLF·빈 줄·끝 미완성 줄', async () => {
  const t = tmp();
  try {
    const cases = ['', '\n', 'a', 'a\n', 'a\n\nb', 'a\r\n\r\nb\r\n', '\n\n\nx\n\ny', 'x'.repeat(10) + '\n' + 'y'];
    for (const [i, c] of cases.entries()) {
      const p = join(t.dir, `c${i}.log`);
      writeFileSync(p, c);
      assert.equal(await linesOf(p), c.split('\n').filter(Boolean).length, JSON.stringify(c));
    }
  } finally {
    t.cleanup();
  }
});

test('증분 — 덧붙은 바이트만 읽고, 쪼개진 줄도 이어 붙여요', async () => {
  const t = tmp();
  try {
    const p = join(t.dir, 'me-agent-inbox.log');
    writeFileSync(p, report(1) + noise());
    const idx = new InboxIndex(p, SELF);
    await idx.update(Infinity);
    assert.equal(idx.tail.lines, 2);
    assert.equal(idx.hits.length, 1);
    const before = idx.tail.bytesRead;
    const r2 = report(2);
    appendFileSync(p, r2.slice(0, 10));
    await idx.update(Infinity);
    assert.equal(idx.tail.lines, 3, '미완성 줄도 셈에 들어가요');
    assert.equal(idx.hits.length, 1, '미완성 줄은 아직 판정하지 않아요');
    appendFileSync(p, r2.slice(10));
    await idx.update(Infinity);
    assert.equal(idx.tail.lines, 3);
    assert.equal(idx.hits.length, 2);
    assert.equal(idx.hits[1]!.idx, 3);
    assert.equal(idx.tail.bytesRead - before, Buffer.byteLength(r2), '덧붙은 만큼만 읽어요');
    assert.ok(!JSON.stringify(idx.hits).includes('secret body'), '본문은 담지 않아요');
  } finally {
    t.cleanup();
  }
});

test('truncate·mv 교체(새 inode)는 처음부터 다시', async () => {
  const t = tmp();
  try {
    const p = join(t.dir, 'inbox.log');
    writeFileSync(p, report(1) + report(2) + report(3));
    const idx = new InboxIndex(p, SELF);
    await idx.update(Infinity);
    assert.equal(idx.hits.length, 3);
    writeFileSync(p, report(4));
    await idx.update(Infinity);
    assert.equal(idx.tail.lines, 1);
    assert.equal(idx.hits.length, 1);
    assert.equal(idx.tail.resets, 1);
    const tmpFile = join(t.dir, 'inbox.log.new');
    writeFileSync(tmpFile, report(5) + report(6) + report(7) + report(8));
    renameSync(tmpFile, p);
    await idx.update(Infinity);
    assert.equal(idx.tail.lines, 4);
    assert.equal(idx.hits.length, 4);
  } finally {
    t.cleanup();
  }
});

test('runaway — 상한을 넘으면 한 바이트도 열지 않아요', async () => {
  const t = tmp();
  try {
    const p = join(t.dir, 'big-inbox.log');
    writeFileSync(p, report(1).repeat(50));
    const idx = new InboxIndex(p, SELF);
    const spy = spyOpens();
    try {
      const st = await idx.update(1000);
      assert.equal(st, 'runaway');
      assert.equal(idx.tail.lines, null);
      assert.equal(spy.attempts.length, 0);
    } finally {
      spy.stop();
    }
    assert.equal(await idx.update(1024 * 1024), 'ok', 'PROBE_RUNAWAY_BYTES를 높이면 읽어요');
    assert.equal(idx.tail.lines, 50);
  } finally {
    t.cleanup();
  }
});

test('1 MiB 넘는 줄은 파싱하지 않고 셈만', async () => {
  const t = tmp();
  try {
    const p = join(t.dir, 'x-inbox.log');
    const big = rec({ ev: 'inbound', msg: { name: 'Report', value: { blob: 'x'.repeat(MAX_LINE_BYTES + 10) } } });
    writeFileSync(p, report(1) + big + report(2));
    const idx = new InboxIndex(p, SELF);
    await idx.update(Infinity);
    assert.equal(idx.tail.lines, 3);
    assert.equal(idx.unparsedLarge, 1);
    assert.deepEqual(
      idx.hits.map((h) => h.idx),
      [1, 3],
    );
  } finally {
    t.cleanup();
  }
});

test('커서가 바뀌어도 다시 읽지 않고 이진 탐색으로 세요 · RelayUnreachable은 부분집합', async () => {
  const t = tmp();
  try {
    const p = join(t.dir, 'me-agent-inbox.log');
    const fail = rec({ ev: 'inbound', msg: { type: 'CUSTOM', name: 'RelayUnreachable', source: 'server', value: { msgId: 'm1', targetAgentId: 'peer' } } });
    writeFileSync(p, report(1) + noise() + report(2) + fail + noise());
    const idx = new InboxIndex(p, SELF);
    await idx.update(Infinity);
    const read = idx.tail.bytesRead;
    assert.deepEqual(idx.unreadAfter(0), { count: 3, capped: false, failed: 1 });
    assert.deepEqual(idx.unreadAfter(2), { count: 2, capped: false, failed: 1 });
    assert.deepEqual(idx.unreadAfter(4), { count: 0, capped: false, failed: 0 });
    assert.equal(idx.tail.bytesRead, read);
    assert.equal(idx.acks.get('m1'), 'unreachable');
  } finally {
    t.cleanup();
  }
});

test('보낸 에코·ack 사다리 — server-ack < bridge-ack < replied, 의례 이름은 빼요', async () => {
  const t = tmp();
  try {
    const p = join(t.dir, 'me-agent-inbox.log');
    writeFileSync(
      p,
      rec({ t: 1, ev: 'sent', name: 'Report', msgId: 'a' }) +
        rec({ t: 2, ev: 'sent', name: 'Request', msgId: 'b', to: 'peer' }) +
        rec({ t: 3, ev: 'sent', name: 'AckProcessed', msgId: 'z' }) +
        rec({ ev: 'inbound', msg: { name: 'Ack', value: { ackFor: 'a' } } }) +
        rec({ ev: 'inbound', msg: { name: 'AckProcessed', targetAgentId: SELF, value: { ackFor: 'a' } } }) +
        rec({ ev: 'inbound', msg: { name: 'Ack', value: { ackFor: 'b' } } }) +
        rec({ ev: 'inbound', msg: { name: 'Response', targetAgentId: SELF, value: { inReplyTo: 'b' } } }),
    );
    const idx = new InboxIndex(p, SELF);
    await idx.update(Infinity);
    assert.deepEqual(
      idx.sent.map((s) => [s.name, s.msgId, s.to]),
      [
        ['Report', 'a', null],
        ['Request', 'b', 'peer'],
      ],
    );
    assert.equal(idx.acks.get('a'), 'bridge-ack');
    assert.equal(idx.acks.get('b'), 'replied');
  } finally {
    t.cleanup();
  }
});

test('링 상한 — 오래된 항목이 떨어지면 낮은 커서는 capped', async () => {
  const t = tmp();
  try {
    const p = join(t.dir, 'me-agent-inbox.log');
    let s = '';
    for (let i = 0; i < 2600; i++) s += report(i);
    writeFileSync(p, s);
    const idx = new InboxIndex(p, SELF);
    await idx.update(Infinity);
    assert.ok(idx.hits.length <= 2500);
    assert.equal(idx.unreadAfter(10).capped, true);
    assert.equal(idx.unreadAfter(2590).capped, false);
    assert.equal(idx.unreadAfter(2590).count, 10);
  } finally {
    t.cleanup();
  }
});

test('outbox·undelivered 상한 — 넘으면 읽지 않고 줄 수 null(0바이트 읽음)', async () => {
  const t = tmp();
  try {
    const out = join(t.dir, 'a-outbox.jsonl');
    const und = join(t.dir, 'a-undelivered.jsonl');
    writeFileSync(out, report(1) + report(2) + report(3));
    writeFileSync(und, rec({ t: 1, msg: { value: { msgId: 'm1', targetAgentId: 'peer' } } }) + rec({ t: 2, msg: { value: { msgId: 'm2' } } }));
    const c = new CountIndex(out);
    assert.equal(await c.update(), 3, '기본 상한(32 MiB) 아래는 셈');
    const c2 = new CountIndex(out);
    assert.equal(await c2.update(50), null);
    assert.equal(c2.tail.state, 'runaway');
    assert.equal(c2.tail.bytesRead, 0);
    const u = new UndeliveredIndex(und);
    assert.equal(await u.update(10), null);
    assert.equal(u.tail.state, 'runaway');
    assert.equal(u.tail.bytesRead, 0);
    assert.equal(u.latest.length, 0);
  } finally {
    t.cleanup();
  }
});

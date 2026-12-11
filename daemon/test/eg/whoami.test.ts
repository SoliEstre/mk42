// 루프백 whoami 탐침 — 로컬 http 흉내로: 로그인 필요/아님, 거절, 시간 초과, 보드가 아닌 응답, operator 버림, TTL.
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createWhoamiProber, loopbackGet, parseWhoami } from '../../src/eg/whoami.ts';

async function serve(handler: (path: string) => { status: number; body: string } | 'hang'): Promise<{ port: number; server: Server; hits: string[] }> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? '');
    const r = handler(req.url ?? '');
    if (r === 'hang') return;
    res.writeHead(r.status, { 'content-type': 'application/json' });
    res.end(r.body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { port: (server.address() as AddressInfo).port, server, hits };
}
const close = (s: Server) =>
  new Promise<void>((r) => {
    s.closeAllConnections();
    s.close(() => r());
  });

test('parseWhoami — 모양 검사', () => {
  assert.deepEqual(parseWhoami('{"loginRequired":true,"operator":"kim","operatorCount":2}'), { recognized: true, loginRequired: true, operatorCount: 2 });
  assert.deepEqual(parseWhoami('{"ok":true}'), { recognized: false, loginRequired: null, operatorCount: null });
  assert.deepEqual(parseWhoami('<html>'), { recognized: false, loginRequired: null, operatorCount: null });
});

test('로그인 필요·노출 — operator는 버려요, 쿠키 없이', async () => {
  const s = await serve((p) =>
    p === '/api/whoami'
      ? { status: 200, body: JSON.stringify({ loginRequired: true, operator: 'kim', operatorCount: 1 }) }
      : { status: 200, body: JSON.stringify({ ok: true, access: { ui: { allowlist: ['10.0.0.1'] } }, exposed: true, bind: '0.0.0.0' }) },
  );
  try {
    const p = createWhoamiProber();
    const live = await p.probe(s.port);
    assert.equal(live.reachable, true);
    assert.equal(live.recognized, true);
    assert.equal(live.loginRequired, true);
    assert.equal(live.operatorCount, 1);
    assert.equal(live.exposed, true);
    assert.ok(!JSON.stringify(live).includes('kim'));
    assert.ok(!JSON.stringify(live).includes('10.0.0.1'), 'access 설정 내용은 버려요');
    await p.probe(s.port);
    assert.equal(s.hits.length, 2, '30초 TTL 동안은 다시 묻지 않아요');
  } finally {
    await close(s.server);
  }
});

test('로그인 없음, 보드가 아닌 응답(recognized false)', async () => {
  const s = await serve((p) => (p === '/api/whoami' ? { status: 200, body: JSON.stringify({ loginRequired: false, operatorCount: 0 }) } : { status: 401, body: '{}' }));
  const other = await serve(() => ({ status: 200, body: JSON.stringify({ hello: 'world' }) }));
  try {
    const p = createWhoamiProber();
    const a = await p.probe(s.port);
    assert.equal(a.loginRequired, false);
    assert.equal(a.exposed, null, '/api/access 401 → 모름');
    const b = await p.probe(other.port);
    assert.equal(b.reachable, true);
    assert.equal(b.recognized, false);
    assert.equal(b.loginRequired, null);
  } finally {
    await close(s.server);
    await close(other.server);
  }
});

test('거절(ECONNREFUSED) → reachable false, 시간 초과 → 모름', async () => {
  const s = await serve(() => ({ status: 200, body: '{}' }));
  const port = s.port;
  await close(s.server);
  const p = createWhoamiProber({ timeoutMs: 300 });
  const refused = await p.probe(port);
  assert.equal(refused.reachable, false);
  const hang = await serve(() => 'hang');
  try {
    const t0 = Date.now();
    const r = await createWhoamiProber({ timeoutMs: 300 }).probe(hang.port);
    assert.equal(r.reachable, null);
    assert.ok(Date.now() - t0 < 2000);
  } finally {
    await close(hang.server);
  }
});

test('응답 4 KiB 상한', async () => {
  const s = await serve(() => ({ status: 200, body: JSON.stringify({ loginRequired: false, pad: 'x'.repeat(10_000) }) }));
  try {
    assert.equal(await loopbackGet(s.port, '/api/whoami', 1000), 'error');
  } finally {
    await close(s.server);
  }
});

test('cached — TTL이 지나면 undefined(오래된 whoami를 지금 것처럼 내보내지 않아요)', async () => {
  let t = 1_000_000;
  const p = createWhoamiProber({ now: () => t, get: async (_port, path) => (path === '/api/whoami' ? { status: 200, body: '{"loginRequired":true}' } : 'refused') });
  assert.equal(p.cached(4000), undefined);
  const live = await p.probe(4000);
  assert.equal(live.loginRequired, true);
  t += 29_000;
  assert.equal(p.cached(4000)?.loginRequired, true, '30초 안');
  t += 2_000;
  assert.equal(p.cached(4000), undefined, '30초 지나면 없음');
});

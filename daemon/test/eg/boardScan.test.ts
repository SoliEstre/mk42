// 보드 탐지(계약 없음) — 자기 보드·합류·브리지 폴더 규칙·비밀 파일 열지 않기.
import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { test } from 'node:test';
import { safeOrigin, scanBoards, scanScript } from '../../src/eg/boardScan.ts';
import { boardFromDetection } from '../../src/eg/folderStatus.ts';
import { SECRET_NAMES, spyOpens, tmp, writeTree } from './helpers.ts';

const alive = (pid: number) => pid === 111;

test('기동 스크립트 — PORT 네 형식, 합류 주소는 host:port만', () => {
  assert.equal(scanScript("$env:PORT = '27878'\nnode server.cjs").port, 27878);
  assert.equal(scanScript('export PORT=47878\n').port, 47878);
  assert.equal(scanScript('set "PORT=7900"\r\n').port, 7900);
  assert.equal(scanScript('PORT=8123 node server.cjs').port, 8123);
  assert.equal(scanScript('# PORT 설명만').port, null);
  const j = scanScript('$env:CONSTELLATION_WS_URL = "ws://10.0.0.5:47878/ws?key=ck-SECRET1234567890ABCDEF"\nCOLLAB_HOST=localhost:7878');
  assert.deepEqual(j.joinOrigins, ['http://10.0.0.5:47878', 'http://localhost:7878']);
  assert.ok(!JSON.stringify(j).includes('ck-'));
});

test('자기 보드(collab-self 모양) — 포트·이름·좌석', async () => {
  const t = tmp();
  try {
    writeTree(t.dir, {
      'collab-self/server.cjs': '// server',
      'collab-self/state.json': '{}',
      'collab-self/backends.json': { boardTitle: 'EG 작업 보드', board: 'eg-board', agents: [] },
      'collab-self/start-self-board.ps1': "$env:PORT = '27878'\nnode server.cjs",
      'collab-self/.join-local.local-board-observer.pid': '111',
      'collab-self/.join-local.dead-seat.pid': '222',
      'collab-self/key.json': '{"k":"ck-SECRET"}',
      'collab-self/ws-keys.json': '{}',
    });
    const det = await scanBoards(t.dir, { pidAlive: alive });
    assert.equal(det.complete, true);
    assert.equal(det.own.length, 1);
    const own = det.own[0]!;
    assert.equal(own.dirRel, 'collab-self');
    assert.equal(own.port, 27878);
    assert.equal(own.title, 'EG 작업 보드');
    assert.equal(own.boardId, 'eg-board');
    assert.deepEqual(
      own.seats.sort((a, b) => a.agentId.localeCompare(b.agentId)),
      [
        { agentId: 'dead-seat', bridge: 'stopped' },
        { agentId: 'local-board-observer', bridge: 'running' },
      ],
    );
    const sum = await boardFromDetection(det);
    assert.equal(sum.declared, 'detected');
    assert.equal(sum.used, true);
    assert.equal(sum.targets[0]?.id, 'own');
    assert.equal(sum.targets[0]?.origin, 'http://localhost:27878');
    assert.equal(sum.targets[0]?.openable, true);
  } finally {
    t.cleanup();
  }
});

test('합류 — join-collab pid 이름(키 없는 boardTag)에서 host·port·agentId', async () => {
  const t = tmp();
  try {
    writeTree(t.dir, {
      'collab/.join-collab.estregenesis-agent.192.0.2.14_47878_ws.pid': '111',
      'collab/estregenesis-agent-inbox.log': '',
    });
    const det = await scanBoards(t.dir, { pidAlive: alive });
    assert.equal(det.own.length, 0);
    assert.equal(det.joins.length, 1);
    const j = det.joins[0]!;
    assert.equal(j.source, 'join-collab-pid');
    assert.equal(j.origin, 'http://192.0.2.14:47878');
    assert.equal(j.agentId, 'estregenesis-agent');
    assert.equal(j.bridge, 'running');
    assert.match(j.id, /^det-[0-9a-f]{8}$/);
    const again = await scanBoards(t.dir, { pidAlive: alive });
    assert.equal(again.joins[0]?.id, j.id, '같은 입력이면 같은 id');
  } finally {
    t.cleanup();
  }
});

test('브리지 폴더 규칙 — EG collab/(옛 collab-client)·Mark42 _local/collab 모양 → 주소 모르는 합류', async () => {
  const t = tmp();
  try {
    writeTree(t.dir, {
      // EG 옛 collab-client
      'collab/.collab-client.pid': '222',
      'collab/inbox.log': '',
      'collab/.last-surfaced-cursor': '0',
      'collab/outbox.jsonl': '',
      'collab/.outbox-cursor': '0',
      'collab/key.json': '{"key":"ck-SECRETSECRETSECRET"}',
      // Mark42 손수 만든 브리지
      '_local/collab/inbox.jsonl': '',
      '_local/collab/targeted.jsonl': '',
      '_local/collab/outbox.jsonl': '',
      '_local/collab/outbox.cursor': '0',
      '_local/collab/bridge.pid': '111',
      '_local/collab/agents.json': '[]',
    });
    const det = await scanBoards(t.dir, { pidAlive: alive });
    const byDir = new Map(det.joins.map((j) => [j.dirRel, j]));
    const eg = byDir.get('collab')!;
    assert.equal(eg.source, 'bridge-dir');
    assert.equal(eg.origin, null);
    assert.equal(eg.bridge, 'stopped');
    const mk = byDir.get('_local/collab')!;
    assert.equal(mk.source, 'bridge-dir');
    assert.equal(mk.bridge, 'running');
    const sum = await boardFromDetection(det);
    assert.equal(sum.used, true);
    assert.ok(sum.targets.every((x) => !x.openable && x.reason === 'no-url'));
  } finally {
    t.cleanup();
  }
});

test('자기 보드 + 합류가 같이, 보드 없음은 used:false(none-detected)', async () => {
  const t = tmp();
  try {
    writeTree(t.dir, {
      'collab-self/server.cjs': '',
      'collab-self/backends.json': {},
      'collab-self/start.sh': 'export PORT=27878',
      'collab/collab.host': 'localhost:7878',
      'collab/inbox.log': '',
    });
    const det = await scanBoards(t.dir, { pidAlive: alive });
    assert.equal(det.own.length, 1);
    assert.equal(det.joins.length, 1);
    assert.equal(det.joins[0]?.source, 'collab-host');
    assert.equal(det.joins[0]?.origin, 'http://localhost:7878');
    const empty = tmp();
    try {
      writeTree(empty.dir, { 'src/a.ts': '' });
      const d2 = await scanBoards(empty.dir);
      const s2 = await boardFromDetection(d2);
      assert.equal(s2.used, false);
      assert.equal(s2.declared, 'none-detected');
    } finally {
      empty.cleanup();
    }
  } finally {
    t.cleanup();
  }
});

test('한 단계 아래(<d>/.constellation)·dashboard/live도 후보, node_modules는 건너뛰어요', async () => {
  const t = tmp();
  try {
    writeTree(t.dir, {
      'app/.constellation/server.cjs': '',
      'app/.constellation/state.json': '{}',
      'node_modules/pkg/collab/server.cjs': '',
      'node_modules/pkg/collab/state.json': '{}',
      'dashboard/live/server.cjs': '',
      'dashboard/live/backends.json': '{}',
    });
    const det = await scanBoards(t.dir);
    assert.deepEqual(det.own.map((o) => o.dirRel).sort(), ['app/.constellation', 'dashboard/live']);
  } finally {
    t.cleanup();
  }
});

test('비밀 파일은 열지 않아요(허용 목록 spy) — 키가 출력·탐지 결과에 없어요', async () => {
  const t = tmp();
  const files: Record<string, string> = {
    'collab-self/server.cjs': '',
    'collab-self/state.json': '{"current":[]}',
    'collab-self/start-board.ps1': '$env:PORT = "47878"\n$env:CONSTELLATION_WS_URL = "ws://h:1/ws?key=ck-SECRET1234567890ABCDEF"',
    'collab-self/local-keys/x': 'lk-SECRET',
  };
  for (const n of SECRET_NAMES) files[`collab-self/${n}`] = '{"key":"ck-SECRET1234567890ABCDEF"}';
  writeTree(t.dir, files);
  const spy = spyOpens();
  try {
    const det = await scanBoards(t.dir);
    const sum = await boardFromDetection(det);
    const opened = spy.attempts.map((a) => basename(a.path));
    for (const n of [...SECRET_NAMES, 'x']) assert.ok(!opened.includes(n), `opened ${n}`);
    assert.ok(spy.attempts.every((a) => a.allowed), '허용 목록 밖은 시도조차 하지 않아요');
    assert.ok(!JSON.stringify({ det, sum }).includes('ck-'), 'ck- 없음');
  } finally {
    spy.stop();
    t.cleanup();
  }
});

test('키 모양 host의 합류 주소는 버려요(safeOrigin) — 가린 주소로는 열 수 없어요', () => {
  assert.equal(safeOrigin('http://ck-abcdefghijklmnopqrst:7878'), null);
  assert.equal(safeOrigin('http://sk-abcdef:7878'), null, '16자 미만이라도 redact가 바꾸면 버려요');
  assert.equal(safeOrigin(null), null);
  assert.equal(safeOrigin('http://localhost:7878'), 'http://localhost:7878');
  assert.equal(safeOrigin('http://desk-abcdefgh:7878'), 'http://desk-abcdefgh:7878', '낱말 안의 sk-는 키가 아니에요');
  assert.deepEqual(scanScript('export COLLAB_HOST=ck-abcdefghijklmnopqrst:7878\nCONSTELLATION_WS_URL=ws://127.0.0.1:7979/ws?key=x').joinOrigins, ['http://127.0.0.1:7979']);
});

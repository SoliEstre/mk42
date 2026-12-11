// EG 현황·보드 바로 가기(업데이트 2) — 단추 보이기 규칙(model.ts)과 eg.summary·eg.open 저장소 동작(store.ts)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ErrorCode, RpcError, type EgFolderBrief, type Folder, type PinnedSession } from '@mark42/protocol';
import { egActions, egBoardTooltip, egMenuTargets, egStatusTooltip, NO_EG_ACTIONS } from '../src/model.ts';
import { ALL_TOPICS, expandTopics } from '../src/refresh.ts';
import { EG_OPEN_TIMEOUT_MS, EG_RETRY_DELAYS_MS, EG_THROTTLE_MS, HubStore } from '../src/store.ts';
import { setLanguage, t } from '../src/i18n.ts';
import { FakeConnection, FakeTimers, flush } from './fakes.ts';

setLanguage('ko');

function brief(over: Omit<Partial<EgFolderBrief>, 'board'> & { board?: Partial<EgFolderBrief['board']> } = {}): EgFolderBrief {
  const { board, ...rest } = over;
  return {
    folderId: 'f1',
    folderPath: 'C:\\Dev\\A',
    adopted: 'confirmed',
    origin: 'fallback',
    seedVersion: 'v2.7.0',
    stale: false,
    ...rest,
    board: { used: false, own: false, joined: false, openable: 0, ownTitle: null, loginRequired: null, ...board },
  };
}

// ---- 보이기 규칙 ----

test('egActions: 채택 × 열 수 있는 보드 — 모르면(null·없음) 숨기고 지어내지 않아요', () => {
  assert.deepEqual(egActions(undefined), NO_EG_ACTIONS);
  // 아직 못 잼(adopted null) — 보드 수가 있어도 다 숨겨요
  assert.deepEqual(egActions(brief({ adopted: null, board: { openable: 2 } })), NO_EG_ACTIONS);
  // 이상한 값(옛·새 데몬)도 숨겨요
  assert.deepEqual(egActions(brief({ adopted: 'weird' as never })), NO_EG_ACTIONS);

  const cases: [EgFolderBrief['adopted'], number, { status: boolean; presumed: boolean; board: boolean }][] = [
    ['confirmed', 0, { status: true, presumed: false, board: false }],
    ['confirmed', 1, { status: true, presumed: false, board: true }],
    ['presumed', 0, { status: true, presumed: true, board: false }],
    ['presumed', 2, { status: true, presumed: true, board: true }],
    // EG가 아니어도 열 수 있는 보드(합류 보드 등)가 있으면 «보드 열기»만
    ['none', 1, { status: false, presumed: false, board: true }],
    ['none', 0, { status: false, presumed: false, board: false }],
  ];
  for (const [adopted, openable, want] of cases) {
    const a = egActions(brief({ adopted, board: { openable } }));
    assert.deepEqual({ status: a.status, presumed: a.presumed, board: a.board }, want, `${adopted}/${openable}`);
    assert.equal(a.boardCount, openable);
  }
  // 보드 «쓰임»(used)만 있고 열 수 있는 게 없으면(다른 기계·주소 모름) 단추 없음
  assert.equal(egActions(brief({ board: { used: true, own: true, openable: 0 } })).board, false);
  // 망가진 수는 0으로
  assert.equal(egActions(brief({ board: { openable: -1 } })).boardCount, 0);
  assert.equal(egActions(brief({ board: { openable: 1.5 } })).boardCount, 0);
  assert.equal(egActions(brief({ board: { openable: Number.NaN } })).board, false);
});

test('egMenuTargets: 폴더 탭 ▾ 항목은 EG 현황 → 보드, 둘 다 없으면 빈 목록(▾를 숨겨요)', () => {
  assert.deepEqual(egMenuTargets(egActions(brief({ board: { openable: 1 } }))), ['status', 'board']);
  assert.deepEqual(egMenuTargets(egActions(brief())), ['status']);
  assert.deepEqual(egMenuTargets(egActions(brief({ adopted: 'none', board: { openable: 3 } }))), ['board']);
  assert.deepEqual(egMenuTargets(egActions(brief({ adopted: 'none' }))), []);
  assert.deepEqual(egMenuTargets(egActions(undefined)), []);
});

test('툴팁: 추정·낡음, 자기 보드 이름·여럿·로그인 필요(마지막으로 잰 것만)', () => {
  setLanguage('ko');
  assert.equal(egStatusTooltip('C:\\Dev\\A', brief()), 'C:\\Dev\\A — 편집기 창에서 EstreGenesis 현황 탭 열기');
  const presumed = egStatusTooltip('C:\\Dev\\A', brief({ adopted: 'presumed', stale: true }));
  assert.match(presumed, /추정/);
  assert.match(presumed, /낡았어요/);

  assert.equal(egBoardTooltip('C:\\Dev\\A', brief({ board: { openable: 1 } })), 'C:\\Dev\\A — 편집기 창에서 Constellation 보드 열기');
  const many = egBoardTooltip('C:\\Dev\\A', brief({ board: { openable: 2, own: true, ownTitle: 'Mark42 보드', loginRequired: true } }));
  assert.match(many, /자기 보드 «Mark42 보드»/);
  assert.match(many, /보드 2개/);
  assert.match(many, /로그인/);
  // own이 아니면 이름을 붙이지 않아요 · 로그인 모름(null)이면 말하지 않아요
  const join = egBoardTooltip('C:\\Dev\\A', brief({ board: { openable: 1, joined: true, ownTitle: 'x' } }));
  assert.doesNotMatch(join, /자기 보드|로그인/);

  setLanguage('en');
  assert.match(egStatusTooltip('C:\\Dev\\A', brief({ adopted: 'presumed' })), /presumed/);
  setLanguage('ko');
});

test('refresh: eg 주제는 알려진 주제(전부 읽기에 들어가고 알림에서 버려지지 않아요)', () => {
  assert.ok(ALL_TOPICS.includes('eg'));
  assert.ok(expandTopics(['eg']).has('eg'));
});

// ---- 저장소 ----

const FOLDERS: Folder[] = [{ id: 'f1', path: 'C:\\Dev\\A', label: 'A', addedAt: '2026-12-11T00:00:00Z' }];

function makeStore(opts: { eg?: boolean } = {}) {
  const conn = new FakeConnection();
  let folders = [...FOLDERS];
  let pinned: PinnedSession[] = [];
  let briefs: EgFolderBrief[] = [brief()];
  conn
    .on('folders.list', () => folders)
    .on('sessions.list', () => [])
    .on('windows.list', () => [])
    .on('pinned.list', () => pinned)
    .on('autostart.get', () => ({ enabled: false, method: 'taskScheduler', taskName: 'Mark42 resume' }));
  if (opts.eg !== false) {
    conn.on('eg.summary', () => ({ folders: briefs })).on('eg.open', () => ({ status: 'forwarded' }));
  }
  const timers = new FakeTimers();
  const errors: string[] = [];
  const infos: string[] = [];
  const store = new HubStore(conn, { timers, now: () => timers.now, onError: (m) => errors.push(m), onInfo: (m) => infos.push(m) });
  return {
    conn,
    store,
    timers,
    errors,
    infos,
    setFolders: (f: Folder[]) => (folders = f),
    setPinned: (p: PinnedSession[]) => (pinned = p),
    setBriefs: (b: EgFolderBrief[]) => (briefs = b),
  };
}

test('store eg.summary: 연결되면 읽고, 경로 대소문자·구분자가 달라도 찾아요', async () => {
  const { conn, store } = makeStore();
  const kinds: string[] = [];
  store.onChange((k) => kinds.push(...k));
  store.start();
  await flush(20);
  assert.equal(conn.count('eg.summary'), 1);
  assert.equal(store.data.egSupported, true);
  assert.ok(kinds.includes('eg'));
  assert.equal(store.egFor('c:/dev/a/')?.adopted, 'confirmed');
  assert.equal(store.egFor('C:\\Dev\\B'), undefined);
});

test('store eg.summary: 옛 데몬(MethodNotFound)이면 조용히 숨기고 다시 묻지 않아요 — 다시 연결되면 한 번 더', async () => {
  const { conn, store, errors, timers } = makeStore({ eg: false });
  store.start();
  await flush(20);
  assert.equal(conn.count('eg.summary'), 1);
  assert.equal(store.data.egSupported, false);
  assert.equal(store.egFor('C:\\Dev\\A'), undefined);
  assert.deepEqual(errors, []);

  conn.emitNotification('state.changed', { topics: ['eg', 'folders', 'pinned'] });
  timers.advance(150);
  await flush(20);
  assert.equal(conn.count('eg.summary'), 1);

  // 데몬이 새 판으로 바뀌어 다시 연결됨
  conn.on('eg.summary', () => ({ folders: [brief()] }));
  conn.setStatus('disconnected');
  conn.setStatus('connected');
  await flush(20);
  assert.equal(conn.count('eg.summary'), 2);
  assert.equal(store.data.egSupported, true);
  assert.equal(store.egFor('C:\\Dev\\A')?.adopted, 'confirmed');
});

test('store eg.summary: 다른 실패는 지난 요약을 지키고 토스트 없이', async () => {
  const { conn, store, errors, timers } = makeStore();
  store.start();
  await flush(20);
  conn.on('eg.summary', () => {
    throw new RpcError(ErrorCode.InternalError, 'boom');
  });
  const orig = console.error;
  console.error = () => {};
  try {
    conn.emitNotification('state.changed', { topics: ['eg'] });
    timers.advance(150);
    await flush(20);
  } finally {
    console.error = orig;
  }
  assert.equal(conn.count('eg.summary'), 2);
  assert.equal(store.egFor('C:\\Dev\\A')?.adopted, 'confirmed');
  assert.deepEqual(errors, []);
});

test('store eg.summary: 아직 못 잰 폴더(adopted null)는 지난 값을 지켜요(깜빡이지 않게), 처음이면 null 그대로(숨김)', async () => {
  const { store, setBriefs, timers, conn } = makeStore();
  setBriefs([brief(), brief({ folderId: 'f2', folderPath: 'D:\\X', adopted: null })]);
  store.start();
  await flush(20);
  assert.equal(store.egFor('d:\\x')?.adopted, null);
  assert.equal(egActions(store.egFor('d:\\x')).status, false);

  setBriefs([brief({ adopted: null }), brief({ folderId: 'f2', folderPath: 'D:\\X', adopted: 'presumed' })]);
  conn.emitNotification('state.changed', { topics: ['eg'] });
  timers.advance(150);
  await flush(20);
  assert.equal(store.egFor('C:\\Dev\\A')?.adopted, 'confirmed');
  assert.equal(store.egFor('D:\\X')?.adopted, 'presumed');

  // 요약에서 빠진 폴더는 지워요
  setBriefs([]);
  conn.emitNotification('state.changed', { topics: ['eg'] });
  timers.advance(150);
  await flush(20);
  assert.equal(store.egFor('C:\\Dev\\A'), undefined);
});

test('store eg.summary: 폴더·고정 세션이 바뀌면 요약에 없는 폴더가 생겼을 때만 다시 물어요', async () => {
  const { conn, store, timers, setFolders, setPinned, setBriefs } = makeStore();
  store.start();
  await flush(20);
  assert.equal(conn.count('eg.summary'), 1);

  // 이미 다 있는 폴더 — 묻지 않아요
  conn.emitNotification('state.changed', { topics: ['folders', 'pinned'] });
  timers.advance(150);
  await flush(30);
  assert.equal(conn.count('eg.summary'), 1);

  // 고정 세션의 새 폴더(등록 안 된 폴더) — 물어요
  setPinned([{ id: 'p1', folderPath: 'E:\\Pinned', agent: 'claude', sessionId: 's1', settings: {}, enabled: false, order: 0 } as PinnedSession]);
  setBriefs([brief(), brief({ folderId: 'p', folderPath: 'e:\\pinned', adopted: 'presumed' })]);
  conn.emitNotification('state.changed', { topics: ['pinned'] });
  timers.advance(150);
  await flush(30);
  assert.equal(conn.count('eg.summary'), 2);
  assert.equal(store.egFor('E:\\Pinned')?.adopted, 'presumed');

  // 새 등록 폴더 — 물어요
  setFolders([...FOLDERS, { id: 'f9', path: 'F:\\New', label: '', addedAt: '' }]);
  conn.emitNotification('state.changed', { topics: ['folders'] });
  timers.advance(150);
  await flush(30);
  assert.equal(conn.count('eg.summary'), 3);
});

test('store eg.summary: 못 잰 폴더(adopted null)만 남으면 3초 뒤 다시 물어 채워요 — 데몬 알림이 안 오는 창이어도', async () => {
  const { conn, store, timers, setBriefs } = makeStore();
  setBriefs([brief({ adopted: null })]);
  store.start();
  await flush(20);
  assert.equal(conn.count('eg.summary'), 1);
  assert.equal(egActions(store.egFor('C:\\Dev\\A')).status, false);
  assert.equal(timers.nextDelay, EG_RETRY_DELAYS_MS[0]);

  // 데몬이 다 쟀어요 — 'eg' 알림 없이 타이머가 다시 물어 채워요
  setBriefs([brief()]);
  timers.advance(EG_RETRY_DELAYS_MS[0] ?? 0);
  await flush(20);
  assert.equal(conn.count('eg.summary'), 2);
  assert.equal(store.egFor('C:\\Dev\\A')?.adopted, 'confirmed');
  // 다 채웠으면 더 걸지 않아요
  assert.equal(timers.pending, 0);
});

test('store eg.summary: 다시 묻기는 최대 5번(3·6·12·30·30초)까지 — 그 뒤로는 알림·폴더 바뀜·탭 열기로만', async () => {
  const { conn, store, timers, setBriefs } = makeStore();
  setBriefs([brief({ adopted: null })]);
  store.start();
  await flush(20);
  for (const [i, d] of EG_RETRY_DELAYS_MS.entries()) {
    assert.equal(timers.nextDelay, d, `retry ${i}`);
    timers.advance(d);
    await flush(20);
    assert.equal(conn.count('eg.summary'), i + 2);
  }
  assert.equal(timers.pending, 0);
  assert.equal(conn.count('eg.summary'), 1 + EG_RETRY_DELAYS_MS.length);

  // 아직 못 잰 폴더가 있으면 폴더 목록이 바뀔 때 다시 물어요(#egMissing이 null도 «없음»으로 봐요)
  conn.emitNotification('state.changed', { topics: ['folders'] });
  timers.advance(150);
  await flush(30);
  assert.equal(conn.count('eg.summary'), 2 + EG_RETRY_DELAYS_MS.length);
});

test('store eg.summary: 데몬 알림(eg)이 오면 기다리던 다시 묻기를 거두고, 끊기면 처음부터', async () => {
  const { conn, store, timers, setBriefs } = makeStore();
  setBriefs([brief({ adopted: null })]);
  store.start();
  await flush(20);
  assert.equal(timers.nextDelay, EG_RETRY_DELAYS_MS[0]);

  setBriefs([brief()]);
  conn.emitNotification('state.changed', { topics: ['eg'] });
  timers.advance(150);
  await flush(20);
  assert.equal(conn.count('eg.summary'), 2);
  assert.equal(timers.pending, 0);
  timers.advance(60_000);
  await flush(20);
  assert.equal(conn.count('eg.summary'), 2);

  // 다시 못 잰 채로 연결됐다가 끊기면 타이머를 거둬요
  setBriefs([brief({ adopted: null })]);
  conn.emitNotification('state.changed', { topics: ['eg'] });
  timers.advance(150);
  await flush(20);
  assert.equal(conn.count('eg.summary'), 3);
  // 지난 값(confirmed)을 지켜서 다시 묻지 않아요
  assert.equal(store.egFor('C:\\Dev\\A')?.adopted, 'confirmed');
  assert.equal(timers.pending, 0);

  // 처음 보는 폴더가 못 잰 채면 다시 묻기를 걸고, 끊기면 거둬요
  setBriefs([brief(), brief({ folderId: 'f2', folderPath: 'D:\\X', adopted: null })]);
  conn.emitNotification('state.changed', { topics: ['eg'] });
  timers.advance(150);
  await flush(20);
  assert.equal(timers.pending, 1);
  conn.setStatus('disconnected');
  assert.equal(timers.pending, 0);
});

test('store eg.summary: 탭이 보일 때·창 목록이 바뀔 때는 1분에 한 번까지만 다시 물어요', async () => {
  const { conn, store, timers } = makeStore();
  store.start();
  await flush(20);
  assert.equal(conn.count('eg.summary'), 1);

  // 방금 읽었어요 — 묻지 않아요
  await store.refreshEgIfStale();
  conn.emitNotification('state.changed', { topics: ['windows'] });
  timers.advance(150);
  await flush(30);
  assert.equal(conn.count('eg.summary'), 1);

  timers.advance(EG_THROTTLE_MS);
  await store.refreshEgIfStale();
  await flush(20);
  assert.equal(conn.count('eg.summary'), 2);
  await store.refreshEgIfStale();
  assert.equal(conn.count('eg.summary'), 2);

  timers.advance(EG_THROTTLE_MS);
  conn.emitNotification('state.changed', { topics: ['windows'] });
  timers.advance(150);
  await flush(30);
  assert.equal(conn.count('eg.summary'), 3);

  // 끊긴 동안은 묻지 않아요
  timers.advance(EG_THROTTLE_MS);
  conn.setStatus('disconnected');
  await store.refreshEgIfStale();
  assert.equal(conn.count('eg.summary'), 3);
});

test('store openEg: eg.open {folderPath, target(, boardId)} — 결과에 따라 알리고, URL·키는 보내지 않아요', async () => {
  const { conn, store, infos, errors } = makeStore();
  store.start();
  await flush(20);
  infos.length = 0;

  await store.openEg('C:\\Dev\\A', 'status');
  const r1 = conn.requests.filter((r) => r.method === 'eg.open');
  assert.deepEqual(r1[0]?.params, { folderPath: 'C:\\Dev\\A', target: 'status' });
  assert.equal(r1[0]?.timeoutMs, EG_OPEN_TIMEOUT_MS);
  assert.deepEqual(infos, [t('info.openingWindow'), '편집기 창에 보냈어요']);

  // boardId는 board일 때만
  await store.openEg('C:\\Dev\\A', 'status', 'own');
  await store.openEg('C:\\Dev\\A', 'board', 'own');
  await store.openEg('C:\\Dev\\A', 'board');
  const params = conn.requests.filter((r) => r.method === 'eg.open').map((r) => r.params);
  assert.deepEqual(params.slice(1), [
    { folderPath: 'C:\\Dev\\A', target: 'status' },
    { folderPath: 'C:\\Dev\\A', target: 'board', boardId: 'own' },
    { folderPath: 'C:\\Dev\\A', target: 'board' },
  ]);

  conn.on('eg.open', () => ({ status: 'launched' }));
  infos.length = 0;
  await store.openEg('C:\\Dev\\A', 'board');
  assert.equal(infos.at(-1), '편집기 창을 띄우고 있어요 — 준비되면 탭이 열려요');
  assert.deepEqual(errors, []);
});

test('store openEg: 실패는 동작 이름과 함께, 옛 데몬이면 EG를 숨기고 업데이트 안내', async () => {
  const { conn, store, errors } = makeStore();
  const kinds: string[] = [];
  store.onChange((k) => kinds.push(...k));
  store.start();
  await flush(20);
  const orig = console.error;
  console.error = () => {};
  try {
    conn.on('eg.open', () => {
      throw new RpcError(ErrorCode.InvalidPath, 'nope');
    });
    await store.openEg('C:\\Dev\\A', 'board');
    assert.match(errors.at(-1)!, /^보드 열기: /);
    await store.openEg('C:\\Dev\\A', 'status');
    assert.match(errors.at(-1)!, /^EG 현황 열기: /);

    kinds.length = 0;
    conn.on('eg.open', () => {
      throw new RpcError(ErrorCode.MethodNotFound, 'no');
    });
    await store.openEg('C:\\Dev\\A', 'status');
    assert.equal(errors.at(-1), '이 데몬은 아직 EG 현황을 몰라요 — Mk42를 업데이트해 주세요');
    assert.equal(store.data.egSupported, false);
    assert.equal(store.egFor('C:\\Dev\\A'), undefined);
    assert.ok(kinds.includes('eg'));
  } finally {
    console.error = orig;
  }
});

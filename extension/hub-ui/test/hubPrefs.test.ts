// 통합 창 store의 분할 보기 프리셋(hub.prefs) 읽기·저장·다른 통합 창 변경·옛 데몬 물러나기
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ErrorCode, RpcError, type HubSharedPrefs } from '@mark42/protocol';
import { HubStore, type ChangeKind } from '../src/store.ts';
import { setLanguage } from '../src/i18n.ts';
import { FakeConnection, FakeTimers, flush } from './fakes.ts';

setLanguage('ko');

const A: HubSharedPrefs = {
  version: 1,
  presets: [{ id: 'a', name: '고정 세션 + 사용량', nameAuto: true, layout: { kind: 'split', dir: 'row', children: [{ kind: 'pane', tab: 'pinned' }, { kind: 'pane', tab: 'usage' }], sizes: [0.5, 0.5] } }],
  activePresetId: 'a',
};
const B: HubSharedPrefs = { version: 1, presets: [{ id: 'b', name: '작업', nameAuto: true, layout: { kind: 'pane', tab: 'tasks' } }], activePresetId: 'b' };

function setup(opts: { daemonPrefs?: HubSharedPrefs; oldDaemon?: boolean; cached?: unknown } = {}) {
  const conn = new FakeConnection();
  const timers = new FakeTimers();
  let stored: HubSharedPrefs | undefined = opts.daemonPrefs;
  conn
    .on('folders.list', () => [])
    .on('windows.list', () => [])
    .on('pinned.list', () => [])
    .on('pinned.defaults', () => ({ resumePrompt: '', autoSend: false, knownPrompts: [] }))
    .on('tasks.list', () => [])
    .on('autostart.get', () => ({ enabled: false, method: 'taskScheduler' }))
    .on('update.status', () => undefined);
  if (!opts.oldDaemon) {
    conn
      .on('hub.prefs.get', () => (stored ? { prefs: stored } : {}))
      .on('hub.prefs.set', (p) => {
        stored = (p as { prefs: HubSharedPrefs }).prefs;
        return { prefs: stored };
      });
  }
  const infos: string[] = [];
  const errors: string[] = [];
  const store = new HubStore(conn, { timers, onInfo: (m) => infos.push(m), onError: (m) => errors.push(m) });
  let cached = opts.cached;
  const saves: HubSharedPrefs[] = [];
  store.setHubPrefsFallback({
    load: () => cached,
    save: (p) => {
      cached = p;
      saves.push(p);
    },
  });
  const changes: Set<ChangeKind>[] = [];
  store.onChange((k) => changes.push(k));
  return { conn, timers, store, infos, errors, saves, changes, stored: () => stored, cached: () => cached };
}

const hubChanges = (changes: Set<ChangeKind>[]) => changes.filter((k) => k.has('hubPrefs')).length;

test('hub.prefs: 연결되면 읽어서 보여 주고 이 창 사본에도 남겨요', async () => {
  const s = setup({ daemonPrefs: A });
  assert.equal(s.store.data.hubPrefs, undefined);
  s.store.start();
  await flush(30);
  assert.equal(s.conn.count('hub.prefs.get'), 1);
  assert.deepEqual(s.store.data.hubPrefs, A);
  assert.equal(s.store.data.hubPrefsMode, 'daemon');
  assert.deepEqual(s.cached(), A);
  assert.ok(hubChanges(s.changes) >= 1);
});

test('hub.prefs: 이 창 사본이 있으면 시작하자마자 그것을, 데몬 것을 읽으면 바꿔요', async () => {
  const s = setup({ daemonPrefs: A, cached: B });
  assert.deepEqual(s.store.data.hubPrefs, B, 'cached copy shown first');
  s.store.start();
  await flush(30);
  assert.deepEqual(s.store.data.hubPrefs, A);
});

test('hub.prefs: 데몬에 아무것도 없고 이 창에 쓰던 프리셋이 있으면 데몬으로 옮겨요', async () => {
  const s = setup({ cached: B });
  s.store.start();
  await flush(30);
  assert.equal(s.conn.count('hub.prefs.set'), 1);
  assert.deepEqual(s.stored(), B);
  assert.deepEqual(s.store.data.hubPrefs, B);
});

test('hub.prefs: 고치면 화면은 바로, 저장은 delay 뒤 한 번(칸막이 끌기)', async () => {
  const s = setup({ daemonPrefs: A });
  s.store.start();
  await flush(30);
  const before = hubChanges(s.changes);
  s.store.setHubPrefs(B, 400);
  assert.deepEqual(s.store.data.hubPrefs, B);
  assert.equal(hubChanges(s.changes), before + 1);
  s.store.setHubPrefs(A, 400);
  await flush();
  assert.equal(s.conn.count('hub.prefs.set'), 0, 'debounced');
  s.timers.advance(400);
  await flush(20);
  assert.equal(s.conn.count('hub.prefs.set'), 1);
  assert.deepEqual(s.stored(), A);
  // 바로 저장
  s.store.setHubPrefs(B);
  await flush(20);
  assert.equal(s.conn.count('hub.prefs.set'), 2);
  assert.deepEqual(s.stored(), B);
});

test('hub.prefs: 보내는 중에 또 고치면 끝난 뒤 마지막 것을 한 번 더', async () => {
  const s = setup({ daemonPrefs: A });
  let release: (() => void) | undefined;
  const sent: HubSharedPrefs[] = [];
  s.conn.on('hub.prefs.set', (p) => {
    const prefs = (p as { prefs: HubSharedPrefs }).prefs;
    sent.push(prefs);
    if (sent.length === 1) return new Promise((r) => (release = () => r({ prefs })));
    return { prefs };
  });
  s.store.start();
  await flush(30);
  s.store.setHubPrefs(B);
  await flush();
  s.store.setHubPrefs(A);
  await flush();
  assert.equal(sent.length, 1);
  release!();
  await flush(30);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], A);
  assert.deepEqual(s.store.data.hubPrefs, A, 'the older answer did not overwrite the newer edit');
});

test('hub.prefs: 다른 통합 창이 바꾸면 다시 읽고, 끄는 중(hold)·저장 대기 중이면 끝난 뒤에', async () => {
  const s = setup({ daemonPrefs: A });
  s.store.start();
  await flush(30);
  const gets = () => s.conn.count('hub.prefs.get');
  assert.equal(gets(), 1);
  // 다른 창이 바꿈
  s.conn.handlers.set('hub.prefs.get', () => ({ prefs: B }));
  s.conn.emitNotification('state.changed', { topics: ['hubPrefs'] });
  await flush(20);
  assert.equal(gets(), 2);
  assert.deepEqual(s.store.data.hubPrefs, B);
  // 끄는 중에는 미뤄요
  s.store.holdHubPrefs(true);
  s.conn.handlers.set('hub.prefs.get', () => ({ prefs: A }));
  s.conn.emitNotification('state.changed', { topics: ['hubPrefs'] });
  await flush(20);
  assert.equal(gets(), 2);
  s.store.holdHubPrefs(false);
  await flush(20);
  assert.equal(gets(), 3);
  assert.deepEqual(s.store.data.hubPrefs, A);
  // 저장을 기다리는 중이면 저장한 뒤에 다시 읽어요
  s.conn.handlers.set('hub.prefs.get', () => ({ prefs: s.stored() }));
  s.store.setHubPrefs(B, 400);
  s.conn.emitNotification('state.changed', { topics: ['hubPrefs'] });
  await flush(20);
  assert.equal(gets(), 3);
  s.timers.advance(400);
  await flush(30);
  assert.equal(gets(), 4);
  assert.deepEqual(s.store.data.hubPrefs, B, 'reload after our own save returns what we saved');
  // 다른 주제만 바뀌면 읽지 않아요
  s.conn.emitNotification('state.changed', { topics: ['pinned'] });
  await flush(20);
  assert.equal(gets(), 4);
});

test('hub.prefs: 읽는 동안 이 창에서 고쳤으면 읽은 것을 버려요', async () => {
  const s = setup({ daemonPrefs: A });
  let answer: ((v: unknown) => void) | undefined;
  s.conn.on('hub.prefs.get', () => new Promise((r) => (answer = r)));
  s.store.start();
  await flush(10);
  s.store.setHubPrefs(B);
  answer!({ prefs: A });
  await flush(30);
  assert.deepEqual(s.store.data.hubPrefs, B);
});

test('hub.prefs: 옛 데몬(METHOD_NOT_FOUND)이면 이 창 저장소만 — 처음 고칠 때 한 번 알려요', async () => {
  const s = setup({ oldDaemon: true, cached: A });
  s.store.start();
  await flush(30);
  assert.equal(s.store.data.hubPrefsMode, 'local');
  assert.deepEqual(s.store.data.hubPrefs, A);
  assert.equal(s.infos.length, 0, 'loading quietly');
  s.store.setHubPrefs(B);
  await flush(20);
  assert.equal(s.conn.count('hub.prefs.set'), 0, 'no daemon save once local');
  assert.deepEqual(s.cached(), B);
  assert.equal(s.infos.filter((m) => m.includes('이 창에만')).length, 1, 'told on the first edit');
  s.store.setHubPrefs(A);
  assert.equal(s.infos.filter((m) => m.includes('이 창에만')).length, 1, 'once');

  // 처음 읽기 전에 저장하다가 알게 된 경우
  const s2 = setup({ oldDaemon: true });
  s2.conn.status = 'disconnected';
  s2.store.start();
  s2.conn.setStatus('connected');
  s2.store.setHubPrefs(B);
  await flush(30);
  assert.equal(s2.store.data.hubPrefsMode, 'local');
  assert.equal(s2.infos.filter((m) => m.includes('이 창에만')).length, 1);
  s2.store.setHubPrefs(A);
  await flush(20);
  assert.equal(s2.infos.filter((m) => m.includes('이 창에만')).length, 1, 'told once');
  assert.deepEqual(s2.cached(), A);
});

test('hub.prefs: 저장이 다른 까닭으로 실패하면 알리고 화면은 그대로', async () => {
  const s = setup({ daemonPrefs: A });
  s.store.start();
  await flush(30);
  s.conn.on('hub.prefs.set', () => {
    throw new RpcError(ErrorCode.InvalidParams, 'too big');
  });
  const orig = console.error;
  console.error = () => {};
  try {
    s.store.setHubPrefs(B);
    await flush(20);
  } finally {
    console.error = orig;
  }
  assert.equal(s.errors.length, 1);
  assert.match(s.errors[0]!, /분할 보기 프리셋 저장/);
  assert.deepEqual(s.store.data.hubPrefs, B);
  assert.equal(s.store.data.hubPrefsMode, 'daemon');
});

/** 진짜 전송처럼 끊긴 동안의 요청은 바로 실패해요 */
function failWhileDisconnected(s: ReturnType<typeof setup>): void {
  for (const m of ['hub.prefs.get', 'hub.prefs.set'] as const) {
    const h = s.conn.handlers.get(m)!;
    s.conn.handlers.set(m, (p) => {
      if (!s.conn.connected) throw new RpcError(ErrorCode.InternalError, 'not connected');
      return h(p);
    });
  }
}

test('hub.prefs: 끊긴 동안 고친 것은 다시 연결되면 데몬 것으로 덮지 않고 저장해요', async () => {
  const s = setup({ daemonPrefs: A });
  failWhileDisconnected(s);
  s.store.start();
  await flush(30);
  assert.deepEqual(s.store.data.hubPrefs, A);
  s.conn.setStatus('disconnected');
  const edited: HubSharedPrefs = { ...A, presets: [{ ...A.presets[0]!, name: '내 배치', nameAuto: false }] };
  s.store.setHubPrefs(edited);
  await flush(20);
  assert.equal(s.errors.length, 0, 'quiet while disconnected');
  assert.deepEqual(s.stored(), A, 'not saved yet');
  s.conn.setStatus('connected');
  await flush(40);
  assert.deepEqual(s.store.data.hubPrefs, edited, 'the local edit wins');
  assert.deepEqual(s.stored(), edited, 'and is pushed to the daemon');
  // 저장된 뒤에는 다른 통합 창의 변경을 다시 받아요
  s.conn.handlers.set('hub.prefs.get', () => ({ prefs: B }));
  s.conn.emitNotification('state.changed', { topics: ['hubPrefs'] });
  await flush(40);
  assert.deepEqual(s.store.data.hubPrefs, B);
});

test('hub.prefs: 첫 연결 전에 고친 것도 연결되면 저장해요', async () => {
  const s = setup({ daemonPrefs: A, cached: A });
  failWhileDisconnected(s);
  s.conn.status = 'disconnected';
  s.store.start();
  s.store.setHubPrefs(B);
  await flush(20);
  s.conn.setStatus('connected');
  await flush(40);
  assert.deepEqual(s.store.data.hubPrefs, B);
  assert.deepEqual(s.stored(), B);
});

test('hub.prefs: 옛 데몬이라 이 창에만 쓰다가 끊겼다 새 데몬에 붙으면 다시 데몬으로', async () => {
  const s = setup({ oldDaemon: true, cached: A });
  s.store.start();
  await flush(30);
  assert.equal(s.store.data.hubPrefsMode, 'local');
  s.conn.setStatus('disconnected');
  assert.equal(s.store.data.hubPrefsMode, 'unknown');
  // 업데이트로 데몬만 바뀌었어요(hub.prefs 있음, 아직 아무것도 없음) — 이 창 프리셋을 옮겨요
  let stored: HubSharedPrefs | undefined;
  s.conn
    .on('hub.prefs.get', () => (stored ? { prefs: stored } : {}))
    .on('hub.prefs.set', (p) => {
      stored = (p as { prefs: HubSharedPrefs }).prefs;
      return { prefs: stored };
    });
  s.conn.setStatus('connected');
  await flush(40);
  assert.equal(s.store.data.hubPrefsMode, 'daemon');
  assert.deepEqual(stored, A);
});

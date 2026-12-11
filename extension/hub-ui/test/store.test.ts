import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ErrorCode,
  RpcError,
  type Folder,
  type PinnedSession,
  type SessionSummary,
} from '@mark42/protocol';
import { CLONE_REQUEST_TIMEOUT_MS, HubStore, USAGE_QUOTA_POLL_MS, type PageVisibility } from '../src/store.ts';
import { TopicDebouncer, expandTopics } from '../src/refresh.ts';
import { FakeConnection, FakeTimers, flush } from './fakes.ts';
import { setLanguage } from '../src/i18n.ts';
import { periodStartMs } from '../src/usage.ts';

// 한국어 화면 글을 그대로 확인해요(이 PC의 표시 언어와 무관하게).
setLanguage('ko');

const FOLDERS: Folder[] = [
  { id: 'f1', path: 'C:\\Dev\\A', label: 'A', addedAt: '2026-10-17T00:00:00Z' },
  { id: 'f2', path: 'C:\\Dev\\B', label: '', addedAt: '2026-10-17T00:00:00Z' },
];

const SESSIONS: Record<string, SessionSummary[]> = {
  'C:\\Dev\\A': [
    { agent: 'claude', id: 'c1', cwd: 'c:\\dev\\a', updatedAt: '2026-10-17T01:00:00Z', model: 'opus', effort: 'high', title: '제목' },
    { agent: 'codex', id: 't1', cwd: 'c:\\dev\\a', updatedAt: '2026-10-17T02:00:00Z', model: 'gpt-5.5', effort: 'medium' },
  ],
  'C:\\Dev\\B': [],
};

function silence(): () => void {
  const orig = console.error;
  console.error = () => {};
  return () => {
    console.error = orig;
  };
}

function makeStore() {
  const conn = new FakeConnection();
  let pinned: PinnedSession[] = [];
  let nextPin = 1;
  conn
    .on('folders.list', () => FOLDERS)
    .on('sessions.list', (p) => SESSIONS[(p as { cwd: string }).cwd] ?? [])
    .on('windows.list', () => [])
    .on('pinned.list', () => pinned)
    .on('autostart.get', () => ({ enabled: false, method: 'taskScheduler', taskName: 'Mark42 resume' }))
    .on('autostart.set', (p) => ({ enabled: (p as { enabled: boolean }).enabled }))
    .on('pinned.upsert', (p) => {
      const v = { ...(p as PinnedSession) };
      if (!v.id) v.id = `p${nextPin++}`;
      pinned = [...pinned.filter((x) => x.id !== v.id), v];
      return v;
    })
    .on('pinned.remove', (p) => {
      pinned = pinned.filter((x) => x.id !== (p as { pinnedId: string }).pinnedId);
      return {};
    })
    .on('window.open', () => ({ status: 'launched' }))
    .on('resume.runNow', () => ({ started: ['p1'] }));
  const timers = new FakeTimers();
  const errors: string[] = [];
  const infos: string[] = [];
  const store = new HubStore(conn, { timers, onError: (m) => errors.push(m), onInfo: (m) => infos.push(m) });
  return { conn, store, timers, errors, infos, pinnedOnServer: () => pinned };
}

test('start: 연결돼 있으면 전부 읽고, 폴더마다 cwd로 세션을 읽어요(includeSubagents)', async () => {
  const { conn, store } = makeStore();
  const kinds: string[] = [];
  store.onChange((k) => kinds.push(...k));
  store.start();
  await flush(20);
  assert.equal(conn.count('folders.list'), 1);
  assert.equal(conn.count('windows.list'), 1);
  assert.equal(conn.count('pinned.list'), 1);
  assert.equal(conn.count('autostart.get'), 1);
  const sl = conn.requests.filter((r) => r.method === 'sessions.list').map((r) => r.params);
  assert.deepEqual(sl, [
    { cwd: 'C:\\Dev\\A', includeSubagents: true },
    { cwd: 'C:\\Dev\\B', includeSubagents: true },
  ]);
  assert.equal(store.data.sessions.get('f1')?.length, 2);
  assert.ok(store.data.loaded.has('sessions'));
  assert.equal(store.data.autostart?.taskName, 'Mark42 resume');
  assert.ok(kinds.includes('folders') && kinds.includes('sessions'));
});

test('start: 끊긴 상태면 기다렸다가 연결되면 읽어요', async () => {
  const { conn, store } = makeStore();
  conn.status = 'connecting';
  store.start();
  await flush();
  assert.equal(conn.requests.length, 0);
  conn.setStatus('connected');
  await flush(20);
  assert.equal(conn.count('folders.list'), 1);
  // 재연결 때도 다시 읽어요
  conn.setStatus('disconnected');
  conn.setStatus('connected');
  await flush(20);
  assert.equal(conn.count('folders.list'), 2);
});

test('state.changed는 150ms로 모아 한 번만, 주제별로 다시 읽어요', async () => {
  const { conn, store, timers } = makeStore();
  store.start();
  await flush(20);
  conn.requests.length = 0;
  conn.emitNotification('state.changed', { topics: ['pinned'] });
  timers.advance(100);
  conn.emitNotification('state.changed', { topics: ['pinned', 'windows'] });
  timers.advance(149);
  assert.equal(conn.requests.length, 0);
  timers.advance(1);
  await flush(20);
  assert.deepEqual(conn.requests.map((r) => r.method).sort(), ['pinned.list', 'windows.list']);

  conn.requests.length = 0;
  conn.emitNotification('state.changed', { topics: ['folders'] });
  timers.advance(150);
  await flush(20);
  assert.equal(conn.count('folders.list'), 1);
  assert.equal(conn.count('sessions.list'), 2);
  assert.equal(conn.count('windows.list'), 1);

  // 다른 알림은 무시
  conn.requests.length = 0;
  conn.emitNotification('editor.openUri', { uri: 'x', kind: 'file' });
  timers.advance(500);
  await flush();
  assert.equal(conn.requests.length, 0);
});

test('togglePin: 기본값으로 upsert, 다시 누르면 remove', async () => {
  const { store, conn, pinnedOnServer } = makeStore();
  store.start();
  await flush(20);
  const f = FOLDERS[0]!;
  const s = store.data.sessions.get('f1')!.find((x) => x.agent === 'claude')!;
  await store.togglePin(f, s);
  const up = conn.requests.find((r) => r.method === 'pinned.upsert')!.params as Omit<PinnedSession, 'id'>;
  assert.deepEqual(up, {
    folderPath: 'C:\\Dev\\A',
    agent: 'claude',
    sessionId: 'c1',
    settings: { model: 'opus', effort: 'high' },
    // 재개 프롬프트·자동 전송은 보내지 않아요 — 데몬이 판 기본값을 넣어요(pinned.defaults)
    enabled: false, // 부팅 재개는 고정한 뒤 직접 켜요
    order: 0,
    label: '제목',
  });
  assert.ok(store.isPinned(s));
  assert.equal(pinnedOnServer().length, 1);

  await store.togglePin(f, s);
  assert.equal(conn.count('pinned.remove'), 1);
  assert.equal(store.isPinned(s), undefined);
  assert.equal(pinnedOnServer().length, 0);
});

test('updatePinned·movePinned: 낙관적 갱신 후 저장, 순서는 바뀐 것만', async () => {
  const { store, conn } = makeStore();
  store.start();
  await flush(20);
  const [cs, xs] = [store.data.sessions.get('f1')![0]!, store.data.sessions.get('f1')![1]!];
  await store.togglePin(FOLDERS[0]!, cs);
  await store.togglePin(FOLDERS[0]!, xs);
  const [a, b] = store.data.pinned;
  assert.ok(a && b);

  conn.requests.length = 0;
  const pending = store.updatePinned(a.id, { resumePrompt: '이어서 해 주세요', autoSend: false });
  assert.equal(store.data.pinned.find((p) => p.id === a.id)?.resumePrompt, '이어서 해 주세요');
  await pending;
  const sent = conn.requests[0]!.params as PinnedSession;
  assert.equal(sent.id, a.id);
  assert.equal(sent.autoSend, false);
  assert.equal(sent.sessionId, a.sessionId);

  conn.requests.length = 0;
  await store.movePinned(b.id, -1);
  assert.deepEqual(store.data.pinned.map((p) => p.id), [b.id, a.id]);
  assert.equal(conn.count('pinned.upsert'), 2);
  conn.requests.length = 0;
  await store.movePinned(b.id, -1);
  assert.equal(conn.requests.length, 0);
});

test('addFolder: 절대 경로만, 따옴표는 벗겨요', async () => {
  const { store, conn, errors } = makeStore();
  conn.on('folders.add', (p) => ({ id: 'n', path: (p as { path: string }).path, label: '', addedAt: '' }));
  assert.equal(await store.addFolder('   '), false);
  assert.equal(await store.addFolder('relative\\dir'), false);
  assert.equal(errors.length, 1);
  assert.equal(await store.addFolder('"C:\\Dev\\New Proj"'), true);
  assert.deepEqual(conn.requests.find((r) => r.method === 'folders.add')?.params, { path: 'C:\\Dev\\New Proj' });
  assert.equal(await store.addFolder('\\\\server\\share\\x'), true);
});

test('cloneFolder: 넉넉한 요청 시간(데몬 10분보다 길게), 실패는 알리고 null', async () => {
  const restore = silence();
  try {
    const { store, conn, errors } = makeStore();
    conn.on('folders.clone', (p) => {
      const q = p as { url: string; parentDir: string };
      if (q.url.endsWith('/missing')) throw new RpcError(ErrorCode.CloneFailed, 'git clone 실패: Repository not found.');
      return { id: 'c', path: `${q.parentDir}\\repo`, label: 'repo', addedAt: '' };
    });
    const f = await store.cloneFolder('https://github.com/o/repo', 'C:\\Dev');
    assert.equal(f?.path, 'C:\\Dev\\repo');
    const req = conn.requests.find((r) => r.method === 'folders.clone')!;
    assert.deepEqual(req.params, { url: 'https://github.com/o/repo', parentDir: 'C:\\Dev' });
    assert.ok((req.timeoutMs ?? 0) > 10 * 60_000, 'longer than the daemon git limit — the 30 s default would give up mid-clone');
    assert.equal(CLONE_REQUEST_TIMEOUT_MS, req.timeoutMs);
    assert.equal(await store.cloneFolder('https://github.com/o/missing', 'C:\\Dev'), null);
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /Repository not found/);
  } finally {
    restore();
  }
});

test('오류는 한국어로 알리고, 끊긴 상태의 조회 실패는 조용히', async () => {
  const restore = silence();
  try {
    const { store, conn, errors } = makeStore();
    conn.on('window.open', () => {
      throw new RpcError(ErrorCode.LaunchFailed, 'code.exe not found');
    });
    store.start();
    await flush(20);
    await store.openNewSession(FOLDERS[0]!, 'codex');
    assert.deepEqual(conn.requests.find((r) => r.method === 'window.open')?.params, {
      folderPath: 'C:\\Dev\\A',
      role: 'agent-codex',
      newSession: true,
    });
    assert.equal(errors.at(-1), '창 열기: 창을 띄우지 못했어요 (code.exe not found)');

    // 연결된 상태의 조회 실패는 알려요
    conn.on('pinned.list', () => {
      throw new RpcError(ErrorCode.InternalError, 'boom');
    });
    const before = errors.length;
    await store.refresh(new Set(['pinned']));
    assert.equal(errors.length, before + 1);
    assert.equal(errors.at(-1), '고정 세션 목록: 요청을 처리하지 못했어요 (boom)');
    // 조회 도중 끊겨서 실패한 건 헤더 상태로 보이니 조용히
    conn.on('pinned.list', () => {
      conn.status = 'disconnected';
      throw new RpcError(ErrorCode.InternalError, 'channel closed');
    });
    await store.refresh(new Set(['pinned']));
    assert.equal(errors.length, before + 1);
  } finally {
    restore();
  }
});

test('window.open 매개변수: 세션 열기·편집기', async () => {
  const { store, conn, infos } = makeStore();
  store.start();
  await flush(20);
  const s = store.data.sessions.get('f1')![1]!;
  await store.openSession(FOLDERS[0]!, s);
  await store.openEditor(FOLDERS[1]!);
  const opens = conn.requests.filter((r) => r.method === 'window.open').map((r) => r.params);
  assert.deepEqual(opens, [
    { folderPath: 'C:\\Dev\\A', role: 'agent-codex', sessionId: 't1' },
    { folderPath: 'C:\\Dev\\B', role: 'editor' },
  ]);
  assert.deepEqual(infos.slice(0, 2), ['창을 여는 중…', '창을 띄우고 있어요'], 'right away, then the result');
});

test('runNow·setAutostart', async () => {
  const { store, conn, infos } = makeStore();
  store.start();
  await flush(20);
  await store.runNow(['p1']);
  assert.deepEqual(conn.requests.find((r) => r.method === 'resume.runNow')?.params, { pinnedIds: ['p1'] });
  assert.equal(infos.at(-1), '1개 세션 재개를 시작했어요');
  await store.runNow();
  assert.deepEqual(conn.requests.filter((r) => r.method === 'resume.runNow')[1]?.params, {});
  await store.setAutostart(true);
  assert.equal(store.data.autostart?.enabled, true);
  assert.equal(store.data.autostart?.taskName, 'Mark42 resume');
});

test('removeFolder: 목록과 세션에서 바로 빼요', async () => {
  const { store, conn } = makeStore();
  conn.on('folders.remove', () => ({}));
  store.start();
  await flush(20);
  await store.removeFolder('f1');
  assert.deepEqual(store.data.folders.map((f) => f.id), ['f2']);
  assert.equal(store.data.sessions.has('f1'), false);
});

test('늦게 온 이전 응답은 버려요', async () => {
  const { store, conn } = makeStore();
  const resolvers: ((v: unknown) => void)[] = [];
  conn.on('windows.list', () => new Promise((r) => resolvers.push(r)));
  const p1 = store.refresh(new Set(['windows']));
  const p2 = store.refresh(new Set(['windows']));
  await flush();
  resolvers[1]!([{ role: 'editor', pid: 2, appVersion: '1', extensions: [], folderPath: 'C:\\Dev\\A' }]);
  resolvers[0]!([]);
  await Promise.all([p1, p2]);
  assert.equal(store.data.windows.length, 1);
});

test('expandTopics·TopicDebouncer', () => {
  assert.deepEqual([...expandTopics(['folders'])].sort(), ['folders', 'sessions', 'windows']);
  assert.deepEqual([...expandTopics(['bogus' as never, 'pinned'])], ['pinned']);
  const timers = new FakeTimers();
  const flushed: string[][] = [];
  const d = new TopicDebouncer((t) => flushed.push([...t].sort()), 150, timers);
  d.push([]);
  assert.equal(timers.pending, 0);
  d.push(['sessions']);
  d.push(['windows']);
  timers.advance(150);
  assert.deepEqual(flushed, [['sessions', 'windows']]);
  d.push(['pinned']);
  d.dispose();
  timers.advance(1000);
  assert.equal(flushed.length, 1);
});

test('Antigravity: 새 대화 창은 agent-antigravity 역할, 고정하면 모델만 기록해요', async () => {
  const { store, conn } = makeStore();
  const ag: SessionSummary = {
    agent: 'antigravity',
    id: '0b6f8d1e-2c3a-4f5b-9a7c-1d2e3f4a5b6c',
    cwd: 'c:\\dev\\b',
    updatedAt: '2026-12-04T01:00:00Z',
    model: 'gemini-3-pro',
    effort: 'high',
    title: '조사',
  };
  conn.on('sessions.list', (p) => ((p as { cwd: string }).cwd === 'C:\\Dev\\B' ? [ag] : (SESSIONS[(p as { cwd: string }).cwd] ?? [])));
  store.start();
  await flush(20);

  await store.openNewSession(FOLDERS[1]!, 'antigravity');
  assert.deepEqual(conn.requests.find((r) => r.method === 'window.open')?.params, {
    folderPath: 'C:\\Dev\\B',
    role: 'agent-antigravity',
    newSession: true,
  });

  const s = store.data.sessions.get('f2')!.find((x) => x.agent === 'antigravity')!;
  assert.ok(s);
  await store.openSession(FOLDERS[1]!, s);
  assert.deepEqual(conn.requests.filter((r) => r.method === 'window.open').at(-1)?.params, {
    folderPath: 'C:\\Dev\\B',
    role: 'agent-antigravity',
    sessionId: ag.id,
  });

  await store.togglePin(FOLDERS[1]!, s);
  const up = conn.requests.find((r) => r.method === 'pinned.upsert')!.params as Omit<PinnedSession, 'id'>;
  assert.equal(up.agent, 'antigravity');
  assert.deepEqual(up.settings, { model: 'gemini-3-pro' });
  assert.ok(store.isPinned(s));
});

// ---- 사용량(D57) ----

function usageStore(pageVisibility?: PageVisibility) {
  const conn = new FakeConnection();
  let quotaPlan = 'pro';
  conn
    .on('folders.list', () => [])
    .on('windows.list', () => [])
    .on('pinned.list', () => [])
    .on('tasks.list', () => [])
    .on('autostart.get', () => ({ enabled: false, method: 'taskScheduler', taskName: '' }))
    .on('usage.summary', (p) => {
      const agent = (p as { agent?: string }).agent;
      return {
        generatedAt: '2026-12-05T00:00:00Z',
        sinceMs: (p as { sinceMs: number }).sinceMs,
        indexing: { done: true, filesDone: 1, filesTotal: 1 },
        agents: [{ key: agent ?? 'claude', agent: agent ?? 'claude', tokens: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, reasoning: 0, requests: 1 } }],
        quotas: [{ agent: 'codex', source: 'codexRollout', windows: [], stale: false, plan: 'old' }],
        daily: [],
        hourOfDay: [],
        projects: [],
        sessions: [],
        workflows: [],
        models: [],
        limitEvents: [],
        planHistory: [],
        quotaSeries: [],
      };
    })
    .on('usage.refreshQuota', () => ({
      quotas: [{ agent: 'codex', source: 'codexAccount', windows: [], stale: false, plan: quotaPlan }],
      refreshed: ['codex'],
    }));
  const timers = new FakeTimers();
  const errors: string[] = [];
  const infos: string[] = [];
  const store = new HubStore(conn, { timers, ...(pageVisibility ? { pageVisibility } : {}), onError: (m) => errors.push(m), onInfo: (m) => infos.push(m) });
  return { conn, store, timers, errors, infos, setPlan: (p: string) => (quotaPlan = p) };
}

test('store 사용량: 탭이 안 보이면 읽지 않고, 열 때 요약 + 잔여량(force:false) 한 번', async () => {
  const { conn, store, timers, errors } = usageStore();
  store.start();
  await flush(20);
  assert.equal(conn.count('usage.summary'), 0, 'hidden tab: no summary on connect');
  conn.emitNotification('state.changed', { topics: ['usage'] });
  timers.advance(150);
  await flush(20);
  assert.equal(conn.count('usage.summary'), 0, 'hidden tab: notification deferred');
  assert.equal(store.usagePending, true);

  store.setUsageVisible(true);
  await flush(20);
  assert.equal(conn.count('usage.summary'), 1);
  assert.equal(conn.count('usage.refreshQuota'), 1);
  const sreq = conn.requests.find((r) => r.method === 'usage.summary')!;
  // 7일 = 오늘 + 앞의 6일 — 6일 전 로컬 자정부터
  const sp = sreq.params as { sinceMs: number; limit: number };
  assert.equal(sp.limit, 30);
  assert.ok(Math.abs(Date.now() - sp.sinceMs - periodStartMs('7d')) < 5_000, `${sp.sinceMs}`);
  assert.deepEqual(Object.keys(sp).sort(), ['limit', 'sinceMs']);
  assert.equal(sreq.timeoutMs, 30_000);
  const qreq = conn.requests.find((r) => r.method === 'usage.refreshQuota')!;
  assert.deepEqual(qreq.params, { force: false });
  assert.equal(qreq.timeoutMs, 60_000);
  assert.ok(store.data.usage);
  assert.deepEqual(store.data.usageFor, { period: '7d', agent: 'all' });
  assert.equal(store.usagePending, false);
  assert.ok(store.data.loaded.has('usage'));
  // 잔여량 결과를 요약에 끼워요
  await store.refreshQuota(false);
  assert.equal(store.data.usage!.quotas.find((q) => q.agent === 'codex')?.source, 'codexAccount');

  // 보이는 동안에는 알림마다 다시 읽어요(다른 목록은 그대로)
  const folders = conn.count('folders.list');
  conn.emitNotification('state.changed', { topics: ['usage'] });
  timers.advance(150);
  await flush(20);
  assert.equal(conn.count('usage.summary'), 2);
  assert.equal(conn.count('folders.list'), folders);
  // 탭을 닫으면 다시 미뤄요
  store.setUsageVisible(false);
  conn.emitNotification('state.changed', { topics: ['usage'] });
  timers.advance(150);
  await flush(20);
  assert.equal(conn.count('usage.summary'), 2);
  assert.deepEqual(errors, []);
  store.dispose();
});

test('store 사용량: 탭이 보이는 동안 5분마다 잔여량을 force:false로 묻고, 끊긴 동안은 건너뛰고, 안 보이면 멈춰요', async () => {
  const { conn, store, timers } = usageStore();
  store.start();
  await flush(20);
  // 안 보이면 묻지 않아요
  timers.advance(USAGE_QUOTA_POLL_MS * 2);
  await flush(20);
  assert.equal(conn.count('usage.refreshQuota'), 0);

  store.setUsageVisible(true);
  await flush(20);
  assert.equal(conn.count('usage.refreshQuota'), 1, 'opening asks once');
  timers.advance(USAGE_QUOTA_POLL_MS - 1);
  await flush(20);
  assert.equal(conn.count('usage.refreshQuota'), 1);
  timers.advance(1);
  await flush(20);
  assert.equal(conn.count('usage.refreshQuota'), 2);
  assert.deepEqual(conn.requests.filter((r) => r.method === 'usage.refreshQuota').at(-1)?.params, { force: false });
  timers.advance(USAGE_QUOTA_POLL_MS);
  await flush(20);
  assert.equal(conn.count('usage.refreshQuota'), 3);

  // 끊긴 동안은 묻지 않고, 타이머는 계속(다시 연결되면 다음 차례에)
  conn.setStatus('disconnected');
  timers.advance(USAGE_QUOTA_POLL_MS);
  await flush(20);
  assert.equal(conn.count('usage.refreshQuota'), 3);
  conn.status = 'connected'; // 재연결 처리(전부 다시 읽기) 없이 상태만 — 타이머 차례만 봐요
  timers.advance(USAGE_QUOTA_POLL_MS);
  await flush(20);
  assert.equal(conn.count('usage.refreshQuota'), 4);

  // 안 보이면 멈춰요
  store.setUsageVisible(false);
  timers.advance(USAGE_QUOTA_POLL_MS * 3);
  await flush(20);
  assert.equal(conn.count('usage.refreshQuota'), 4);
  // 다시 보이면 처음부터(열 때 한 번 + 5분마다), 타이머는 하나만
  store.setUsageVisible(true);
  await flush(20);
  assert.equal(conn.count('usage.refreshQuota'), 5);
  timers.advance(USAGE_QUOTA_POLL_MS);
  await flush(20);
  assert.equal(conn.count('usage.refreshQuota'), 6);
  store.dispose();
  timers.advance(USAGE_QUOTA_POLL_MS * 2);
  await flush(20);
  assert.equal(conn.count('usage.refreshQuota'), 6, 'dispose stops the poll');
});

/** 창 보임 여부를 손으로 바꾸는 가짜 — 바꾸면 visibilitychange처럼 알려요 */
class FakePage implements PageVisibility {
  shown = true;
  #cbs = new Set<() => void>();
  visible(): boolean {
    return this.shown;
  }
  onChange(cb: () => void): () => void {
    this.#cbs.add(cb);
    return () => this.#cbs.delete(cb);
  }
  set(shown: boolean): void {
    this.shown = shown;
    for (const cb of [...this.#cbs]) cb();
  }
  get listeners(): number {
    return this.#cbs.size;
  }
}

test('store 사용량: 탭이 보여도 창이 최소화·숨김이면 5분 차례를 건너뛰고, 다시 보이면 한 번만 물어요', async () => {
  const page = new FakePage();
  const { conn, store, timers } = usageStore(page);
  store.start();
  await flush(20);
  store.setUsageVisible(true);
  await flush(20);
  assert.equal(conn.count('usage.refreshQuota'), 1, 'opening asks once');

  // 창을 최소화 — 차례가 몇 번 지나도 묻지 않아요
  page.set(false);
  await flush(20);
  assert.equal(conn.count('usage.refreshQuota'), 1, 'hiding does not ask');
  timers.advance(USAGE_QUOTA_POLL_MS * 3);
  await flush(20);
  assert.equal(conn.count('usage.refreshQuota'), 1, 'hidden page: ticks skipped');

  // 다시 보이면 건너뛴 만큼이 아니라 한 번, 5분은 거기서 다시 세요
  page.set(true);
  await flush(20);
  assert.equal(conn.count('usage.refreshQuota'), 2);
  assert.deepEqual(conn.requests.filter((r) => r.method === 'usage.refreshQuota').at(-1)?.params, { force: false });
  page.set(true); // 건너뛴 차례가 없으면 보임 알림만으로는 묻지 않아요
  await flush(20);
  assert.equal(conn.count('usage.refreshQuota'), 2);
  timers.advance(USAGE_QUOTA_POLL_MS - 1);
  await flush(20);
  assert.equal(conn.count('usage.refreshQuota'), 2);
  timers.advance(1);
  await flush(20);
  assert.equal(conn.count('usage.refreshQuota'), 3);

  // 잠깐 숨겼다가 차례 전에 돌아오면 따로 묻지 않아요
  page.set(false);
  page.set(true);
  await flush(20);
  assert.equal(conn.count('usage.refreshQuota'), 3);

  // 숨긴 채 탭을 닫았다가 창만 다시 보이면 — 탭이 안 보이니 묻지 않아요
  page.set(false);
  timers.advance(USAGE_QUOTA_POLL_MS);
  await flush(20);
  store.setUsageVisible(false);
  page.set(true);
  await flush(20);
  assert.equal(conn.count('usage.refreshQuota'), 3);

  // 창이 숨은 채 다시 연결되면 요약만 읽고 잔여량은 창이 보일 때로
  store.setUsageVisible(true);
  await flush(20);
  assert.equal(conn.count('usage.refreshQuota'), 4);
  page.set(false);
  const summaries = conn.count('usage.summary');
  conn.setStatus('disconnected');
  conn.setStatus('connected');
  await flush(20);
  assert.equal(conn.count('usage.summary'), summaries + 1);
  assert.equal(conn.count('usage.refreshQuota'), 4, 'reconnect while hidden: no quota query');
  page.set(true);
  await flush(20);
  assert.equal(conn.count('usage.refreshQuota'), 5);

  store.dispose();
  assert.equal(page.listeners, 0, 'dispose drops the visibility listener');
});

test('store 사용량: 필터를 바꾸면 그 기간·에이전트로, 기다리는 사이 바뀐 응답은 버려요', async () => {
  const { conn, store } = usageStore();
  store.setUsageFilter({ period: '30d', agent: 'codex' }, false);
  store.start();
  store.setUsageVisible(true);
  await flush(20);
  const p30 = conn.requests.find((r) => r.method === 'usage.summary')?.params as { sinceMs: number; agent?: string };
  assert.equal(p30.agent, 'codex');
  assert.ok(Math.abs(Date.now() - p30.sinceMs - periodStartMs('30d')) < 5_000);
  assert.deepEqual(store.data.usageFor, { period: '30d', agent: 'codex' });
  assert.deepEqual(conn.requests.find((r) => r.method === 'usage.refreshQuota')?.params, { force: false, agent: 'codex' });

  // 느린 응답 사이에 필터가 바뀌면 옛 응답을 버리고 새 필터로 한 번 더(겹쳐 보내지 않아요)
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const orig = conn.handlers.get('usage.summary')!;
  conn.on('usage.summary', async (p) => {
    await gate;
    return orig(p);
  });
  const before = conn.count('usage.summary');
  const job = store.refreshUsage();
  store.setUsageFilter({ agent: 'claude' });
  assert.equal(conn.count('usage.summary'), before + 1, 'no overlapping request');
  release();
  await job;
  await flush(20);
  const reqs = conn.requests.filter((r) => r.method === 'usage.summary').slice(before);
  assert.deepEqual(
    reqs.map((r) => (r.params as { agent?: string }).agent),
    ['codex', 'claude'],
  );
  assert.equal(store.data.usage?.agents[0]?.agent, 'claude');
  assert.deepEqual(store.data.usageFor, { period: '30d', agent: 'claude' });
  store.dispose();
});

test('store 사용량: 새 기간을 못 읽으면 옛 요약과 그 기간(usageFor)을 그대로 — 화면이 «못 읽었어요»로 흐리게', async () => {
  const { conn, store } = usageStore();
  store.start();
  store.setUsageVisible(true);
  await flush(20);
  assert.deepEqual(store.data.usageFor, { period: '7d', agent: 'all' });
  const old = store.data.usage;
  conn.on('usage.summary', () => {
    throw new RpcError(ErrorCode.Timeout, 'timeout');
  });
  const restore = silence();
  try {
    store.setUsageFilter({ period: '90d' });
    assert.equal(store.data.loading.has('usage'), true, 'loading while the 90d request runs');
    await flush(20);
  } finally {
    restore();
  }
  assert.equal(store.data.loading.has('usage'), false);
  assert.equal(store.data.usage, old);
  assert.deepEqual(store.data.usageFor, { period: '7d', agent: 'all' }, 'still labelled with its own period');
  assert.equal(store.data.usageSince, '90d');
  assert.ok(store.data.usageError);
  store.dispose();
});

test('store 사용량: 옛 데몬(MethodNotFound)이면 데몬 업데이트 안내 — 토스트 없이', async () => {
  const conn = new FakeConnection();
  const errors: string[] = [];
  const store = new HubStore(conn, { timers: new FakeTimers(), onError: (m) => errors.push(m) });
  const restore = silence();
  try {
    await store.refreshUsage();
    await store.refreshQuota(false);
  } finally {
    restore();
  }
  assert.match(store.data.usageError ?? '', /데몬을 새 버전으로 업데이트하세요/);
  assert.equal(store.data.usage, undefined);
  assert.equal(store.data.loaded.has('usage'), false);
  assert.equal(store.data.refreshing, false);
  assert.deepEqual(errors, [], 'opening the tab stays quiet');
  // 단추(force)로 누르면 알려요
  await store.refreshQuota(true);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /데몬/);
});

test('store 사용량: 잔여량 새로고침 단추 — 기다리는 동안 refreshing, 결과 알림, 실패는 토스트', async () => {
  const { conn, store, errors, infos } = usageStore();
  await store.refreshUsage();
  const seen: boolean[] = [];
  store.onChange((k) => {
    if (k.has('usage')) seen.push(store.data.refreshing);
  });
  await store.refreshQuota(true);
  assert.deepEqual(seen, [true, false]);
  assert.deepEqual(conn.requests.at(-1)?.params, { force: true });
  assert.equal(store.data.usage!.quotas.find((q) => q.agent === 'codex')?.plan, 'pro');
  assert.deepEqual(infos, ['한도를 새로 확인했어요: Codex']);

  // 간격 때문에 아무것도 안 물었으면 — 고른 에이전트 모두 이름을 대요(Claude도 CLI로 물어요)
  conn.on('usage.refreshQuota', () => ({ quotas: [], refreshed: [] }));
  await store.refreshQuota(true);
  assert.equal(infos.at(-1), '조금 전에 확인해서 다시 묻지 않았어요: Claude, Codex, Antigravity');

  // Claude 필터: Claude도 물어서 결과를 그대로 알려요(성공·실패)
  store.setUsageFilter({ agent: 'claude' }, false);
  conn.on('usage.refreshQuota', () => ({
    quotas: [{ agent: 'claude', source: 'claudeAccount', observedAt: '2026-12-05T00:00:00Z', windows: [], stale: false }],
    refreshed: ['claude'],
  }));
  await store.refreshQuota(true);
  assert.deepEqual(conn.requests.at(-1)?.params, { force: true, agent: 'claude' });
  assert.equal(infos.at(-1), '한도를 새로 확인했어요: Claude');
  conn.on('usage.refreshQuota', () => ({
    quotas: [{ agent: 'claude', source: 'claudeCache', windows: [], stale: true, error: 'claude get_usage timed out after 30s' }],
    refreshed: ['claude'],
  }));
  await store.refreshQuota(true);
  assert.equal(errors.at(-1), '한도를 새로 확인하지 못했어요: Claude');
  store.setUsageFilter({ agent: 'all' }, false);

  // 에이전트 쪽 실패(quota.error)는 오류로
  conn.on('usage.refreshQuota', () => ({
    quotas: [{ agent: 'codex', source: 'codexRollout', windows: [], stale: true, error: 'app-server timed out' }],
    refreshed: ['codex'],
  }));
  await store.refreshQuota(true);
  assert.equal(errors.at(-1), '한도를 새로 확인하지 못했어요: Codex');
  assert.equal(store.data.usage!.quotas.find((q) => q.agent === 'codex')?.error, 'app-server timed out');

  // 요청 자체가 실패하면 토스트(force), 겹쳐 누르면 한 번만
  conn.on('usage.refreshQuota', () => {
    throw new RpcError(ErrorCode.Timeout, 'timeout');
  });
  const restore = silence();
  try {
    const n = conn.count('usage.refreshQuota');
    await Promise.all([store.refreshQuota(true), store.refreshQuota(true)]);
    assert.equal(conn.count('usage.refreshQuota'), n + 1);
  } finally {
    restore();
  }
  assert.match(errors.at(-1)!, /^한도 새로고침: /);
  assert.equal(store.data.refreshing, false);
  store.dispose();
});

test('resumeSessions: resume.sessions로 보내고 결과를 한 줄로(이미 열림 포함)', async () => {
  const { store, conn, infos, errors } = makeStore();
  conn.on('resume.sessions', (p) => {
    const items = (p as { items: { pinnedId: string }[] }).items;
    return { started: items.slice(1).map((i) => i.pinnedId), skipped: [{ pinnedId: items[0]!.pinnedId, reason: 'open' }] };
  });
  store.start();
  await flush(20);
  await store.resumeSessions([
    { pinnedId: 'p1', prompt: 'default' },
    { pinnedId: 'p2', prompt: { id: 'sp1' } },
  ]);
  const req = conn.requests.find((r) => r.method === 'resume.sessions')!;
  assert.deepEqual(req.params, {
    items: [
      { pinnedId: 'p1', prompt: 'default' },
      { pinnedId: 'p2', prompt: { id: 'sp1' } },
    ],
  });
  assert.equal(req.timeoutMs, 60_000);
  assert.equal(infos.at(-1), '1개 세션 재개를 시작했어요 · 1개는 이미 열려 있어 창을 앞으로 가져왔어요');
  assert.equal(errors.length, 0);
  assert.equal(conn.count('resume.runNow'), 0);

  await store.resumeSessions([]);
  assert.equal(conn.count('resume.sessions'), 1, 'nothing to send');
  assert.equal(infos.at(-1), '재개할 세션이 없어요');
});

test('resumeSessions: 옛 데몬(METHOD_NOT_FOUND)이면 resume.runNow({pinnedIds})로, 옛 판 안내는 한 번만', async () => {
  const { store, conn, infos } = makeStore();
  store.start();
  await flush(20);
  await store.resumeSessions([{ pinnedId: 'p1', prompt: { id: 'x' } }]);
  assert.deepEqual(conn.requests.find((r) => r.method === 'resume.runNow')?.params, { pinnedIds: ['p1'] });
  assert.equal(infos.at(-1), '1개 세션 재개를 시작했어요 — 데몬이 옛 판이라 고른 프롬프트 대신 부팅 재개 프롬프트로 재개했어요');
  await store.resumeSessions([{ pinnedId: 'p1', prompt: 'default' }]);
  assert.equal(infos.at(-1), '1개 세션 재개를 시작했어요');
});

test('resumeSessions: 다른 실패는 오류로(물러나지 않아요)', async () => {
  const { store, conn, errors } = makeStore();
  conn.on('resume.sessions', () => {
    throw new RpcError(ErrorCode.InternalError, 'boom');
  });
  store.start();
  await flush(20);
  const restore = silence();
  try {
    await store.resumeSessions([{ pinnedId: 'p1', prompt: 'none' }]);
  } finally {
    restore();
  }
  assert.equal(conn.count('resume.runNow'), 0);
  assert.equal(errors.length, 1);
});

test('removePinned → 지운 기록, restorePinned로 그대로 되돌려요', async () => {
  const { store, conn, pinnedOnServer } = makeStore();
  store.start();
  await flush(20);
  await store.togglePin(FOLDERS[0]!, store.data.sessions.get('f1')![0]!);
  const id = store.data.pinned[0]!.id;
  await store.updatePinned(id, { sessionPrompts: [{ id: 'sp1', text: '이어서' }], sessionPromptDefault: 'sp1', group: '일상' });
  const before = { ...store.data.pinned[0]! };
  const rec = await store.removePinned(id);
  assert.deepEqual(rec, before);
  assert.equal(store.data.pinned.length, 0);
  assert.equal(pinnedOnServer().length, 0);
  await store.restorePinned(rec!);
  assert.deepEqual(conn.requests.filter((r) => r.method === 'pinned.upsert').at(-1)?.params, before, 'same id, order, prompts and settings');
  assert.deepEqual(store.data.pinned, [before]);
  assert.equal(pinnedOnServer().length, 1);
  assert.equal(await store.removePinned('nope'), undefined, 'failure (no such pin on the fake) still resolves');
});

test('updatePinned: 옛 데몬이 세션 재개 프롬프트를 버리면 한 번 알려요', async () => {
  const { store, conn, errors } = makeStore();
  store.start();
  await flush(20);
  await store.togglePin(FOLDERS[0]!, store.data.sessions.get('f1')![0]!);
  const id = store.data.pinned[0]!.id;
  conn.on('pinned.upsert', (p) => {
    const { sessionPrompts: _a, sessionPromptDefault: _b, ...rest } = p as PinnedSession;
    return rest;
  });
  await store.updatePinned(id, { sessionPrompts: [{ id: 'sp1', text: '이어서' }] });
  assert.deepEqual(errors, ['데몬이 옛 판이라 세션 재개 프롬프트를 저장하지 못해요']);
  assert.equal(store.data.pinned[0]!.sessionPrompts, undefined, 'the daemon answer wins');
  await store.updatePinned(id, { sessionPrompts: [{ id: 'sp2', text: '다시' }] });
  assert.equal(errors.length, 1, 'told once');
});

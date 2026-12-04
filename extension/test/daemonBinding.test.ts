// 데몬 세션 목록으로 새 세션 묶기(Antigravity) — 후보 고르기, 폴링, 데몬 판정(window.claimSession)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ErrorCode, RpcError, type DaemonApi, type SessionSummary } from '@mark42/protocol';
import { DaemonSessionBinder, LIST_LIMIT, pickNewSession, promptMatches } from '../src/lib/daemonBinding.ts';

const T0 = Date.parse('2026-12-04T10:00:00Z');
const s = (id: string, at: number, extra: Partial<SessionSummary> = {}): SessionSummary => ({
  agent: 'antigravity',
  id,
  cwd: 'C:\\Dev\\proj',
  updatedAt: new Date(at).toISOString(),
  ...extra,
});
const silent = { info() {}, warn() {} };
const FOLDER = 'C:\\Dev\\proj';

test('pickNewSession: new id, updated since opening (5 s slack), not a subagent', () => {
  const q = { exclude: new Set(['old']), openedAt: T0 };
  assert.deepEqual(pickNewSession([], q), { status: 'none' });
  assert.deepEqual(pickNewSession([s('old', T0 + 1000)], q), { status: 'none' }, 'known before opening');
  assert.deepEqual(pickNewSession([s('stale', T0 - 6000)], q), { status: 'none' }, 'older than the slack');
  assert.deepEqual(pickNewSession([s('n', T0 - 4000)], q), { status: 'bound', session: s('n', T0 - 4000) });
  assert.deepEqual(pickNewSession([s('sub', T0 + 10, { isSubagent: true, parentId: 'n' })], q), { status: 'none' });
  assert.deepEqual(pickNewSession([{ ...s('bad', T0), updatedAt: 'not a date' }], q), { status: 'none' });
});

test('pickNewSession: two candidates are ambiguous unless a match narrows them; requireMatch waits for a match', () => {
  const q = { exclude: new Set<string>(), openedAt: T0 };
  const a = s('a', T0 + 10, { lastPrompt: 'hello' });
  const b = s('b', T0 + 20, { lastPrompt: 'smoke [m42-smoke-1]' });
  assert.deepEqual(pickNewSession([a, b], q), { status: 'ambiguous', count: 2 });
  const match = (x: SessionSummary) => x.lastPrompt?.includes('m42-smoke-1') === true;
  assert.deepEqual(pickNewSession([a, b], { ...q, match }), { status: 'bound', session: b });
  assert.deepEqual(pickNewSession([a], { ...q, match }), { status: 'bound', session: a }, 'soft match falls back to the only candidate');
  assert.deepEqual(pickNewSession([a], { ...q, match, requireMatch: true }), { status: 'none' });
});

test('pickNewSession: ids held by another window are neither candidates nor counted as ambiguous', () => {
  const q = { exclude: new Set<string>(), openedAt: T0 };
  const a = s('a', T0 + 10);
  const b = s('b', T0 + 20);
  assert.deepEqual(pickNewSession([a, b], { ...q, held: new Set(['a']) }), { status: 'bound', session: b });
  assert.deepEqual(pickNewSession([a], { ...q, held: new Set(['a']) }), { status: 'none' });
});

test('promptMatches: first 200 characters with whitespace folded; empty never matches', () => {
  assert.equal(promptMatches('이어서  해\n주세요', '이어서 해 주세요'), true);
  assert.equal(promptMatches('이어서 해 주세요 (추가 맥락)', '이어서 해 주세요'), true, 'the daemon preview may carry more');
  assert.equal(promptMatches('다른 창의 프롬프트', '이어서 해 주세요'), false);
  assert.equal(promptMatches(undefined, 'x'), false);
  assert.equal(promptMatches('x', '   '), false);
  const long = 'a b '.repeat(120);
  const clipped = long.replace(/\s+/g, ' ').trim().slice(0, 200);
  assert.equal(promptMatches(clipped, long), true, 'both sides clipped to 200');
  assert.equal(promptMatches(clipped.slice(0, 150), long), false, 'a shorter, unclipped preview is a different prompt');
});

function fakeApi(lists: (() => SessionSummary[] | Error)[]): { api: DaemonApi; calls: unknown[] } {
  const calls: unknown[] = [];
  let i = 0;
  const api = {
    request: async (method: string, params: unknown) => {
      assert.equal(method, 'sessions.list');
      calls.push(params);
      const r = lists[Math.min(i++, lists.length - 1)]!();
      if (r instanceof Error) throw r;
      return r;
    },
    notify() {},
  } as unknown as DaemonApi;
  return { api, calls };
}

test('DaemonSessionBinder: snapshot, then polls until the new session shows up (errors and other agents ignored)', async () => {
  const openedAt = Date.now();
  const { api, calls } = fakeApi([
    () => [s('old', openedAt - 60_000)],
    () => new Error('busy'),
    () => [s('old', openedAt - 60_000), { ...s('claude-one', openedAt), agent: 'claude' }],
    () => [s('old', openedAt - 60_000), s('new', openedAt + 500)],
  ]);
  const b = new DaemonSessionBinder(() => api, silent);
  const exclude = (await b.snapshot('antigravity', FOLDER))!;
  assert.deepEqual([...exclude], ['old']);
  assert.equal(LIST_LIMIT, 1000, 'older conversations of a busy folder are remembered too');
  assert.deepEqual(calls[0], { agent: 'antigravity', cwd: FOLDER, limit: 1000, strict: true });
  const got = await b.waitForNew({ agent: 'antigravity', cwd: FOLDER, openedAt, exclude, pollMs: 5, timeoutMs: 2000 });
  assert.equal(got?.id, 'new');
});

test('DaemonSessionBinder: no daemon or a failed list → no snapshot (undefined); times out; dispose ends the wait', async () => {
  const b = new DaemonSessionBinder(() => undefined, silent);
  assert.equal(await b.snapshot('antigravity', 'C:\\p'), undefined);
  const failing = new DaemonSessionBinder(() => fakeApi([() => new Error('busy')]).api, silent);
  assert.equal(await failing.snapshot('antigravity', 'C:\\p'), undefined);
  const odd = new DaemonSessionBinder(() => fakeApi([() => ({}) as never]).api, silent);
  assert.equal(await odd.snapshot('antigravity', 'C:\\p'), undefined, 'a non-list answer is a failure too');
  const empty = new DaemonSessionBinder(() => fakeApi([() => []]).api, silent);
  assert.deepEqual([...(await empty.snapshot('antigravity', 'C:\\p'))!], [], 'an empty folder is a real (empty) snapshot');
  assert.equal(await b.waitForNew({ agent: 'antigravity', cwd: 'C:\\p', openedAt: Date.now(), exclude: new Set(), pollMs: 5, timeoutMs: 30 }), undefined);
  const w = b.waitForNew({ agent: 'antigravity', cwd: 'C:\\p', openedAt: Date.now(), exclude: new Set(), pollMs: 5, timeoutMs: 60_000 });
  b.dispose();
  assert.equal(await w, undefined);
});

// ---- 데몬 판정(window.claimSession) — 여러 창이 한 데몬을 나눠 써요

interface SharedDaemon {
  sessions: SessionSummary[];
  /** 세션 ID → 쥔 창 */
  claims: Map<string, string>;
  /** 'unsupported' = 옛 데몬(METHOD_NOT_FOUND), 'error' = 다른 실패 */
  claimMode?: 'ok' | 'unsupported' | 'error';
  claimCalls: { window: string; sessionId: string }[];
}

function windowApi(d: SharedDaemon, windowId: string): DaemonApi {
  return {
    request: async (method: string, params: any) => {
      if (method === 'sessions.list') return d.sessions.filter((x) => x.agent === params.agent);
      if (method === 'window.claimSession') {
        d.claimCalls.push({ window: windowId, sessionId: params.sessionId });
        if (d.claimMode === 'unsupported') throw new RpcError(ErrorCode.MethodNotFound, method);
        if (d.claimMode === 'error') throw new Error('daemon busy');
        const holder = d.claims.get(params.sessionId);
        if (holder !== undefined && holder !== windowId) return { ok: false };
        d.claims.set(params.sessionId, windowId);
        return { ok: true };
      }
      throw new Error(`unexpected ${method}`);
    },
    notify() {},
  } as unknown as DaemonApi;
}

test('claim: two windows race for the same new conversation — only the one whose claim succeeds binds; the other keeps waiting and binds its own', async () => {
  const openedAt = Date.now();
  const d: SharedDaemon = { sessions: [s('old', openedAt - 60_000)], claims: new Map(), claimCalls: [] };
  const a = new DaemonSessionBinder(() => windowApi(d, 'A'), silent);
  const b = new DaemonSessionBinder(() => windowApi(d, 'B'), silent);
  const exA = (await a.snapshot('antigravity', FOLDER))!;
  const exB = (await b.snapshot('antigravity', FOLDER))!;
  d.sessions.push(s('n', openedAt + 100));
  const o = { agent: 'antigravity' as const, cwd: FOLDER, openedAt, claim: true, pollMs: 5 };
  const [gotA, gotB] = await Promise.all([
    a.waitForNew({ ...o, exclude: exA, timeoutMs: 2000 }),
    (async () => {
      const w = b.waitForNew({ ...o, exclude: exB, timeoutMs: 2000 });
      // A가 n을 쥔 뒤에 B 자기 대화가 나타나요 — n은 B에게 «다른 창 몫»이라 «후보 여럿»이 아니에요
      for (let i = 0; i < 200 && !d.claimCalls.some((c) => c.window === 'B'); i++) await new Promise((r) => setTimeout(r, 5));
      d.sessions.push(s('m', openedAt + 200));
      return w;
    })(),
  ]);
  assert.equal(d.claims.get('n'), gotA?.id === 'n' ? 'A' : 'B');
  const ids = [gotA?.id, gotB?.id].sort();
  assert.deepEqual(ids, ['m', 'n'], 'each window ends up with a different conversation');
  assert.equal(d.claims.get(gotA!.id), 'A');
  assert.equal(d.claims.get(gotB!.id), 'B');
  assert.ok(d.claimCalls.some((c) => c.sessionId === 'n' && c.window !== d.claims.get('n')), 'the losing window asked for n and was refused');
});

test('claim: a conversation held elsewhere is never returned, even when it is the only candidate', async () => {
  const openedAt = Date.now();
  const d: SharedDaemon = { sessions: [s('n', openedAt + 10)], claims: new Map([['n', 'other']]), claimCalls: [] };
  const b = new DaemonSessionBinder(() => windowApi(d, 'me'), silent);
  const got = await b.waitForNew({ agent: 'antigravity', cwd: FOLDER, openedAt, exclude: new Set(), claim: true, pollMs: 5, timeoutMs: 80 });
  assert.equal(got, undefined);
  assert.equal(d.claimCalls.length, 1, 'asked once, then remembered as held');
});

test('claim: an old daemon (METHOD_NOT_FOUND) → not bound, stops, warns once', async () => {
  const openedAt = Date.now();
  const d: SharedDaemon = { sessions: [s('n', openedAt + 10)], claims: new Map(), claimMode: 'unsupported', claimCalls: [] };
  const warns: string[] = [];
  const b = new DaemonSessionBinder(() => windowApi(d, 'me'), { info() {}, warn: (m) => void warns.push(m) });
  const o = { agent: 'antigravity' as const, cwd: FOLDER, openedAt, exclude: new Set<string>(), claim: true, pollMs: 5, timeoutMs: 5000 };
  const t0 = Date.now();
  assert.equal(await b.waitForNew(o), undefined);
  assert.ok(Date.now() - t0 < 2000, 'gives up at once instead of waiting for the timeout');
  assert.equal(await b.waitForNew(o), undefined);
  assert.equal(warns.filter((w) => w.includes('claimSession')).length, 1);
});

test('claim: other claim errors are retried on the next poll and never bind meanwhile', async () => {
  const openedAt = Date.now();
  const d: SharedDaemon = { sessions: [s('n', openedAt + 10)], claims: new Map(), claimMode: 'error', claimCalls: [] };
  const b = new DaemonSessionBinder(() => windowApi(d, 'me'), silent);
  const w = b.waitForNew({ agent: 'antigravity', cwd: FOLDER, openedAt, exclude: new Set(), claim: true, pollMs: 5, timeoutMs: 3000 });
  while (d.claimCalls.length < 3) await new Promise((r) => setTimeout(r, 5));
  d.claimMode = 'ok';
  assert.equal((await w)?.id, 'n');
  assert.equal(d.claims.get('n'), 'me');
});

test('without claim the binder only picks (smoke verification) and never asks the daemon to bind', async () => {
  const openedAt = Date.now();
  const d: SharedDaemon = { sessions: [s('n', openedAt + 10)], claims: new Map([['n', 'other']]), claimCalls: [] };
  const b = new DaemonSessionBinder(() => windowApi(d, 'me'), silent);
  assert.equal((await b.waitForNew({ agent: 'antigravity', cwd: FOLDER, openedAt, exclude: new Set(), pollMs: 5, timeoutMs: 500 }))?.id, 'n');
  assert.equal(d.claimCalls.length, 0);
});

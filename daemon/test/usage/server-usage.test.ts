// usage.summary·usage.refreshQuota 핸들러(인자 확인·서비스 연결)와 state.changed {topics:['usage']} 알림.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ErrorCode, RpcError, RpcPeer, type UsageRefreshParams, type UsageRefreshResult, type UsageSummary, type UsageSummaryParams } from '@mark42/protocol';
import { Registry } from '../../src/registry.ts';
import { DaemonCore, emptyUsageSummary, parseUsageRefreshParams, parseUsageSummaryParams, PipeServer, type DaemonCoreOptions } from '../../src/server.ts';
import {
  connectPipe,
  fakeLauncher,
  FakeIndexer,
  memoryChannelPair,
  sequenceIds,
  tempDir,
  uniquePipeName,
  wrapPeer,
  type SpawnCall,
  type TestClient,
} from '../helpers.ts';

async function withCore(
  usage: DaemonCoreOptions['usage'],
  fn: (core: DaemonCore, c: TestClient, connect: () => Promise<TestClient>) => Promise<void>,
): Promise<void> {
  const t = tempDir();
  const registry = await Registry.load(t.dir);
  const calls: SpawnCall[] = [];
  const core = new DaemonCore({
    home: t.dir,
    registry,
    indexers: [new FakeIndexer('claude')],
    launcher: fakeLauncher(t.dir, () => registry.settings, calls),
    newId: sequenceIds(),
    stateDebounceMs: 10,
    ...(usage ? { usage } : {}),
  });
  await core.start();
  const server = new PipeServer();
  const pipe = uniquePipeName();
  await server.listen(pipe);
  server.attachCore(core);
  const c = await connectPipe(pipe);
  const extra: TestClient[] = [];
  const connect = async (): Promise<TestClient> => {
    const x = await connectPipe(pipe);
    extra.push(x);
    return x;
  };
  try {
    await fn(core, c, connect);
  } finally {
    for (const x of extra) x.close();
    c.close();
    await server.close();
    await core.close();
    t.cleanup();
  }
}

const DAY = 24 * 60 * 60 * 1000;

test('parseUsageSummaryParams / parseUsageRefreshParams: accept valid params, drop unknown keys, reject bad ones', () => {
  assert.deepEqual(parseUsageSummaryParams(undefined), {});
  assert.deepEqual(parseUsageSummaryParams({ agent: 'antigravity', sinceMs: 0, limit: 200, extra: true }), { agent: 'antigravity', sinceMs: 0, limit: 200 });
  assert.deepEqual(parseUsageSummaryParams({ sinceMs: 90 * DAY }), { sinceMs: 90 * DAY });
  const bad: unknown[] = [
    { agent: 'gpt' },
    { agent: 1 },
    { sinceMs: -1 },
    { sinceMs: 91 * DAY },
    { sinceMs: Number.NaN },
    { sinceMs: '1000' },
    { limit: 0 },
    { limit: 201 },
    { limit: 2.5 },
    { limit: '5' },
  ];
  for (const p of bad) {
    assert.throws(
      () => parseUsageSummaryParams(p),
      (e: unknown) => e instanceof RpcError && e.code === ErrorCode.InvalidParams,
      JSON.stringify(p),
    );
  }
  assert.deepEqual(parseUsageRefreshParams(null), {});
  assert.deepEqual(parseUsageRefreshParams({ agent: 'codex', force: true, x: 1 }), { agent: 'codex', force: true });
  for (const p of [{ agent: 'x' }, { force: 'yes' }, { force: 1 }]) {
    assert.throws(
      () => parseUsageRefreshParams(p),
      (e: unknown) => e instanceof RpcError && e.code === ErrorCode.InvalidParams,
      JSON.stringify(p),
    );
  }
});

test('usage.summary / usage.refreshQuota route validated params to the service', async () => {
  const seenSummary: UsageSummaryParams[] = [];
  const seenRefresh: UsageRefreshParams[] = [];
  const summary: UsageSummary = { ...emptyUsageSummary(DAY, Date.UTC(2026, 11, 1)), indexing: { done: false, filesDone: 1, filesTotal: 9 } };
  const refreshResult: UsageRefreshResult = {
    quotas: [{ agent: 'codex', source: 'codexAccount', windows: [{ kind: 'weekly', usedPercent: 12 }], stale: false, resetCredits: { available: 1 } }],
    refreshed: ['codex'],
  };
  await withCore(
    {
      async summary(p) {
        seenSummary.push(p);
        return summary;
      },
      async refreshQuota(p) {
        seenRefresh.push(p);
        return refreshResult;
      },
    },
    async (_core, c) => {
      await c.hello({ role: 'hub' });
      assert.deepEqual(await c.request('usage.summary', { sinceMs: DAY, agent: 'claude' }), summary);
      assert.deepEqual(seenSummary, [{ sinceMs: DAY, agent: 'claude' }]);
      assert.deepEqual(await c.request('usage.refreshQuota', { agent: 'codex', force: true }), refreshResult);
      assert.deepEqual(seenRefresh, [{ agent: 'codex', force: true }]);
      await assert.rejects(c.request('usage.summary', { limit: 1000 }), (e: RpcError) => e.code === ErrorCode.InvalidParams);
      await assert.rejects(c.request('usage.refreshQuota', { agent: 'nope' } as never), (e: RpcError) => e.code === ErrorCode.InvalidParams);
      assert.equal(seenSummary.length, 1);
      assert.equal(seenRefresh.length, 1);
    },
  );
});

test('without a usage service: empty summary (indexing done) and empty refresh; notifyUsageChanged broadcasts the usage topic', async () => {
  await withCore(undefined, async (core, c) => {
    await c.hello({ role: 'hub' });
    const s = await c.request('usage.summary', { sinceMs: 30 * DAY });
    assert.equal(s.sinceMs, 30 * DAY);
    assert.deepEqual(s.indexing, { done: true, filesDone: 0, filesTotal: 0 });
    assert.deepEqual(s.agents, []);
    assert.deepEqual(s.quotas, []);
    assert.equal((await c.request('usage.summary', {})).sinceMs, 7 * DAY);
    assert.deepEqual(await c.request('usage.refreshQuota', {}), { quotas: [], refreshed: [] });
    core.notifyUsageChanged();
    const p = await c.waitFor('state.changed', (x) => x.topics.includes('usage'));
    assert.ok(p.topics.includes('usage'));
  });
});

test('state.changed usage goes only to hub clients (hub-ws and the hub role window); other topics still reach every window', async () => {
  await withCore(undefined, async (core, hubWin, connect) => {
    await hubWin.hello({ role: 'hub' });
    const editor = await connect();
    await editor.hello({ role: 'editor', folderPath: 'C:\proj' });
    const agent = await connect();
    await agent.hello({ role: 'agent-claude', slotId: 's-1', folderPath: 'C:\proj' });
    const [ha, hb] = memoryChannelPair();
    core.attach(new RpcPeer(ha), 'hub-ws');
    const hubWs = wrapPeer(new RpcPeer(hb));
    const stateOf = (c: TestClient) => c.notifications.filter((n) => n.method === 'state.changed').map((n) => (n.params as { topics: string[] }).topics);
    await new Promise((r) => setTimeout(r, 80)); // hello가 낸 windows 알림이 먼저 지나가게
    for (const c of [hubWin, editor, agent, hubWs]) c.notifications.length = 0;

    core.notifyUsageChanged();
    await hubWin.waitFor('state.changed', (p) => p.topics.includes('usage'));
    await hubWs.waitFor('state.changed', (p) => p.topics.includes('usage'));
    // 다른 주제를 하나 보내 순서를 맞춰요 — 그 앞에 usage가 왔다면 이미 notifications에 있어요
    core.notifyTasksChanged();
    for (const c of [editor, agent]) await c.waitFor('state.changed', (p) => p.topics.includes('tasks'));
    await hubWin.waitFor('state.changed', (p) => p.topics.includes('tasks'));
    assert.deepEqual(stateOf(editor), [['tasks']]);
    assert.deepEqual(stateOf(agent), [['tasks']]);
    assert.deepEqual(stateOf(hubWin), [['usage'], ['tasks']]);

    // 한 번에 묶인 usage + 다른 주제: 일반 창에는 usage만 빼고 가요
    for (const c of [hubWin, editor, agent, hubWs]) c.notifications.length = 0;
    core.notifyUsageChanged();
    core.markChanged('sessions');
    await editor.waitFor('state.changed', (p) => p.topics.includes('sessions'));
    await hubWs.waitFor('state.changed', (p) => p.topics.includes('sessions'));
    assert.deepEqual(stateOf(editor), [['sessions']]);
    assert.deepEqual([...stateOf(hubWs)[0]!].sort(), ['sessions', 'usage']);
    hubWs.close();
  });
});

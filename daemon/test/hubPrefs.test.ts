// 통합 창 공용 설정(hub.prefs.get/set, 2026-12-07) — 파일 저장소와 RPC·state.changed {topics:['hubPrefs']}.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ErrorCode, HUB_PREFS_MAX_BYTES, RpcError, RpcPeer, type HubSharedPrefs } from '@mark42/protocol';
import { HUB_PREFS_FILE, HubPrefsStore, validateHubPrefs } from '../src/hubPrefsStore.ts';
import { Registry } from '../src/registry.ts';
import { DaemonCore } from '../src/server.ts';
import { delay, fakeLauncher, memoryChannelPair, sequenceIds, tempDir, wrapPeer } from './helpers.ts';

const PREFS: HubSharedPrefs = {
  version: 1,
  presets: [
    {
      id: 'pre-1',
      name: '고정 세션 + 사용량',
      nameAuto: true,
      layout: {
        kind: 'split',
        dir: 'row',
        children: [
          { kind: 'pane', tab: 'pinned' },
          { kind: 'pane', tab: 'usage' },
        ],
        sizes: [0.6, 0.4],
      },
    },
  ],
  activePresetId: 'pre-1',
};

test('validateHubPrefs: wrong shape or too big → InvalidParams; otherwise sanitized', () => {
  const bad = (v: unknown) => assert.throws(() => validateHubPrefs(v), (e: RpcError) => e.code === ErrorCode.InvalidParams);
  bad(undefined);
  bad({ version: 2, presets: [] });
  bad({ version: 1 });
  bad({ version: 1, presets: [{ id: 'x', name: 'n'.repeat(HUB_PREFS_MAX_BYTES), nameAuto: false, layout: null }] });
  const cleaned = validateHubPrefs({
    version: 1,
    presets: [
      { id: 'ok', name: '  a\u0007b ', nameAuto: false, layout: { kind: 'pane', tab: 'nope' } },
      { id: 'ok', name: 'dup', nameAuto: false, layout: null },
      { id: 'bad id', name: 'x', nameAuto: false, layout: null },
    ],
    activePresetId: 'gone',
    extra: true,
  });
  assert.deepEqual(cleaned, { version: 1, presets: [{ id: 'ok', name: 'a b', nameAuto: false, layout: null }] });
});

test('HubPrefsStore: nothing saved → undefined; set writes atomically and survives a new store; same value is not a change', async () => {
  const t = tempDir();
  try {
    const home = join(t.dir, 'home');
    const store = new HubPrefsStore(home);
    assert.equal(await store.get(), undefined);
    const r = await store.set(PREFS);
    assert.equal(r.changed, true);
    assert.deepEqual(r.prefs, PREFS);
    assert.deepEqual(await store.get(), PREFS);
    const file = join(home, HUB_PREFS_FILE);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), PREFS);
    assert.equal((await store.set(structuredClone(PREFS))).changed, false);
    await assert.rejects(store.set({ version: 1, presets: 'x' }), (e: RpcError) => e.code === ErrorCode.InvalidParams);
    assert.deepEqual(await store.get(), PREFS, 'a rejected set leaves the saved value');
    // 데몬이 다시 떠도(새 저장소) 같은 값
    assert.deepEqual(await new HubPrefsStore(home).get(), PREFS);
    // 겹친 set은 차례로 — 마지막 것이 남아요
    const a = { ...PREFS, activePresetId: undefined } as unknown as HubSharedPrefs;
    delete (a as { activePresetId?: string }).activePresetId;
    await Promise.all([store.set(a), store.set(PREFS), store.set(a)]);
    assert.deepEqual(await store.get(), a);
    assert.deepEqual(await new HubPrefsStore(home).get(), a);
    await store.flush();
  } finally {
    t.cleanup();
  }
});

test('HubPrefsStore: a broken or odd file is ignored (no prefs) and overwritten by the next set', async () => {
  const t = tempDir();
  try {
    const home = join(t.dir, 'home');
    mkdirSync(home, { recursive: true });
    const file = join(home, HUB_PREFS_FILE);
    writeFileSync(file, '{not json');
    assert.equal(await new HubPrefsStore(home).get(), undefined);
    writeFileSync(file, JSON.stringify({ version: 9 }));
    const store = new HubPrefsStore(home);
    assert.equal(await store.get(), undefined);
    await store.set(PREFS);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), PREFS);
  } finally {
    t.cleanup();
  }
});

test('hub.prefs.get/set through the core: validation, file under home, state.changed hubPrefs only to hubs', async () => {
  const t = tempDir();
  try {
    const home = join(t.dir, 'home');
    const project = join(t.dir, 'proj');
    mkdirSync(project, { recursive: true });
    const registry = await Registry.load(home);
    const core = new DaemonCore({
      home,
      registry,
      indexers: [],
      launcher: fakeLauncher(home, () => registry.settings, []),
      newId: sequenceIds(),
      stateDebounceMs: 5,
    });
    const connect = (kind: 'pipe' | 'hub-ws' = 'pipe') => {
      const [a, b] = memoryChannelPair();
      core.attach(new RpcPeer(a), kind);
      return wrapPeer(new RpcPeer(b));
    };
    const hub = connect();
    await hub.hello({ role: 'hub' });
    const exeHub = connect('hub-ws');
    const editor = connect();
    await editor.hello({ role: 'editor', folderPath: project });
    const agent = connect();
    await agent.hello({ role: 'agent-claude', slotId: 's9', folderPath: project });

    assert.deepEqual(await exeHub.request('hub.prefs.get', {}), {}, 'nothing saved yet');
    await assert.rejects(
      exeHub.request('hub.prefs.set', { prefs: { version: 1, presets: {} } } as never),
      (e: RpcError) => e.code === ErrorCode.InvalidParams,
    );
    await assert.rejects(exeHub.request('hub.prefs.set', {} as never), (e: RpcError) => e.code === ErrorCode.InvalidParams);

    const saved = await exeHub.request('hub.prefs.set', { prefs: { ...PREFS, activePresetId: 'missing' } });
    assert.equal(saved.prefs.activePresetId, undefined, 'sanitized with parseHubSharedPrefs');
    assert.ok(existsSync(join(home, HUB_PREFS_FILE)));
    await hub.waitFor('state.changed', (p) => p.topics.includes('hubPrefs'));
    await exeHub.waitFor('state.changed', (p) => p.topics.includes('hubPrefs'));
    assert.deepEqual((await hub.request('hub.prefs.get', {})).prefs, saved.prefs);

    // 같은 값을 다시 저장하면 알리지 않아요
    const seen = hub.notifications.length;
    await hub.request('hub.prefs.set', { prefs: saved.prefs });
    await delay(40);
    assert.equal(hub.notifications.slice(seen).filter((n) => n.method === 'state.changed').length, 0);

    // 에이전트·편집기 창에는 보내지 않아요(옛 확장이 알림마다 세션 목록을 다시 읽어요)
    const all = [...editor.notifications, ...agent.notifications].filter((n) => n.method === 'state.changed');
    assert.ok(!all.some((n) => (n.params as { topics: string[] }).topics.includes('hubPrefs')));

    // 데몬이 다시 떠도 남아요
    await core.close();
    const core2 = new DaemonCore({ home, registry, indexers: [], launcher: fakeLauncher(home, () => registry.settings, []), newId: sequenceIds() });
    const [c, d] = memoryChannelPair();
    core2.attach(new RpcPeer(c), 'hub-ws');
    assert.deepEqual((await wrapPeer(new RpcPeer(d)).request('hub.prefs.get', {})).prefs, saved.prefs);
    await core2.close();
  } finally {
    t.cleanup();
  }
});

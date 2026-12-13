// extensions.installVsix(사용자가 고른 VSIX 검증 설치) — 창(파이프)만, 인자 확인, 업데이터에 넘기기, 오류 코드
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ErrorCode, RpcError, RpcPeer, type AgentExtensionUpdate } from '@mark42/protocol';
import { Registry } from '../src/registry.ts';
import { DaemonCore, type DaemonCoreOptions } from '../src/server.ts';
import { fakeLauncher, memoryChannelPair, sequenceIds, tempDir, wrapPeer } from './helpers.ts';

async function core(home: string, agentUpdates?: DaemonCoreOptions['agentUpdates']) {
  const registry = await Registry.load(home);
  const c = new DaemonCore({ home, registry, indexers: [], launcher: fakeLauncher(home, () => registry.settings, []), newId: sequenceIds(), ...(agentUpdates ? { agentUpdates } : {}) });
  const connect = (kind: 'pipe' | 'hub-ws' = 'pipe') => {
    const [a, b] = memoryChannelPair();
    c.attach(new RpcPeer(a), kind);
    return wrapPeer(new RpcPeer(b));
  };
  return { core: c, connect };
}

const code = (want: number) => (e: RpcError) => e.code === want;

test('extensions.installVsix: a window hands {id, path} to the updater; the hub over the browser socket cannot; bad params and updater errors are InvalidParams', async () => {
  const t = tempDir();
  try {
    const calls: [string, string][] = [];
    let fail: Error | undefined;
    const result: AgentExtensionUpdate = { id: 'openai.chatgpt', status: 'pending', pending: '26.1201.1', source: 'user-vsix', verification: 'unverified' };
    const { core: c, connect } = await core(t.dir, {
      check: async () => [],
      status: () => [],
      installUnverified: async () => result,
      installFromVsix: async (id, path) => {
        calls.push([id, path]);
        if (fail) throw fail;
        return result;
      },
    });
    const win = connect();
    const path = 'C:\\Users\\me\\Downloads\\openai.chatgpt-26.1201.1-win32-x64.vsix';
    assert.deepEqual(await win.request('extensions.installVsix', { id: 'openai.chatgpt', path }), result);
    assert.deepEqual(calls, [['openai.chatgpt', path]]);

    const hub = connect('hub-ws');
    await assert.rejects(hub.request('extensions.installVsix', { id: 'openai.chatgpt', path }), code(ErrorCode.InvalidRequest));
    assert.equal(calls.length, 1, 'the browser side never reaches the updater');

    await assert.rejects(win.request('extensions.installVsix', { id: 'not an id', path }), code(ErrorCode.InvalidParams));
    await assert.rejects(win.request('extensions.installVsix', { id: 'openai.chatgpt', path: '' }), code(ErrorCode.InvalidParams));
    await assert.rejects(win.request('extensions.installVsix', { id: 'openai.chatgpt', path: 'C:\\' + 'x'.repeat(5000) }), code(ErrorCode.InvalidParams));
    assert.equal(calls.length, 1);

    fail = new Error('the chosen file is built for linux-x64; this PC needs win32-x64');
    await assert.rejects(win.request('extensions.installVsix', { id: 'openai.chatgpt', path }), (e: RpcError) => e.code === ErrorCode.InvalidParams && /linux-x64/.test(e.message));
    await c.close();

    const bare = await core(t.dir);
    await assert.rejects(bare.connect().request('extensions.installVsix', { id: 'openai.chatgpt', path }), code(ErrorCode.NotFound));
    await bare.core.close();
  } finally {
    t.cleanup();
  }
});

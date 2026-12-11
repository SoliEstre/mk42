// 데몬 코어의 EG 배선 — eg.status·eg.summary 경로 제한, eg.mailbox(창만)·그 창에만 알림, 'eg' 주제 능력 게이트, eg.open → editor.showEg 줄 세우기.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  CAPABILITY_EG,
  ErrorCode,
  RpcError,
  RpcPeer,
  type EgFolderBrief,
  type EgMailbox,
  type EgProjectStatus,
} from '@mark42/protocol';
import { folderIdFor, normalizePath } from '@mark42/protocol/paths';
import { Registry } from '../../src/registry.ts';
import { DaemonCore, type DaemonCoreOptions } from '../../src/server.ts';
import type { EgWindowRef } from '../../src/eg/service.ts';
import { delay, fakeLauncher, FakeIndexer, memoryChannelPair, sequenceIds, tempDir, wrapPeer, type SpawnCall, type TestClient } from '../helpers.ts';

class FakeEg {
  statusCalls: { folderPath: string; probe: boolean }[] = [];
  summaryCalls: string[][] = [];
  mailboxCalls: EgWindowRef[] = [];
  windows: EgWindowRef[][] = [];
  async status(folderPath: string, o?: { probe?: boolean }): Promise<EgProjectStatus> {
    this.statusCalls.push({ folderPath, probe: o?.probe === true });
    return { folderPath, folderId: folderIdFor(folderPath), adopted: 'none' } as EgProjectStatus;
  }
  async summary(folderPaths?: string[]): Promise<EgFolderBrief[]> {
    this.summaryCalls.push(folderPaths ?? []);
    return (folderPaths ?? []).map((p) => ({ folderPath: p, folderId: folderIdFor(p) }) as EgFolderBrief);
  }
  async mailbox(w: EgWindowRef): Promise<EgMailbox> {
    this.mailboxCalls.push(w);
    return { participation: 'yes', sessionId: w.sessionId ?? null } as EgMailbox;
  }
  setWindows(ws: EgWindowRef[]): void {
    this.windows.push(ws);
  }
}

async function setup(withEg = true) {
  const t = tempDir();
  const home = join(t.dir, 'home');
  const project = normalizePath(join(t.dir, 'proj'));
  const other = normalizePath(join(t.dir, 'other'));
  mkdirSync(project, { recursive: true });
  mkdirSync(other, { recursive: true });
  const registry = await Registry.load(home);
  const calls: SpawnCall[] = [];
  const eg = new FakeEg();
  const opts: DaemonCoreOptions = {
    home,
    registry,
    indexers: [new FakeIndexer('claude')],
    launcher: fakeLauncher(home, () => registry.settings, calls),
    newId: sequenceIds(),
    stateDebounceMs: 10,
    ...(withEg ? { eg } : {}),
  };
  const core = new DaemonCore(opts);
  await core.start();
  const clients: TestClient[] = [];
  const attach = (kind: 'pipe' | 'hub-ws' = 'pipe') => {
    const [a, b] = memoryChannelPair();
    core.attach(new RpcPeer(a), kind);
    const c = wrapPeer(new RpcPeer(b));
    clients.push(c);
    return c;
  };
  return {
    core,
    registry,
    project,
    other,
    calls,
    eg,
    attach,
    async close() {
      for (const c of clients) c.close();
      await core.close();
      t.cleanup();
    },
  };
}

const isCode = (code: number) => (e: unknown) => e instanceof RpcError && e.code === code;

test('EG 서비스가 없으면 METHOD_NOT_FOUND(옛 데몬처럼 — UI가 EG를 숨겨요)', async () => {
  const x = await setup(false);
  try {
    const c = x.attach();
    await assert.rejects(c.request('eg.status', { folderPath: x.project }), isCode(ErrorCode.MethodNotFound));
    await assert.rejects(c.request('eg.summary', {}), isCode(ErrorCode.MethodNotFound));
  } finally {
    await x.close();
  }
});

test('eg.status — 등록·고정·창 폴더만, 아니면 InvalidPath; folderId·probe', async () => {
  const x = await setup();
  try {
    const hub = x.attach('hub-ws');
    await assert.rejects(hub.request('eg.status', { folderPath: x.project }), isCode(ErrorCode.InvalidPath));
    const f = await hub.request('folders.add', { path: x.project });
    const r = await hub.request('eg.status', { folderPath: x.project.toUpperCase(), probe: true });
    assert.equal(r.adopted, 'none');
    assert.deepEqual(x.eg.statusCalls.at(-1), { folderPath: x.project, probe: true });
    await hub.request('eg.status', { folderId: f.id });
    assert.equal(x.eg.statusCalls.at(-1)?.probe, false);
    await assert.rejects(hub.request('eg.status', { folderId: 'nope' }), isCode(ErrorCode.NotFound));
    // 연결된 창의 폴더는 등록 안 됐어도 돼요
    await assert.rejects(hub.request('eg.status', { folderPath: x.other }), isCode(ErrorCode.InvalidPath));
    const ed = x.attach();
    await ed.hello({ role: 'editor', folderPath: x.other });
    await hub.request('eg.status', { folderPath: x.other });
    assert.equal(x.eg.statusCalls.at(-1)?.folderPath, x.other);
    // 고정 세션 폴더
    const pinnedDir = normalizePath(join(x.project, '..', 'pinned'));
    mkdirSync(pinnedDir, { recursive: true });
    await hub.request('pinned.upsert', { folderPath: pinnedDir, agent: 'claude', sessionId: 's-1', settings: {}, enabled: false, order: 0 });
    await hub.request('eg.status', { folderPath: pinnedDir });
  } finally {
    await x.close();
  }
});

test('eg.summary — 등록 + 고정 폴더(중복 없이), folderIds로 좁혀요', async () => {
  const x = await setup();
  try {
    const hub = x.attach('hub-ws');
    const f = await hub.request('folders.add', { path: x.project });
    await hub.request('folders.add', { path: x.other });
    await hub.request('pinned.upsert', { folderPath: x.project, agent: 'claude', sessionId: 's-1', settings: {}, enabled: false, order: 0 });
    const all = await hub.request('eg.summary', {});
    assert.deepEqual(all.folders.map((b) => b.folderPath).sort(), [x.other, x.project].sort());
    const one = await hub.request('eg.summary', { folderIds: [f.id] });
    assert.deepEqual(one.folders.map((b) => b.folderPath), [x.project]);
    await assert.rejects(hub.request('eg.summary', { folderIds: 'x' as never }), isCode(ErrorCode.InvalidParams));
  } finally {
    await x.close();
  }
});

test('eg.mailbox — 창만(통합 창 중계는 InvalidRequest), 창 정보로 부르고, 알림은 그 창에만', async () => {
  const x = await setup();
  try {
    const hub = x.attach('hub-ws');
    await assert.rejects(hub.request('eg.mailbox', {}), isCode(ErrorCode.InvalidRequest));
    const a = x.attach();
    const b = x.attach();
    await a.hello({ role: 'agent-claude', folderPath: x.project, slotId: 'sa', capabilities: [CAPABILITY_EG] });
    await b.hello({ role: 'agent-claude', folderPath: x.project, slotId: 'sb', capabilities: [CAPABILITY_EG] });
    a.peer.notify('window.sessionBound', { agent: 'claude', sessionId: 'sess-a' });
    await delay(20);
    const m = await a.request('eg.mailbox', {});
    assert.equal(m.sessionId, 'sess-a');
    const call = x.eg.mailboxCalls.at(-1)!;
    assert.equal(call.role, 'agent-claude');
    assert.equal(call.folderPath, x.project);
    assert.equal(call.sessionId, 'sess-a');
    // 서비스가 알리면 그 연결에만
    x.core.notifyEgMailbox(call.clientId, { participation: 'yes', totals: { unread: 3 } } as EgMailbox);
    const got = await a.waitFor('eg.mailboxChanged');
    assert.equal(got.mailbox.totals.unread, 3);
    await delay(30);
    assert.ok(!b.notifications.some((n) => n.method === 'eg.mailboxChanged'));
    assert.ok(!hub.notifications.some((n) => n.method === 'eg.mailboxChanged'));
    // 창 목록이 EG 서비스로 가요(hello·sessionBound·끊김)
    const last = x.eg.windows.at(-1)!;
    assert.equal(last.find((w) => w.clientId === call.clientId)?.sessionId, 'sess-a');
    b.close();
    await delay(20);
    assert.equal(x.eg.windows.at(-1)!.length, 1);
  } finally {
    await x.close();
  }
});

test("'eg' 주제 — hub-ws는 늘, 창은 CAPABILITY_EG를 알린 창만(통합 창 역할 포함)", async () => {
  const x = await setup();
  try {
    const hubWs = x.attach('hub-ws');
    const hubOld = x.attach();
    const hubNew = x.attach();
    const agentOld = x.attach();
    const agentNew = x.attach();
    const editorNew = x.attach();
    await hubOld.hello({ role: 'hub' });
    await hubNew.hello({ role: 'hub', capabilities: [CAPABILITY_EG] });
    await agentOld.hello({ role: 'agent-claude', folderPath: x.project, slotId: 's1' });
    await agentNew.hello({ role: 'agent-claude', folderPath: x.project, slotId: 's2', capabilities: [CAPABILITY_EG] });
    await editorNew.hello({ role: 'editor', folderPath: x.project, capabilities: [CAPABILITY_EG] });
    await delay(40);
    for (const c of [hubWs, hubOld, hubNew, agentOld, agentNew, editorNew]) c.notifications.length = 0;
    x.core.notifyEgChanged();
    const gotEg = (c: TestClient) => c.notifications.some((n) => n.method === 'state.changed' && (n.params as { topics: string[] }).topics.includes('eg'));
    await hubWs.waitFor('state.changed', (p) => p.topics.includes('eg'));
    await delay(40);
    assert.equal(gotEg(hubWs), true);
    assert.equal(gotEg(hubNew), true);
    assert.equal(gotEg(agentNew), true);
    assert.equal(gotEg(editorNew), true);
    assert.equal(gotEg(hubOld), false, '옛 통합 창 역할 창은 받지 않아요');
    assert.equal(gotEg(agentOld), false);
    assert.equal(hubOld.notifications.length, 0, "'eg'만이면 state.changed 자체가 안 가요");
  } finally {
    await x.close();
  }
});

test('eg.open — 열린 편집 창엔 바로 editor.showEg, 없으면 띄우고 hello 때 openUri와 차례대로', async () => {
  const x = await setup();
  try {
    const hub = x.attach('hub-ws');
    await hub.request('folders.add', { path: x.project });
    await assert.rejects(hub.request('eg.open', { folderPath: x.other, target: 'status' }), isCode(ErrorCode.InvalidPath));
    await assert.rejects(hub.request('eg.open', { folderPath: x.project, target: 'nope' as never }), isCode(ErrorCode.InvalidParams));
    await assert.rejects(hub.request('eg.open', { folderPath: x.project, target: 'board', boardId: 'https://evil/' }), isCode(ErrorCode.InvalidParams));
    await assert.rejects(hub.request('eg.open', { folderPath: x.project, target: 'status', boardId: 'own' }), isCode(ErrorCode.InvalidParams));
    x.calls.length = 0;
    const r1 = await hub.request('eg.open', { folderPath: x.project, target: 'status' });
    const r2 = await hub.request('editor.route', { folderPath: x.project, uri: 'file:///a.ts', kind: 'file' });
    const r3 = await hub.request('eg.open', { folderPath: x.project, target: 'board', boardId: 'own' });
    assert.deepEqual([r1.status, r2.status, r3.status], ['launched', 'launched', 'launched']);
    assert.equal(x.calls.length, 1, '띄우는 중엔 다시 띄우지 않아요');
    const ed = x.attach();
    await ed.hello({ role: 'editor', folderPath: x.project, capabilities: [CAPABILITY_EG] });
    await ed.waitFor('editor.showEg', (p) => p.target === 'board');
    const order = ed.notifications.filter((n) => n.method === 'editor.showEg' || n.method === 'editor.openUri').map((n) => n.method);
    assert.deepEqual(order, ['editor.showEg', 'editor.openUri', 'editor.showEg']);
    assert.deepEqual(ed.notifications.find((n) => n.method === 'editor.showEg')!.params, { target: 'status' });
    const r4 = await hub.request('eg.open', { folderPath: x.project, target: 'board', boardId: 'det-0123abcd' });
    assert.equal(r4.status, 'forwarded');
    const shown = await ed.waitFor('editor.showEg', (p) => p.boardId === 'det-0123abcd');
    assert.equal(shown.target, 'board');
  } finally {
    await x.close();
  }
});

test('eg.open — 열린 편집 창이 EG를 모르면(옛 확장) «보냈다»고 하지 않고 오류(editor-unsupported)', async () => {
  const x = await setup();
  try {
    const hub = x.attach('hub-ws');
    await hub.request('folders.add', { path: x.project });
    const ed = x.attach();
    await ed.hello({ role: 'editor', folderPath: x.project });
    await assert.rejects(hub.request('eg.open', { folderPath: x.project, target: 'status' }), (e: unknown) => {
      assert.ok(e instanceof RpcError);
      assert.equal(e.code, ErrorCode.NotFound);
      assert.deepEqual(e.data, { reason: 'editor-unsupported' });
      return true;
    });
    // 파일 열기(editor.route)는 그대로 가요
    const r = await hub.request('editor.route', { folderPath: x.project, uri: 'file:///a.ts', kind: 'file' });
    assert.equal(r.status, 'forwarded');
    await delay(20);
    assert.ok(!ed.notifications.some((n) => n.method === 'editor.showEg'));
  } finally {
    await x.close();
  }
});

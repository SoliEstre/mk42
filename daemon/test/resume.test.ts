import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ErrorCode, RpcError, RpcPeer, type PinnedSession } from '@mark42/protocol';
import { Registry } from '../src/registry.ts';
import {
  createRemoteSessionProbe,
  hasSettingsToApply,
  isRemoteSessionFromEnv,
  resolveSessionPrompt,
  runBootResume,
  runResume,
  startResume,
  startSessionResume,
  toSessionSkip,
  codexSettingsDelta,
  type OpenExtra,
  type ResumeOutcome,
} from '../src/resume.ts';
import { DaemonCore } from '../src/server.ts';
import {
  delay,
  fakeLauncher,
  FakeIndexer,
  memoryChannelPair,
  sequenceIds,
  tempDir,
  until,
  wrapPeer,
  type SpawnCall,
} from './helpers.ts';

function pin(over: Partial<PinnedSession> & Pick<PinnedSession, 'id' | 'sessionId' | 'agent'>): PinnedSession {
  return {
    folderPath: 'C:\\proj',
    settings: {},
    resumePrompt: 'go',
    autoSend: true,
    enabled: true,
    order: 0,
    ...over,
  };
}

test('runResume: order, enabled filter, alive skip, explicit ids, launch failure', async () => {
  const opened: string[] = [];
  const sleeps: number[] = [];
  const pins = [
    pin({ id: 'b', sessionId: 's-b', agent: 'codex', order: 2 }),
    pin({ id: 'a', sessionId: 's-a', agent: 'claude', order: 1 }),
    pin({ id: 'c', sessionId: 's-c', agent: 'claude', order: 3, enabled: false }),
    pin({ id: 'd', sessionId: 's-d', agent: 'claude', order: 4 }),
    pin({ id: 'e', sessionId: 's-e', agent: 'claude', order: 5 }),
  ];
  let liveCalls = 0;
  const deps = {
    pinned: () => pins,
    live: async (agent: string) => {
      liveCalls++;
      return agent === 'claude' ? [{ agent: 'claude' as const, sessionId: 's-d', cwd: 'C:\\proj', status: 'idle' as const }] : [];
    },
    open: async (p: { sessionId?: string }) => {
      if (p.sessionId === 's-e') throw new Error('boom');
      opened.push(p.sessionId!);
      return { status: 'launched' as const, slotId: 'x' };
    },
    gapMs: 7,
    sleep: async (ms: number) => void sleeps.push(ms),
  };
  const r = await runResume(deps);
  assert.deepEqual(r.started, ['a', 'b']);
  assert.deepEqual(opened, ['s-a', 's-b']);
  assert.deepEqual(
    r.skipped.map((s) => [s.id, s.reason]),
    [
      ['d', 'alive'],
      ['e', 'launch-failed'],
    ],
  );
  assert.equal(liveCalls, 2, 'live() once per agent');
  assert.deepEqual(sleeps, [7, 7], 'gap only between launches');

  const r2 = await runResume(deps, ['c', 'zz']);
  assert.deepEqual(r2.started, ['c'], 'explicit ids ignore enabled');
  assert.deepEqual(r2.skipped, [{ id: 'zz', reason: 'not-found' }]);
});

test('runResume: live check failure skips (never risks opening a session twice)', async () => {
  const r = await runResume({
    pinned: () => [pin({ id: 'a', sessionId: 's', agent: 'claude' })],
    live: async () => {
      throw new Error('cannot read');
    },
    open: async () => {
      throw new Error('should not open');
    },
  });
  assert.deepEqual(r.started, []);
  assert.equal(r.skipped[0]?.reason, 'live-check-failed');
});

test('resume.runNow through the core: skips alive, launches others with prompt/settings delivered on hello', async () => {
  const t = tempDir();
  try {
    const home = join(t.dir, 'home');
    const project = join(t.dir, 'proj');
    mkdirSync(project, { recursive: true });
    const registry = await Registry.load(home);
    const calls: SpawnCall[] = [];
    const claude = new FakeIndexer('claude');
    const codex = new FakeIndexer('codex');
    claude.liveSessions = [{ agent: 'claude', sessionId: 'alive-1', cwd: project, status: 'busy' }];
    const core = new DaemonCore({
      home,
      registry,
      indexers: [claude, codex],
      launcher: fakeLauncher(home, () => registry.settings, calls),
      newId: sequenceIds(),
      resumeGapMs: 0,
      stateDebounceMs: 5,
    });
    const [a, b] = memoryChannelPair();
    core.attach(new RpcPeer(a), 'pipe');
    const ctl = wrapPeer(new RpcPeer(b));

    const p1 = await ctl.request('pinned.upsert', {
      folderPath: project,
      agent: 'claude',
      sessionId: 'alive-1',
      settings: {},
      resumePrompt: 'p1',
      autoSend: true,
      enabled: true,
      order: 1,
    });
    const p2 = await ctl.request('pinned.upsert', {
      folderPath: project,
      agent: 'codex',
      sessionId: 'thread-2',
      settings: { reasoningEffort: 'high' },
      resumePrompt: '재개해 주세요',
      autoSend: false,
      enabled: true,
      order: 2,
    });
    const r = await ctl.request('resume.runNow', {});
    assert.deepEqual(r.started, [p2.id]);
    assert.ok(!r.started.includes(p1.id));
    await until(() => calls.length === 1, 2000, 'launch');
    const slot = registry.data.slots.find((s) => s.sessionId === 'thread-2');
    assert.ok(slot);

    // 재개된 창이 붙으면 프롬프트·설정이 담긴 openSession
    const [c, d] = memoryChannelPair();
    core.attach(new RpcPeer(c), 'pipe');
    const win = wrapPeer(new RpcPeer(d));
    await win.hello({ role: 'agent-codex', slotId: slot.slotId, folderPath: project });
    const open = await win.waitFor('agent.openSession');
    assert.equal(open.sessionId, 'thread-2');
    assert.equal(open.prompt, '재개해 주세요');
    assert.equal(open.autoSend, false);
    assert.deepEqual(open.settings, { reasoningEffort: 'high' });

    // 그 세션을 든 Mark42 창이 이미 있으면(Codex live()가 못 봐도) 건너뛰고, 그 창에 프롬프트를 다시 넣지 않아요
    const r2 = await ctl.request('resume.runNow', { pinnedIds: [p2.id] });
    assert.deepEqual(r2.started, []);
    await delay(50);
    assert.equal(win.notifications.filter((n) => n.method === 'agent.openSession').length, 1);
    assert.equal(calls.length, 1);
    const out = await core.resumeNow([p2.id]);
    assert.deepEqual(out.skipped, [{ id: p2.id, reason: 'alive', detail: 'held by a Mark42 window' }]);

    // window.open(세션)으로 직접 와도 그 창은 포커스만 — openSession을 다시 보내지 않아요
    const focus = await core.openWindow({ role: 'agent-codex', folderPath: project, sessionId: 'thread-2' }, { prompt: 'x', autoSend: true });
    assert.equal(focus.status, 'focused');
    assert.equal(focus.requestId, undefined);
    await delay(20);
    assert.equal(win.notifications.filter((n) => n.method === 'agent.openSession').length, 1);
    await core.close();
  } finally {
    t.cleanup();
  }
});

test('runBootResume: console runs immediately', async () => {
  const outcome: ResumeOutcome = { started: ['x'], skipped: [] };
  const h = runBootResume({ mode: 'console', run: async () => outcome, isRemoteSession: () => false });
  assert.deepEqual(await h.done, outcome);
});

test('runBootResume: firstRemoteApp polls every pollMs until an RDP session, then runs once', async () => {
  const timers: { cb: () => void; ms: number }[] = [];
  let remote = false;
  let runs = 0;
  const h = runBootResume({
    mode: 'firstRemoteApp',
    run: async () => {
      runs++;
      return { started: [], skipped: [] };
    },
    isRemoteSession: () => remote,
    setTimer: (cb, ms) => timers.push({ cb, ms }),
    clearTimer: () => undefined,
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(runs, 0);
  assert.equal(timers.length, 1);
  assert.equal(timers[0]!.ms, 10_000);
  timers.shift()!.cb();
  await new Promise((r) => setImmediate(r));
  assert.equal(runs, 0);
  remote = true;
  timers.shift()!.cb();
  await h.done;
  assert.equal(runs, 1);
});

test('runBootResume: cancel while waiting resolves undefined', async () => {
  const h = runBootResume({
    mode: 'firstRemoteApp',
    run: async () => ({ started: ['nope'], skipped: [] }),
    isRemoteSession: () => false,
    setTimer: () => 1,
    clearTimer: () => undefined,
  });
  h.cancel();
  assert.equal(await h.done, undefined);
});

test('startResume: auto-send windows go one at a time (waits for each report), planned resolves early', async () => {
  const events: string[] = [];
  const pending = new Map<string, (r: { ok: boolean }) => void>();
  let n = 0;
  const run = startResume({
    pinned: () => [
      pin({ id: 'a', sessionId: 's-a', agent: 'claude', order: 1 }),
      pin({ id: 'b', sessionId: 's-b', agent: 'codex', order: 2, autoSend: false }),
      pin({ id: 'c', sessionId: 's-c', agent: 'claude', order: 3 }),
      pin({ id: 'h', sessionId: 's-h', agent: 'codex', order: 4 }),
    ],
    live: async () => [],
    held: (_agent, sid) => sid === 's-h',
    open: async (p) => {
      events.push(`open ${p.sessionId}`);
      return { status: 'launched', requestId: `r${++n}` };
    },
    waitResult: (requestId) =>
      new Promise((resolve) => {
        events.push(`wait ${requestId}`);
        pending.set(requestId, resolve);
      }),
    gapMs: 0,
  });
  assert.deepEqual(await run.planned, ['a', 'b', 'c']);
  await until(() => pending.has('r1'));
  assert.deepEqual(events, ['open s-a', 'wait r1'], 'next window is not launched before the report');
  pending.get('r1')!({ ok: true });
  // b는 autoSend가 아니라서 기다리지 않고 바로 c
  await until(() => pending.has('r3'));
  assert.deepEqual(events, ['open s-a', 'wait r1', 'open s-b', 'open s-c', 'wait r3']);
  pending.get('r3')!({ ok: false });
  const out = await run.done;
  assert.deepEqual(out.started, ['a', 'b', 'c']);
  assert.deepEqual(out.skipped, [{ id: 'h', reason: 'alive', detail: 'held by a Mark42 window' }]);
});

test('startResume: a report timeout does not block the rest', async () => {
  const opened: string[] = [];
  const out = await runResume({
    pinned: () => [pin({ id: 'a', sessionId: 's-a', agent: 'claude', order: 1 }), pin({ id: 'b', sessionId: 's-b', agent: 'claude', order: 2 })],
    live: async () => [],
    open: async (p) => {
      opened.push(p.sessionId!);
      return { status: 'launched', requestId: `q-${p.sessionId}` };
    },
    waitResult: async () => undefined,
    gapMs: 0,
  });
  assert.deepEqual(opened, ['s-a', 's-b']);
  assert.deepEqual(out.started, ['a', 'b']);
});

test('DaemonCore.waitForResult resolves on window.reportResult, or undefined on timeout', async () => {
  const t = tempDir();
  try {
    const home = join(t.dir, 'home');
    const registry = await Registry.load(home);
    const core = new DaemonCore({ home, registry, indexers: [], launcher: fakeLauncher(home, () => registry.settings, []), newId: sequenceIds() });
    const [a, b] = memoryChannelPair();
    core.attach(new RpcPeer(a), 'pipe');
    const win = wrapPeer(new RpcPeer(b));
    await win.hello({ role: 'agent-claude', slotId: 'zz', folderPath: t.dir });
    const waiting = core.waitForResult('req-1', 2000);
    await win.request('window.reportResult', { requestId: 'req-1', ok: true, detail: 'sent' });
    const got = await waiting;
    assert.equal(got?.ok, true);
    assert.equal(got?.windowId, 'w1');
    assert.equal((await core.waitForResult('req-1', 10))?.detail, 'sent', 'already reported');
    assert.equal(await core.waitForResult('never', 10), undefined);
    await core.close();
  } finally {
    t.cleanup();
  }
});

test('runBootResume: trigger runs a waiting firstRemoteApp resume once', async () => {
  let runs = 0;
  const h = runBootResume({
    mode: 'firstRemoteApp',
    run: async () => {
      runs++;
      return { started: [], skipped: [] };
    },
    isRemoteSession: () => false,
    setTimer: () => 1,
    clearTimer: () => undefined,
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(h.waiting, true);
  assert.equal(h.trigger('forwarded'), true);
  assert.equal(h.trigger('again'), false);
  await h.done;
  assert.equal(runs, 1);
  assert.equal(h.waiting, false);
});

test('createRemoteSessionProbe: asks the OS each time (not the start-up env), falls back to env', async () => {
  const outputs = ['False', 'True', 'garbage'];
  const calls: string[][] = [];
  const probe = createRemoteSessionProbe(
    async (file, args) => {
      calls.push([file, ...args]);
      return { code: 0, stdout: outputs.shift() ?? '' };
    },
    { SESSIONNAME: 'RDP-Tcp#1' },
    'win32',
  );
  assert.equal(await probe(), false, 'console now even though the process started in RDP');
  assert.equal(await probe(), true);
  assert.equal(await probe(), true, 'unparsable → env fallback');
  assert.equal(calls.length, 3);
  assert.equal(calls[0]![0], 'powershell.exe');
  assert.ok(calls[0]!.some((a) => a.includes('TerminalServerSession')));
  assert.equal(await createRemoteSessionProbe(async () => ({ code: 0, stdout: 'True' }), {}, 'linux')(), false);
});

test('isRemoteSessionFromEnv', () => {
  assert.equal(isRemoteSessionFromEnv({ SESSIONNAME: 'RDP-Tcp#3' }), true);
  assert.equal(isRemoteSessionFromEnv({ SESSIONNAME: 'Console' }), false);
  assert.equal(isRemoteSessionFromEnv({}), false);
});

// ---- 세션 재개(resume.sessions, 2026-12-07)

test('resolveSessionPrompt: default / chosen id / none; a missing id opens without a prompt (with a note)', () => {
  const p = pin({
    id: 'a',
    sessionId: 's',
    agent: 'claude',
    sessionPrompts: [
      { id: 'x', text: 'hello' },
      { id: 'blank', text: '  \n ' },
    ],
    sessionPromptDefault: 'x',
  });
  assert.deepEqual(resolveSessionPrompt(p, 'default'), { prompt: 'hello' });
  assert.deepEqual(resolveSessionPrompt(p, { id: 'x' }), { prompt: 'hello' });
  assert.deepEqual(resolveSessionPrompt(p, 'none'), {});
  assert.deepEqual(resolveSessionPrompt(p, { id: 'blank' }), {}, 'blank text = no prompt');
  const missing = resolveSessionPrompt(p, { id: 'gone' });
  assert.equal(missing.prompt, undefined);
  assert.match(missing.note ?? '', /gone/);
  // 기본값이 없으면(옛 기록·«프롬프트 없음») 프롬프트 없음, 기본값이 사라진 id면 note
  const bare = pin({ id: 'b', sessionId: 's2', agent: 'codex' });
  assert.deepEqual(resolveSessionPrompt(bare, 'default'), {});
  assert.deepEqual(resolveSessionPrompt({ ...bare, sessionPromptDefault: '' }, 'default'), {});
  assert.match(resolveSessionPrompt({ ...bare, sessionPromptDefault: 'zz' }, 'default').note ?? '', /default session prompt zz/);
  // 부팅 재개 프롬프트(resumePrompt)는 세션 재개에 쓰지 않아요
  assert.equal(resolveSessionPrompt(bare, 'default').prompt, undefined);
});

test('hasSettingsToApply: Claude effort/ultracode, Codex model/effort, never Antigravity', () => {
  assert.equal(hasSettingsToApply('claude', {}), false);
  assert.equal(hasSettingsToApply('claude', { model: 'opus' }), false, '/model is only for new sessions');
  assert.equal(hasSettingsToApply('claude', { effort: 'high' }), true);
  assert.equal(hasSettingsToApply('claude', { ultracode: true }), true);
  assert.equal(hasSettingsToApply('codex', { reasoningEffort: 'high' }), true);
  assert.equal(hasSettingsToApply('codex', { model: ' ' }), false);
  assert.equal(hasSettingsToApply('antigravity', { model: 'gemini' }), false);
});

test('startSessionResume: item order, prompt per item (sent), settings always applied, open → focus only, missing, waits', async () => {
  const events: string[] = [];
  const extras = new Map<string, OpenExtra>();
  const pending = new Map<string, (r: { ok: boolean }) => void>();
  const focused: string[] = [];
  let n = 0;
  const pins = [
    pin({
      id: 'a',
      sessionId: 's-a',
      agent: 'claude',
      order: 1,
      autoSend: false, // 부팅 autoSend는 세션 재개와 무관
      settings: { effort: 'high' },
      sessionPrompts: [{ id: 'x', text: 'hello' }],
      sessionPromptDefault: 'x',
    }),
    pin({ id: 'b', sessionId: 's-b', agent: 'codex', order: 2 }),
    pin({ id: 'c', sessionId: 's-c', agent: 'claude', order: 3 }),
    pin({ id: 'd', sessionId: 's-d', agent: 'claude', order: 4 }),
    pin({ id: 'e', sessionId: 's-e', agent: 'antigravity', order: 5, sessionPrompts: [{ id: 'y', text: 'Y' }] }),
    pin({ id: 'f', sessionId: 's-f', agent: 'codex', order: 6, settings: { reasoningEffort: 'xhigh' } }),
  ];
  const run = startSessionResume(
    {
      pinned: () => pins,
      live: async (agent) => (agent === 'claude' ? [{ agent: 'claude', sessionId: 's-d', cwd: 'C:\\proj', status: 'idle' }] : []),
      held: (_agent, sid) => sid === 's-c',
      focus: (_agent, sid) => {
        if (sid !== 's-c') return false;
        focused.push(sid);
        return true;
      },
      open: async (p, extra) => {
        events.push(`open ${p.sessionId}`);
        extras.set(p.sessionId!, extra);
        return { status: 'launched', requestId: `r${++n}` };
      },
      waitResult: (requestId) =>
        new Promise((resolve) => {
          events.push(`wait ${requestId}`);
          pending.set(requestId, resolve);
        }),
      gapMs: 0,
    },
    [
      { pinnedId: 'e', prompt: { id: 'y' } },
      { pinnedId: 'a', prompt: 'default' },
      { pinnedId: 'b', prompt: 'default' },
      { pinnedId: 'c', prompt: 'default' },
      { pinnedId: 'zz', prompt: 'none' },
      { pinnedId: 'd', prompt: 'none' },
      { pinnedId: 'a', prompt: 'none' },
      { pinnedId: 'f', prompt: { id: 'gone' } },
    ],
  );
  assert.deepEqual(await run.planned, ['e', 'a', 'b', 'f'], 'the order the hub sent, not pin order; duplicates once');
  assert.deepEqual(
    (await run.preSkipped).map((s) => [s.id, s.reason]),
    [
      ['zz', 'not-found'],
      ['c', 'open'],
      ['d', 'alive'],
    ],
  );
  assert.deepEqual(focused, ['s-c'], 'the window holding the session is brought to the front');
  await until(() => pending.has('r1'));
  pending.get('r1')!({ ok: true }); // e: 프롬프트를 보내니 기다려요
  await until(() => pending.has('r2'));
  pending.get('r2')!({ ok: true }); // a: 프롬프트 + effort
  await until(() => pending.has('r4'));
  // b: 프롬프트도 적용할 설정도 없어 기다리지 않고 바로 f, f는 Codex 추론 강도를 적용하니 기다려요
  assert.deepEqual(events, ['open s-e', 'wait r1', 'open s-a', 'wait r2', 'open s-b', 'open s-f', 'wait r4']);
  pending.get('r4')!({ ok: true });
  const out = await run.done;
  assert.deepEqual(out.started, ['e', 'a', 'b', 'f']);
  assert.deepEqual(extras.get('s-e'), { settings: {}, prompt: 'Y', autoSend: true, applySettings: true });
  assert.deepEqual(extras.get('s-a'), { settings: { effort: 'high' }, prompt: 'hello', autoSend: true, applySettings: true });
  assert.deepEqual(extras.get('s-b'), { settings: {}, autoSend: false, applySettings: true }, 'no prompt: open only (no boot prompt)');
  assert.deepEqual(extras.get('s-f'), { settings: { reasoningEffort: 'xhigh' }, autoSend: false, applySettings: true });
  // 결과 이유 매핑
  assert.deepEqual(out.skipped.map(toSessionSkip), [
    { pinnedId: 'zz', reason: 'missing' },
    { pinnedId: 'c', reason: 'open' },
    { pinnedId: 'd', reason: 'elsewhere', detail: 'running outside a Mark42 window' },
  ]);
  assert.deepEqual(toSessionSkip({ id: 'q', reason: 'launch-failed', detail: 'boom' }), { pinnedId: 'q', reason: 'failed', detail: 'boom' });
  assert.deepEqual(toSessionSkip({ id: 'q', reason: 'live-check-failed' }), { pinnedId: 'q', reason: 'failed' });  assert.deepEqual(toSessionSkip({ id: 'q', reason: 'resuming', detail: 'already being resumed' }), {
    pinnedId: 'q',
    reason: 'resuming',
    detail: 'already being resumed',
  });
});

test('resume runs share one turn: a second run waits for the first window report before it launches or focuses anything', async () => {
  const events: string[] = [];
  const pending = new Map<string, (r: { ok: boolean }) => void>();
  let chain: Promise<void> = Promise.resolve();
  const turn = () => {
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const prev = chain;
    chain = prev.then(() => mine);
    return prev.then(() => release);
  };
  let n = 0;
  const pins = [
    pin({ id: 'a', sessionId: 's-a', agent: 'claude', sessionPrompts: [{ id: 'x', text: 'go' }], sessionPromptDefault: 'x' }),
    pin({ id: 'b', sessionId: 's-b', agent: 'claude' }),
    pin({ id: 'c', sessionId: 's-c', agent: 'claude' }),
  ];
  const deps = {
    pinned: () => pins,
    live: async () => [],
    windowHolds: (_a: string, sid: string) => sid === 's-c',
    held: (_a: string, sid: string) => sid === 's-c',
    focus: (_a: string, sid: string) => {
      if (sid !== 's-c') return false;
      events.push(`focus ${sid}`);
      return true;
    },
    turn,
    open: async (p: { sessionId?: string }) => {
      events.push(`open ${p.sessionId}`);
      return { status: 'launched' as const, requestId: `r${++n}` };
    },
    waitResult: (requestId: string) =>
      new Promise<{ ok: boolean }>((resolve) => {
        events.push(`wait ${requestId}`);
        pending.set(requestId, resolve);
      }),
    gapMs: 0,
  };
  const first = startSessionResume(deps as never, [{ pinnedId: 'a', prompt: 'default' }]);
  await until(() => pending.has('r1'));
  const second = startSessionResume(deps as never, [
    { pinnedId: 'c', prompt: 'default' },
    { pinnedId: 'b', prompt: 'none' },
  ]);
  // 사전 확인은 바로 — 응답은 늦어지지 않아요(창을 든 c는 open)
  assert.deepEqual(await second.planned, ['b']);
  assert.deepEqual((await second.preSkipped).map((s) => [s.id, s.reason]), [['c', 'open']]);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(events, ['open s-a', 'wait r1'], 'no focus or launch while the first window is still sending keys');
  pending.get('r1')!({ ok: true });
  await first.done;
  const out = await second.done;
  assert.deepEqual(events, ['open s-a', 'wait r1', 'focus s-c', 'open s-b']);
  assert.deepEqual(out.started, ['b']);
});

test('codexSettingsDelta: a model or effort equal to the session current one is not picked again', () => {
  assert.deepEqual(codexSettingsDelta({ model: 'gpt-6-sol', reasoningEffort: 'high' }, { model: 'gpt-6-sol', effort: 'High' }), {});
  // 모델을 바꾸면 강도는 그대로 보내요(모델 기본 강도로 바뀔 수 있어서)
  assert.deepEqual(codexSettingsDelta({ model: 'gpt-6-luna', reasoningEffort: 'high' }, { model: 'gpt-6-sol', effort: 'high' }), {
    model: 'gpt-6-luna',
    reasoningEffort: 'high',
  });
  assert.deepEqual(codexSettingsDelta({ model: 'gpt-6-sol', reasoningEffort: 'low' }, { model: 'gpt-6-sol', effort: 'high' }), { reasoningEffort: 'low' });
  const s = { model: 'x' };
  assert.equal(codexSettingsDelta(s, undefined), s);
});

test('startSessionResume: Codex settings already in effect on the session are dropped before the window opens', async () => {
  const extras: OpenExtra[] = [];
  await startSessionResume(
    {
      pinned: () => [
        pin({ id: 'a', sessionId: 's-a', agent: 'codex', settings: { model: 'gpt-6-sol', reasoningEffort: 'xhigh' } }),
        pin({ id: 'b', sessionId: 's-b', agent: 'claude', settings: { effort: 'high' } }),
      ],
      live: async () => [],
      currentSettings: async (p) => (p.agent === 'codex' ? { model: 'gpt-6-sol', effort: 'low' } : { effort: 'high' }),
      open: async (_p, extra) => {
        extras.push(extra);
        return { status: 'launched' };
      },
      gapMs: 0,
    },
    [
      { pinnedId: 'a', prompt: 'none' },
      { pinnedId: 'b', prompt: 'none' },
    ],
  ).done;
  assert.deepEqual(extras[0]!.settings, { reasoningEffort: 'xhigh' });
  assert.deepEqual(extras[1]!.settings, { effort: 'high' }, 'only Codex settings are compared');
});

test('startSessionResume: a session opened in a window while waiting is focused, not opened again', async () => {
  let holding = false;
  const focused: string[] = [];
  const opened: string[] = [];
  const out = await startSessionResume(
    {
      pinned: () => [pin({ id: 'a', sessionId: 's-a', agent: 'claude' }), pin({ id: 'b', sessionId: 's-b', agent: 'claude' })],
      live: async () => [],
      focus: (_a, sid) => {
        if (sid === 's-b' && holding) {
          focused.push(sid);
          return true;
        }
        return false;
      },
      open: async (p) => {
        opened.push(p.sessionId!);
        holding = true; // 그사이 통합 창 클릭으로 s-b가 열렸어요
        return { status: 'launched' };
      },
      gapMs: 0,
    },
    [
      { pinnedId: 'a', prompt: 'none' },
      { pinnedId: 'b', prompt: 'none' },
    ],
  ).done;
  assert.deepEqual(opened, ['s-a']);
  assert.deepEqual(focused, ['s-b']);
  assert.deepEqual(out.started, ['a']);
  assert.deepEqual(out.skipped, [{ id: 'b', reason: 'open' }]);
});

test('startResume (boot): settings are applied even without auto-send, and the next window waits for that report', async () => {
  const events: string[] = [];
  const extras: OpenExtra[] = [];
  const pending = new Map<string, (r: { ok: boolean }) => void>();
  let n = 0;
  const run = startResume({
    pinned: () => [
      pin({ id: 'a', sessionId: 's-a', agent: 'claude', order: 1, autoSend: false, settings: { ultracode: true }, resumePrompt: 'boot' }),
      pin({ id: 'b', sessionId: 's-b', agent: 'antigravity', order: 2, autoSend: false }),
      pin({ id: 'c', sessionId: 's-c', agent: 'claude', order: 3, autoSend: false, sessionPrompts: [{ id: 'x', text: 'not for boot' }], sessionPromptDefault: 'x' }),
    ],
    live: async () => [],
    open: async (p, extra) => {
      events.push(`open ${p.sessionId}`);
      extras.push(extra);
      return { status: 'launched', requestId: `r${++n}` };
    },
    waitResult: (requestId) =>
      new Promise((resolve) => {
        events.push(`wait ${requestId}`);
        pending.set(requestId, resolve);
      }),
    gapMs: 0,
  });
  await until(() => pending.has('r1'));
  assert.deepEqual(events, ['open s-a', 'wait r1'], 'ultracode is sent with keys — wait before the next window');
  pending.get('r1')!({ ok: true });
  const out = await run.done;
  assert.deepEqual(events, ['open s-a', 'wait r1', 'open s-b', 'open s-c'], 'nothing to send → no wait');
  assert.deepEqual(out.started, ['a', 'b', 'c']);
  assert.deepEqual(extras[0], { settings: { ultracode: true }, prompt: 'boot', autoSend: false, applySettings: true });
  assert.equal(extras[2]!.prompt, 'go', 'boot resume keeps the boot prompt (resumePrompt), not the session prompts');
});

test('resume.sessions through the core: prompt resolved from the registry, open window focused, missing, applySettings delivered', async () => {
  const t = tempDir();
  try {
    const home = join(t.dir, 'home');
    const project = join(t.dir, 'proj');
    mkdirSync(project, { recursive: true });
    const registry = await Registry.load(home);
    const calls: SpawnCall[] = [];
    const claude = new FakeIndexer('claude');
    const codex = new FakeIndexer('codex');
    const core = new DaemonCore({
      home,
      registry,
      indexers: [claude, codex],
      launcher: fakeLauncher(home, () => registry.settings, calls),
      newId: sequenceIds(),
      resumeGapMs: 0,
      resumeResultTimeoutMs: 50,
      stateDebounceMs: 5,
    });
    const [a, b] = memoryChannelPair();
    core.attach(new RpcPeer(a), 'pipe');
    const ctl = wrapPeer(new RpcPeer(b));

    const held = await ctl.request('pinned.upsert', {
      folderPath: project,
      agent: 'claude',
      sessionId: 'held-1',
      settings: { effort: 'high' },
      enabled: true,
      order: 1,
      sessionPrompts: [{ id: 'h1', text: 'never sent' }],
      sessionPromptDefault: 'h1',
    } as never);
    const go = await ctl.request('pinned.upsert', {
      folderPath: project,
      agent: 'codex',
      sessionId: 'thread-2',
      settings: { reasoningEffort: 'high' },
      resumePrompt: 'boot prompt',
      autoSend: false,
      enabled: false,
      order: 2,
      sessionPrompts: [
        { id: 'p1', text: '세션 프롬프트' },
        { id: 'p2', text: 'second' },
      ],
      sessionPromptDefault: 'p1',
    } as never);
    assert.equal(go.sessionPromptDefault, 'p1');

    // held-1을 든 Mark42 창
    const [c, d] = memoryChannelPair();
    core.attach(new RpcPeer(c), 'pipe');
    const holder = wrapPeer(new RpcPeer(d));
    await holder.hello({ role: 'agent-claude', slotId: 'sx', folderPath: project, sessionId: 'held-1' });
    const before = calls.length;

    await assert.rejects(ctl.request('resume.sessions', { items: 'x' } as never), (e: RpcError) => e.code === ErrorCode.InvalidParams);
    await assert.rejects(
      ctl.request('resume.sessions', { items: [{ pinnedId: go.id, prompt: 'boot' }] } as never),
      (e: RpcError) => e.code === ErrorCode.InvalidParams,
    );

    const r = await ctl.request('resume.sessions', {
      items: [
        { pinnedId: held.id, prompt: 'default' },
        { pinnedId: 'nope', prompt: 'default' },
        { pinnedId: go.id, prompt: 'default' },
      ],
    });
    assert.deepEqual(r.started, [go.id], 'enabled is ignored');
    assert.deepEqual(r.skipped, [
      { pinnedId: 'nope', reason: 'missing' },
      { pinnedId: held.id, reason: 'open' },
    ]);
    await until(() => calls.length >= before + 2, 2000, 'focus + launch');
    await delay(20);
    assert.equal(holder.notifications.filter((n) => n.method === 'agent.openSession').length, 0, 'no prompt into the open window');

    const slot = registry.data.slots.find((s) => s.sessionId === 'thread-2');
    assert.ok(slot);
    const [e, f] = memoryChannelPair();
    core.attach(new RpcPeer(e), 'pipe');
    const win = wrapPeer(new RpcPeer(f));
    await win.hello({ role: 'agent-codex', slotId: slot.slotId, folderPath: project });
    const open = await win.waitFor('agent.openSession');
    assert.equal(open.sessionId, 'thread-2');
    assert.equal(open.prompt, '세션 프롬프트');
    assert.equal(open.autoSend, true, 'a session prompt is sent regardless of the boot autoSend');
    assert.equal(open.applySettings, true);
    assert.deepEqual(open.settings, { reasoningEffort: 'high' });
    await core.close();
  } finally {
    t.cleanup();
  }
});

test('resume.runNow (boot set) sends applySettings with the boot prompt', async () => {
  const t = tempDir();
  try {
    const home = join(t.dir, 'home');
    const project = join(t.dir, 'proj');
    mkdirSync(project, { recursive: true });
    const registry = await Registry.load(home);
    const calls: SpawnCall[] = [];
    const core = new DaemonCore({
      home,
      registry,
      indexers: [new FakeIndexer('claude'), new FakeIndexer('codex')],
      launcher: fakeLauncher(home, () => registry.settings, calls),
      newId: sequenceIds(),
      resumeGapMs: 0,
      resumeResultTimeoutMs: 50,
      stateDebounceMs: 5,
    });
    const [a, b] = memoryChannelPair();
    core.attach(new RpcPeer(a), 'pipe');
    const ctl = wrapPeer(new RpcPeer(b));
    const p = await ctl.request('pinned.upsert', {
      folderPath: project,
      agent: 'claude',
      sessionId: 'sess-b',
      settings: { effort: 'max' },
      resumePrompt: 'boot prompt',
      autoSend: false,
      enabled: true,
      order: 1,
      sessionPrompts: [{ id: 'p1', text: 'session prompt' }],
      sessionPromptDefault: 'p1',
    } as never);
    assert.deepEqual((await ctl.request('resume.runNow', {})).started, [p.id]);
    await until(() => calls.length === 1, 2000, 'launch');
    const slot = registry.data.slots.find((s) => s.sessionId === 'sess-b')!;
    const [c, d] = memoryChannelPair();
    core.attach(new RpcPeer(c), 'pipe');
    const win = wrapPeer(new RpcPeer(d));
    await win.hello({ role: 'agent-claude', slotId: slot.slotId, folderPath: project });
    const open = await win.waitFor('agent.openSession');
    assert.equal(open.prompt, 'boot prompt');
    assert.equal(open.autoSend, false);
    assert.equal(open.applySettings, true);
    await core.close();
  } finally {
    t.cleanup();
  }
});

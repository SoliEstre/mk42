// 에이전트 창 받은 것·보낸 것 — probe 라우팅(레지스트리 소유) 그대로, 커서 모르면 «?»(U3), 보낸 것 사다리, 미전달 기준선, 파일 안전.
import assert from 'node:assert/strict';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import type { ProbeBinding } from '../../src/eg/bindings.ts';
import { probeBindings } from '../../src/eg/bindings.ts';
import { clearSettingsCache } from '../../src/eg/claudeSettings.ts';
import { computeMailbox, IndexStore, type MailboxDeps } from '../../src/eg/mailbox.ts';
import { spyOpens, tmp, writeTree } from './helpers.ts';

const SELF = 'mark42-agent';
const S1 = '11111111-aaaa-bbbb-cccc-000000000001';
const S2 = '22222222-aaaa-bbbb-cccc-000000000002';
const S3 = '33333333-aaaa-bbbb-cccc-000000000003';
const rec = (o: object) => `${JSON.stringify(o)}\n`;
const report = (n: number) => rec({ t: 1765400000000 + n * 1000, ev: 'inbound', msg: { type: 'CUSTOM', name: 'Report', agentId: 'peer-agent', value: { text: `body ${n}` } } });

function binding(inbox: string, over: Partial<ProbeBinding> = {}): ProbeBinding {
  return { inbox, cursorFile: null, cursorValue: null, self: SELF, sessionsPath: null, runawayBytes: 32 * 1024 * 1024, routing: 'registry', source: 'hook', rearm: true, ...over };
}

function deps(bs: ProbeBinding[], extra: Partial<MailboxDeps> = {}): MailboxDeps {
  return {
    store: new IndexStore(),
    bindings: async () => bs,
    boardUsed: async () => true,
    baseline: new Map(),
    ...extra,
  };
}

const win = (folder: string, sessionId: string | undefined, role: 'agent-claude' | 'agent-codex' | 'agent-antigravity' = 'agent-claude') => ({
  role,
  folderPath: folder,
  ...(sessionId ? { sessionId } : {}),
});

test('자기 소유 inbox — yes, 커서 뒤 의미 있는 것만, rearm 의미', async () => {
  const t = tmp();
  try {
    const inbox = join(t.dir, 'collab', 'mark42-agent-inbox.log');
    writeTree(t.dir, {
      'collab/mark42-agent-inbox.log': report(1) + report(2) + rec({ ev: 'inbound', msg: { name: 'Heartbeat' } }) + report(3),
      'collab/.mark42-cursor': '2',
      '.agent-sessions.json': { workers: { [S1]: { role: 'main', ownInboxes: [inbox] } } },
    });
    const b = binding(inbox, { cursorFile: join(t.dir, 'collab', '.mark42-cursor') });
    const r = await computeMailbox(win(t.dir, S1), deps([b], { knownDirs: async () => [join(t.dir, 'collab')] }));
    const unknownDir = await computeMailbox(win(t.dir, S1), deps([b]));
    assert.equal(unknownDir.mailbox.channels[0]!.dir, null, '아는 보드·브리지 폴더 밖이면 dir을 보내지 않아요(U1)');
    const m = r.mailbox;
    assert.equal(m.participation, 'yes');
    assert.equal(m.reason, null);
    const ch = m.channels[0]!;
    assert.equal(ch.routed, 'own');
    assert.equal(ch.kind, 'join-collab');
    assert.equal(ch.agentId, 'mark42-agent');
    assert.equal(ch.agentIdSource, 'filename');
    assert.equal(ch.semantics, 'since-last-turn-end');
    assert.equal(ch.dir, 'collab');
    assert.equal(ch.total, 4);
    assert.equal(ch.cursor, 2);
    assert.equal(ch.unread, 1, 'Heartbeat는 의미 없음 → Report 3만');
    assert.equal(m.totals.unread, 1);
    assert.equal(m.recent[0]!.name, 'Report');
    assert.equal(m.recent[0]!.from, 'peer-agent');
    assert.equal(m.recent[0]!.unread, true);
    assert.ok(!JSON.stringify(m).includes('body '), '본문 없음');
    assert.ok(r.watch.includes(inbox));
  } finally {
    t.cleanup();
  }
});

test('같은 inbox를 둘이 가지면 Object.entries 순서로 마지막이 이겨요(registeredAt 무관) — 다른 세션 소유는 건너뜀', async () => {
  const t = tmp();
  try {
    const inbox = join(t.dir, 'collab-self', 'local-board-observer.log');
    writeTree(t.dir, {
      'collab-self/local-board-observer.log': report(1),
      '.agent-sessions.json': {
        workers: {
          [S1]: { role: 'board-observer', ownInboxes: [inbox], registeredAt: '2026-12-11T10:00:00Z' },
          [S2]: { role: 'board-observer', ownInboxes: [inbox], registeredAt: '2026-12-01T10:00:00Z' },
        },
      },
    });
    const d = deps([binding(inbox, { cursorValue: 0 })], { liveSessions: async () => new Set([S2]) });
    const m1 = (await computeMailbox(win(t.dir, S1), d)).mailbox;
    assert.equal(m1.participation, 'no');
    assert.equal(m1.reason, 'owned-elsewhere');
    assert.deepEqual(m1.channels[0]!.owner, { sid8: S2.slice(0, 8), role: 'board-observer', live: true });
    assert.equal(m1.channels[0]!.counted, false);
    assert.equal(m1.totals.unread, null);
    const m2 = (await computeMailbox(win(t.dir, S2), d)).mailbox;
    assert.equal(m2.participation, 'yes');
  } finally {
    t.cleanup();
  }
});

test('등록 안 된 세션(SKIP-ALL)·소유자 없는 inbox(SKIP)·레지스트리 없음(옛 방식 공유)', async () => {
  const t = tmp();
  try {
    const inbox = join(t.dir, 'collab-estreso', 'estregenesis-agent-inbox.log');
    const other = join(t.dir, 'collab', 'inbox.log');
    writeTree(t.dir, {
      'collab-estreso/estregenesis-agent-inbox.log': report(1),
      'collab/inbox.log': report(1),
      '.agent-sessions.json': { workers: { [S1]: { role: 'main', ownInboxes: [other] } } },
    });
    const unreg = (await computeMailbox(win(t.dir, S3), deps([binding(inbox, { cursorValue: 0 })]))).mailbox;
    assert.equal(unreg.channels[0]!.routed, 'skip-unregistered');
    assert.equal(unreg.reason, 'not-registered');
    const unowned = (await computeMailbox(win(t.dir, S1), deps([binding(inbox, { cursorValue: 0 })]))).mailbox;
    assert.equal(unowned.channels[0]!.routed, 'skip-unowned');
    assert.equal(unowned.reason, 'unowned');
    // 레지스트리 없는 폴더
    const t2 = tmp();
    try {
      writeTree(t2.dir, { 'collab/inbox.log': report(1) + report(2) });
      const legacy = (await computeMailbox(win(t2.dir, S1), deps([binding(join(t2.dir, 'collab', 'inbox.log'), { cursorValue: 1 })]))).mailbox;
      assert.equal(legacy.channels[0]!.routed, 'legacy-shared');
      assert.equal(legacy.participation, 'shared');
      assert.equal(legacy.totals.unread, 1);
    } finally {
      t2.cleanup();
    }
  } finally {
    t.cleanup();
  }
});

test('플러그인 사본(routing none) — 공유, plugin-shared 표지', async () => {
  const t = tmp();
  try {
    const inbox = join(t.dir, 'collab', 'inbox.log');
    writeTree(t.dir, { 'collab/inbox.log': report(1), 'collab/.last-surfaced-cursor': '0', '.agent-sessions.json': { workers: { [S2]: { role: 'x', ownInboxes: [] } } } });
    const m = (await computeMailbox(win(t.dir, S1), deps([binding(inbox, { routing: 'none', source: 'plugin', cursorFile: join(t.dir, 'collab', '.last-surfaced-cursor') })]))).mailbox;
    assert.equal(m.channels[0]!.routed, 'shared', '플러그인 사본은 레지스트리를 보지 않아요');
    assert.equal(m.participation, 'shared');
    assert.ok(m.flags.includes('plugin-shared'));
    assert.equal(m.totals.unread, 1);
  } finally {
    t.cleanup();
  }
});

test('win32 경로 대소문자 무시', async () => {
  const t = tmp();
  try {
    const inbox = join(t.dir, 'collab', 'a-inbox.log');
    writeTree(t.dir, { 'collab/a-inbox.log': report(1), '.agent-sessions.json': { workers: { [S1]: { role: 'main', ownInboxes: [inbox.toUpperCase()] } } } });
    const m = (await computeMailbox(win(t.dir, S1), deps([binding(inbox, { cursorValue: 0 })], { platform: 'win32' }))).mailbox;
    assert.equal(m.channels[0]!.routed, 'own');
  } finally {
    t.cleanup();
  }
});

test('Codex·Antigravity = unsupported(agent-not-supported), 폴더·세션 없음', async () => {
  for (const role of ['agent-codex', 'agent-antigravity'] as const) {
    const m = (await computeMailbox(win('C:/x', S1, role), deps([]))).mailbox;
    assert.equal(m.participation, 'unsupported');
    assert.equal(m.reason, 'agent-not-supported');
  }
  assert.equal((await computeMailbox({ role: 'agent-claude' }, deps([]))).mailbox.reason, 'no-folder');
  assert.equal((await computeMailbox(win('C:/x', undefined), deps([]))).mailbox.reason, 'no-session');
  assert.equal((await computeMailbox(win('C:/x', S1), deps([], { boardUsed: async () => false }))).mailbox.reason, 'no-board');
  assert.equal((await computeMailbox(win('C:/x', S1), deps([], { boardUsed: async () => true }))).mailbox.reason, 'no-channel');
});

test('커서 파일이 없으면 셈은 null(«?», U3) · 회전 의심은 null', async () => {
  const t = tmp();
  try {
    const inbox = join(t.dir, 'collab', 'inbox.log');
    writeTree(t.dir, { 'collab/inbox.log': report(1) + report(2), 'collab/.c-cursor': '50' });
    const none = (await computeMailbox(win(t.dir, S1), deps([binding(inbox, { routing: 'none', cursorFile: join(t.dir, 'collab', '.missing') })]))).mailbox;
    assert.equal(none.channels[0]!.cursor, null);
    assert.equal(none.totals.unread, null);
    assert.ok(none.flags.includes('cursor-unknown'));
    const rot = (await computeMailbox(win(t.dir, S1), deps([binding(inbox, { routing: 'none', cursorFile: join(t.dir, 'collab', '.c-cursor') })]))).mailbox;
    assert.equal(rot.channels[0]!.rotated, true);
    assert.equal(rot.totals.unread, null);
    assert.ok(rot.flags.includes('rotated'));
  } finally {
    t.cleanup();
  }
});

test('보낸 것 — 대기(outbox − 커서), 사다리, RelayUnreachable은 unread의 부분집합, 미전달 기준선', async () => {
  const t = tmp();
  try {
    const dir = join(t.dir, 'collab');
    const inbox = join(dir, 'mark42-agent-inbox.log');
    writeTree(t.dir, {
      'collab/mark42-agent-inbox.log':
        rec({ t: 1765400001000, ev: 'sent', name: 'Report', msgId: 'a' }) +
        rec({ t: 1765400002000, ev: 'sent', name: 'Request', msgId: 'b' }) +
        rec({ t: 1765400003000, ev: 'sent', name: 'Delegate', msgId: 'c' }) +
        rec({ ev: 'inbound', msg: { name: 'Ack', value: { ackFor: 'a' } } }) +
        rec({ ev: 'inbound', msg: { name: 'AckProcessed', targetAgentId: SELF, value: { ackFor: 'b', tier: 'processed' } } }) +
        rec({ ev: 'inbound', msg: { type: 'CUSTOM', name: 'RelayUnreachable', source: 'server', value: { msgId: 'c', targetAgentId: 'peer' } } }),
      'collab/mark42-agent-outbox.jsonl': rec({ a: 1 }) + rec({ a: 2 }) + rec({ a: 3 }),
      'collab/mark42-agent-outbox.jsonl.cursor': '1',
      'collab/mark42-agent-undelivered.jsonl': rec({ t: 1, msg: { value: { msgId: 'old', targetAgentId: 'p' } } }),
    });
    const d = deps([binding(inbox, { routing: 'none', cursorValue: 0 })]);
    let m = (await computeMailbox(win(t.dir, S1), d)).mailbox;
    const ch = m.channels[0]!;
    assert.equal(ch.unread, 1, 'RelayUnreachable 한 건');
    assert.equal(ch.failedSinceCursor, 1);
    assert.equal(m.totals.unread, 1, '두 번 세지 않아요');
    assert.equal(ch.out!.pending, 2);
    assert.equal(ch.out!.cursorKind, 'file');
    assert.equal(ch.out!.undeliveredTotal, 1);
    assert.equal(ch.out!.undeliveredNew, 0, '처음 본 수가 기준선');
    assert.deepEqual(
      m.recentSent.map((s) => [s.name, s.state]),
      [
        ['Delegate', 'unreachable'],
        ['Request', 'bridge-ack'],
        ['Report', 'server-ack'],
      ],
    );
    assert.equal(m.totals.pendingOut, 2);
    assert.equal(m.totals.sentBadge, 2);
    writeTree(t.dir, {
      'collab/mark42-agent-undelivered.jsonl': rec({ t: 1, msg: { value: { msgId: 'old' } } }) + rec({ t: 2, msg: { value: { msgId: 'new', targetAgentId: 'p' } } }),
    });
    m = (await computeMailbox(win(t.dir, S1), d)).mailbox;
    assert.equal(m.totals.undeliveredNew, 1);
    assert.equal(m.totals.sentBadge, 3, 'pending 2 + 새 미전달 1');
  } finally {
    t.cleanup();
  }
});

test('Mark42식 브리지 에코의 to · local-bridge는 대기 null(메모리 커서) · join-local 에코는 unknown', async () => {
  const t = tmp();
  try {
    writeTree(t.dir, {
      'mk/inbox.jsonl': rec({ t: 1765400001000, ev: 'sent', name: 'Report', to: 'estregenesis-agent', msgId: 'x' }),
      'mk/outbox.jsonl': rec({ a: 1 }),
      'mk/outbox.cursor': '1',
      'lb/inbox.jsonl': rec({ name: 'UserPrompt', text: 'hi' }),
      'lb/outbox.jsonl': rec({ a: 1 }),
      'jl/local-obs.log': rec({ t: 1765400001000, ev: 'sent', name: 'Report' }),
    });
    const mk = (await computeMailbox(win(t.dir, S1), deps([binding(join(t.dir, 'mk', 'inbox.jsonl'), { routing: 'none', cursorValue: 0 })]))).mailbox;
    assert.equal(mk.recentSent[0]!.to, 'estregenesis-agent');
    assert.equal(mk.channels[0]!.out!.pending, 0);
    const lb = (await computeMailbox(win(t.dir, S1), deps([binding(join(t.dir, 'lb', 'inbox.jsonl'), { routing: 'none', cursorValue: 0 })]))).mailbox;
    assert.equal(lb.channels[0]!.kind, 'local-bridge');
    assert.equal(lb.channels[0]!.out!.pending, null);
    assert.equal(lb.channels[0]!.out!.cursorKind, 'memory');
    assert.equal(lb.totals.unread, 1, 'local-bridge 레코드(o.msg 없음)도 판정');
    const jl = (await computeMailbox(win(t.dir, S1), deps([binding(join(t.dir, 'jl', 'local-obs.log'), { routing: 'none', cursorValue: 0 })]))).mailbox;
    assert.equal(jl.recentSent[0]!.state, 'unknown');
  } finally {
    t.cleanup();
  }
});

test('파일 안전 — 레지스트리·설정이 허용 목록 밖 파일을 가리켜도 열지 않아요', async () => {
  const t = tmp();
  clearSettingsCache();
  try {
    const keyFile = join(t.dir, 'collab', 'key.json');
    const access = join(t.dir, 'collab', 'access.json');
    writeTree(t.dir, {
      'collab/key.json': '{"key":"ck-SECRETSECRETSECRET"}',
      'collab/access.json': '{}',
      'collab/x.key': 'ck-SECRETSECRETSECRET',
      '.agent-sessions.json': { workers: { [S1]: { role: 'main', ownInboxes: [keyFile, access] } } },
      '.claude/settings.local.json': {
        hooks: {
          Stop: [
            { hooks: [{ type: 'command', command: `INBOX_PATH="${keyFile.replace(/\\/g, '/')}" CURSOR_FILE_PATH=collab/x.key node stop-hook/pre-send-probe.cjs --rearm` }] },
            { hooks: [{ type: 'command', command: `INBOX_PATH="${access.replace(/\\/g, '/')}" node stop-hook/pre-send-probe.cjs` }] },
          ],
        },
      },
    });
    const home = join(t.dir, 'no-home');
    const spy = spyOpens();
    let m;
    try {
      const d = deps([], { bindings: (f) => probeBindings(f, { claudeDir: home }) });
      m = (await computeMailbox(win(t.dir, S1), d)).mailbox;
    } finally {
      spy.stop();
    }
    const opened = spy.attempts.filter((a) => a.allowed).map((a) => basename(a.path));
    for (const n of ['key.json', 'access.json', 'x.key']) assert.ok(!opened.includes(n), `opened ${n}`);
    assert.equal(m.channels.length, 2);
    assert.ok(m.channels.every((c) => c.unread === null));
    assert.ok(!JSON.stringify(m).includes('ck-'));
  } finally {
    t.cleanup();
  }
});

test('레지스트리를 못 읽으면(AGENT_SESSIONS_PATH 다른 이름은 읽고, 너무 크면) 옛 방식으로 세지 않아요 — unknown·«?»·registry-unreadable', async () => {
  const t = tmp();
  try {
    const inbox = join(t.dir, 'collab', 'inbox.log');
    writeTree(t.dir, {
      'collab/inbox.log': report(1),
      'reg/sessions.json': { workers: { [S2]: { role: 'other', ownInboxes: [inbox] } } },
    });
    // 이름이 .agent-sessions.json이 아니어도 probe처럼 읽어요 → 이 세션은 등록 안 됨(SKIP-ALL)
    const named = (await computeMailbox(win(t.dir, S1), deps([binding(inbox, { cursorValue: 0, sessionsPath: join(t.dir, 'reg', 'sessions.json') })]))).mailbox;
    assert.equal(named.channels[0]!.routed, 'skip-unregistered');
    assert.equal(named.channels[0]!.counted, false);
    assert.equal(named.participation, 'no');
    // 1 MiB 넘는 레지스트리 — probe는 읽지만 Mk42는 안 읽어요 → 소유 모름
    const big = { workers: { [S2]: { role: 'other', ownInboxes: [inbox], pad: 'x'.repeat(1100 * 1024) } } };
    writeTree(t.dir, { '.agent-sessions.json': big });
    const over = (await computeMailbox(win(t.dir, S1), deps([binding(inbox, { cursorValue: 0 })]))).mailbox;
    assert.equal(over.channels[0]!.routed, 'unknown');
    assert.equal(over.channels[0]!.unread, null);
    assert.equal(over.totals.unread, null, '배지 «?»');
    assert.equal(over.participation, 'unknown');
    assert.ok(over.flags.includes('registry-unreadable'));
    // 비밀 급 이름(거부)도 마찬가지 — 열지 않고 모름
    writeTree(t.dir, { 'reg/key.json': '{}' });
    const denied = (await computeMailbox(win(t.dir, S1), deps([binding(inbox, { cursorValue: 0, sessionsPath: join(t.dir, 'reg', 'key.json') })]))).mailbox;
    assert.equal(denied.channels[0]!.routed, 'unknown');
    assert.ok(denied.flags.includes('registry-unreadable'));
    // 깨진 JSON은 probe처럼 옛 방식(legacy-shared)
    writeTree(t.dir, { '.agent-sessions.json': '{not json' });
    const broken = (await computeMailbox(win(t.dir, S1), deps([binding(inbox, { cursorValue: 0 })]))).mailbox;
    assert.equal(broken.channels[0]!.routed, 'legacy-shared');
    assert.equal(broken.totals.unread, 1);
  } finally {
    t.cleanup();
  }
});

test('상한 넘는 inbox — stop-hook 사본은 runaway, 상한 없는 플러그인 사본은 too-large(probe는 드러내요)', async () => {
  const t = tmp();
  try {
    const inbox = join(t.dir, 'collab', 'inbox.log');
    writeTree(t.dir, { 'collab/inbox.log': report(1) + report(2) + report(3) });
    const hook = (await computeMailbox(win(t.dir, S1), deps([binding(inbox, { cursorValue: 0, runawayBytes: 50 })]))).mailbox;
    assert.equal(hook.channels[0]!.runaway, true);
    assert.ok(!hook.channels[0]!.tooLarge);
    assert.ok(hook.flags.includes('runaway'));
    assert.equal(hook.totals.unread, null);
    const plugin = (
      await computeMailbox(win(t.dir, S1), deps([binding(inbox, { cursorValue: 0, runawayBytes: 50, routing: 'none', source: 'plugin', runawayGuard: false })]))
    ).mailbox;
    assert.equal(plugin.channels[0]!.runaway, false);
    assert.equal(plugin.channels[0]!.tooLarge, true);
    assert.ok(plugin.flags.includes('too-large'));
    assert.ok(!plugin.flags.includes('runaway'));
    assert.equal(plugin.totals.unread, null);
  } finally {
    t.cleanup();
  }
});

test('IPC 위생 — 설정이 정한 inbox 이름·폴더·소유 세션 키는 safeText를 지나요', async () => {
  const t = tmp();
  try {
    const dir = join(t.dir, 'collab-ck-abcdefgh1234');
    const inbox = join(dir, 'ck-abcdefgh1234-inbox.log');
    writeTree(t.dir, {
      'collab-ck-abcdefgh1234/ck-abcdefgh1234-inbox.log': report(1),
      '.agent-sessions.json': { workers: { '\u0001\u0002abcdef-x': { role: 'main', ownInboxes: [inbox] } } },
    });
    const b = binding(inbox, { cursorValue: 0 });
    const r = await computeMailbox(win(t.dir, S1), deps([b], { knownDirs: async () => [dir] }));
    const ch = r.mailbox.channels[0]!;
    assert.equal(ch.inbox, 'ck-<redacted>.log');
    assert.equal(ch.dir, 'collab-ck-<redacted>');
    if (ch.owner) assert.equal(ch.owner.sid8, 'abcdef', JSON.stringify(ch.owner));
    assert.ok(!JSON.stringify(r.mailbox).includes('abcdefgh1234'));
    assert.ok(!JSON.stringify(r.mailbox).includes('\\u0001'), '제어 문자 없음');
  } finally {
    t.cleanup();
  }
});

// EG 서비스 — 캐시(TTL), 요약 기다림·늦은 알림, 받은 것 구독·감시(폴더 감시·mv 교체·폴링 대체), 창이 닫히면 정리.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { CAPABILITY_EG, type EgMailbox } from '@mark42/protocol';
import { briefOf, createEgService, type EgServiceOptions } from '../../src/eg/service.ts';
import { spyOpens, tmp, writeTree } from './helpers.ts';

const S1 = '11111111-aaaa-bbbb-cccc-000000000001';
const rec = (o: object) => `${JSON.stringify(o)}\n`;
const report = (n: number) => rec({ t: 1765400000000 + n, ev: 'inbound', msg: { type: 'CUSTOM', name: 'Report', agentId: 'peer' } });

function until(cond: () => boolean, ms = 4000, what = 'condition'): Promise<void> {
  const end = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (cond()) return resolve();
      if (Date.now() > end) return reject(new Error(`timeout: ${what}`));
      setTimeout(tick, 10);
    };
    tick();
  });
}

async function untilAsync(cond: () => Promise<boolean>, ms = 4000, what = 'condition'): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function svc(o: Partial<EgServiceOptions> & { claudeDir: string }) {
  const folderChanges: string[] = [];
  const mail: { clientId: string; mailbox: EgMailbox }[] = [];
  const s = createEgService({ folders: () => [], channelCoalesceMs: 20, folderCoalesceMs: 20, mailboxMinGapMs: 0, ...o });
  s.start({ onFolderChanged: (f) => folderChanges.push(f), onMailboxChanged: (clientId, mailbox) => mail.push({ clientId, mailbox }) });
  return { s, folderChanges, mail };
}

/** 폴더 하나 — 설정 훅(stop-hook)·레지스트리·inbox·커서 */
function project(dir: string): { inbox: string; cursor: string } {
  const inbox = join(dir, 'collab', 'me-inbox.log');
  const cursor = join(dir, 'collab', '.me-cursor');
  writeTree(dir, {
    'AGENTS.md': '<!-- eg-seed: tier=Compact; version=v2.7.0 -->',
    '.agent/rules.md': '# r',
    'collab/me-inbox.log': report(1),
    'collab/.me-cursor': '0',
    '.agent-sessions.json': { workers: { [S1]: { role: 'main', ownInboxes: [inbox] } } },
    '.claude/settings.local.json': {
      env: { CONSTELLATION_AGENT_ID: 'me' },
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'INBOX_PATH=collab/me-inbox.log CURSOR_FILE_PATH=collab/.me-cursor node rt/stop-hook/pre-send-probe.cjs --rearm' }] }] },
    },
  });
  return { inbox, cursor };
}

test('eg.status 캐시(TTL) — 다시 묻는 동안은 파일을 다시 열지 않아요', async () => {
  const t = tmp();
  let clock = 1_000_000;
  const { s } = svc({ claudeDir: join(t.dir, 'home'), now: () => clock, watch: false });
  try {
    writeTree(t.dir, { 'p/AGENTS.md': '# a', 'p/.agent/rules.md': '# r' });
    const spy = spyOpens();
    try {
      const a = await s.status(join(t.dir, 'p'));
      assert.equal(a.adopted, 'presumed');
      const n = spy.attempts.length;
      await s.status(join(t.dir, 'p'));
      assert.equal(spy.attempts.length, n, 'TTL 안');
      clock += 16_000;
      await s.status(join(t.dir, 'p'));
      assert.ok(spy.attempts.length > n, 'TTL 뒤 다시 계산');
    } finally {
      spy.stop();
    }
  } finally {
    s.stop();
    t.cleanup();
  }
});

test('eg.summary — 요약 모양, 못 기다린 폴더는 adopted null 뒤 알림', async () => {
  const t = tmp();
  const { s, folderChanges } = svc({ claudeDir: join(t.dir, 'home'), watch: false, summaryWaitMs: 0 });
  try {
    writeTree(t.dir, {
      'a/.agent/seed_prompt.md': '<!-- seed-tier: Lite; version: v2.6.0 -->',
      'a/collab-self/server.cjs': '',
      'a/collab-self/backends.json': { boardTitle: '내 보드' },
      'a/collab-self/start.ps1': "$env:PORT = '27878'",
      'b/readme.md': '',
    });
    const first = await s.summary([join(t.dir, 'a'), join(t.dir, 'b'), join(t.dir, 'a')]);
    assert.equal(first.length, 2, '중복 없이');
    await until(() => folderChanges.length >= 2, 4000, 'late notify');
    const briefs = await s.summary([join(t.dir, 'a'), join(t.dir, 'b')]);
    const a = briefs[0]!;
    assert.equal(a.adopted, 'confirmed');
    assert.equal(a.seedVersion, 'v2.6.0');
    assert.deepEqual(a.board, { used: true, own: true, joined: false, openable: 1, ownTitle: '내 보드', loginRequired: null });
    assert.equal(briefs[1]!.adopted, 'none');
    assert.equal(briefs[1]!.board.used, false);
    assert.ok(!JSON.stringify(briefs).includes('27878'), '요약엔 포트·주소가 없어요');
  } finally {
    s.stop();
    t.cleanup();
  }
});

test('받은 것 구독 — 덧붙으면 그 창에만 알림, mv 교체도 잡고, 창이 닫히면 감시를 풀어요', async () => {
  const t = tmp();
  const { s, mail } = svc({ claudeDir: join(t.dir, 'home'), channelPollMs: 60_000 });
  try {
    const { inbox, cursor } = project(t.dir);
    const w = { clientId: 'c1', role: 'agent-claude' as const, folderPath: t.dir, sessionId: S1, capabilities: [CAPABILITY_EG] };
    s.setWindows([w]);
    const m0 = await s.mailbox(w);
    assert.equal(m0.participation, 'yes');
    assert.equal(m0.totals.unread, 1);
    assert.ok(s.stats().channelDirs >= 1);
    appendFileSync(inbox, report(2));
    await until(() => mail.some((x) => x.mailbox.totals.unread === 2), 4000, 'append notify');
    assert.ok(mail.every((x) => x.clientId === 'c1'));
    // mv 교체(회전) — 디렉터리 감시가 rename을 봐요
    const next = join(t.dir, 'collab', 'me-inbox.log.tmp');
    writeFileSync(next, report(10) + report(11) + report(12));
    renameSync(next, inbox);
    writeFileSync(cursor, '1');
    await until(() => mail.some((x) => x.mailbox.totals.unread === 2 && x.mailbox.channels[0]!.total === 3), 4000, 'mv-replace notify');
    s.setWindows([]);
    assert.equal(s.stats().subscriptions, 0);
    assert.equal(s.stats().channelDirs, 0);
  } finally {
    s.stop();
    t.cleanup();
  }
});

test('감시를 못 하면(상한 0) stat 폴링으로 대신해요', async () => {
  const t = tmp();
  const { s, mail } = svc({ claudeDir: join(t.dir, 'home'), maxWatchDirs: 0, channelPollMs: 50 });
  try {
    const { inbox } = project(t.dir);
    const w = { clientId: 'c1', role: 'agent-claude' as const, folderPath: t.dir, sessionId: S1 };
    s.setWindows([w]);
    await s.mailbox(w);
    assert.equal(s.stats().channelDirs, 0);
    await new Promise((r) => setTimeout(r, 120));
    appendFileSync(inbox, report(2));
    await until(() => mail.some((x) => x.mailbox.totals.unread === 2), 4000, 'poll notify');
  } finally {
    s.stop();
    t.cleanup();
  }
});

test('세션이 바뀌면 다시 맞춰 알려요(window.sessionBound)', async () => {
  const t = tmp();
  const { s, mail } = svc({ claudeDir: join(t.dir, 'home'), channelPollMs: 60_000 });
  try {
    project(t.dir);
    const w = { clientId: 'c1', role: 'agent-claude' as const, folderPath: t.dir, sessionId: S1 };
    s.setWindows([w]);
    await s.mailbox(w);
    s.setWindows([{ ...w, sessionId: 'unregistered-session' }]);
    await until(() => mail.some((x) => x.mailbox.reason === 'not-registered'), 4000, 'rebind notify');
  } finally {
    s.stop();
    t.cleanup();
  }
});

test('폴더 감시는 EG 창(CAPABILITY_EG)이 열린 폴더만 — 바뀌면 onFolderChanged', async () => {
  const t = tmp();
  const { s, folderChanges } = svc({ claudeDir: join(t.dir, 'home') });
  try {
    writeTree(t.dir, { 'p/AGENTS.md': '# a', 'p/.agent/rules.md': '# r', 'q/AGENTS.md': '# a' });
    const p = join(t.dir, 'p');
    s.setWindows([
      { clientId: 'old', role: 'editor', folderPath: join(t.dir, 'q') },
      { clientId: 'e1', role: 'editor', folderPath: p, capabilities: [CAPABILITY_EG] },
    ]);
    assert.equal(s.stats().watchedFolders, 1, '옛 창의 폴더는 감시하지 않아요');
    await until(() => s.stats().folders >= 1, 2000);
    await s.status(p);
    writeTree(t.dir, { 'p/.agent/seed_prompt.md': '<!-- seed-tier: Compact; version: v2.7.0 -->' });
    await until(() => folderChanges.some((f) => basename(f) === 'p'), 4000, 'folder change');
    assert.equal((await s.status(p)).adopted, 'confirmed');
    s.setWindows([]);
    assert.equal(s.stats().watchedFolders, 0);
  } finally {
    s.stop();
    t.cleanup();
  }
});

test('계산 중에 창이 닫히면 구독·감시를 만들지 않아요(고아 없음)', async () => {
  const t = tmp();
  const { s } = svc({ claudeDir: join(t.dir, 'home'), channelPollMs: 60_000 });
  try {
    project(t.dir);
    const w = { clientId: 'c1', role: 'agent-claude' as const, folderPath: t.dir, sessionId: S1, capabilities: [CAPABILITY_EG] };
    s.setWindows([w]);
    const p = s.mailbox(w);
    s.setWindows([]);
    const m = await p;
    assert.equal(m.participation, 'yes', '답은 그대로 줘요');
    assert.deepEqual([s.stats().subscriptions, s.stats().channelDirs], [0, 0]);
  } finally {
    s.stop();
    t.cleanup();
  }
});

test('설정으로 바인딩이 나오면 폴더 현황(마커·보드)을 기다리지도 재지도 않아요', async () => {
  const t = tmp();
  const { s } = svc({ claudeDir: join(t.dir, 'home'), channelPollMs: 60_000, watch: false });
  try {
    project(t.dir);
    const w = { clientId: 'c1', role: 'agent-claude' as const, folderPath: t.dir, sessionId: S1, capabilities: [CAPABILITY_EG] };
    s.setWindows([w]);
    const spy = spyOpens();
    let m;
    try {
      m = await s.mailbox(w);
    } finally {
      spy.stop();
    }
    assert.equal(m.totals.unread, 1);
    assert.ok(!spy.attempts.some((a) => a.purpose === 'marker'), 'eg.status 계산 없음');
  } finally {
    s.stop();
    t.cleanup();
  }
});

test('briefOf — 불신 선언(distrusted)이면 열 보드 0, 낡음은 직접 읽기로 바꾼(replaced) 섹션을 빼요', async () => {
  const t = tmp();
  const { s } = svc({ claudeDir: join(t.dir, 'home'), watch: false });
  try {
    writeTree(t.dir, {
      'p/AGENTS.md': '# a',
      'p/.agent/board.json': JSON.stringify({ schema: 1, kind: 'eg-board-declaration', own: null, joins: [{ id: 'x', url: 'http://h:1/?key=ck-SECRETSECRETSECRET', role: 'peer', agentId: 'a' }] }),
      'p/collab/collab.host': 'localhost:7878',
      'p/collab/inbox.log': '',
    });
    const p = join(t.dir, 'p');
    const st = await s.status(p);
    assert.equal(st.board.declared, 'distrusted');
    assert.equal(briefOf(st, p).board.openable, 0);
    // 다른 소비자가 탐지 대상을 열 수 있다고 적어 보내도(옛 데몬 모양) 요약은 0이에요
    const forced = { ...st, board: { ...st.board, targets: st.board.targets.map((x) => ({ ...x, openable: true })) } };
    assert.ok(forced.board.targets.length > 0);
    assert.equal(briefOf(forced, p).board.openable, 0);
    const trusted = { ...forced, board: { ...forced.board, declared: 'detected' as const } };
    assert.equal(briefOf(trusted, p).board.openable, forced.board.targets.length);

    const withContract = (staleSections: string[], replaced: string[]) => ({ ...st, contract: { ...st.contract, staleSections, replaced } });
    assert.equal(briefOf(withContract(['toggles'], ['toggles']), p).stale, false, '토글만 낡았고 마커를 직접 읽었으면 낡지 않음(편집 창 isStale과 같아요)');
    assert.equal(briefOf(withContract(['toggles', 'seed'], ['toggles']), p).stale, true);
    assert.equal(briefOf(withContract(['seed'], []), p).stale, true);
    assert.equal(briefOf(withContract([], []), p).stale, false);
  } finally {
    s.stop();
    t.cleanup();
  }
});

test('폴더 감시 — 나중에 생긴 .agent·.agent/_questions/open에도 붙어요(부모를 봐 두고 다시 맞춤, 폴링 없이)', async () => {
  const t = tmp();
  // 폴링으로 메워지면 이 시험이 뜻이 없어요 — 아주 길게
  const { s, folderChanges } = svc({ claudeDir: join(t.dir, 'home'), folderPollMs: 3_600_000 });
  try {
    writeTree(t.dir, { 'p/AGENTS.md': '# a' });
    const p = join(t.dir, 'p');
    s.setWindows([{ clientId: 'e1', role: 'editor', folderPath: p, capabilities: [CAPABILITY_EG] }]);
    await until(() => s.stats().folderDirs === 1 && s.stats().folders >= 1, 2000, 'root watch');
    assert.equal(s.stats().folderPollers, 0, '없는 하위 폴더는 폴링 사유가 아니에요');
    assert.equal((await s.status(p)).openQuestions, null);

    // /egboot 같은 것 — .agent가 생김 → 루트 감시가 보고 .agent에 붙어요
    mkdirSync(join(p, '.agent'));
    await until(() => s.stats().folderDirs === 2, 4000, '.agent watch');
    // 질문 폴더가 한 단계씩 생겨요 — _questions → open
    mkdirSync(join(p, '.agent', '_questions'));
    await until(() => s.stats().folderDirs === 3, 4000, '_questions watch');
    mkdirSync(join(p, '.agent', '_questions', 'open'));
    await until(() => s.stats().folderDirs === 3 && folderChanges.length > 0, 4000, 'open watch');
    await untilAsync(async () => (await s.status(p)).openQuestions === 0, 4000, 'openQuestions 0');
    // open 안의 새 파일은 open 감시만 볼 수 있어요(루트의 손주)
    const before = folderChanges.length;
    writeFileSync(join(p, '.agent', '_questions', 'open', '2026-12-11_a-to-b_001.md'), '# q');
    await until(() => folderChanges.length > before, 4000, 'question added');
    await untilAsync(async () => (await s.status(p)).openQuestions === 1, 4000, 'openQuestions 1');
    assert.equal(s.stats().folderPollers, 0);
    s.setWindows([]);
    assert.deepEqual([s.stats().watchedFolders, s.stats().folderDirs], [0, 0]);
  } finally {
    s.stop();
    t.cleanup();
  }
});

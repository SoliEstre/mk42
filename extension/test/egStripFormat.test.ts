// 에이전트 창 EG 띠 글(lib/egStripFormat.ts) — 알약·배지·설명·툴팁, «모름»·기본값 표시, 본문 없음
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { EgSeatReason } from '@mark42/protocol';
import {
  buildStripModel,
  clockOf,
  countBadge,
  egStripShown,
  egTooltip,
  inboxBadge,
  inboxTooltip,
  seatReasonText,
  sentBadge,
  sentTooltip,
  togglePills,
  valueText,
} from '../src/lib/egStripFormat.ts';
import { sourceText } from '../src/lib/l10n.ts';
import { koT } from './helpers/l10n.ts';
import { channel, egStatus, mailbox } from './helpers/egStripFixtures.ts';

const clock = (iso: string) => iso.slice(11, 16);

test('eg strip shows only for adopted (confirmed/presumed) or board-using folders', () => {
  assert.equal(egStripShown(undefined), false);
  assert.equal(egStripShown(egStatus()), true);
  assert.equal(egStripShown(egStatus({ adopted: 'presumed' })), true);
  const none = egStatus({ adopted: 'none' });
  assert.equal(egStripShown(none), true, 'board used');
  assert.equal(egStripShown({ ...none, board: { ...none.board, used: null } }), false, 'unknown board use is not shown');
  assert.equal(egStripShown({ ...none, board: { ...none.board, used: false } }), false);
});

test('values: null is «모름» (with raw), defaults and Corporate defaults are marked, stale and invalid are said', () => {
  assert.equal(valueText(null, koT), '모름');
  assert.equal(valueText({ value: null, basis: 'unknown', source: null, raw: 'turbo' }, koT), '모름(turbo)');
  assert.equal(valueText({ value: 'auto', basis: 'default', source: null }, koT), 'auto(기본값)');
  assert.equal(valueText({ value: 'on', basis: 'resolver', source: '.agent/corporate.json' }, koT), 'on(Corporate 기본값)');
  assert.equal(valueText({ value: true, basis: 'marker', source: 'x', stale: true }, koT), 'on(낡음)');
  assert.equal(valueText({ value: null, basis: 'invalid', source: '.agent/superscalar.json' }, koT), '깨진 마커');
});

test('toggle pills: ° for defaults, ? for unknown, ! for invalid; titles name the source', () => {
  const s = egStatus();
  assert.deepEqual(togglePills(s, koT).map((p) => [p.text, p.cls]), [['SS auto°', 'default'], ['Spec off°', 'default'], ['Sub off°', 'default']]);
  const s2 = egStatus({
    toggles: {
      superscalar: { value: 'on', basis: 'marker', source: '.agent/superscalar.json', demotedFrom: null, stale: true },
      speculation: { value: null, basis: 'unknown', source: null },
      subscaler: { value: null, basis: 'invalid', source: '.agent/subscaler.json', family: null, effort: null },
    },
  });
  const pills = togglePills(s2, koT);
  assert.deepEqual(pills.map((p) => [p.text, p.cls, p.stale]), [['SS on', 'set', true], ['Spec ?', 'unknown', false], ['Sub !', 'invalid', false]]);
  assert.equal(pills[0]!.title, 'Superscalar: on(낡음)(출처: .agent/superscalar.json)');
  assert.equal(pills[1]!.title, 'Speculation: 모름');
});

test('badges: 0 hidden, 999+, n+ when capped, ? when the cursor is unknown (U3), ↻ when rotated', () => {
  assert.equal(countBadge(0), '');
  assert.equal(countBadge(5), '5');
  assert.equal(countBadge(1000), '999+');
  assert.equal(countBadge(12, true), '12+');
  assert.deepEqual(inboxBadge(mailbox()), { text: '3', unknown: false, rotated: false });
  assert.deepEqual(inboxBadge(mailbox({}, { unread: 0 })), { text: '', unknown: false, rotated: false });
  assert.deepEqual(inboxBadge(mailbox({ flags: ['cursor-unknown'] }, { unread: null })), { text: '?', unknown: true, rotated: false });
  assert.deepEqual(inboxBadge(mailbox({ flags: ['rotated'] }, { unread: null })), { text: '↻', unknown: true, rotated: true });
  assert.deepEqual(inboxBadge(mailbox({}, { unread: 4000, capped: true })), { text: '999+', unknown: false, rotated: false });
  assert.deepEqual(sentBadge(mailbox()), { text: '1', unknown: false, warn: false });
  assert.deepEqual(sentBadge(mailbox({}, { pendingOut: 1, undeliveredNew: 2, sentBadge: 3 })), { text: '3', unknown: false, warn: true });
  assert.deepEqual(sentBadge(mailbox({}, { pendingOut: null, undeliveredNew: null, sentBadge: null })), { text: '?', unknown: true, warn: false });
  assert.deepEqual(sentBadge(mailbox({}, { pendingOut: 0, undeliveredNew: 0, sentBadge: 0 })), { text: '', unknown: false, warn: false });
});

test('strip model: EG group, board group with dot and tag, inbox and sent, description', () => {
  const s = egStatus();
  s.board.own!.live = { reachable: true, recognized: true, loginRequired: false, operatorCount: 1, exposed: false, checkedAt: '2026-12-11T14:00:00.000Z' };
  const m = buildStripModel({ status: s, mailbox: mailbox(), agent: 'claude', folderName: 'proj', clock }, koT);
  assert.equal(m.eg?.pill, 'EG');
  assert.equal(m.eg?.version, 'v2.7.0');
  assert.equal(m.eg?.tier, 'lean');
  assert.equal(m.board?.label, 'Mark42 board');
  assert.equal(m.board?.dot, 'up');
  assert.equal(m.board?.tag, '내 보드');
  assert.equal(m.board?.boardId, 'own');
  assert.equal(m.board?.openable, true);
  assert.equal(m.inbox?.badge, '3');
  assert.equal(m.sent?.badge, '1');
  assert.equal(m.seat, null);
  assert.equal(m.description, 'v2.7.0 · ✉3 · ↗1');
  assert.match(m.inbox!.aria, /새로 3/);
  // 아직 받은 것·보낸 것을 못 읽었으면 EG·보드만
  const m2 = buildStripModel({ status: s, mailbox: null, agent: 'claude', folderName: 'proj', clock }, koT);
  assert.equal(m2.inbox, null);
  assert.equal(m2.description, 'v2.7.0');
  // 추정은 EG? — 판을 몰라도 «?», 티어를 몰라도 «티어 ?»
  const p = buildStripModel(
    { status: egStatus({ adopted: 'presumed', seed: null, harnessTier: { value: null, basis: 'unknown', source: null } }), mailbox: null, agent: 'claude', folderName: 'proj' },
    koT,
  );
  assert.equal(p.eg?.pill, 'EG?');
  assert.equal(p.eg?.version, '?');
  assert.equal(p.eg?.tier, '티어 ?');
  assert.equal(p.description, 'EG?');
  // 채택 안 함 + 보드 → EG 묶음 없이 보드만
  const n = buildStripModel({ status: egStatus({ adopted: 'none' }), mailbox: null, agent: 'claude', folderName: 'proj' }, koT);
  assert.equal(n.eg, null);
  assert.ok(n.board);
});

test('board: several openable targets let the editor choose; none openable says why; joined tag; unknown dot without a probe', () => {
  const s = egStatus();
  s.board.joins = [{ id: 'upstream', origin: 'https://board.example:8443', role: 'peer', agentId: 'mark42-agent', title: 'EG board', bridge: 'running', dir: 'collab', source: 'contract' }];
  s.board.targets.push({ id: 'upstream', kind: 'join', title: 'EG board', origin: 'https://board.example:8443', role: 'peer', agentId: 'mark42-agent', openable: true, source: 'contract' });
  const m = buildStripModel({ status: s, mailbox: null, agent: 'codex', folderName: 'proj' }, koT);
  assert.equal(m.board?.tag, '내 보드 + 합류');
  assert.equal(m.board?.dot, 'unknown');
  assert.equal(m.board?.boardId, null, 'two boards: QuickPick in the editor window');
  assert.match(m.board!.title, /골라/);
  assert.match(m.board!.title, /합류: EG board · peer · 브리지 running/);
  const closed = egStatus();
  closed.board.targets = [{ ...closed.board.targets[0]!, openable: false, reason: 'other-machine' }];
  const c = buildStripModel({ status: closed, mailbox: null, agent: 'claude', folderName: 'proj', live: { reachable: false, recognized: null, loginRequired: null, operatorCount: null, exposed: null, checkedAt: '2026-12-11T14:00:00.000Z' } }, koT);
  assert.equal(c.board?.openable, false);
  assert.equal(c.board?.dot, 'down', 'the last probe is used when the status has no live');
  assert.match(c.board!.title, /여기서는 열 수 없어요: 주소를 다른 컴퓨터에서 썼어요/);
  const d = egStatus();
  d.board = { ...d.board, declared: 'distrusted', used: null, own: null, targets: [] };
  const dm = buildStripModel({ status: d, mailbox: null, agent: 'claude', folderName: 'proj' }, koT);
  assert.equal(dm.board?.distrusted, true);
  assert.equal(dm.board?.openable, false);
});

test('seat: Codex/Antigravity get «seat: n/a» with the registration explanation; other reasons get «seat: –»; no-board hides it', () => {
  const unsupported = mailbox({ participation: 'unsupported', reason: 'agent-not-supported', channels: [] }, { unread: null, sentBadge: null, pendingOut: null });
  const m = buildStripModel({ status: egStatus(), mailbox: unsupported, agent: 'antigravity', folderName: 'proj' }, koT);
  assert.equal(m.inbox, null);
  assert.equal(m.sent, null);
  assert.equal(m.seat?.text, '좌석: 해당 없음');
  assert.match(m.seat!.title, /Claude Code 세션만/);
  assert.match(m.eg!.title, /플러그인: Antigravity 창에는 해당 없어요/);
  const notReg = mailbox({ participation: 'no', reason: 'not-registered', channels: [channel({ counted: false, routed: 'skip-unregistered' })] });
  assert.equal(buildStripModel({ status: egStatus(), mailbox: notReg, agent: 'claude', folderName: 'proj' }, koT).seat?.text, '좌석: –');
  const noBoard = mailbox({ participation: 'no', reason: 'no-board', channels: [] });
  assert.equal(buildStripModel({ status: egStatus({ adopted: 'confirmed' }), mailbox: noBoard, agent: 'claude', folderName: 'proj' }, koT).seat, null);
  const reasons: EgSeatReason[] = ['agent-not-supported', 'no-folder', 'no-session', 'no-board', 'no-channel', 'not-registered', 'owned-elsewhere', 'unowned'];
  const texts = reasons.map((r) => seatReasonText(r, koT));
  assert.equal(new Set(texts).size, reasons.length, 'every reason has its own text');
  for (const x of texts) assert.notEqual(x, '모름');
});

test('inbox tooltip: count line by semantics, cursor caveat, flags, owner line, recent names only (no bodies)', () => {
  const tip = inboxTooltip(mailbox(), 'Mark42 board', koT, clock);
  const lines = tip.split('\n');
  assert.equal(lines[0], '받은 것 — Mark42 board의 mark42-agent');
  assert.equal(lines[1], '지난 턴이 끝난 뒤 이 에이전트에게 새로 온 것 3');
  assert.equal(lines[2], '커서 10 / 13줄');
  assert.ok(lines.includes('  14:02 Report — estregenesis-agent에게서'));
  assert.ok(tip.includes('커서는 에이전트 모델에게 inbox가 보일 때'));
  assert.ok(tip.includes('출처: mark42-agent-inbox.log'));
  // U3: 커서 모름 → 수 모름 문구, 회전 → 회전 문구
  assert.match(inboxTooltip(mailbox({ flags: ['cursor-unknown'] }, { unread: null }), 'b', koT, clock), /수 모름 — 이 에이전트의 커서를 몰라요/);
  assert.match(inboxTooltip(mailbox({ flags: ['rotated'] }, { unread: null }), 'b', koT, clock), /회전\?/);
  const flagged = inboxTooltip(
    mailbox(
      {
        flags: ['capped', 'self-unknown', 'plugin-shared', 'convention-only', 'unparsed-large'],
        channels: [channel({ semantics: 'since-cursor' }), channel({ inbox: 'other-inbox.log', counted: false, routed: 'skip-owned-elsewhere', owner: { sid8: 'abcd1234', role: 'reviewer', live: true } })],
      },
      { failedSinceCursor: 2 },
    ),
    'b',
    koT,
    clock,
  );
  for (const re of [/커서 뒤로 이 에이전트에게/, /하한/, /id를 몰라/, /플러그인 훅/, /파일 이름으로만/, /아주 긴 줄/, /중계 실패 2건/, /other-inbox\.log은\(는\) 다른 세션\(reviewer abcd1234\)/]) assert.match(flagged, re);
});

test('inbox/sent tooltips name the real reason for «?»: too-large, registry-unreadable, out-too-large are not blamed on the cursor', () => {
  // 새 문구는 원문(영어)으로 봐요 — 커서 탓 문구가 끼지 않아야 해요
  const cursorText = 'the cursor of this agent is not known';
  const big = inboxTooltip(mailbox({ flags: ['too-large'], channels: [channel({ cursor: 10, unread: null, tooLarge: true })] }, { unread: null }), 'b', sourceText, clock);
  assert.match(big, /Not read by Mk42 — the inbox is over the size cap \(the hook of the agent still shows it to the agent\)/);
  assert.ok(!big.includes(cursorText), 'too-large is not a cursor problem');
  // 옛 플래그 없이 칸(EgChannel.tooLarge)만 와도 같은 까닭을 말해요
  const chOnly = inboxTooltip(mailbox({ flags: [], channels: [channel({ unread: null, tooLarge: true })] }, { unread: null }), 'b', sourceText, clock);
  assert.match(chOnly, /Not read by Mk42/);
  assert.ok(!chOnly.includes(cursorText));
  const reg = inboxTooltip(mailbox({ flags: ['registry-unreadable'] }, { unread: null }), 'b', sourceText, clock);
  assert.match(reg, /the session registry could not be read/);
  assert.ok(!reg.includes(cursorText), 'registry-unreadable is not a cursor problem');
  // 둘 다면 둘 다, 데몬이 커서 모름도 실으면 그것도
  const both = inboxTooltip(mailbox({ flags: ['too-large', 'registry-unreadable', 'cursor-unknown'] }, { unread: null }), 'b', sourceText, clock);
  for (const re of [/Not read by Mk42/, /session registry/, /cursor of this agent is not known/]) assert.match(both, re);
  // 까닭 플래그가 하나도 없으면 예전처럼 커서 모름
  assert.match(inboxTooltip(mailbox({ flags: [] }, { unread: null }), 'b', sourceText, clock), /cursor of this agent is not known/);
  // 셈을 알면 크기 문구는 없어요
  assert.doesNotMatch(inboxTooltip(mailbox(), 'b', sourceText, clock), /size cap/);

  // 보낸 것: outbox·미전달이 상한을 넘으면 «모름»의 까닭을 말해요(플래그 또는 EgChannelOut.tooLarge)
  const outBig = mailbox(
    { flags: ['out-too-large'], channels: [channel({ out: { outbox: 'x-outbox.jsonl', pending: null, cursorKind: 'file', undeliveredTotal: null, undeliveredNew: null, tooLarge: true, recentSent: [] } })] },
    { pendingOut: null, undeliveredNew: null, sentBadge: null },
  );
  const st = sentTooltip(outBig, sourceText, clock);
  assert.match(st, /^Sent — waiting in the outbox: unknown/);
  assert.match(st, /The outbox or undelivered log is over the size cap and was not read\./);
  const outCh = sentTooltip({ ...outBig, flags: [] }, sourceText, clock);
  assert.match(outCh, /over the size cap/);
  assert.doesNotMatch(sentTooltip(mailbox(), sourceText, clock), /size cap/);
});

test('sent tooltip: pending (or memory cursor), undelivered, ladder states, the bridge caveat; no body text', () => {
  const tip = sentTooltip(mailbox({}, { undeliveredNew: 1, sentBadge: 2 }), koT, clock);
  assert.match(tip, /^보낸 것 — outbox 대기 1/);
  assert.match(tip, /미전달: 이 세션에 새로 1\(모두 4\)/);
  assert.ok(tip.includes('  14:05 Report → mark42-agent — 상대 브리지에 닿음'));
  assert.match(tip, /처리했다는 뜻이 아니에요/);
  const mem = mailbox({ channels: [channel({ kind: 'local-bridge', out: { outbox: null, pending: null, cursorKind: 'memory', undeliveredTotal: null, undeliveredNew: null, recentSent: [] } })], recentSent: [] }, { pendingOut: null, undeliveredNew: null, sentBadge: null });
  const m = sentTooltip(mem, koT, clock);
  assert.match(m, /local-bridge는 발신 커서를 메모리에 둬요/);
  assert.doesNotMatch(m, /브리지가 저절로/);
});

test('EG tooltip: seed, tier/pace/edition, toggles with defaults, corporate, plugins, contract line, questions', () => {
  const tip = egTooltip(egStatus(), 'claude', 'proj', koT);
  const lines = tip.split('\n');
  assert.equal(lines[0], 'EstreGenesis — proj');
  assert.equal(lines[1], '시드: v2.7.0 · Compact · ko(출처: .agent/seed_prompt.md)');
  assert.equal(lines[2], '하네스 티어: lean · 페이스: sprint · 판: 모름');
  assert.equal(lines[3], 'Superscalar: auto(기본값) · Speculation: off(기본값) · Subscaler: off(기본값)');
  assert.equal(lines[4], 'Corporate: 안 씀');
  assert.equal(lines[5], '플러그인(Claude Code): constellation 0.3.47');
  assert.equal(lines[6], 'EG 현황 파일이 없어 마커를 직접 읽었어요');
  assert.ok(lines.includes('열린 질문: 2'));
  const c = egStatus({
    adopted: 'presumed',
    edition: { value: 'standard', basis: 'marker', source: 'AGENTS.md', hint: 'egos' },
    contract: { egStatus: 'present', asOf: '2026-12-11T01:00:00Z', writer: 'eg-status@1.0.0', staleSections: ['toggles'], unverifiable: [], staleInputs: [], replaced: ['toggles'] },
    claudePlugins: null,
  });
  const ct = egTooltip(c, 'claude', 'proj', koT);
  assert.match(ct, /^EstreGenesis\(추정/);
  assert.match(ct, /판: standard \(EG OS\)/);
  assert.match(ct, /2026-12-11T01:00:00Z에 eg-status@1\.0\.0이\(가\) 썼어요/);
  assert.match(ct, /현황 파일을 쓴 뒤 바뀐 것: toggles/);
  assert.match(ct, /마커에서 다시 읽은 것: toggles/);
  assert.match(ct, /플러그인\(Claude Code\): 모름/);
});

test('English source text reads naturally', () => {
  const m = buildStripModel({ status: egStatus(), mailbox: mailbox({ flags: ['cursor-unknown'] }, { unread: null }), agent: 'claude', folderName: 'proj', clock }, sourceText);
  assert.equal(m.inbox?.badge, '?');
  assert.equal(m.inbox?.aria, 'Inbox: count unknown');
  assert.match(m.inbox!.title, /^Inbox — mark42-agent on Mark42 board/);
  assert.match(m.inbox!.title, /Count unknown — the cursor of this agent is not known\./);
  assert.equal(m.description, 'v2.7.0 · ✉? · ↗1');
});

test('clock: local HH:MM, --:-- for missing or broken', () => {
  assert.equal(clockOf(null), '--:--');
  assert.equal(clockOf('nope'), '--:--');
  const d = new Date('2026-12-11T14:02:00.000Z');
  assert.equal(clockOf(d.toISOString()), `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`);
});

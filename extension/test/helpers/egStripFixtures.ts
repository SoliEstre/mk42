// EG 띠 시험 공통 자료(egStripFormat·egStrip 시험) — 데몬 eg.status·eg.mailbox 모양
import type { EgChannel, EgMailbox, EgProjectStatus } from '@mark42/protocol';

export function egStatus(over: Partial<EgProjectStatus> = {}): EgProjectStatus {
  return {
    folderPath: 'C:\\dev\\proj',
    folderId: 'f1',
    adopted: 'confirmed',
    adoptedWhy: ['seed-prompt'],
    origin: 'fallback',
    contract: { egStatus: 'absent', asOf: null, writer: null, staleSections: [], unverifiable: [], staleInputs: [], replaced: [] },
    seed: { tier: 'Compact', language: 'ko', version: '2.7.0', date: '2026-10-14', source: '.agent/seed_prompt.md' },
    edition: { value: null, basis: 'unknown', source: null, hint: null },
    harnessTier: { value: 'lean', basis: 'marker', source: 'AGENTS.md#L5' },
    pace: { value: 'sprint', basis: 'marker', source: 'AGENTS.md#L5' },
    toggles: {
      superscalar: { value: 'auto', basis: 'default', source: null, demotedFrom: null },
      speculation: { value: 'off', basis: 'default', source: null },
      subscaler: { value: false, basis: 'default', source: null, family: null, effort: null },
    },
    corporate: { roster: 'absent', resolver: null },
    claudePlugins: [{ name: 'constellation', marketplace: 'estregenesis-plugins', version: '0.3.47', scope: 'user', enabled: true }],
    codexPlugins: null,
    board: {
      declared: 'detected',
      used: true,
      machine: null,
      own: { title: 'Mark42 board', port: 7878, portSource: 'script', portIfUnset: null, bind: '127.0.0.1', exposed: false, primaryAgentId: 'mark42-agent', dir: '.constellation', statePresent: true, seats: [] },
      joins: [],
      targets: [{ id: 'own', kind: 'own', title: 'Mark42 board', origin: 'http://127.0.0.1:7878', role: null, agentId: 'mark42-agent', openable: true, source: 'server-dir' }],
    },
    docs: [],
    openQuestions: 2,
    computedAt: '2026-12-11T05:00:00.000Z',
    ...over,
  };
}

export function channel(over: Partial<EgChannel> = {}): EgChannel {
  return {
    inbox: 'mark42-agent-inbox.log',
    dir: '.constellation',
    kind: 'join-local',
    agentId: 'mark42-agent',
    agentIdSource: 'declared',
    selfKnown: true,
    source: 'hook',
    routed: 'own',
    counted: true,
    semantics: 'since-last-turn-end',
    cursor: 10,
    total: 13,
    unread: 3,
    capped: false,
    rotated: false,
    runaway: false,
    unparsedLarge: 0,
    failedSinceCursor: 0,
    recent: [],
    out: { outbox: 'mark42-agent-outbox.jsonl', pending: 1, cursorKind: 'file', undeliveredTotal: 4, undeliveredNew: 0, recentSent: [] },
    ...over,
  };
}

export function mailbox(over: Partial<EgMailbox> = {}, totals: Partial<EgMailbox['totals']> = {}): EgMailbox {
  return {
    folderPath: 'C:\\dev\\proj',
    sessionId: 'sid',
    participation: 'yes',
    reason: null,
    channels: [channel()],
    totals: { unread: 3, capped: false, failedSinceCursor: 0, pendingOut: 1, undeliveredNew: 0, sentBadge: 1, ...totals },
    recent: [{ name: 'Report', from: 'estregenesis-agent', at: '2026-12-11T14:02:00.000Z', why: 'listed', unread: true }],
    recentSent: [{ name: 'Report', to: 'mark42-agent', at: '2026-12-11T14:05:00.000Z', state: 'bridge-ack' }],
    flags: [],
    computedAt: '2026-12-11T14:06:00.000Z',
    ...over,
  };
}

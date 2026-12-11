// EG 현황 시험용 모델 — 데몬 eg.status 결과 모양(packages/protocol eg.ts)
import type { EgBoardSummary, EgProjectStatus } from '@mark42/protocol';

export function egModel(over: Partial<EgProjectStatus> = {}): EgProjectStatus {
  return {
    folderPath: 'C:\\Dev\\proj',
    folderId: '0123456789abcdef',
    adopted: 'confirmed',
    adoptedWhy: ['seed-prompt'],
    origin: 'contract',
    contract: { egStatus: 'present', asOf: '2026-12-11T09:30:00.000Z', writer: 'egstatus@1.0.0', staleSections: [], unverifiable: [], staleInputs: [], replaced: [] },
    seed: { tier: 'Compact', language: 'Korean', version: 'v2.7.0', date: '2026-10-14', source: '.agent/seed_prompt.md#L1' },
    edition: { value: 'egos', basis: 'marker', source: 'AGENTS.md#L3', hint: null },
    harnessTier: { value: null, basis: 'unknown', source: null },
    pace: { value: 'sprint', basis: 'marker', source: 'AGENTS.md#L5' },
    toggles: {
      superscalar: { value: 'auto', basis: 'default', source: null, demotedFrom: null },
      speculation: { value: 'off', basis: 'default', source: null },
      subscaler: { value: false, basis: 'default', source: null, family: null, effort: null },
    },
    corporate: null,
    claudePlugins: [{ name: 'constellation', marketplace: 'estregenesis-plugins', version: '0.3.47', scope: 'user', enabled: true }],
    codexPlugins: null,
    board: egBoard(),
    docs: [
      { rel: 'AGENTS.md', exists: true },
      { rel: '.agent/rules.md', exists: true },
      { rel: '.agent/decisions.md', exists: false },
    ],
    openQuestions: 2,
    computedAt: '2026-12-11T10:00:00.000Z',
    ...over,
  };
}

export function egBoard(over: Partial<EgBoardSummary> = {}): EgBoardSummary {
  return {
    declared: 'contract',
    used: true,
    machine: 'same',
    own: {
      title: 'Mark42 board',
      port: 27878,
      portSource: 'contract',
      portIfUnset: null,
      bind: '127.0.0.1',
      exposed: false,
      primaryAgentId: 'mk42-main',
      dir: '.constellation',
      statePresent: true,
      seats: [{ agentId: 'mk42-main', bridge: 'running' }],
    },
    joins: [{ id: 'upstream', origin: 'https://eg.example:8443', role: 'peer', agentId: 'mk42', title: 'EG upstream', bridge: 'stopped', dir: null, source: 'contract' }],
    targets: [
      { id: 'own', kind: 'own', title: 'Mark42 board', origin: 'http://127.0.0.1:27878', role: null, agentId: 'mk42-main', openable: true, source: 'contract' },
      { id: 'upstream', kind: 'join', title: 'EG upstream', origin: 'https://eg.example:8443', role: 'peer', agentId: 'mk42', openable: true, source: 'contract' },
    ],
    ...over,
  };
}

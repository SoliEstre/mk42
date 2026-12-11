// 폴더 하나의 EG 현황 계산 — 계약(eg-status.json·board.json)이 있으면 그것이 먼저, 없으면 «지금 바로» 규칙(마커 직접 읽기·보드 탐지).
// 읽기 전용이에요. 프로젝트 폴더에 아무것도 쓰지 않고, 프로브·CLI를 띄우지 않아요. 네트워크는 루프백 whoami(probe일 때만)뿐이에요.
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import type { EgAdopted, EgBoardSummary, EgBoardTarget, EgOwnBoard, EgProjectStatus, EgSeed, EgToggles, EgValue } from '@mark42/protocol';
import { folderIdFor } from '@mark42/protocol/paths';
import { readDigest } from './boardDigest.ts';
import { scanBoards, SERVER_DEFAULT_PORT, type DetectedBoards } from './boardScan.ts';
import { mergedEnabledPlugins, readClaudeSettings } from './claudeSettings.ts';
import {
  checkFreshness,
  machineTagOf,
  readBoardJson,
  readEgStatus,
  type BoardRead,
  type EgStatusContract,
  type Freshness,
} from './contract.ts';
import { listDir, readGuarded, statQuiet } from './fsGuard.ts';
import {
  PACES,
  parseMarkerJson,
  parseSeedComment,
  parseSeedHeader,
  shortToken,
  SPECULATION_MODES,
  SUPERSCALAR_MODES,
  type MarkerJson,
  type SeedMarker,
} from './markers.ts';
import { egPluginsFor } from './plugins.ts';
import { hostPortOf, isLoopbackHost, safeText } from './redact.ts';
import type { WhoamiProber } from './whoami.ts';

export const EG_DOCS = [
  'AGENTS.md',
  '.agent/rules.md',
  '.agent/_coordination/STATE.md',
  '.agent/decisions.md',
  '.agent/requirements.md',
  '.agent/architecture.md',
] as const;

const HEAD_MAX = 64 * 1024;
const MARKER_MAX = 64 * 1024;
const CORPORATE_MAX = 256 * 1024;

export interface FolderStatusDeps {
  claudeDir: string;
  whoami: WhoamiProber;
  now?: () => number;
  hostname?: () => string;
  pidAlive?: (pid: number) => boolean;
}

/** 폴더마다 기억하는 것(직전 정상 계약) */
export interface FolderMemo {
  lastGood?: EgStatusContract;
}

/** 감시·재검증 서명에 쓰는 마커 경로(폴더 상대) */
export const EG_SIGNATURE_PATHS = [
  'AGENTS.md',
  '.agent',
  '.agent/seed_prompt.md',
  '.agent/rules.md',
  '.agent/eg-status.json',
  '.agent/board.json',
  '.agent/superscalar.json',
  '.agent/speculation.json',
  '.agent/subscaler.json',
  '.agent/corporate.json',
  '.agent/_questions/open',
  '.claude/settings.json',
  '.claude/settings.local.json',
] as const;

interface Markers {
  seedPromptExists: boolean;
  seedHeader?: SeedMarker;
  agentsExists: boolean;
  agentsMarker?: SeedMarker;
  rulesExists: boolean;
  rulesMarker?: SeedMarker;
  superscalar: MarkerJson;
  speculation: MarkerJson;
  subscaler: MarkerJson;
  corporate: MarkerJson | { state: 'unreadable' };
}

async function readText(abs: string, max: number, head = false): Promise<{ exists: boolean; text?: string; unreadable?: boolean }> {
  const r = await readGuarded(abs, 'marker', { maxBytes: max, head });
  if (r.ok) return { exists: true, text: r.text };
  if (r.why === 'missing' || r.why === 'not-file') return { exists: false };
  return { exists: true, unreadable: true };
}

async function readMarkers(folder: string): Promise<Markers> {
  const a = (rel: string) => join(folder, ...rel.split('/'));
  const [sp, ag, ru, ss, spc, sub, corp] = await Promise.all([
    readText(a('.agent/seed_prompt.md'), HEAD_MAX, true),
    readText(a('AGENTS.md'), HEAD_MAX, true),
    readText(a('.agent/rules.md'), HEAD_MAX, true),
    readText(a('.agent/superscalar.json'), MARKER_MAX),
    readText(a('.agent/speculation.json'), MARKER_MAX),
    readText(a('.agent/subscaler.json'), MARKER_MAX),
    readText(a('.agent/corporate.json'), CORPORATE_MAX),
  ]);
  const mj = (r: { exists: boolean; text?: string; unreadable?: boolean }): MarkerJson =>
    !r.exists ? { state: 'absent' } : r.unreadable ? { state: 'invalid' } : parseMarkerJson(r.text);
  const out: Markers = {
    seedPromptExists: sp.exists,
    agentsExists: ag.exists,
    rulesExists: ru.exists,
    superscalar: mj(ss),
    speculation: mj(spc),
    subscaler: mj(sub),
    corporate: corp.exists && corp.unreadable ? { state: 'unreadable' } : mj(corp),
  };
  const h = sp.text !== undefined ? parseSeedHeader(sp.text) : undefined;
  if (h) out.seedHeader = h;
  const am = ag.text !== undefined ? parseSeedComment(ag.text, 10) : undefined;
  if (am) out.agentsMarker = am;
  const rm = ru.text !== undefined ? parseSeedComment(ru.text, 10) : undefined;
  if (rm) out.rulesMarker = rm;
  return out;
}

function unknownValue(): EgValue {
  return { value: null, basis: 'unknown', source: null };
}

/** 마커 직접 읽기 — 채택·시드·판·티어·페이스·토글·Corporate */
export function fallbackFromMarkers(m: Markers): {
  adopted: EgAdopted;
  adoptedWhy: string[];
  seed: EgSeed | null;
  edition: EgValue;
  harnessTier: EgValue;
  pace: EgValue;
  toggles: EgToggles;
  corporate: { roster: string | null; resolver: string | null } | null;
} {
  const why: string[] = [];
  if (m.seedPromptExists) why.push('seed-prompt');
  if (m.agentsMarker) why.push('agents-marker');
  if (m.rulesMarker) why.push('rules-marker');
  let adopted: EgAdopted = 'none';
  if (why.length > 0) adopted = 'confirmed';
  else if (m.agentsExists && m.rulesExists) {
    adopted = 'presumed';
    why.push('skeleton');
  }
  const sources: [SeedMarker | undefined, string][] = [
    [m.seedHeader, '.agent/seed_prompt.md'],
    [m.agentsMarker, 'AGENTS.md'],
    [m.rulesMarker, '.agent/rules.md'],
  ];
  let seed: EgSeed | null = null;
  for (const [mk, rel] of sources) {
    if (!mk) continue;
    seed = { tier: mk.tier, language: mk.language, version: mk.version, date: mk.date, source: `${rel}#L${mk.line}` };
    break;
  }
  const fromMarker = (key: 'edition' | 'harnessTier' | 'pace'): EgValue => {
    for (const [mk, rel] of sources) {
      const v = mk?.[key];
      if (!v) continue;
      const source = `${rel}#L${mk!.line}`;
      if (v.value !== null) return { value: v.value, basis: 'marker', source };
      return { value: null, basis: 'invalid', source, ...(v.raw ? { raw: v.raw } : {}) };
    }
    return unknownValue();
  };
  const corpValid = m.corporate.state === 'valid';
  const corpDefaults =
    m.corporate.state === 'valid' && m.corporate.json.defaults && typeof m.corporate.json.defaults === 'object'
      ? (m.corporate.json.defaults as Record<string, unknown>)
      : undefined;
  const CORP = '.agent/corporate.json';
  // pace: Corporate 조직 층(defaults.pace) → 마커 → 모름(부재 기본값 없음)
  let pace: EgValue = unknownValue();
  const dp = corpDefaults?.pace;
  if (typeof dp === 'string' && (PACES as readonly string[]).includes(dp.toLowerCase())) pace = { value: dp.toLowerCase(), basis: 'resolver', source: CORP };
  else pace = fromMarker('pace');
  // 토글: 마커가 먼저, 깨진 마커는 invalid(기본값으로 보고하지 않아요), 없으면 로스터에 따라 default·resolver·unknown
  const absentRule = (name: 'superscalar' | 'subscaler', def: () => EgValue): EgValue => {
    if (m.corporate.state === 'absent') return def();
    if (!corpValid) return unknownValue();
    const v = corpDefaults?.[name];
    if (v === undefined) return def();
    if (name === 'superscalar') {
      const mode = typeof v === 'string' ? v : v && typeof v === 'object' ? (v as Record<string, unknown>).mode : undefined;
      return typeof mode === 'string' && (SUPERSCALAR_MODES as readonly string[]).includes(mode)
        ? { value: mode, basis: 'resolver', source: CORP }
        : { value: null, basis: 'invalid', source: CORP };
    }
    return def();
  };
  const ssMarker = m.superscalar;
  let superscalar: EgToggles['superscalar'];
  if (ssMarker.state === 'valid') {
    const mode = ssMarker.json.mode;
    const demotedFrom = ssMarker.json.autoDemotedFrom === 'always' ? 'always' : null;
    superscalar =
      typeof mode === 'string' && (SUPERSCALAR_MODES as readonly string[]).includes(mode)
        ? { value: mode, basis: 'marker', source: '.agent/superscalar.json', demotedFrom }
        : { value: null, basis: 'invalid', source: '.agent/superscalar.json', demotedFrom: null };
  } else if (ssMarker.state === 'invalid') superscalar = { value: null, basis: 'invalid', source: '.agent/superscalar.json', demotedFrom: null };
  else superscalar = { ...absentRule('superscalar', () => ({ value: 'auto', basis: 'default', source: null })), demotedFrom: null };
  let speculation: EgValue;
  if (m.speculation.state === 'valid') {
    const mode = m.speculation.json.mode;
    speculation =
      typeof mode === 'string' && (SPECULATION_MODES as readonly string[]).includes(mode)
        ? { value: mode, basis: 'marker', source: '.agent/speculation.json' }
        : { value: null, basis: 'invalid', source: '.agent/speculation.json' };
  } else if (m.speculation.state === 'invalid') speculation = { value: null, basis: 'invalid', source: '.agent/speculation.json' };
  else speculation = { value: 'off', basis: 'default', source: null };
  let subscaler: EgToggles['subscaler'];
  if (m.subscaler.state === 'valid') {
    const j = m.subscaler.json;
    const family = shortToken(j.family) ?? shortToken(j.pair);
    const on = j.on;
    subscaler =
      on === undefined || typeof on === 'boolean'
        ? { value: typeof on === 'boolean' ? on : null, basis: 'marker', source: '.agent/subscaler.json', family, effort: shortToken(j.effort) }
        : { value: null, basis: 'invalid', source: '.agent/subscaler.json', family: null, effort: null };
  } else if (m.subscaler.state === 'invalid') subscaler = { value: null, basis: 'invalid', source: '.agent/subscaler.json', family: null, effort: null };
  else {
    const v = absentRule('subscaler', () => ({ value: null, basis: 'default', source: null }));
    const d = corpDefaults?.subscaler;
    const on = typeof d === 'boolean' ? d : d && typeof d === 'object' ? (d as Record<string, unknown>).on : undefined;
    if (v.basis === 'default' && corpValid && typeof on === 'boolean') subscaler = { value: on, basis: 'resolver', source: CORP, family: null, effort: null };
    else subscaler = { value: v.basis === 'default' ? false : null, basis: v.basis, source: v.source, family: null, effort: null };
  }
  const corporate =
    m.corporate.state === 'absent'
      ? { roster: 'absent', resolver: null }
      : { roster: m.corporate.state === 'valid' ? 'present' : m.corporate.state === 'unreadable' ? 'unreadable' : 'invalid', resolver: null };
  return {
    adopted,
    adoptedWhy: why,
    seed,
    edition: fromMarker('edition'),
    harnessTier: fromMarker('harnessTier'),
    pace,
    toggles: { superscalar, speculation, subscaler },
    corporate,
  };
}

// ---- 보드 요약

function machineOf(read: Extract<BoardRead, { state: 'present' }>, host: string): 'same' | 'other' | 'unknown' {
  if (!read.machineTag) return 'unknown';
  return read.machineTag === machineTagOf(host) ? 'same' : 'other';
}

function openability(origin: string | null, localOnly: boolean, machine: 'same' | 'other' | 'unknown' | null): Pick<EgBoardTarget, 'openable' | 'reason'> {
  if (!origin) return { openable: false, reason: 'no-url' };
  const hp = hostPortOf(origin);
  const loopback = hp ? isLoopbackHost(hp.host) : false;
  if ((loopback || localOnly) && machine !== null && machine !== 'same')
    return { openable: false, reason: machine === 'other' ? 'other-machine' : 'unverified-machine' };
  return { openable: true };
}

/** 계약 board.json → 요약 */
export async function boardFromContract(folder: string, read: Extract<BoardRead, { state: 'present' }>, host: string): Promise<EgBoardSummary> {
  const machine = machineOf(read, host);
  const targets: EgBoardTarget[] = [];
  let own: EgOwnBoard | null = null;
  if (read.own) {
    const o = read.own;
    const port = o.port ?? hostPortOf(o.url)?.port ?? null;
    let statePresent: boolean | null = null;
    if (o.statePath && machine === 'same') statePresent = (await statQuiet(join(folder, ...o.statePath.split('/'))))?.isFile() ?? false;
    own = {
      title: o.title,
      port,
      portSource: port !== null ? 'contract' : null,
      portIfUnset: null,
      bind: o.bind,
      exposed: o.exposed,
      primaryAgentId: o.primaryAgentId,
      dir: o.statePath ? (dirname(o.statePath) === '.' ? '.' : safeText(dirname(o.statePath), 256)) : null,
      statePresent,
      seats: [],
    };
    targets.push({ id: 'own', kind: 'own', title: o.title, origin: o.url, role: null, agentId: o.primaryAgentId, source: 'contract', ...openability(o.url, false, machine) });
  }
  const joins = read.joins.map((j) => ({
    id: j.id,
    origin: j.url,
    role: j.role,
    agentId: j.agentId,
    title: j.title,
    bridge: 'unknown' as const,
    dir: null,
    source: 'contract' as const,
  }));
  for (const j of read.joins)
    targets.push({ id: j.id, kind: 'join', title: j.title, origin: j.url, role: j.role, agentId: j.agentId, source: 'contract', ...openability(j.url, j.role === 'local', machine) });
  const used = own !== null || joins.length > 0;
  return { declared: used ? 'contract' : 'contract-none', used, machine, own, joins, targets };
}

/** 탐지 → 요약(«추정») */
export async function boardFromDetection(det: DetectedBoards): Promise<EgBoardSummary> {
  const targets: EgBoardTarget[] = [];
  let own: EgOwnBoard | null = null;
  const d = det.own[0];
  if (d) {
    const statePresent = (await statQuiet(join(d.dirAbs, 'state.json')))?.isFile() ?? false;
    own = {
      title: d.title,
      port: d.port,
      portSource: d.port !== null ? 'script' : null,
      portIfUnset: d.port === null ? SERVER_DEFAULT_PORT : null,
      bind: null,
      exposed: null,
      primaryAgentId: null,
      dir: safeText(d.dirRel, 256), // 폴더 이름(readdir)은 무엇이든 될 수 있어 IPC로는 가려요
      statePresent,
      seats: d.seats,
    };
    const origin = d.port !== null ? `http://localhost:${d.port}` : null;
    targets.push({ id: 'own', kind: 'own', title: d.title, origin, role: null, agentId: null, source: 'server-dir', ...openability(origin, false, null) });
  }
  const joins = det.joins.map((j) => ({ id: j.id, origin: j.origin, role: j.role, agentId: j.agentId, title: null, bridge: j.bridge, dir: safeText(j.dirRel, 256), source: j.source }));
  for (const j of det.joins)
    targets.push({ id: j.id, kind: 'join', title: null, origin: j.origin, role: j.role, agentId: j.agentId, source: j.source, ...openability(j.origin, false, null) });
  const used = own !== null || joins.length > 0 ? true : det.complete ? false : null;
  return { declared: used ? 'detected' : det.complete ? 'none-detected' : 'unknown', used, machine: null, own, joins, targets };
}

/** 자기 보드(이 기계)의 루프백 포트·state.json — probe·digest 대상. 없으면 undefined */
function ownLocal(folder: string, board: EgBoardSummary, read: BoardRead, det: DetectedBoards | undefined): { port: number | null; statePath: string | null } | undefined {
  if (!board.own) return undefined;
  if (read.state === 'present' && read.own) {
    if (board.machine !== 'same') return undefined;
    const hp = hostPortOf(read.own.url);
    const port = hp && isLoopbackHost(hp.host) ? hp.port : null;
    return { port, statePath: read.own.statePath ? join(folder, ...read.own.statePath.split('/')) : null };
  }
  const d = det?.own[0];
  if (!d) return undefined;
  return { port: d.port, statePath: join(d.dirAbs, 'state.json') };
}

export interface FolderStatusResult {
  status: EgProjectStatus;
  /** 탐지 결과(채널 규칙이 다시 써요) — 계약 보드면 undefined일 수 있어요 */
  detected?: DetectedBoards;
}

export async function computeFolderStatus(folder: string, deps: FolderStatusDeps, memo: FolderMemo, opts: { probe?: boolean } = {}): Promise<FolderStatusResult> {
  const now = deps.now ?? Date.now;
  const host = (deps.hostname ?? hostname)();
  const [markers, egs, boardRead, settings] = await Promise.all([
    readMarkers(folder),
    readEgStatus(folder),
    readBoardJson(folder),
    readClaudeSettings(folder, deps.claudeDir).catch(() => []),
  ]);
  const fb = fallbackFromMarkers(markers);
  const claudePlugins = await egPluginsFor(folder, deps.claudeDir, mergedEnabledPlugins(settings)).catch(() => null);
  const editionHint = claudePlugins?.some((p) => p.marketplace === 'eg-os') ? 'egos' : null;

  // 계약
  let contract: EgStatusContract | undefined;
  let egStatus: EgProjectStatus['contract']['egStatus'] = 'absent';
  if (egs.state === 'present') {
    contract = egs.contract;
    memo.lastGood = egs.contract;
    egStatus = 'present';
  } else if (egs.state === 'invalid') {
    if (memo.lastGood) {
      contract = memo.lastGood;
      egStatus = 'last-good';
    } else egStatus = 'invalid';
  } else if (egs.state === 'newer-schema') egStatus = 'newer-schema';
  else memo.lastGood = undefined;

  let fresh: Freshness = { staleSections: [], unverifiable: [], staleInputs: [] };
  if (contract) fresh = await checkFreshness(folder, contract);
  const stale = new Set(fresh.staleSections);
  const replaced: string[] = [];
  const mark = <T extends EgValue<unknown>>(v: T, section: string): T => (stale.has(section) ? { ...v, stale: true } : v);

  let adopted = fb.adopted;
  let adoptedWhy = fb.adoptedWhy;
  let seed = fb.seed;
  let edition = fb.edition;
  let harnessTier = fb.harnessTier;
  let pace = fb.pace;
  let toggles = fb.toggles;
  let corporate = fb.corporate;
  if (contract) {
    // 계약이 있으면 빠진 칸·null은 «모름»이에요(스키마: Missing field, null = not known) — 마커 값을 계약 값처럼 내보내지 않아요.
    // 예외 둘: adopted는 «모름» 어휘가 없어 마커 판정으로 두되 adoptedWhy가 'contract'가 아니에요. 낡은 토글은 마커를 직접 읽고 replaced에 적어요.
    if (contract.adopted) {
      adopted = contract.adopted;
      adoptedWhy = ['contract'];
    }
    seed = contract.seed ?? null;
    edition = mark(contract.edition, 'edition');
    harnessTier = mark(contract.harnessTier, 'harnessTier');
    pace = mark(contract.pace, 'pace');
    if (contract.toggles && !stale.has('toggles')) toggles = contract.toggles;
    else if (contract.toggles) replaced.push('toggles'); // 낡은 토글은 마커를 직접 읽은 값으로 바꿔요
    else
      toggles = {
        superscalar: { ...unknownValue(), demotedFrom: null },
        speculation: unknownValue(),
        subscaler: { value: null, basis: 'unknown', source: null, family: null, effort: null },
      };
    corporate = contract.corporate;
  }

  // 보드
  let detected: DetectedBoards | undefined;
  let board: EgBoardSummary;
  if (boardRead.state === 'present') board = await boardFromContract(folder, boardRead, host);
  else {
    detected = await scanBoards(folder, deps.pidAlive ? { pidAlive: deps.pidAlive } : {});
    board = await boardFromDetection(detected);
    if (boardRead.state === 'distrusted') {
      // 선언을 믿을 수 없으면 탐지한 보드도 열지 않아요 — 편집 창(openableTargets)·띠·허브가 모두 «못 열어요»로 맞춰요
      board.declared = 'distrusted';
      board.targets = board.targets.map((tg) => ({ ...tg, openable: false }));
    }
  }
  const local = ownLocal(folder, board, boardRead, detected);
  if (local && board.own) {
    if (local.port !== null) {
      const live = opts.probe ? await deps.whoami.probe(local.port) : deps.whoami.cached(local.port);
      if (live) board.own.live = live;
    }
    if (opts.probe && local.statePath) {
      const digest = await readDigest(local.statePath);
      if (digest) board.own.digest = digest;
    }
  }

  // 문서·열린 질문
  const docs = await Promise.all(
    EG_DOCS.map(async (rel) => ({ rel, exists: (await statQuiet(join(folder, ...rel.split('/'))))?.isFile() ?? false })),
  );
  const open = await listDir(join(folder, '.agent', '_questions', 'open'), 2000);
  const openQuestions = open ? open.filter((e) => e.file && /\.md$/i.test(e.name) && e.name.toLowerCase() !== 'readme.md').length : null;

  const status: EgProjectStatus = {
    folderPath: folder,
    folderId: folderIdFor(folder),
    adopted,
    adoptedWhy,
    origin: contract ? 'contract' : 'fallback',
    contract: {
      egStatus,
      asOf: contract?.asOf ?? null,
      writer: contract?.writer ?? null,
      staleSections: fresh.staleSections,
      unverifiable: fresh.unverifiable,
      staleInputs: fresh.staleInputs,
      replaced,
    },
    seed,
    edition: { ...edition, hint: editionHint },
    harnessTier,
    pace,
    toggles,
    corporate,
    claudePlugins,
    codexPlugins: null,
    board,
    docs,
    openQuestions,
    computedAt: new Date(now()).toISOString(),
  };
  return { status, ...(detected ? { detected } : {}) };
}

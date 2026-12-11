// EG 계약 파일 읽기 — `.agent/eg-status.json`(v1)·`.agent/board.json`(v1). 프로젝트 루트에서만 읽어요(위로 올라가며 찾지 않아요).
// 소비자 규칙: 파일 없음 = 계약 없음 · null = 모름 · 모르는 필드는 무시 · 모르는 enum 값은 «모름(원문)» · 스키마 불일치로 통째로 거절하지 않아요.
// 신선도는 inputs[]로만 재요(asOf는 표시만): 크기·mtime이 다르면 그 파일만 다시 해시해 다르면 «낡음».
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { EgAdopted, EgBasis, EgSeed, EgValue } from '@mark42/protocol';
import { isAllowed, readGuarded, statQuiet } from './fsGuard.ts';
import { HARNESS_TIERS, PACES, SEED_LANGUAGES, SEED_TIERS, shortToken, SPECULATION_MODES, SUPERSCALAR_MODES } from './markers.ts';
import { isOrigin, looksSecret, safeText, safeToken } from './redact.ts';

export const EG_STATUS_REL = '.agent/eg-status.json';
export const BOARD_REL = '.agent/board.json';
const EG_STATUS_MAX = 256 * 1024;
const BOARD_MAX = 64 * 1024;
const BASES: readonly EgBasis[] = ['marker', 'resolver', 'default', 'invalid', 'unknown'];
export const EG_SECTIONS = ['adopted', 'seed', 'edition', 'harnessTier', 'pace', 'toggles', 'corporate', 'boards'] as const;

/** 프로젝트 상대 경로(+선택 #L줄) — 절대·~·드라이브·..·역슬래시 금지 */
const LOCATOR_RE = /^(?![/~])(?![A-Za-z]:)(?!.*(^|\/)\.\.(\/|$))[^\\:#]+(#L[1-9][0-9]{0,5})?$/;
const REL_RE = /^(?![/~])(?![A-Za-z]:)(?!.*(^|\/)\.\.(\/|$))[^\\:#]+$/;

/** 표시용 출처(IPC로 나가요) — 모양을 본 뒤 safeText(키 모양 가림·제어 문자 제거) */
export function locator(v: unknown): string | null {
  return typeof v === 'string' && v.length <= 262 && LOCATOR_RE.test(v) ? safeText(v, 262) : null;
}
export function relPath(v: unknown): string | null {
  return typeof v === 'string' && v.length <= 256 && REL_RE.test(v) ? v : null;
}

/** {value,basis,source} 관대하게 — 모르는 basis → unknown, invalid·unknown이면 value null, 어휘 밖 값 → value null·raw */
export function sourced(v: unknown, vocab?: readonly string[], ci = false): EgValue {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { value: null, basis: 'unknown', source: null };
  const o = v as Record<string, unknown>;
  const basis: EgBasis = typeof o.basis === 'string' && (BASES as readonly string[]).includes(o.basis) ? (o.basis as EgBasis) : 'unknown';
  const source = locator(o.source);
  if (basis === 'invalid' || basis === 'unknown') return { value: null, basis, source };
  const raw = o.value;
  if (raw === null || raw === undefined) return { value: null, basis, source };
  if (typeof raw !== 'string') return { value: null, basis: 'unknown', source, raw: safeText(String(raw), 40) ?? '?' };
  if (vocab) {
    const hit = vocab.find((x) => (ci ? x.toLowerCase() === raw.toLowerCase() : x === raw));
    if (!hit) return { value: null, basis: 'unknown', source, raw: safeText(raw, 40) ?? '?' };
    return { value: hit, basis, source };
  }
  const s = safeText(raw, 64);
  return { value: s, basis, source };
}

function sourcedBool(v: unknown): EgValue<boolean> {
  // sourced()는 문자열이 아닌 값을 basis 'unknown'으로 돌려서(문자열 칸용), 불리언 칸은 basis·source만 같은 규칙으로 따로 읽어요
  //   — 그대로 쓰면 계약의 subscaler {value:false, basis:'default'}가 «모름»이 돼요(2026-12-11 /egstatus 실파일로 발견)
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { value: null, basis: 'unknown', source: null };
  const o = v as Record<string, unknown>;
  const base = { basis: (typeof o.basis === 'string' && (BASES as readonly string[]).includes(o.basis) ? o.basis : 'unknown') as EgBasis, source: locator(o.source) };
  const raw = o.value;
  if (base.basis === 'invalid' || base.basis === 'unknown') return { value: null, basis: base.basis, source: base.source };
  if (typeof raw === 'boolean' || raw === null || raw === undefined) return { value: typeof raw === 'boolean' ? raw : null, basis: base.basis, source: base.source };
  return { value: null, basis: 'unknown', source: base.source, raw: safeText(String(raw), 40) ?? '?' };
}

export interface EgStatusInput {
  path: string;
  state: 'present' | 'absent' | 'unreadable' | 'other';
  range: string;
  size: number | null;
  mtimeMs: number | null;
  sha256: string | null;
  feeds: string[];
}

export interface EgStatusContract {
  asOf: string | null;
  writer: string | null;
  adopted: EgAdopted | null;
  seed: EgSeed | null | undefined;
  edition: EgValue;
  harnessTier: EgValue;
  pace: EgValue;
  toggles: {
    superscalar: EgValue & { demotedFrom: string | null };
    speculation: EgValue;
    subscaler: EgValue<boolean> & { family: string | null; effort: string | null };
  } | null;
  corporate: { roster: string | null; resolver: string | null } | null;
  inputs: EgStatusInput[];
}

export type EgStatusRead =
  | { state: 'absent' }
  | { state: 'newer-schema' }
  | { state: 'invalid' }
  | { state: 'present'; contract: EgStatusContract; sig: string };

function openEnum(v: unknown): string | null {
  return typeof v === 'string' && /^[A-Za-z][A-Za-z0-9-]{0,23}$/.test(v) ? v : null;
}

/** 파싱된 JSON → 계약(관대하게). schema가 1이 아니면 undefined(부른 쪽이 newer-schema·invalid를 정해요) */
export function parseEgStatus(j: unknown): EgStatusContract | 'newer-schema' | undefined {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return undefined;
  const o = j as Record<string, unknown>;
  if (typeof o.schema !== 'number' || !Number.isInteger(o.schema)) return undefined;
  if (o.schema > 1) return 'newer-schema';
  if (o.schema !== 1) return undefined;
  const w = o.writer;
  let writer: string | null = null;
  if (w && typeof w === 'object') {
    const n = safeToken((w as Record<string, unknown>).name, 64);
    const v = safeToken((w as Record<string, unknown>).version, 32);
    writer = n ? (v ? `${n}@${v}` : n) : null;
  }
  const adopted = o.adopted === 'confirmed' || o.adopted === 'presumed' || o.adopted === 'none' ? o.adopted : null;
  let seed: EgSeed | null | undefined;
  if (o.seed === null) seed = null;
  else if (o.seed && typeof o.seed === 'object') {
    const s = o.seed as Record<string, unknown>;
    const inVocab = (x: unknown, vocab: readonly string[]) => (typeof x === 'string' && vocab.includes(x) ? x : null);
    seed = {
      tier: inVocab(s.tier, SEED_TIERS),
      language: inVocab(s.language, SEED_LANGUAGES),
      version: typeof s.version === 'string' && /^v\d+\.\d+\.\d+$/.test(s.version) ? s.version : null,
      date: typeof s.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.date) ? s.date : null,
      source: locator(s.source),
    };
  }
  const edition = sourced(o.edition);
  if (edition.value !== null && !/^(\d{4}\.\d{2}\.\d+|none)$/.test(edition.value)) {
    edition.raw = edition.value.slice(0, 40);
    edition.value = null;
    edition.basis = 'unknown';
  }
  let toggles: EgStatusContract['toggles'] = null;
  if (o.toggles && typeof o.toggles === 'object' && !Array.isArray(o.toggles)) {
    const t = o.toggles as Record<string, unknown>;
    const ss = t.superscalar as Record<string, unknown> | undefined;
    const sub = t.subscaler as Record<string, unknown> | undefined;
    toggles = {
      superscalar: { ...sourced(t.superscalar, SUPERSCALAR_MODES), demotedFrom: ss && ss.demotedFrom === 'always' ? 'always' : null },
      speculation: sourced(t.speculation, SPECULATION_MODES),
      subscaler: {
        ...sourcedBool(t.subscaler),
        family: sub && typeof sub === 'object' ? shortToken(sub.family) : null,
        effort: sub && typeof sub === 'object' ? shortToken(sub.effort) : null,
      },
    };
  }
  let corporate: EgStatusContract['corporate'] = null;
  if (o.corporate && typeof o.corporate === 'object') {
    const c = o.corporate as Record<string, unknown>;
    corporate = { roster: openEnum(c.roster), resolver: openEnum(c.resolver) };
  }
  const inputs: EgStatusInput[] = [];
  if (Array.isArray(o.inputs)) {
    for (const x of o.inputs.slice(0, 64)) {
      if (!x || typeof x !== 'object') continue;
      const i = x as Record<string, unknown>;
      const path = relPath(i.path);
      if (!path) continue;
      const state = i.state === 'present' || i.state === 'absent' || i.state === 'unreadable' ? i.state : 'other';
      const range = typeof i.range === 'string' && /^(file|head:[1-9][0-9]{0,3})$/.test(i.range) ? i.range : 'file';
      const feeds = Array.isArray(i.feeds) ? i.feeds.filter((f): f is string => typeof f === 'string' && (EG_SECTIONS as readonly string[]).includes(f)) : [];
      inputs.push({
        path,
        state,
        range,
        size: typeof i.size === 'number' && Number.isInteger(i.size) && i.size >= 0 ? i.size : null,
        mtimeMs: typeof i.mtimeMs === 'number' && Number.isFinite(i.mtimeMs) ? Math.trunc(i.mtimeMs) : null,
        sha256: typeof i.sha256 === 'string' && /^[0-9a-f]{64}$/.test(i.sha256) ? i.sha256 : null,
        feeds,
      });
    }
  }
  const asOf = typeof o.asOf === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(o.asOf) ? o.asOf : null;
  return {
    asOf,
    writer,
    adopted,
    seed,
    edition,
    harnessTier: sourced(o.harnessTier, HARNESS_TIERS),
    pace: sourced(o.pace, PACES, true),
    toggles,
    corporate,
    inputs,
  };
}

export async function readEgStatus(folder: string): Promise<EgStatusRead> {
  const r = await readGuarded(join(folder, '.agent', 'eg-status.json'), 'marker', { maxBytes: EG_STATUS_MAX });
  if (!r.ok) return r.why === 'missing' ? { state: 'absent' } : { state: 'invalid' };
  let j: unknown;
  try {
    j = JSON.parse(r.text.replace(/^\uFEFF/, ''));
  } catch {
    return { state: 'invalid' };
  }
  const c = parseEgStatus(j);
  if (c === 'newer-schema') return { state: 'newer-schema' };
  if (!c) return { state: 'invalid' };
  return { state: 'present', contract: c, sig: `${r.size}:${r.mtimeMs}` };
}

// ---- 신선도(inputs[])

/** 해시 규약: BOM 빼고 CRLF→LF. file = 전체, head:N = '\n'로 나눈 앞 N개를 '\n'로 이음 */
export function normalizedHash(text: string, range: string): string {
  let s = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const m = /^head:(\d+)$/.exec(range);
  if (m) s = s.split('\n').slice(0, Number(m[1])).join('\n');
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

export interface Freshness {
  staleSections: string[];
  unverifiable: string[];
  staleInputs: string[];
}

/** inputs[]마다 다시 재요. 허용 목록(마커) 밖 입력은 열지 않고 «검증 불가»예요 */
export async function checkFreshness(folder: string, c: EgStatusContract): Promise<Freshness> {
  const stale = new Set<string>();
  const unverifiable = new Set<string>();
  const staleInputs: string[] = [];
  const asOfMs = c.asOf ? Date.parse(c.asOf) : NaN;
  for (const inp of c.inputs) {
    const abs = join(folder, ...inp.path.split('/'));
    const mark = (set: Set<string>) => {
      for (const f of inp.feeds) set.add(f);
    };
    const st = await statQuiet(abs);
    let isStale = false;
    let unknown = false;
    if (inp.state === 'absent') isStale = st !== undefined;
    else if (inp.state === 'present') {
      if (!st || !st.isFile()) isStale = true;
      else {
        const size = Number(st.size);
        const mtime = Math.trunc(Number(st.mtimeMs));
        const fast = inp.size === size && inp.mtimeMs === mtime && Number.isFinite(asOfMs) && mtime < asOfMs - 2000;
        if (!fast) {
          if (!inp.sha256 || !isAllowed(abs, 'marker')) unknown = true;
          else {
            const head = inp.range.startsWith('head:');
            const r = await readGuarded(abs, 'marker', { maxBytes: head ? 256 * 1024 : 1024 * 1024, head });
            if (!r.ok) unknown = true;
            else if (head && r.truncated && r.text.split('\n').length <= Number(inp.range.slice(5))) unknown = true;
            else isStale = normalizedHash(r.text, inp.range) !== inp.sha256;
          }
        }
      }
    } else if (inp.state === 'unreadable') {
      if (!st) isStale = true;
      else if (!isAllowed(abs, 'marker')) unknown = true;
      else {
        const r = await readGuarded(abs, 'marker', { maxBytes: 1024 * 1024 });
        if (r.ok) isStale = true;
        else unknown = true;
      }
    } else unknown = true;
    if (isStale) {
      mark(stale);
      staleInputs.push(safeText(inp.path, 256) ?? '?'); // 경로는 파일 접근에 원문 그대로 쓰고, IPC로는 가려서 내보내요
    } else if (unknown) mark(unverifiable);
  }
  return { staleSections: [...stale], unverifiable: [...unverifiable].filter((s) => !stale.has(s)), staleInputs };
}

// ---- board.json

export interface OwnDecl {
  boardId: string | null;
  title: string | null;
  port: number | null;
  url: string | null;
  exposed: boolean | null;
  bind: string | null;
  primaryAgentId: string | null;
  statePath: string | null;
}
export interface JoinDecl {
  id: string;
  url: string | null;
  role: string | null;
  agentId: string | null;
  title: string | null;
}
export type BoardRead =
  | { state: 'absent' }
  | { state: 'unreadable'; why: 'parse' | 'kind' | 'newer-schema' | 'shape' | 'io' }
  | { state: 'distrusted' }
  | { state: 'present'; machineTag: string | null; own: OwnDecl | null; joins: JoinDecl[] };

/** board.json v1 machineTag 식 — sha256('eg-machine-tag/1:' + 소문자 hostname) 앞 16 hex */
export function machineTagOf(host: string = hostname()): string {
  return createHash('sha256').update(`eg-machine-tag/1:${host.toLowerCase()}`, 'utf8').digest('hex').slice(0, 16);
}

export function parseBoardJson(text: string): BoardRead {
  if (looksSecret(text)) return { state: 'distrusted' };
  let j: unknown;
  try {
    j = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return { state: 'unreadable', why: 'parse' };
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { state: 'unreadable', why: 'shape' };
  const o = j as Record<string, unknown>;
  if (o.kind !== 'eg-board-declaration') return { state: 'unreadable', why: 'kind' };
  if (typeof o.schema !== 'number' || !Number.isInteger(o.schema) || o.schema < 1) return { state: 'unreadable', why: 'shape' };
  if (o.schema > 1) return { state: 'unreadable', why: 'newer-schema' };
  if (!('own' in o) || !Array.isArray(o.joins)) return { state: 'unreadable', why: 'shape' };
  const machineTag = typeof o.machineTag === 'string' && /^[0-9a-f]{16}$/.test(o.machineTag) ? o.machineTag : null;
  let own: OwnDecl | null = null;
  if (o.own !== null) {
    if (!o.own || typeof o.own !== 'object' || Array.isArray(o.own)) return { state: 'unreadable', why: 'shape' };
    const w = o.own as Record<string, unknown>;
    own = {
      boardId: safeToken(w.boardId, 64),
      title: safeText(w.title, 120),
      port: typeof w.port === 'number' && Number.isInteger(w.port) && w.port >= 1 && w.port <= 65535 ? w.port : null,
      url: isOrigin(w.url) ? w.url : null,
      exposed: typeof w.exposed === 'boolean' ? w.exposed : null,
      bind: safeToken(w.bind, 64),
      primaryAgentId: safeToken(w.primaryAgentId, 128),
      statePath: relPath(w.statePath),
    };
  }
  const joins: JoinDecl[] = [];
  const seen = new Set<string>();
  for (const x of o.joins.slice(0, 16)) {
    if (!x || typeof x !== 'object') continue;
    const w = x as Record<string, unknown>;
    if (typeof w.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,31}$/.test(w.id) || w.id === 'own' || seen.has(w.id)) continue;
    seen.add(w.id);
    joins.push({
      id: w.id,
      url: isOrigin(w.url) ? w.url : null,
      role: typeof w.role === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(w.role) ? w.role : null,
      agentId: safeToken(w.agentId, 128),
      title: safeText(w.title, 80),
    });
  }
  return { state: 'present', machineTag, own, joins };
}

export async function readBoardJson(folder: string): Promise<BoardRead> {
  const r = await readGuarded(join(folder, '.agent', 'board.json'), 'marker', { maxBytes: BOARD_MAX });
  if (!r.ok) return r.why === 'missing' ? { state: 'absent' } : { state: 'unreadable', why: 'io' };
  return parseBoardJson(r.text);
}

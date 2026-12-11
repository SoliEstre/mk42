// EG 마커 파서(순수) — 시드 헤더·시드 마커 주석(HTML 주석)과 토글 마커 JSON. 산문은 파싱하지 않아요(조용히 틀려요).
// 시드 헤더: `<!-- seed-tier: Compact; language: Korean; version: v2.7.0; date: 2026-10-14 -->`(seed_prompt.md 3행)
// AGENTS.md 마커 실측 4형식 + 앞으로의 문법(`<!-- eg-seed: tier=…; language=…; version=vX.Y.Z; edition=…; harness-tier=…; pace=… -->`)을 같이 받아요.
import { safeText } from './redact.ts';

export const SEED_TIERS = ['Master', 'Lite', 'Compact'] as const;
export const SEED_LANGUAGES = ['English', 'Korean'] as const;
export const HARNESS_TIERS = ['seed', 'lean', 'active', 'resident'] as const;
export const PACES = ['cautious', 'proactive', 'burst', 'sprint'] as const;
export const SUPERSCALAR_MODES = ['always', 'auto', 'off'] as const;
export const SPECULATION_MODES = ['off', 'auto', 'on', 'always'] as const;

const EDITION_RE = /^(\d{4}\.\d{2}\.\d+|none)$/;
const VERSION_RE = /\bv\d+\.\d+\.\d+\b/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 마커 칸 하나 — present = 키가 있었음(어휘 밖이면 value null, raw에 원문) */
export interface MarkerValue {
  value: string | null;
  raw: string | null;
}

export interface SeedMarker {
  /** 1부터 — source `파일#L줄` */
  line: number;
  tier: string | null;
  language: string | null;
  version: string | null;
  date: string | null;
  edition?: MarkerValue;
  harnessTier?: MarkerValue;
  pace?: MarkerValue;
}

function splitLines(text: string): string[] {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
}

/** 주석 본문에서 k=v·k: v 쌍 */
function pairs(body: string): Map<string, string> {
  const kv = new Map<string, string>();
  for (const seg of body.split(/[;·|]/)) {
    const eqs = [...seg.matchAll(/([A-Za-z][\w-]*)\s*=\s*("[^"]*"|'[^']*'|[^\s;]+)/g)];
    if (eqs.length > 0) {
      for (const m of eqs) {
        const k = m[1]!.toLowerCase();
        if (!kv.has(k)) kv.set(k, m[2]!.replace(/^["']|["']$/g, ''));
      }
      continue;
    }
    const m = /^\s*([A-Za-z][\w -]*?)\s*:\s*(.+?)\s*$/.exec(seg);
    if (m) {
      const k = m[1]!.trim().toLowerCase();
      if (!kv.has(k)) kv.set(k, m[2]!);
    }
  }
  return kv;
}

/** 경계 없이 붙은 키 모양(`31mck-…`) — redact의 KEY_RE는 낱말 경계가 있어야 해서 여기서 먼저 가려요(raw는 진단용이라 더 가려도 괜찮아요) */
const LOOSE_KEY_RE = /((?:ck|lk|pk|uk|sk)-)[A-Za-z0-9_-]{6,}/gi;

/** 어휘 밖 값의 원문 — IPC로 나가요(EgValue.raw). 제어 문자 빼고, 키 모양 가리고, 40자 */
function rawOf(r: string): string {
  return safeText(r.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(LOOSE_KEY_RE, '$1<redacted>'), 40) ?? '?';
}

function pick<T extends string>(raw: string | undefined, vocab: readonly T[], ci = false): MarkerValue | undefined {
  if (raw === undefined) return undefined;
  const r = raw.trim();
  const hit = vocab.find((v) => (ci ? v.toLowerCase() === r.toLowerCase() : v === r));
  return { value: hit ?? null, raw: hit ? null : rawOf(r) };
}

/** 시드 마커 주석(HTML 주석, seed|eg-seed|seed-tier를 담은 것)을 앞 maxLines줄에서 찾아요. 없으면 undefined */
export function parseSeedComment(text: string, maxLines: number): SeedMarker | undefined {
  const lines = splitLines(text).slice(0, maxLines);
  for (let i = 0; i < lines.length; i++) {
    for (const m of lines[i]!.matchAll(/<!--([\s\S]*?)-->/g)) {
      const body = m[1]!;
      if (!/\b(seed|eg-seed|seed-tier)\b/i.test(body)) continue;
      return parseMarkerBody(body, i + 1);
    }
  }
  return undefined;
}

function parseMarkerBody(body: string, line: number): SeedMarker {
  const kv = pairs(body);
  const tierSrc = kv.get('tier') ?? kv.get('seed-tier') ?? body;
  const tier = SEED_TIERS.find((t) => new RegExp(`\\b${t}\\b`).test(tierSrc)) ?? null;
  const verSrc = kv.get('version') ?? '';
  const version = (VERSION_RE.exec(verSrc) ?? VERSION_RE.exec(kv.get('seed-tier') ?? '') ?? VERSION_RE.exec(body))?.[0] ?? null;
  const langRaw = kv.get('language');
  const language = langRaw ? (SEED_LANGUAGES.find((l) => l === langRaw.trim()) ?? null) : null;
  const dateRaw = kv.get('date')?.trim();
  const date = dateRaw && DATE_RE.test(dateRaw) ? dateRaw : null;
  const out: SeedMarker = { line, tier, language, version, date };
  // edition: `edition=<id|none>` 또는 `EG OS edition <id>`
  const edKv = kv.get('edition');
  const edProse = /EG\s*OS\s+edition\s+(\S+)/i.exec(body)?.[1];
  const edRaw = edKv ?? edProse;
  if (edRaw !== undefined) {
    const r = edRaw.trim().replace(/[.,]$/, '');
    out.edition = EDITION_RE.test(r) ? { value: r, raw: null } : { value: null, raw: rawOf(r) };
  }
  const ht = pick(kv.get('harness-tier') ?? kv.get('harnesstier'), HARNESS_TIERS);
  if (ht) out.harnessTier = ht;
  const pace = pick(kv.get('pace'), PACES, true);
  if (pace) out.pace = pace;
  return out;
}

/** 시드 헤더(seed_prompt.md 앞 5줄) — parseSeedComment와 같은 주석 규칙 */
export function parseSeedHeader(text: string): SeedMarker | undefined {
  return parseSeedComment(text, 5);
}

// ---- 토글 마커(.agent/*.json)

export type MarkerJson = { state: 'absent' } | { state: 'invalid' } | { state: 'valid'; json: Record<string, unknown> };

export function parseMarkerJson(text: string | undefined): MarkerJson {
  if (text === undefined) return { state: 'absent' };
  try {
    const j = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (!j || typeof j !== 'object' || Array.isArray(j)) return { state: 'invalid' };
    return { state: 'valid', json: j as Record<string, unknown> };
  } catch {
    return { state: 'invalid' };
  }
}

/** 짧은 토큰(family·effort) */
export function shortToken(v: unknown): string | null {
  return typeof v === 'string' && /^[A-Za-z0-9._-]{1,32}$/.test(v) ? v : null;
}

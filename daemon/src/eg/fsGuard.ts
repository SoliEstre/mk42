// EG 읽기 길목 — 열어도 되는 파일만 «허용 목록»으로 열어요(거부 목록은 이미 한 번 빠뜨린 적이 있어요: ws-keys.json·observer.*.local.json·uplink…).
// eg/** 의 파일 내용 읽기는 모두 여기를 지나요. stat·readdir(존재 확인)은 내용이 아니라서 막지 않아요.
// 시험은 setOpenSpy로 «무엇을 열려고 했는지»를 모두 봐요 — 허용 목록 밖 파일은 열지 않아요(시도도 spy에 남아요).
import { promises as fsp, realpathSync, type BigIntStats } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';

/** 왜 여는지 — 목적마다 열 수 있는 이름이 달라요 */
export type ReadPurpose = 'marker' | 'plugins' | 'settings' | 'board' | 'channel' | 'registry';

/** 무엇을 해도 열지 않는 이름(키·자격증명·운영자·푸시 구독·피드백 원문) — 허용 목록보다 먼저 봐요 */
const DENY_NAMES =
  /^(key\.json|ws-keys\.json|access\.json|operators\.json|\.vapid\.json|\.push-subs\.json|collab\.key|feedback\.jsonl|\.credentials\.json|credentials\.json|auth\.secret)$/i;
const DENY_PATTERNS: RegExp[] = [/^uplink/i, /\.key$/i, /\.pem$/i, /\.env$/i, /^\.env(\.|$)/i, /secret/i, /token/i, /password/i];
const DENY_SEGMENTS = new Set(['local-keys', '.secrets']);

const MARKER_IN_AGENT = /^(seed_prompt\.md|rules\.md|eg-status\.json|board\.json|superscalar\.json|speculation\.json|subscaler\.json|corporate\.json)$/;

/** 목적별 허용 이름(기본 이름 + 부모 폴더 이름) */
function allowedFor(purpose: ReadPurpose, base: string, parent: string): boolean {
  switch (purpose) {
    case 'marker':
      return base === 'AGENTS.md' || (parent === '.agent' && MARKER_IN_AGENT.test(base));
    case 'plugins':
      return base === 'installed_plugins.json' && parent === 'plugins';
    case 'settings':
      return base === 'settings.json' || base === 'settings.local.json';
    case 'board':
      return base === 'backends.json' || base === 'state.json' || base === 'collab.host' || /\.pid$/i.test(base) || /\.(ps1|sh|cmd|bat)$/i.test(base);
    case 'channel':
      return base === '.agent-sessions.json' || /\.(log|jsonl)$/i.test(base) || /cursor/i.test(base);
    case 'registry':
      // probe 레지스트리 — 이름은 AGENT_SESSIONS_PATH가 정해요(.agent-sessions.json이 아닐 수 있어요). 거부 목록·*.local.json 거부는 먼저 지나요
      return base === '.agent-sessions.json' || /\.json$/i.test(base);
  }
}

/** Claude 대화 원문·세션 자리 — 설정 값이 어디를 가리키든 이 안은 열지 않아요(~/.claude/projects·sessions) */
function underClaudePrivate(segs: string[]): boolean {
  for (let i = 0; i + 1 < segs.length; i++) {
    if (segs[i]!.toLowerCase() !== '.claude') continue;
    const next = segs[i + 1]!.toLowerCase();
    if (next === 'projects' || next === 'sessions') return true;
  }
  return false;
}

/** 더 막을 뿌리(CLAUDE_CONFIG_DIR 등 claudeDir이 .claude가 아닐 때의 projects·sessions) — 서비스가 넣어요 */
const privateRoots = new Set<string>();
const rootKey = (p: string) => {
  const r = resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
};
export function addPrivateRoots(roots: readonly string[]): void {
  for (const r of roots) {
    if (!r) continue;
    privateRoots.add(rootKey(r));
    // 진짜 경로도 막아요 — 8.3 짧은 이름·정션·링크로 된 CLAUDE_CONFIG_DIR(~/.claude)도 열기 직전 realpath와 맞아야 해요
    const real = realRoot(r);
    if (real) privateRoots.add(rootKey(real));
  }
  while (privateRoots.size > 64) privateRoots.delete(privateRoots.values().next().value!);
}
/** 뿌리의 진짜 경로 — 아직 없으면 부모를 풀어 이름을 붙여요(없으면 undefined) */
function realRoot(p: string): string | undefined {
  try {
    return realpathSync.native(p);
  } catch {
    try {
      return resolve(realpathSync.native(dirname(resolve(p))), basename(resolve(p)));
    } catch {
      return undefined;
    }
  }
}
function underPrivateRoot(absPath: string): boolean {
  if (privateRoots.size === 0) return false;
  const k = rootKey(absPath);
  for (const r of privateRoots) if (k === r || k.startsWith(r.endsWith(sep) ? r : r + sep)) return true;
  return false;
}

/** 거부 쪽만 — 거부 이름·거부 폴더·Claude 대화/세션 자리. 진짜 경로(realpath)에도 그대로 걸어요 */
function denied(absPath: string, purpose: ReadPurpose): boolean {
  const base = basename(absPath);
  if (!base) return true;
  if (DENY_NAMES.test(base)) return true;
  if (DENY_PATTERNS.some((re) => re.test(base))) return true;
  // *.local.json은 비밀 급(observer.*.local.json·seats-off.local.json 등) — Claude 로컬 설정만 예외(좁은 추출, U1)
  if (/\.local\.json$/i.test(base) && !(purpose === 'settings' && base === 'settings.local.json')) return true;
  const segs = absPath.split(/[\\/]+/);
  if (segs.some((s) => DENY_SEGMENTS.has(s.toLowerCase()))) return true;
  return underClaudePrivate(segs) || underPrivateRoot(absPath);
}

/** 열어도 되는지 — 거부 이름·거부 폴더가 먼저, 그다음 목적별 허용 목록 */
export function isAllowed(absPath: string, purpose: ReadPurpose): boolean {
  if (denied(absPath, purpose)) return false;
  return allowedFor(purpose, basename(absPath), basename(dirname(absPath)));
}

/**
 * 진짜 경로로 거부 쪽을 다시 봐요 — 8.3 짧은 이름(CLAUDE~1)·중간 폴더 정션/심볼릭 링크로 거부 자리를 돌아가지 못하게요.
 * 허용 목록(이름·부모 이름)은 부른 경로로 이미 봤어요(.agent가 정션이어도 마커를 읽을 수 있게) — 대신 마지막 칸 이름이 진짜 경로와 같아야 해요(8.3 별칭 거부). 열 진짜 경로를 돌려주고, 못 풀었거나 거부면 그 이유(missing·error·denied)를 돌려줘요.
 * realpath와 open 사이의 짧은 틈(TOCTOU)은 남아요 — Node는 열린 핸들의 최종 경로를 이식성 있게 주지 않아요
 */
async function realAllowed(absPath: string, purpose: ReadPurpose): Promise<string | 'missing' | 'denied' | 'error'> {
  let real: string;
  try {
    real = await fsp.realpath(absPath);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'error';
  }
  // 마지막 칸 이름이 바뀌었으면 8.3 별칭이에요(마지막 칸 링크는 lstat이 이미 뺐어요) — TRANSC~1.LOG가 transcript.logs를 'channel' 허용 목록에 태우지 못하게 거부해요.
  // 허용 목록을 진짜 경로로 다시 걸지 않는 건 대소문자(AGENTS.md ↔ 디스크의 agents.md)와 .agent 정션(부모 이름)을 지키려는 거예요
  const ci = process.platform === 'win32' || process.platform === 'darwin';
  const sameLeaf = ci ? basename(real).toLowerCase() === basename(absPath).toLowerCase() : basename(real) === basename(absPath);
  const ok = sameLeaf && !denied(real, purpose) && !denied(absPath, purpose);
  if (!ok || rootKey(real) !== rootKey(absPath)) note(real, purpose, ok);
  return ok ? real : 'denied';
}

/**
 * 심볼릭 링크 마커(AGENTS.md → 다른 자리) — 링크 대상도 거부 목록을 지나고 허용 목록에 들어야 따라가요.
 * AGENTS.md ↔ CLAUDE.md 짝 링크는 흔해서 AGENTS.md 링크의 대상 이름 CLAUDE.md도 받아요
 */
export function linkTargetAllowed(link: string, real: string, purpose: ReadPurpose): boolean {
  if (purpose !== 'marker') return false;
  if (isAllowed(real, purpose)) return true;
  if (basename(link) !== 'AGENTS.md' || basename(real) !== 'CLAUDE.md') return false;
  const segs = real.split(/[\\/]+/);
  return !segs.some((s) => DENY_SEGMENTS.has(s.toLowerCase())) && !underClaudePrivate(segs) && !underPrivateRoot(real);
}

export interface OpenAttempt {
  path: string;
  purpose: ReadPurpose;
  allowed: boolean;
}
let spy: ((a: OpenAttempt) => void) | undefined;

/** 시험용 — 모든 열기 시도를 봐요(없애려면 undefined) */
export function setOpenSpy(fn: ((a: OpenAttempt) => void) | undefined): void {
  spy = fn;
}

export type ReadResult =
  | { ok: true; text: string; size: number; mtimeMs: number; ino: bigint; truncated: boolean }
  | { ok: false; why: 'missing' | 'not-file' | 'too-large' | 'denied' | 'error' };

export interface ReadOpts {
  /** 이보다 크면 too-large(head가 아니면) */
  maxBytes: number;
  /** 앞쪽 maxBytes만 읽어요(마커 머리말) — 크기 상한 없이 */
  head?: boolean;
}

/** lstat — 심볼릭 링크 파일은 따라가지 않아요(다른 자리의 비밀 파일을 가리킬 수 있어요). 'link' = 링크 */
async function lstatFile(p: string): Promise<BigIntStats | 'missing' | 'not-file' | 'link' | 'error'> {
  try {
    const st = await fsp.lstat(p, { bigint: true });
    if (st.isSymbolicLink()) return 'link';
    if (!st.isFile()) return 'not-file';
    return st;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'error';
  }
}

/**
 * 링크를 풀어도 되면 대상 경로·stat, 아니면 이유. 깨진 링크 = missing, 허용 밖 대상 = denied(«있지만 못 읽음»)
 */
async function followLink(link: string, purpose: ReadPurpose): Promise<{ real: string; st: BigIntStats } | 'missing' | 'denied' | 'error'> {
  let real: string;
  try {
    real = await fsp.realpath(link);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'error';
  }
  const ok = linkTargetAllowed(link, real, purpose);
  note(real, purpose, ok);
  if (!ok) return 'denied';
  const st = await lstatFile(real);
  if (st === 'link' || st === 'not-file') return 'denied';
  if (typeof st === 'string') return st;
  return { real, st };
}

function note(path: string, purpose: ReadPurpose, allowed: boolean): void {
  try {
    spy?.({ path, purpose, allowed });
  } catch {
    // spy 오류는 읽기를 멈추지 않아요
  }
}

/** 허용 목록을 지나야 읽어요. 텍스트(UTF-8)로 돌려줘요 */
export async function readGuarded(absPath: string, purpose: ReadPurpose, o: ReadOpts): Promise<ReadResult> {
  const allowed = isAllowed(absPath, purpose);
  note(absPath, purpose, allowed);
  if (!allowed) return { ok: false, why: 'denied' };
  let st = await lstatFile(absPath);
  let target = absPath;
  if (st === 'link') {
    // 마커만 링크를 따라가요(대상도 허용 목록) — 그 밖 목적은 링크 = not-file(있지만 따라가지 않아요)
    if (purpose !== 'marker') return { ok: false, why: 'not-file' };
    const f = await followLink(absPath, purpose);
    if (typeof f === 'string') return { ok: false, why: f };
    st = f.st;
    target = f.real;
  }
  if (typeof st === 'string') return { ok: false, why: st };
  if (target === absPath) {
    // 링크가 아닌 파일도 중간 폴더(8.3 이름·정션)를 풀어 다시 봐요 — 링크 쪽은 followLink가 이미 realpath를 봤어요
    const r = await realAllowed(absPath, purpose);
    if (r === 'missing' || r === 'denied' || r === 'error') return { ok: false, why: r };
    target = r;
  }
  const size = Number(st.size);
  if (!o.head && size > o.maxBytes) return { ok: false, why: 'too-large' };
  let fh: fsp.FileHandle | undefined;
  try {
    fh = await fsp.open(target, 'r');
    const want = Math.min(size, o.maxBytes);
    const buf = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const { bytesRead } = await fh.read(buf, got, want - got, got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    return { ok: true, text: buf.subarray(0, got).toString('utf8'), size, mtimeMs: Number(st.mtimeMs), ino: st.ino, truncated: size > got };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { ok: false, why: code === 'ENOENT' ? 'missing' : 'error' };
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

/** 줄 꼬리 읽기용 — 허용 목록을 지난 파일만 열어 FileHandle을 줘요(닫기는 부른 쪽) */
export async function openGuarded(absPath: string, purpose: ReadPurpose): Promise<fsp.FileHandle | undefined> {
  const allowed = isAllowed(absPath, purpose);
  note(absPath, purpose, allowed);
  if (!allowed) return undefined;
  const st = await lstatFile(absPath);
  if (typeof st === 'string') return undefined; // 링크도 따라가지 않아요
  const r = await realAllowed(absPath, purpose); // 중간 폴더(8.3 이름·정션)를 풀어 다시 봐요
  if (r === 'missing' || r === 'denied' || r === 'error') return undefined;
  try {
    return await fsp.open(r, 'r');
  } catch {
    return undefined;
  }
}

/** 존재·크기·시각(내용을 열지 않아요). 없으면 undefined */
export async function statQuiet(p: string): Promise<BigIntStats | undefined> {
  try {
    return await fsp.stat(p, { bigint: true });
  } catch {
    return undefined;
  }
}

/** lstat(심볼릭 링크를 따라가지 않아요). 없으면 undefined */
export async function lstatQuiet(p: string): Promise<BigIntStats | undefined> {
  try {
    return await fsp.lstat(p, { bigint: true });
  } catch {
    return undefined;
  }
}

/** 이름 목록(존재 확인용) — 상한 limit개, 실패하면 undefined */
export async function listDir(dir: string, limit = 500): Promise<{ name: string; dir: boolean; file: boolean; link: boolean }[] | undefined> {
  try {
    const out: { name: string; dir: boolean; file: boolean; link: boolean }[] = [];
    const d = await fsp.opendir(dir);
    try {
      for await (const e of d) {
        out.push({ name: e.name, dir: e.isDirectory(), file: e.isFile(), link: e.isSymbolicLink() });
        if (out.length >= limit) break;
      }
    } finally {
      await d.close().catch(() => undefined);
    }
    return out;
  } catch {
    return undefined;
  }
}

/** 로그용 — 경로 대신 이름만(내용·전체 경로를 남기지 않아요) */
export function logName(p: string): string {
  return basename(p) || p.split(sep).pop() || '?';
}

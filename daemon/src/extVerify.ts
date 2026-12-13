// 갤러리 확장 검증. 에이전트 확장의 갤러리(Open VSX) 판을 깔기 전에 같은 버전의 기준 해시(공식 판)와 파일별 sha256을 비교해요 —
// 갤러리 판이 바뀌었으면(악성 빌드 보고가 있었어요) 깔기 전에 걸러요. 후보 VSIX는 시험 폴더에 깔아 해시하고, 설치기가 package.json에
// 넣는 `__metadata`는 빼고 비교해요. 기준 해시를 어디서 얻는지는 판(edition)이 정해요(agentUpdates.ts ReferenceSource).
import { createHash } from 'node:crypto';
import { createReadStream, promises as fsp } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { defaultRun, resolveCliScript, type RunFn } from './extensions.ts';
import { errMsg, type Logger } from './log.ts';

const STAGE_TIMEOUT_MS = 10 * 60_000;

/** 파일 경로(`/`로) → sha256 hex */
export type TreeHashes = Record<string, string>;

export type TreeComparison = { same: true } | { same: false; differ: string[]; missing: string[]; extra: string[] };

/** 정식 파일 해시와 절대 같아질 수 없는 표식 — 일반 파일·폴더가 아닌 항목(심볼릭 링크·정션 등)을 «다름/남음» 으로 드러내요 */
export const NOT_A_FILE = 'not-a-regular-file';

/**
 * 설치된 확장 폴더의 파일별 해시. package.json은 `__metadata`(설치 시각 등)를 뺀 정규화 JSON으로 해시해요.
 * 링크·정션처럼 일반 파일도 폴더도 아닌 항목은 따라가지 않고 NOT_A_FILE 로 적어요(건너뛰면 대조에서 보이지 않아요).
 * 결과는 프로토타입 없는 객체 — `__proto__`·`toString` 같은 이름의 파일도 빠지지 않게.
 */
export async function hashTree(root: string): Promise<TreeHashes> {
  const out: TreeHashes = Object.create(null) as TreeHashes;
  const walk = async (dir: string): Promise<void> => {
    for (const d of await fsp.readdir(dir, { withFileTypes: true })) {
      const p = join(dir, d.name);
      const rel = relative(root, p).split(sep).join('/');
      if (d.isSymbolicLink()) out[rel] = NOT_A_FILE;
      else if (d.isDirectory()) await walk(p);
      else if (d.isFile()) out[rel] = rel === 'package.json' ? await hashManifest(p) : await hashFile(p);
      else out[rel] = NOT_A_FILE;
    }
  };
  await walk(root);
  return out;
}

async function hashFile(p: string): Promise<string> {
  const h = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    createReadStream(p)
      .on('data', (c) => h.update(c))
      .on('end', resolve)
      .on('error', reject);
  });
  return h.digest('hex');
}

async function hashManifest(p: string): Promise<string> {
  return createHash('sha256').update(normalizeManifestText(await fsp.readFile(p, 'utf8'))).digest('hex');
}

/**
 * hashTree가 package.json을 해시하는 글자 — `__metadata`(설치기가 넣는 값)를 뺀 키 정렬 JSON. JSON이 아니면 그대로.
 * 해시 목록 만들기(운영자 도구)가 같은 규칙으로 두 판의 package.json을 견줄 때도 써요.
 */
export function normalizeManifestText(raw: string): string {
  try {
    const j = JSON.parse(raw) as Record<string, unknown>;
    delete j.__metadata;
    return stableStringify(j);
  } catch {
    return raw;
  }
}

/**
 * 깔린 확장 폴더의 실제 대상 플랫폼 — `.vsixmanifest`의 `<Identity … TargetPlatform="…">`. 없으면(범용 판·파일 없음) 'universal'.
 * package.json `__metadata.targetPlatform`은 VSIX로 깐 확장에서 "undefined"(글자)로 적혀 있고, 폴더 이름도 VSIX 설치에서는
 * 플랫폼 꼬리가 빠져서(`openai.chatgpt-26.1209.41427`) 믿을 수 없어요.
 */
export async function vsixTargetPlatform(root: string): Promise<string> {
  let text: string;
  try {
    text = await fsp.readFile(join(root, '.vsixmanifest'), 'utf8');
  } catch {
    return 'universal';
  }
  const identity = /<Identity\b[^>]*>/i.exec(text)?.[0];
  return (identity && /\bTargetPlatform="([a-z0-9-]+)"/i.exec(identity)?.[1]?.toLowerCase()) || 'universal';
}

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

/**
 * 깔린 확장 폴더의 «실행하며 생기는 바이트코드 캐시» 파일과 그 스크립트.
 * Claude Code의 시작 스크립트(start.js)는 `extension.<Electron 판|none>-<Node 판>-<아키텍처>.compiled`(쓰는 중에는 `….compiled.<pid>`)를
 * V8 cachedData로 **extension.js 대신 실행**해요 — 해시를 믿을 수 없는 실행 코드라서 «무시» 하면 안 돼요. 부른 쪽(깔린 판 대조)은
 * 이 PC에서 만든 캐시(cacheOrigin — 설치 시각 기준)만 격리 폴더로 옮기고 대조하고, 꾸러미에 들어 있던 듯한 캐시는 «다름» 으로 두고
 * 증거로 남겨요(다음 시작 때 검증된 extension.js에서 다시 만들어져요 — 시작이 한 번 조금 느려질 뿐). 2026-12-10, 재부팅 뒤
 * «깔린 판이 다름» 오탐의 원인이었어요(검토 wf_4b801a18-0cd·wf_a5048e55-379·wf_1a90d458-d21).
 * 한계: 꾸민 코드가 이미 실행됐다면 자기 흔적을 지울 수 있어요 — 깔린 판 대조는 «최선의 이상 신호» 이고, 진짜 관문은 깔기 전 후보 대조예요.
 * 기준에 없는 항목 가운데, 기준에 있는 스크립트 `<b>.js`에 대해 이름이 `<b>.<…>.compiled` 또는 `<b>.<…>.compiled.<숫자>`인 일반 파일만.
 * 갤러리 후보(깔기 전 시험 폴더) 대조에는 쓰지 않아요 — 받은 꾸러미에 든 같은 꼴의 파일은 그대로 «남는 파일» 로 막혀요.
 */
export function runtimeCacheFiles(reference: TreeHashes, installed: TreeHashes): { file: string; script: string }[] {
  const bases = Object.keys(reference)
    .filter((k) => k.endsWith('.js'))
    .map((k) => k.slice(0, -3))
    .sort((a, b) => b.length - a.length); // 긴 이름부터(`chunk.1.js` 가 `chunk.js` 보다 먼저)
  const out: { file: string; script: string }[] = [];
  for (const k of Object.keys(installed)) {
    if (Object.hasOwn(reference, k) || installed[k] === NOT_A_FILE) continue;
    const b = bases.find((x) => k.startsWith(`${x}.`) && /^[^/]+\.compiled(?:\.\d+)?$/.test(k.slice(x.length + 1)));
    if (b !== undefined) out.push({ file: k, script: `${b}.js` });
  }
  return out;
}

/**
 * 설치기가 풀기를 다 마친 «뒤에» package.json 에 적는 설치 시각(`__metadata.installedTimestamp`, ms). 꾸러미(VSIX)는 이 값을 정할 수 없어요
 * (설치기가 자기 값으로 덮어써요). 없거나 숫자가 아니면 undefined.
 */
export async function installedTimestamp(dir: string): Promise<number | undefined> {
  try {
    const j = JSON.parse(await fsp.readFile(join(dir, 'package.json'), 'utf8')) as { __metadata?: { installedTimestamp?: unknown } };
    const t = j.__metadata?.installedTimestamp;
    return typeof t === 'number' && Number.isFinite(t) ? t : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 이 캐시가 «이 PC에서 실행하며 만든 것» 인지 «꾸러미에 들어 있던 것» 인지 가려요. 기준은 설치 시각(installedTimestamp):
 * 꾸러미의 파일은 풀 때 만들어지니 늘 설치 시각보다 «앞» 이에요(검토 wf_1a90d458-d21 실측 — 꾸러미에 빈 항목을 잔뜩 넣어
 * 캐시를 스크립트보다 27초 늦게 풀어도 설치 시각은 그보다 더 늦어져요). 실행하며 만든 캐시는 불러온 뒤(start.js는 20초 뒤)에 써요.
 * 그래서 설치 시각보다 minDelayMs 이상 늦게 만들어졌을 때만 'local'. 설치 시각이 없으면 'package'(믿지 않아요).
 * 캐시가 그새 사라졌거나 잠겨 있으면 'gone'(실행 중인 창이 바꿔 쓰는 중 — 다시 해시해요). 그 밖에 읽지 못하면 'package'.
 * 참고: 확장 폴더를 통째로 복사해 옮겨도 캐시의 만든 시각은 원래 설치 시각보다 늦어서 'local' 이에요.
 */
export async function cacheOrigin(dir: string, cache: string, installedAtMs: number | undefined, minDelayMs: number): Promise<'local' | 'package' | 'gone'> {
  let c;
  try {
    c = await fsp.stat(join(dir, ...cache.split('/')));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'EPERM' || code === 'EBUSY' ? 'gone' : 'package';
  }
  if (installedAtMs === undefined || !c.isFile()) return 'package';
  return c.birthtimeMs >= installedAtMs + minDelayMs ? 'local' : 'package';
}

/**
 * 지우는 대신 데몬 자리의 격리 폴더로 옮겨요 — 판단이 틀렸어도 바이트가 남게. 가장 최근 keep개만 두고 나머지는 지워요.
 * 옮기지 못하면(다른 드라이브 등) 복사한 뒤 지우고, 그것도 안 되면 throw.
 */
export async function quarantineFile(src: string, quarantineDir: string, name: string, keep = 5): Promise<string> {
  await fsp.mkdir(quarantineDir, { recursive: true });
  const dest = join(quarantineDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${name.replace(/[\\/:*?"<>|]/g, '_')}`);
  try {
    await fsp.rename(src, dest);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
    await fsp.copyFile(src, dest);
    await fsp.rm(src, { force: true });
  }
  const all = (await fsp.readdir(quarantineDir)).sort(); // 이름 앞이 시각이라 정렬 = 시간 순
  for (const old of all.slice(0, Math.max(0, all.length - keep))) await fsp.rm(join(quarantineDir, old), { force: true }).catch(() => undefined);
  return dest;
}

/** 지우기 전에 남길 기록(이름·크기·sha256·만든 시각) — 지운 뒤에도 무엇이었는지 알 수 있게 */
export async function describeFile(path: string): Promise<string> {
  try {
    const st = await fsp.stat(path);
    return `${st.size} B, sha256 ${(await hashFile(path)).slice(0, 16)}…, created ${new Date(st.birthtimeMs).toISOString()}`;
  } catch (e) {
    return `unreadable (${errMsg(e)})`;
  }
}

export function compareTrees(reference: TreeHashes, candidate: TreeHashes): TreeComparison {
  const differ: string[] = [];
  const missing: string[] = [];
  for (const [k, h] of Object.entries(reference)) {
    if (!Object.hasOwn(candidate, k)) missing.push(k);
    // 링크·정션은 가리키는 곳을 모르니 기준에 같은 자리의 링크가 있어도 «같다» 고 하지 않아요
    else if (candidate[k] !== h || h === NOT_A_FILE) differ.push(k);
  }
  const extra = Object.keys(candidate).filter((k) => !Object.hasOwn(reference, k));
  return differ.length || missing.length || extra.length ? { same: false, differ, missing, extra } : { same: true };
}

export interface StageInstallOptions {
  /** 깔 때 쓸 앱(Code.exe 또는 Mk42.exe) */
  exe: string;
  /** `--install-extension` 인자: `<id>@<버전>`(갤러리) 또는 VSIX 경로 */
  installArg: string;
  id: string;
  /** 시험 폴더를 만들 곳(끝나면 지워요) */
  workDir: string;
  env: NodeJS.ProcessEnv;
  run?: RunFn;
  log?: Logger;
  /** 해시한 뒤 시험 폴더를 지우기 전에 그 확장 폴더를 더 살펴볼 때(해시 목록 만들기가 package.json·.vsixmanifest를 꺼내요) */
  inspect?: (root: string) => Promise<void>;
}

/** 시험 설치 결과 — platform은 깔린 폴더의 .vsixmanifest가 말하는 실제 대상 플랫폼(범용이면 universal) */
export interface StagedExtension {
  id?: string;
  version: string;
  platform: string;
  files: TreeHashes;
}

/**
 * 시험 폴더(user-data·extensions 따로)에 깔고 그 확장 폴더의 해시를 돌려줘요. 평소 프로필·Mk42 확장 폴더는 건드리지 않아요.
 * 깔리지 않았으면 throw.
 */
export async function stageInstallAndHash(o: StageInstallOptions): Promise<StagedExtension> {
  const cli = await resolveCliScript(o.exe);
  if (!cli) throw new Error(`no cli.js next to ${o.exe}`);
  const dir = join(o.workDir, `stage-${process.pid}-${Date.now().toString(36)}`);
  const ud = join(dir, 'ud');
  const ext = join(dir, 'ext');
  await fsp.mkdir(ud, { recursive: true });
  await fsp.mkdir(ext, { recursive: true });
  try {
    const r = await (o.run ?? defaultRun)(
      o.exe,
      // 공유 저장소·에이전트 플러그인도 시험 폴더로(Daemon/005 — 평소 ~/.vscode-shared를 열지 않게)
      [cli, '--user-data-dir', ud, '--extensions-dir', ext, '--shared-data-dir', join(dir, 'shared'), '--agent-plugins-dir', join(dir, 'plugins'), '--install-extension', o.installArg, '--force'],
      { ...o.env, ELECTRON_RUN_AS_NODE: '1' },
      STAGE_TIMEOUT_MS,
    );
    const prefix = `${o.id.toLowerCase()}-`;
    const folder = (await fsp.readdir(ext, { withFileTypes: true })).find((d) => d.isDirectory() && d.name.toLowerCase().startsWith(prefix));
    if (!folder) throw new Error(`not installed (exit ${r.code ?? 'killed'}): ${r.output.trim().slice(-300)}`);
    const root = join(ext, folder.name);
    // 폴더 이름이 아니라 그 안의 package.json으로 ID·버전을 확인해요
    let id: string | undefined;
    let version = /^(\d+(?:\.\d+)*)/.exec(folder.name.slice(prefix.length))?.[1] ?? '?';
    try {
      const pj = JSON.parse(await fsp.readFile(join(root, 'package.json'), 'utf8')) as { publisher?: unknown; name?: unknown; version?: unknown };
      if (typeof pj.publisher === 'string' && typeof pj.name === 'string') id = `${pj.publisher}.${pj.name}`;
      if (typeof pj.version === 'string') version = pj.version;
    } catch {
      // 없으면 폴더 이름으로
    }
    const platform = await vsixTargetPlatform(root);
    const files = await hashTree(root);
    await o.inspect?.(root);
    return { id, version, platform, files };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch((e) => o.log?.warn(`verify: ${dir} not removed (${errMsg(e)})`));
  }
}

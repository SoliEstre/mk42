// Windows 아키텍처(x64·arm64) — 빌드·공개판 앱·설치 패키지가 함께 쓰는 순수 도우미(Build/010, ARM64는 시험판).
// - 인자: --arch x64|arm64(기본 x64), 앱 폴더 이름 VSCode-win32-<arch>, 통합 창 게시 프로필 win-<arch>
// - PE 머신 형식: x64 0x8664, arm64 0xAA64 — 패키지에 담기 전에 Mk42.exe·node.exe·mk42-hub.exe와 앱 폴더의 .exe·.dll·.node를 확인해요
// - Node 실행기(arm64): nodejs.org의 win-arm64/node.exe를 받아 같은 릴리스의 SHASUMS256.txt와, repo에 고정한 sha256(build/upstream.json
//   nodeWinArm64 — node 판과 함께 바꿔요) 둘 다와 맞을 때만 써요(맞지 않거나 못 받으면 실패). SHASUMS256.txt만으로는 같은 출처라 깨진 파일만 막고
//   털린 미러·CDN은 못 막아서, repo에 적어 둔 값을 신뢰 기준으로 더해요(검토 2026-12-13)
// - 설치 마법사: ISCC /DArch=<arch>, 설치 파일 이름 Mk42-Setup-<버전>[-arm64].exe, 패키지 폴더 Mk42-<버전>[-arm64]
// - 명령: node build/scripts/arch.mjs check-app <앱 폴더> <x64|arm64> — Mk42.exe와 PE 파일 아키텍처 확인(build.ps1 끝에서)
// - 구성 요소 버전: arm64는 runtime·daemon·app 버전 폴더 이름에 -arm64를 붙여요 — 같은 PC에서 x64 ↔ arm64로 바꿔 깔 때
//   설치 엔진이 «같은 버전 폴더인데 내용이 다름»으로 멈추지 않게(엔진은 버전 폴더를 덮어쓰지 않아요)
import { createHash } from 'node:crypto';
import { installerName, packageDirName as packageDirNameOf } from './update-files.mjs';
import { existsSync, promises as fsp } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ARCHES = /** @type {const} */ (['x64', 'arm64']);
export const DEFAULT_ARCH = 'x64';
/** 사용자에게 보이는 이름 — arm64는 기기 시험 없이 내는 시험판이에요 */
export const ARCH_LABEL = { x64: 'x64', arm64: 'ARM64 (preview)' };
export const ARCH_LABEL_KO = { x64: 'x64', arm64: 'ARM64 (시험판)' };

/** `--arch` 값 → 'x64' | 'arm64'. 없으면 x64. 대소문자·amd64·aarch64 별칭은 받아요 */
export function parseArch(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_ARCH;
  const v = String(value).trim().toLowerCase();
  if (v === 'x64' || v === 'amd64' || v === 'x86_64') return 'x64';
  if (v === 'arm64' || v === 'aarch64') return 'arm64';
  throw new Error(`unsupported --arch ${JSON.stringify(value)} — use x64 or arm64`);
}

/** argv에서 `--arch <값>`(또는 `--arch=<값>`) — 값이 빠졌으면 실패 */
export function archFromArgv(argv = process.argv) {
  const eq = argv.find((a) => a.startsWith('--arch='));
  if (eq) return parseArch(eq.slice('--arch='.length));
  const i = argv.indexOf('--arch');
  if (i < 0) return DEFAULT_ARCH;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith('--')) throw new Error('--arch needs a value (x64 or arm64)');
  return parseArch(v);
}

/** 업스트림 gulp가 만드는 앱 폴더 이름 */
export const appBuildDirName = (arch) => `VSCode-win32-${parseArch(arch)}`;
/** 통합 창 dotnet publish 프로필(hub-host/src/Mark42.Hub/Properties/PublishProfiles/<이름>.pubxml)·런타임 ID */
export const hubRuntimeId = (arch) => `win-${parseArch(arch)}`;
/** Node 배포본 폴더 이름(https://nodejs.org/dist/v<판>/<이름>/node.exe) */
export const nodeDistPlatform = (arch) => `win-${parseArch(arch)}`;

/** 패키지 폴더 이름 — x64는 예전 그대로(이름 규칙은 update-files.mjs 한 곳 — 여기서는 아키텍처 값만 확인해요) */
export const packageDirName = (version, arch) => packageDirNameOf(version, parseArch(arch));
/** 설치 마법사 파일 이름(확장자 없이) — x64는 예전 그대로 */
export const setupExeBase = (version, arch) => installerName(version, parseArch(arch)).replace(/\.exe$/, '');
/** 버전 폴더 이름에 쓰는 구성 요소 버전 — x64는 그대로, arm64는 `-arm64`(이미 붙어 있으면 그대로) */
export function componentVersion(base, arch) {
  const a = parseArch(arch);
  if (a === 'x64') return base;
  return base.endsWith(`-${a}`) ? base : `${base}-${a}`;
}

/** 설치 마법사(build/installer/mk42.iss) ISCC 정의 — Arch에 따라 ArchitecturesAllowed·InstallIn64BitMode가 갈려요 */
export function isccArchDefines(arch) {
  return [`/DArch=${parseArch(arch)}`];
}
/** mk42.iss가 Arch마다 쓰는 [Setup] 값(문서·시험용 — iss의 #if와 같아야 해요) */
export const INNO_ARCH = {
  x64: { ArchitecturesAllowed: 'x64compatible', ArchitecturesInstallIn64BitMode: 'x64compatible' },
  arm64: { ArchitecturesAllowed: 'arm64', ArchitecturesInstallIn64BitMode: 'arm64' },
};

// ---- PE 머신 형식 ----

export const PE_MACHINE = { x64: 0x8664, arm64: 0xaa64 };
const MACHINE_NAMES = { 0x14c: 'x86', 0x8664: 'x64', 0xaa64: 'arm64', 0xa641: 'arm64ec', 0x1c4: 'arm' };
export const machineName = (m) => MACHINE_NAMES[m] ?? `0x${m.toString(16)}`;

/**
 * PE 머리(파일 앞부분) — COFF Machine 값과 .NET 관리 어셈블리 여부(CLR 머리 디렉터리가 있음). PE가 아니면 undefined.
 * 관리 어셈블리(AnyCPU)는 Machine이 x86(0x14c)이어도 어느 아키텍처에서나 돌아요(터미널의 PSReadLine dll 등).
 */
export function peInfo(buf) {
  if (!buf || buf.length < 0x40 || buf[0] !== 0x4d || buf[1] !== 0x5a) return undefined; // 'MZ'
  const off = buf.readUInt32LE(0x3c);
  if (off + 24 > buf.length) return undefined;
  if (buf.readUInt32LE(off) !== 0x00004550) return undefined; // 'PE\0\0'
  const machine = buf.readUInt16LE(off + 4);
  let managed = false;
  const opt = off + 24;
  if (opt + 2 <= buf.length) {
    const magic = buf.readUInt16LE(opt);
    const [countAt, dirsAt] = magic === 0x20b ? [opt + 108, opt + 112] : magic === 0x10b ? [opt + 92, opt + 96] : [-1, -1];
    if (countAt > 0 && dirsAt + 15 * 8 <= buf.length && buf.readUInt32LE(countAt) > 14) managed = buf.readUInt32LE(dirsAt + 14 * 8) !== 0;
  }
  return { machine, managed };
}
/** PE 머리의 COFF Machine 값. PE가 아니면 undefined */
export const peMachine = (buf) => peInfo(buf)?.machine;

/** 파일의 PE 머리 정보(앞 64KB만 읽어요). PE가 아니면 undefined */
export async function readPeInfo(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(65536);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return peInfo(buf.subarray(0, bytesRead));
  } finally {
    await fh.close();
  }
}
export const readPeMachine = async (file) => (await readPeInfo(file))?.machine;

/** 실행 파일이 그 아키텍처용인지 — 아니면 무엇이었는지 적어 실패 */
export async function assertPeArch(file, arch, what = file) {
  const a = parseArch(arch);
  if (!existsSync(file)) throw new Error(`${what} not found: ${file}`);
  const m = await readPeMachine(file);
  if (m === undefined) throw new Error(`${what} is not a Windows executable (no PE header): ${file}`);
  if (m !== PE_MACHINE[a]) {
    throw new Error(`${what} is ${machineName(m)} (PE machine 0x${m.toString(16)}), expected ${a} (0x${PE_MACHINE[a].toString(16)}): ${file}`);
  }
  return m;
}

const PE_EXTS = new Set(['.exe', '.dll', '.node']);
/**
 * 폴더 안 PE 파일(.exe·.dll·.node) 가운데 그 아키텍처가 아닌 것 — `{count, bad: {rel, machine}[]}`(AnyCPU 관리 어셈블리는 빼요).
 * 네이티브 모듈을 다른 아키텍처로 빌드했으면 기기에서야 터지니까, 기기 시험 없는 arm64는 여기서 먼저 막아요.
 */
export async function scanPeArch(root, arch) {
  const want = PE_MACHINE[parseArch(arch)];
  const bad = [];
  let count = 0;
  const walk = async (dir) => {
    for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && PE_EXTS.has(extname(e.name).toLowerCase())) {
        const info = await readPeInfo(p);
        if (info === undefined) continue;
        count++;
        // 관리 어셈블리는 x86 머리(AnyCPU)여도 괜찮아요 — 네이티브 코드만 아키텍처를 따져요
        if (info.managed && (info.machine === 0x14c || info.machine === want)) continue;
        if (info.machine !== want) bad.push({ rel: relative(root, p).replace(/\\/g, '/'), machine: machineName(info.machine) });
      }
    }
  };
  await walk(root);
  return { count, bad };
}

// ---- Node 실행기(arm64) ----

/** SHASUMS256.txt → Map(이름 → 소문자 16진 sha256). `<64자>  <이름>` 줄만 */
export function parseShasums(text) {
  const out = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64}) [ *]?(\S.*)$/.exec(line.trim());
    if (m) out.set(m[2].trim(), m[1].toLowerCase());
  }
  return out;
}

/** bytes가 SHASUMS256.txt의 name 줄과 맞는지 — 줄이 없거나 다르면 실패(fail closed) */
export function verifyShasum(bytes, shasumsText, name) {
  const want = parseShasums(shasumsText).get(name);
  if (!want) throw new Error(`SHASUMS256.txt has no entry for ${name}`);
  const got = createHash('sha256').update(bytes).digest('hex');
  if (got !== want) throw new Error(`sha256 of ${name} does not match SHASUMS256.txt (got ${got.slice(0, 16)}…, want ${want.slice(0, 16)}…)`);
  return got;
}

/**
 * build/upstream.json의 고정 sha256(nodeWinArm64: {version, sha256}) — node 판과 같은 판이어야 해요. 없거나 판이 다르면 실패(fail closed).
 * @param {{ node?: string, nodeWinArm64?: { version?: string, sha256?: string } }} upstream
 */
export function pinnedNodeSha256(upstream, arch) {
  const a = parseArch(arch);
  if (a === 'x64') return undefined; // x64는 이 PC에 깔린 Node를 그대로 담아요
  const pin = upstream?.nodeWinArm64;
  if (!pin || typeof pin.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(pin.sha256)) {
    throw new Error('build/upstream.json has no nodeWinArm64 {version, sha256} — pin the sha256 of win-arm64/node.exe for the node version');
  }
  if (pin.version !== upstream.node) {
    throw new Error(`build/upstream.json nodeWinArm64 is pinned for Node ${pin.version}, but node is ${upstream.node} — update nodeWinArm64 together with node`);
  }
  return pin.sha256.toLowerCase();
}

/** Node 공식 배포 주소 */
export function nodeDistUrls(version, arch, base = 'https://nodejs.org/dist') {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`bad Node version ${JSON.stringify(version)}`);
  const plat = nodeDistPlatform(arch);
  return {
    exe: `${base}/v${version}/${plat}/node.exe`,
    shasums: `${base}/v${version}/SHASUMS256.txt`,
    entry: `${plat}/node.exe`,
  };
}

async function fetchBytes(url, fetchImpl, maxBytes) {
  const res = await fetchImpl(url, { redirect: 'error', headers: { 'user-agent': 'Mk42-build' } });
  if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new Error(`GET ${url}: ${buf.length} bytes is more than expected`);
  return buf;
}

/**
 * Node 실행기(node.exe)를 공식 배포본에서 받아 캐시에 둬요 — `<cacheDir>/node-v<판>-<plat>/node.exe`.
 * SHASUMS256.txt는 늘 새로 받아 캐시된 node.exe도 다시 맞춰 봐요(맞지 않으면 다시 받고, 그래도 다르면 실패).
 * LICENSE는 같은 판 Node(licenseFrom — 이 스크립트를 돌리는 Node 옆 LICENSE)에서 복사해요(Node LICENSE는 플랫폼마다 같아요).
 * fetchImpl은 시험에서 가짜로 바꿔요.
 */
export async function ensureNodeRuntime({ version, arch, cacheDir, licenseFrom, pinnedSha256, fetchImpl = globalThis.fetch, base, log = () => {} }) {
  const a = parseArch(arch);
  if (!pinnedSha256 || !/^[0-9a-f]{64}$/i.test(pinnedSha256)) throw new Error(`no pinned sha256 for Node ${version} ${a} — refusing to trust SHASUMS256.txt alone`);
  const pin = pinnedSha256.toLowerCase();
  const checkPin = (sha) => {
    if (sha !== pin) throw new Error(`sha256 of ${urls.entry} does not match the pinned value in build/upstream.json (got ${sha.slice(0, 16)}…, pinned ${pin.slice(0, 16)}…)`);
    return sha;
  };
  const urls = nodeDistUrls(version, a, base);
  const dir = join(cacheDir, `node-v${version}-${nodeDistPlatform(a)}`);
  const exe = join(dir, 'node.exe');
  await fsp.mkdir(dir, { recursive: true });
  const shasums = (await fetchBytes(urls.shasums, fetchImpl, 1 << 20)).toString('utf8');
  let sha;
  if (existsSync(exe)) {
    try {
      sha = checkPin(verifyShasum(await fsp.readFile(exe), shasums, urls.entry));
      log(`node ${version} ${a}: cached ${exe} matches SHASUMS256.txt`);
    } catch (e) {
      log(`node ${version} ${a}: cached copy rejected (${e instanceof Error ? e.message : e}) — downloading again`);
      await fsp.rm(exe, { force: true });
    }
  }
  if (!sha) {
    log(`node ${version} ${a}: downloading ${urls.exe}`);
    const bytes = await fetchBytes(urls.exe, fetchImpl, 512 << 20);
    sha = checkPin(verifyShasum(bytes, shasums, urls.entry));
    const partial = `${exe}.partial`;
    await fsp.writeFile(partial, bytes);
    await fsp.rename(partial, exe);
  }
  await fsp.writeFile(join(dir, 'SHASUMS256.txt'), shasums);
  if (!licenseFrom || !existsSync(licenseFrom)) throw new Error(`Node.js LICENSE not found (${licenseFrom ?? 'none'}) — the bundled runtime must ship with its license`);
  await fsp.copyFile(licenseFrom, join(dir, 'LICENSE'));
  return { exe, dir, sha256: sha, url: urls.exe };
}

/** 앱 폴더 확인 — Mk42.exe가 그 아키텍처이고 다른 아키텍처의 네이티브 PE가 없는지. 문제 목록(빈 배열이면 통과) */
export async function checkAppArch(appDir, arch) {
  const a = parseArch(arch);
  const problems = [];
  try {
    await assertPeArch(join(appDir, 'Mk42.exe'), a, 'Mk42.exe');
  } catch (e) {
    problems.push(e instanceof Error ? e.message : String(e));
  }
  const { count, bad } = await scanPeArch(appDir, a);
  for (const b of bad) problems.push(`${b.rel} is ${b.machine}, expected ${a}`);
  return { count, problems };
}

// 명령: check-app <앱 폴더> <arch>
if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  const [cmd, dir, arch] = process.argv.slice(2);
  if (cmd !== 'check-app' || !dir) {
    console.error('usage: node build/scripts/arch.mjs check-app <app folder> <x64|arm64>');
    process.exit(2);
  }
  const { count, problems } = await checkAppArch(resolve(dir), parseArch(arch));
  for (const p of problems) console.error(`  ${p}`);
  console.log(`${problems.length ? 'FAIL' : 'ok'}: ${count} PE files checked for ${parseArch(arch)} in ${resolve(dir)}${problems.length ? ` — ${problems.length} problem(s)` : ''}`);
  process.exit(problems.length ? 1 : 0);
}

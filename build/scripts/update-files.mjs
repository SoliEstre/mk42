// latest.json `files` — 아키텍처별 설치 파일(2026-12-13, Windows ARM64 시험판). 계약: 문서 repo .agent/_contracts/api/mk42d-ipc.md §8.
//   맨 위 file·size·sha256 = 늘 win32-x64(옛 클라이언트는 그것만 읽어요). files = [{os:'win32', arch:'x64'|'arm64', version, file, size, sha256, preview?:true}]
//   — 맨 위와 함께 한 서명 안에 있어요. x64 항목이 있으면 맨 위와 같아야 해요(둘이 다르면 어느 쪽인지 모호해요).
// 이름: x64 = Mk42-Setup-<판>.exe(패키지 폴더 Mk42-<판>), arm64 = Mk42-Setup-<판>-arm64.exe(패키지 폴더 Mk42-<판>-arm64).
//   판은 파일마다 따로예요(따로 빌드하면 패키지 판 = 만든 시각이 달라요) — 항목의 version = 파일 이름의 판.
// 패키지 manifest.json 의 arch('x64'|'arm64', 없으면 x64)가 그 패키지가 어느 아키텍처용인지 정해요 — 파일 이름과 맞아야 해요.
// 같은 검사를 서버(deploy/mk42-publish.sh commit)와 데몬(daemon/src/updater.ts parseLatestManifest)이 다시 해요.

/** 아는 아키텍처 — 첫째가 맨 위(기본) */
export const UPDATE_ARCHES = ['x64', 'arm64'];
/** 시험판으로 내는 아키텍처(장치 시험 없이 — files 항목에 preview:true) */
export const PREVIEW_ARCHES = ['arm64'];
/** 설치 파일 이름 — 1: 판, 2: 'arm64' 또는 없음(x64) */
export const INSTALLER_NAME_RE = /^Mk42-Setup-(\d+(?:\.\d+)*)(?:-(arm64))?\.exe$/;
/** files 항목 최대 개수(데몬과 같아요) */
export const MAX_FILES = 8;
/** 설치 파일 크기 범위(데몬 updater.ts DEFAULT_SIZE_LIMITS·서버 mk42-publish.sh 와 같아요) — 1MB~2GB. 벗어나면 새 데몬이 latest.json 전체를 거절해요 */
export const MIN_INSTALLER_BYTES = 1024 * 1024;
export const MAX_INSTALLER_BYTES = 2 * 1024 * 1024 * 1024;
const sizeOk = (n) => Number.isSafeInteger(n) && n >= MIN_INSTALLER_BYTES && n <= MAX_INSTALLER_BYTES;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const SHA_RE = /^[0-9a-f]{64}$/i;

/**
 * 설치 파일 이름 → 판·아키텍처. 이름 꼴이 아니면 undefined
 * @param {string} name
 * @returns {{ version: string, arch: string } | undefined}
 */
export function parseInstallerName(name) {
  const m = INSTALLER_NAME_RE.exec(String(name));
  return m ? { version: m[1], arch: m[2] ?? 'x64' } : undefined;
}

/** 판·아키텍처 → 설치 파일 이름 */
export function installerName(version, arch = 'x64') {
  return `Mk42-Setup-${version}${arch === 'x64' ? '' : `-${arch}`}.exe`;
}

/** 판·아키텍처 → package.mjs 패키지 폴더 이름(설치 파일 옆) */
export function packageDirName(version, arch = 'x64') {
  return `Mk42-${version}${arch === 'x64' ? '' : `-${arch}`}`;
}

/**
 * 패키지 manifest.json 의 아키텍처(없으면 x64 — ARM64 전 패키지). 모르는 값이면 throw
 * @param {Record<string, unknown>} man
 */
export function packageArch(man) {
  const a = man?.arch ?? 'x64';
  if (!UPDATE_ARCHES.includes(a)) throw new Error(`package manifest has an unknown arch: ${String(a)}`);
  return a;
}

/**
 * 게시할 설치 파일들 → latest.json 의 맨 위(x64)와 files. x64 하나는 꼭 있어야 해요(옛 클라이언트·고정 주소 Mk42-Setup.exe).
 * @param {{ arch: string, version: string, file: string, size: number, sha256: string }[]} builds
 * @returns {{ top: { version: string, file: string, size: number, sha256: string }, files: Record<string, unknown>[] }}
 */
export function buildFilesField(builds) {
  const seen = new Set();
  for (const b of builds) {
    if (!UPDATE_ARCHES.includes(b.arch)) throw new Error(`unknown arch ${b.arch}`);
    if (seen.has(b.arch)) throw new Error(`two ${b.arch} installers given — pass one per arch`);
    seen.add(b.arch);
    const n = parseInstallerName(b.file);
    if (!n || n.arch !== b.arch || n.version !== b.version) throw new Error(`${b.file} is not the ${b.arch} installer name for ${b.version} (expected ${installerName(b.version, b.arch)})`);
    if (!sizeOk(b.size)) throw new Error(`${b.file} is ${b.size} bytes — installers must be 1 MB to 2 GB (installs reject the whole latest.json otherwise)`);
  }
  const x64 = builds.find((b) => b.arch === 'x64');
  if (!x64) throw new Error('an x64 installer is required (the top-level file and the fixed link Mk42-Setup.exe are x64; old clients read only that)');
  const files = UPDATE_ARCHES.flatMap((arch) => {
    const b = builds.find((x) => x.arch === arch);
    if (!b) return [];
    return [{ os: 'win32', arch, version: b.version, file: b.file, size: b.size, sha256: b.sha256.toLowerCase(), ...(PREVIEW_ARCHES.includes(arch) ? { preview: true } : {}) }];
  });
  return { top: { version: x64.version, file: x64.file, size: x64.size, sha256: x64.sha256.toLowerCase() }, files };
}

/**
 * 서명된 목록의 files 검사(다시 서명·서버와 같은 규칙). 없으면 undefined, 있으면 아는 키만 남긴 사본, 틀리면 throw.
 * os 가 win32 가 아니거나 모르는 arch 인 항목은 틀린 것으로 봐요(게시 스크립트가 만들지 않는 꼴 — 그대로 다시 서명해 주지 않아요).
 * @param {Record<string, unknown>} cur  맨 위 file·size·sha256·version 을 이미 검사한 목록
 * @returns {Record<string, unknown>[] | undefined}
 */
export function checkFilesField(cur) {
  if (cur.files === undefined) return undefined;
  const bad = (m) => {
    throw new Error(`the latest.json files list is malformed: ${m}`);
  };
  if (!Array.isArray(cur.files) || cur.files.length < 1 || cur.files.length > MAX_FILES) bad('not a list of 1 to 8 entries');
  const out = [];
  const arches = new Set();
  for (const e of cur.files) {
    if (typeof e !== 'object' || e === null || Array.isArray(e)) bad('an entry is not an object');
    if (e.os !== 'win32') bad(`unknown os ${String(e.os)}`);
    if (!UPDATE_ARCHES.includes(e.arch)) bad(`unknown arch ${String(e.arch)}`);
    if (arches.has(e.arch)) bad(`two ${e.arch} entries`);
    arches.add(e.arch);
    const n = parseInstallerName(e.file);
    if (typeof e.file !== 'string' || !n || n.arch !== e.arch) bad(`${String(e.file)} is not an ${e.arch} installer name`);
    if (e.version !== undefined && e.version !== n.version) bad(`${e.file} is named for ${n.version}, not ${String(e.version)}`);
    if (!VERSION_RE.test(n.version)) bad(`bad version in ${e.file}`);
    if (!sizeOk(e.size) || typeof e.sha256 !== 'string' || !SHA_RE.test(e.sha256)) bad(`${e.file} has no valid size/sha256 (size must be 1 MB to 2 GB)`);
    if (e.preview !== undefined && e.preview !== true) bad(`${e.file} has a bad preview flag`);
    if (e.arch === 'x64' && (e.file !== cur.file || e.size !== cur.size || String(e.sha256).toLowerCase() !== String(cur.sha256).toLowerCase())) {
      bad('the x64 entry differs from the top-level file');
    }
    out.push({ os: 'win32', arch: e.arch, version: n.version, file: e.file, size: e.size, sha256: e.sha256, ...(e.preview === true ? { preview: true } : {}) });
  }
  return out;
}

/**
 * 새 판을 올릴 때 지난 게시에서 이어 실을 다른 아키텍처 항목(검토 2026-12-13: x64만 올리면 서버 commit 이 arm64 설치 파일·고정 주소를 지웠어요).
 * curFiles = 지금 서버 목록의 checkFilesField 결과(없으면 undefined), given = 이번에 준 아키텍처, drop = 일부러 빼는 아키텍처.
 * x64 는 늘 이번 판이라 잇지 않아요.
 * @param {Record<string, unknown>[] | undefined} curFiles
 * @param {string[]} given
 * @param {string[]} [drop]
 */
export function carriedEntries(curFiles, given, drop = []) {
  return (curFiles ?? []).filter((e) => e.arch !== 'x64' && !given.includes(String(e.arch)) && !drop.includes(String(e.arch)));
}

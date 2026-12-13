// Mk42 업데이트 게시 (2026-11-05) — 설치 마법사 exe를 업데이트 채널(mk42.estre.so)에 올려요.
//
//   node build/scripts/publish-update.mjs [--exe <Mk42-Setup-*.exe>] [--exe-arm64 <Mk42-Setup-*-arm64.exe>] [--channel internal|stable] [--notes-ko <글>] [--notes-en <글>]
//                                         [--app-version <태그-커밋>] [--ssh <호스트 별칭>] [--key <서명 개인 키>] [--allow-spare [--keep-primary]]
//                                         [--expires-days <1..365>] [--min-version <판>] [--dry-run] [--allow-stable] [--drop-arm64]
//   node build/scripts/publish-update.mjs --resign [--channel …] [--expires-days <n> | --no-expires] [--min-version <판>] [--halt | --unhalt]
//                                         [--allow-older] [--allow-expired] …
//
// 1) exe의 크기·sha256 → latest.json(계약: 문서 repo .agent/_contracts, mk42.estre.so README)
//    아키텍처별(2026-12-13, ARM64 시험판): --exe = x64(없으면 dist의 가장 새 x64), --exe-arm64 = ARM64 설치 파일(Mk42-Setup-<판>-arm64.exe,
//    패키지 폴더 Mk42-<판>-arm64). --exe를 여러 번 줘도 돼요 — 아키텍처는 설치 파일 옆 패키지 manifest의 arch(없으면 x64)로 정하고 파일 이름과
//    맞아야 해요. 맨 위 file·size·sha256은 늘 x64(옛 클라이언트), files = [{os,arch,version,file,size,sha256,preview?}](arm64는 preview:true) —
//    한 서명 안에 함께 있어요(update-files.mjs). 패키지마다 채널·자격 증명·서명 키 믿음을 따로 확인해요.
//    --exe-arm64 없이 올리면 서버의 지금 서명된 목록(status-signed)을 먼저 읽어 그 arm64 항목을 이어 실어요(검토 2026-12-13 — x64만 올리면
//    서버 commit이 arm64 설치 파일과 고정 주소 Mk42-Setup-arm64.exe를 지웠어요). 이어 실을 때도 dist의 같은 설치 파일·패키지와 이름·크기·sha256을
//    맞춰 보고(다시 서명과 같은 검사), 설치 파일은 다시 올리지 않아요(서버 commit이 채널 폴더의 것을 다시 확인해요). 지금 목록을 못 읽거나
//    dist에 그 파일이 없으면 멈춰요 — ARM64 배포를 일부러 멈출 때(또는 채널에 아직 게시가 없을 때)만 --drop-arm64.
//    --expires-days: 그 날수 뒤 만료(expires) — 만료 전에 --resign으로 늘려야 해요. --min-version: 그보다 낮은 설치본에 «꼭 올리기» 표시.
// 2) 채널별 Ed25519 서명 → latest.json.sig(base64). 기본 개인 키: internal ~/.secrets/mk42-update-signing.key,
//    stable ~/.secrets/mk42-stable-signing.key. 서명하기 전에 그 키의 공개 반쪽이 repo의 그 채널 키(update-channel.mjs
//    CHANNEL_PUBLIC_KEY_FILES)이고, 해시 목록 키가 아니고, 올릴 패키지의 update.json이 믿는 키인지 확인해요 — 아니면 설치본이 전부 거절해요.
//    예비 키(stable 1번)는 기본 경로가 없어요(오프라인 매체) — 주 키를 잃거나 유출됐을 때만 `--key <매체 경로> --allow-spare`로.
//    예비 키로 새 판을 올리는데 그 패키지가 아직 주 키를 믿으면 거절해요(유출된 주 키를 새 설치본이 계속 믿지 않게 — 먼저 키 파일을
//    바꿔 다시 만들어요). 주 키를 잃기만 했으면 `--keep-primary`. 이 관문들은 update-channel.mjs checkSigningKey(시험 있음).
// 3) `ssh mk42-publish put <채널> <이름>`(표준 입력) 설치 파일마다 한 번 + 목록·서명 → `commit <채널>`. 서버의 강제 명령이 크기·sha256·서명을
//    (files의 모든 설치 파일까지) 다시 확인하고, 설치 파일 → .sig → latest.json 순서로 바꿔 끼운 뒤 옛 설치 파일을 지워요(채널마다 아키텍처별 최신
//    하나만 — 목록이 가리키는 것만). 지난 판은 여기 dist에만 남아요.
// --resign: 설치 파일은 그대로 두고 서버의 지금 latest.json을 다시 서명해요(expires 늘리기, --halt 배포 멈춤·--unhalt 다시 풀기).
//    서버 commit이 채널 폴더에 이미 있는 설치 파일을 받아요. 판·파일·크기·sha256은 바꾸지 않아요.
//    먼저 `status-signed`로 받은 원본 latest.json·.sig가 그 채널 키로 맞는지, dist의 같은 설치 파일(또는 --exe 사본)·패키지와
//    크기·sha256·앱 판이 같은지 확인하고(resign-check.mjs), 정해진 필드만 옮겨요 — 하나라도 안 맞으면 다시 서명하지 않아요.
//    files는 그대로 옮기고, 그 안의 arm64 설치 파일도 dist(또는 --exe-arm64 사본)·패키지와 이름·크기·sha256을 맞춰 봐요.
//    서버 판이 여기 dist에서 그 채널용으로 만든 가장 새 판이 아니거나 이미 만료됐으면 멈춰요(털린 서버가 옛 서명 목록을 내밀어 옛 판에 새 만료를
//    받아 내지 못하게) — 일부러 옛 판으로 되돌릴 때만 --allow-older, 만료를 놓친 판을 되살릴 때만 --allow-expired.
// 개인 키·내부 채널 비밀번호는 읽기만 하고 출력하지 않아요(로그에는 공개 키 지문만).
import { spawn } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { createReadStream, existsSync, promises as fsp } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRoot } from './paths.mjs';
import { checkResignTarget, matchLocalInstaller, parseSignedStatus, resignBase, verifyPublishedRelease } from './resign-check.mjs';
import { CHANNEL_SIGNING_KEY, checkSigningKey, HASHLIST_PUBLIC_KEY_FILE, keyIndexForSignature, readChannelPublicKeys, trustedKeysOf } from './update-channel.mjs';
import { buildFilesField, carriedEntries, checkFilesField, packageArch, packageDirName, parseInstallerName } from './update-files.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..');
const distDir = join(buildRoot(), 'dist');

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
/** 여러 번 줄 수 있는 인자(--exe)의 값 전부 */
function args(name) {
  const out = [];
  for (let i = 0; i < process.argv.length; i++) if (process.argv[i] === name && process.argv[i + 1] !== undefined) out.push(process.argv[i + 1]);
  return out;
}
const flag = (name) => process.argv.includes(name);
const fail = (msg) => {
  console.error(`publish-update: ${msg}`);
  process.exit(1);
};

const channel = arg('--channel') ?? 'internal';
if (!['internal', 'stable'].includes(channel)) fail(`unknown channel ${channel}`);
if (channel === 'stable' && !flag('--allow-stable')) fail('stable is the public channel — pass --allow-stable once publishing is decided (public release gate)');
const sshHost = arg('--ssh') ?? 'mk42-publish';
const keyPath = arg('--key') ?? join(homedir(), '.secrets', CHANNEL_SIGNING_KEY[channel]);
const dryRun = flag('--dry-run');
const resign = flag('--resign');
const dropArm64 = flag('--drop-arm64');
if (dropArm64 && resign) fail('--drop-arm64 only works when publishing a new release (--resign keeps the files list as it is)');
if (dropArm64 && process.argv.includes('--exe-arm64')) fail('pass --exe-arm64 or --drop-arm64, not both');
if ((flag('--halt') || flag('--unhalt')) && !resign) fail('--halt / --unhalt only work with --resign (they change the release already on the server)');
if (flag('--halt') && flag('--unhalt')) fail('pass --halt or --unhalt, not both');
if (flag('--expires-days') && flag('--no-expires')) fail('pass --expires-days or --no-expires, not both');
let expiresDays;
if (flag('--expires-days')) {
  expiresDays = Number(arg('--expires-days'));
  if (!Number.isInteger(expiresDays) || expiresDays < 1 || expiresDays > 365) fail('--expires-days must be a whole number of days from 1 to 365');
}
const minVersion = arg('--min-version');
if (flag('--min-version') && !/^\d+\.\d+\.\d+$/.test(minVersion ?? '')) fail('--min-version must look like 2026.1213.215070 (three numbers)');

const FILE_RE = /^Mk42-Setup-(\d+(?:\.\d+)*)\.exe$/;
const versionKey = (v) => v.split('.').map(Number);
const cmpVersion = (a, b) => {
  const pa = versionKey(a), pb = versionKey(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
};

/** dist에서 이 채널용으로 만든 설치 파일의 판들(패키지 manifest의 update.channel로 가려요) */
async function channelVersionsInDist() {
  const out = [];
  for (const n of await fsp.readdir(distDir).catch(() => [])) {
    const m = FILE_RE.exec(n);
    if (!m) continue;
    try {
      const man = JSON.parse(await fsp.readFile(join(distDir, `Mk42-${m[1]}`, 'manifest.json'), 'utf8'));
      if (man.update?.channel === channel) out.push(m[1]);
    } catch {
      // 패키지 폴더가 없는 설치 파일은 어느 채널용인지 몰라요 — 세지 않아요
    }
  }
  return out;
}

async function newestExe() {
  const names = (await fsp.readdir(distDir)).filter((n) => FILE_RE.test(n));
  if (!names.length) fail(`no Mk42-Setup-*.exe in ${distDir}`);
  names.sort((a, b) => cmpVersion(FILE_RE.exec(a)[1], FILE_RE.exec(b)[1]));
  return join(distDir, names.at(-1));
}

/** ssh 강제 명령 한 번 — 표준 입력으로 파일(또는 버퍼)을 넘겨요 */
function remote(args, input) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('ssh', ['-o', 'BatchMode=yes', sshHost, ...args], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    let out = '';
    child.stdout.on('data', (b) => (out += b.toString('utf8')));
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolvePromise(out.trim()) : reject(new Error(`ssh ${args.join(' ')} exited ${code}`))));
    if (typeof input === 'string') {
      const rs = createReadStream(input);
      rs.once('error', reject);
      rs.pipe(child.stdin);
    } else child.stdin.end(input ?? Buffer.alloc(0));
  });
}

async function sha256Of(path) {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk);
  return h.digest('hex');
}

const expiresAt = () => (expiresDays !== undefined ? new Date(Date.now() + expiresDays * 86400e3).toISOString() : undefined);
const checkMinVersion = (version) => {
  if (minVersion !== undefined && cmpVersion(minVersion, version) > 0) fail(`--min-version ${minVersion} is above the release ${version}`);
};

// repo의 그 채널 공개 키 — 다시 서명할 때 서버 목록의 지금 서명을 확인하고, 서명 키도 이것과 맞춰 봐요
let repoKeys;
try {
  repoKeys = await readChannelPublicKeys(join(repo, 'build'), channel);
} catch (e) {
  fail(e instanceof Error ? e.message : String(e));
}

/**
 * 설치 파일 옆 패키지 폴더 manifest — 그 설치 파일이 어느 채널용으로 만들어졌는지(update.json·update.secret)를 봐요.
 * 내부판(비밀번호가 든 판)을 공개 채널에 올리거나, 다른 채널 판을 올려 설치본의 채널·비밀번호가 바뀌는 사고를 막아요(검토 2026-11-05).
 */
async function readPackage(exePath, pkgVersion, arch = 'x64') {
  const name = basename(exePath);
  const pkgManifest = join(dirname(exePath), packageDirName(pkgVersion, arch), 'manifest.json');
  if (!existsSync(pkgManifest)) fail(`package manifest not found: ${pkgManifest} — publish only installers built here with package.mjs --exe --update-channel ${channel}`);
  const man = JSON.parse(await fsp.readFile(pkgManifest, 'utf8'));
  // 아키텍처는 패키지 manifest가 정해요(파일 이름만 바꾼 x64 설치 파일을 arm64로 올리지 않게)
  let builtArch;
  try {
    builtArch = packageArch(man);
  } catch (e) {
    fail(`${name}: ${e instanceof Error ? e.message : e}`);
  }
  if (builtArch !== arch) fail(`${name} is named for ${arch}, but its package ${pkgManifest} was built for ${builtArch}`);
  const builtFor = man.update?.channel;
  if (builtFor !== channel) fail(`${name} was built for channel ${builtFor ?? '(none)'}, not ${channel} — rebuild with package.mjs --update-channel ${channel}`);
  if (channel === 'stable' && man.update?.secret) fail(`${name} carries an internal credential (update.secret) — never publish it to the public channel`);
  // --app-version은 맨 위(x64) 설치 파일에만 — 다른 아키텍처는 패키지 manifest의 값
  const pkgAppVersion = (arch === 'x64' ? arg('--app-version') : undefined) ?? man.components?.find((c) => c.name === 'app')?.version;
  if (!pkgAppVersion) fail(`app version unknown — pass --app-version (none in ${pkgManifest})`);
  const update = JSON.parse(await fsp.readFile(join(dirname(pkgManifest), man.update?.config?.file ?? 'update.json'), 'utf8'));
  return { appVersion: pkgAppVersion, pkgUpdate: update };
}

/** 설치 파일 경로 → 이름에서 판·아키텍처(이름 꼴이 아니면 멈춰요) */
function installerOf(exePath) {
  const n = parseInstallerName(basename(exePath));
  if (!n) fail(`installer name must be Mk42-Setup-<version>.exe or Mk42-Setup-<version>-arm64.exe: ${basename(exePath)}`);
  return n;
}

/** 설치 파일 하나의 크기·sha256 */
async function measure(exePath) {
  return { size: (await fsp.stat(exePath)).size, sha256: await sha256Of(exePath) };
}

/**
 * 올릴(다시 서명할 때는 서버 목록과 맞춰 본) 설치 파일들 — 아키텍처마다 하나, x64가 꼭 있어요.
 * carried = 지난 게시에서 이어 실은 설치 파일(올리지 않아요 — 서버 채널 폴더에 이미 있어요).
 * @type {{ arch: string, exe: string, file: string, version: string, size: number, sha256: string, appVersion: string, pkgUpdate: unknown, carried?: boolean }[]}
 */
const builds = [];
let exe;
let file;
let version;
let size;
let sha256;
let appVersion;
let manifest;
if (!resign) {
  // --exe(여러 번, 아키텍처는 이름·패키지로) + --exe-arm64(arm64여야 해요). x64가 없으면 dist의 가장 새 x64
  const given = [...args('--exe').map((p) => ({ path: resolve(p) })), ...args('--exe-arm64').map((p) => ({ path: resolve(p), want: 'arm64' }))];
  for (const g of given) {
    const n = installerOf(g.path);
    if (g.want && n.arch !== g.want) fail(`--exe-arm64 ${basename(g.path)} is not an arm64 installer name (Mk42-Setup-<version>-arm64.exe)`);
    if (builds.some((b) => b.arch === n.arch)) fail(`two ${n.arch} installers given — pass one per arch`);
    if (!existsSync(g.path)) fail(`installer not found: ${g.path}`);
    checkMinVersion(n.version);
    const pkg = await readPackage(g.path, n.version, n.arch);
    builds.push({ arch: n.arch, exe: g.path, file: basename(g.path), version: n.version, ...(await measure(g.path)), ...pkg });
  }
  // 지난 게시의 다른 아키텍처(arm64) — 이번에 주지 않았으면 서버의 지금 서명된 목록에서 이어 실어요(말없이 빠지지 않게)
  if (!dropArm64 && !builds.some((b) => b.arch === 'arm64')) {
    let curFiles;
    let readOk = false;
    try {
      const { jsonBytes, sigBytes } = parseSignedStatus(await remote(['status-signed', channel]));
      curFiles = checkFilesField(verifyPublishedRelease({ channel, jsonBytes, sigBytes, pems: repoKeys.pems }).cur);
      readOk = true;
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      const hint = `pass --exe-arm64 <arm64 installer> to ship ARM64 again, or --drop-arm64 to publish without ARM64 (also when nothing is published on ${channel} yet)`;
      if (!dryRun) fail(`could not read the current signed latest.json of ${channel} to carry its ARM64 installer forward: ${why} — ${hint}`);
      console.warn(`publish-update: warning: could not read the current signed latest.json of ${channel} (${why}) — a real publish stops here; ${hint}`);
    }
    for (const e of readOk ? carriedEntries(curFiles, builds.map((b) => b.arch)) : []) {
      const p = join(distDir, String(e.file));
      if (!existsSync(p)) fail(`the release on ${channel} ships ${e.file} (${e.arch}), but it is not in ${distDir} — pass --exe-${e.arch} <copy of ${e.file}> to keep it, or --drop-${e.arch} to stop shipping ${e.arch}`);
      const n = installerOf(p);
      const pkg = await readPackage(p, n.version, n.arch);
      const m = await measure(p);
      try {
        matchLocalInstaller({ file: e.file, size: e.size, sha256: e.sha256 }, { file: basename(p), ...m });
      } catch (err) {
        fail(`${err instanceof Error ? err.message : err} — refusing to carry ${e.file} forward (pass --exe-${e.arch} <installer> or --drop-${e.arch})`);
      }
      if (minVersion !== undefined && cmpVersion(minVersion, n.version) > 0) {
        fail(`--min-version ${minVersion} is above the carried ${e.arch} release ${n.version} — ${e.arch} installs would be told to update with nothing newer to install (pass --exe-${e.arch} <newer installer> or --drop-${e.arch})`);
      }
      builds.push({ arch: n.arch, exe: p, file: basename(p), version: n.version, ...m, ...pkg, carried: true });
    }
  }
  if (!builds.some((b) => b.arch === 'x64')) {
    const p = await newestExe();
    const n = installerOf(p);
    checkMinVersion(n.version);
    const pkg = await readPackage(p, n.version, 'x64');
    builds.unshift({ arch: 'x64', exe: p, file: basename(p), version: n.version, ...(await measure(p)), ...pkg });
  }
  let top;
  let files;
  try {
    ({ top, files } = buildFilesField(builds));
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }
  const x64 = builds.find((b) => b.arch === 'x64');
  ({ version, file, size, sha256 } = top);
  exe = x64.exe;
  appVersion = x64.appVersion;

  const notes = {
    ko: arg('--notes-ko') ?? `Mk42 ${version}`,
    en: arg('--notes-en') ?? `Mk42 ${version}`,
  };
  const expires = expiresAt();
  manifest = {
    schema: 1,
    product: 'mk42',
    channel,
    version,
    appVersion,
    publishedAt: new Date().toISOString(),
    file,
    size,
    sha256,
    files,
    notes,
    ...(expires ? { expires } : {}),
    ...(minVersion ? { minVersion } : {}),
  };
} else {
  // 서버의 지금 목록을 원본 바이트·서명째 받아요. 서명이 이 채널 키로 맞고, 여기 dist의 같은 설치 파일과 크기·sha256·앱 판이 같을 때만
  // 다시 서명해요 — 서버 폴더만 바꾼 목록에 진짜 키로 서명해 주지 않게(서버 침해가 서명된 업데이트로 바뀌는 것을 막아요).
  let cur;
  try {
    const { jsonBytes, sigBytes } = parseSignedStatus(await remote(['status-signed', channel]));
    const checked = verifyPublishedRelease({ channel, jsonBytes, sigBytes, pems: repoKeys.pems });
    cur = checked.cur;
    console.log(`server latest.json of ${channel} is signed with key #${checked.keyIndex} (${repoKeys.fingerprints[checked.keyIndex]})`);
  } catch (e) {
    fail(`could not verify the current latest.json of ${channel}: ${e instanceof Error ? e.message : e}`);
  }
  // 만료가 있던 판을 그냥 다시 서명하면 옛 만료를 이어 쓰게 돼요 — 새 만료를 정하거나 지우라고 해요
  if (cur.expires !== undefined && expiresDays === undefined && !flag('--no-expires')) fail(`the release carries expires ${cur.expires} — pass --expires-days <n> for a new one, or --no-expires`);
  ({ version, file } = cur);
  console.log(`server release to re-sign: ${version} (${file}), published ${cur.publishedAt ?? '?'}, expires ${cur.expires ?? 'never'}${cur.halted === true ? ', halted' : ''}`);
  try {
    checkResignTarget(cur, { localVersions: await channelVersionsInDist(), allowOlder: flag('--allow-older'), allowExpired: flag('--allow-expired') });
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }
  checkMinVersion(version);
  // 그 판의 설치 파일·패키지가 여기 dist에 남아 있어야 해요(--exe로 다른 곳의 사본을 가리킬 수 있어요)
  exe = resolve(arg('--exe') ?? join(distDir, file));
  if (!existsSync(exe)) fail(`local installer not found: ${exe} — re-sign only releases built here (or pass --exe <copy of ${file}>)`);
  let pkgUpdate;
  ({ appVersion, pkgUpdate } = await readPackage(exe, version));
  ({ size, sha256 } = await measure(exe));
  try {
    matchLocalInstaller(cur, { file: basename(exe), size, sha256, appVersion });
  } catch (e) {
    fail(`${e instanceof Error ? e.message : e} — refusing to re-sign`);
  }
  builds.push({ arch: 'x64', exe, file, version, size, sha256, appVersion, pkgUpdate });
  // 아키텍처별 설치 파일(files — verifyPublishedRelease가 꼴을 봤어요, x64 항목은 맨 위와 같아요): 다른 아키텍처도 여기 dist의 같은 파일·패키지와 맞춰 봐요
  for (const e of Array.isArray(cur.files) ? cur.files : []) {
    if (e.arch === 'x64') continue;
    const p = resolve((e.arch === 'arm64' ? arg('--exe-arm64') : undefined) ?? join(distDir, e.file));
    if (!existsSync(p)) fail(`local ${e.arch} installer not found: ${p} — re-sign only releases built here (or pass --exe-${e.arch} <copy of ${e.file}>)`);
    const n = installerOf(p);
    if (n.arch !== e.arch) fail(`${basename(p)} is not an ${e.arch} installer`);
    checkMinVersion(n.version);
    const pkg = await readPackage(p, n.version, n.arch);
    const m = await measure(p);
    try {
      matchLocalInstaller({ file: e.file, size: e.size, sha256: e.sha256 }, { file: basename(p), ...m });
    } catch (err) {
      fail(`${err instanceof Error ? err.message : err} — refusing to re-sign`);
    }
    builds.push({ arch: n.arch, exe: p, file: basename(p), version: n.version, ...m, ...pkg });
  }
  const next = { ...resignBase(cur), signedAt: new Date().toISOString() };
  const expires = expiresAt();
  if (expires) next.expires = expires;
  if (minVersion) next.minVersion = minVersion;
  if (flag('--halt')) next.halted = true;
  if (flag('--unhalt')) delete next.halted;
  manifest = next;
}
const body = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');

// ---- 서명 키 확인 → 서명 ----
if (!existsSync(keyPath)) fail(`signing key not found: ${keyPath}`);
const privateKey = createPrivateKey(await fsp.readFile(keyPath));
const signerPem = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString();
const hashlistPath = join(repo, 'build', HASHLIST_PUBLIC_KEY_FILE);
const hashlistPem = existsSync(hashlistPath) ? await fsp.readFile(hashlistPath, 'utf8') : undefined;
let keyIndex;
// 패키지마다(아키텍처마다) 그 update.json이 서명 키를 믿는지 — 하나라도 안 믿으면 그 아키텍처 설치본이 거절해요
for (const b of builds) {
  try {
    keyIndex = checkSigningKey({
      channel,
      signerPem,
      repoPems: repoKeys.pems,
      hashlistPem,
      trustedPems: trustedKeysOf(b.pkgUpdate),
      allowSpare: flag('--allow-spare'),
      keepPrimary: flag('--keep-primary'),
      resign,
    });
  } catch (e) {
    fail(`${b.file}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
const signature = sign(null, body, privateKey);
if (keyIndexForSignature(body, signature, repoKeys.pems) !== keyIndex) fail('the signature does not verify with the repo key — installs would reject this update');
const sig = Buffer.from(signature.toString('base64') + '\n', 'utf8');
console.log(`signed with ${channel} key #${keyIndex} (${repoKeys.fingerprints[keyIndex]})${keyIndex > 0 ? ' — SPARE key' : ''}`);

for (const b of builds) {
  console.log(
    `${resign ? 're-sign ' : ''}channel ${channel} ${b.arch}${b.arch === 'x64' ? '' : ' (preview)'}: ${b.file} (${(b.size / 1048576).toFixed(1)} MB, sha256 ${b.sha256.slice(0, 16)}…), app ${b.appVersion ?? '?'}${b.carried ? ' — carried from the current release (not uploaded again)' : ''}`,
  );
}
if (!resign && dropArm64) console.log(`--drop-arm64: the new list has no ARM64 entry — the server removes the ARM64 installer and the fixed link Mk42-Setup-arm64.exe`);
if (dryRun) {
  console.log(body.toString('utf8'));
  console.log('dry run — nothing uploaded');
  process.exit(0);
}

try {
  // 다시 서명할 때는 설치 파일을 올리지 않아요 — 서버 commit이 채널 폴더의 것을 다시 확인해요
  // 이어 실은 설치 파일(carried)도 올리지 않아요 — 서버 채널 폴더에 이미 있는 같은 파일을 commit이 다시 확인해요
  if (!resign) for (const b of builds) if (!b.carried) console.log(await remote(['put', channel, b.file], b.exe));
  console.log(await remote(['put', channel, 'latest.json'], body));
  console.log(await remote(['put', channel, 'latest.json.sig'], sig));
  console.log(await remote(['commit', channel]));
} catch (e) {
  fail(`${e instanceof Error ? e.message : e} — the server keeps the previous release until commit succeeds`);
}
console.log(
  resign
    ? `re-signed ${version} on ${channel}${manifest.halted ? ' (rollout halted)' : ''}.`
    : `published ${builds.map((b) => `${b.version} ${b.arch}`).join(' + ')} to ${channel}. Older installers stay only in ${distDir}.`,
);

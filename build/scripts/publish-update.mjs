// Mk42 업데이트 게시 (2026-11-05) — 설치 마법사 exe를 업데이트 채널(mk42.estre.so)에 올려요.
//
//   node build/scripts/publish-update.mjs [--exe <Mk42-Setup-*.exe>] [--channel internal|stable] [--notes-ko <글>] [--notes-en <글>]
//                                         [--app-version <태그-커밋>] [--ssh <호스트 별칭>] [--key <서명 개인 키>] [--allow-spare [--keep-primary]]
//                                         [--expires-days <1..365>] [--min-version <판>] [--dry-run] [--allow-stable]
//   node build/scripts/publish-update.mjs --resign [--channel …] [--expires-days <n> | --no-expires] [--min-version <판>] [--halt | --unhalt]
//                                         [--allow-older] [--allow-expired] …
//
// 1) exe의 크기·sha256 → latest.json(계약: 문서 repo .agent/_contracts, mk42.estre.so README)
//    --expires-days: 그 날수 뒤 만료(expires) — 만료 전에 --resign으로 늘려야 해요. --min-version: 그보다 낮은 설치본에 «꼭 올리기» 표시.
// 2) 채널별 Ed25519 서명 → latest.json.sig(base64). 기본 개인 키: internal ~/.secrets/mk42-update-signing.key,
//    stable ~/.secrets/mk42-stable-signing.key. 서명하기 전에 그 키의 공개 반쪽이 repo의 그 채널 키(update-channel.mjs
//    CHANNEL_PUBLIC_KEY_FILES)이고, 해시 목록 키가 아니고, 올릴 패키지의 update.json이 믿는 키인지 확인해요 — 아니면 설치본이 전부 거절해요.
//    예비 키(stable 1번)는 기본 경로가 없어요(오프라인 매체) — 주 키를 잃거나 유출됐을 때만 `--key <매체 경로> --allow-spare`로.
//    예비 키로 새 판을 올리는데 그 패키지가 아직 주 키를 믿으면 거절해요(유출된 주 키를 새 설치본이 계속 믿지 않게 — 먼저 키 파일을
//    바꿔 다시 만들어요). 주 키를 잃기만 했으면 `--keep-primary`. 이 관문들은 update-channel.mjs checkSigningKey(시험 있음).
// 3) `ssh mk42-publish put <채널> <이름>`(표준 입력) 세 번 → `commit <채널>`. 서버의 강제 명령이 크기·sha256·서명을 다시 확인하고,
//    설치 파일 → .sig → latest.json 순서로 바꿔 끼운 뒤 옛 설치 파일을 지워요(채널마다 최신 하나만). 지난 판은 여기 dist에만 남아요.
// --resign: 설치 파일은 그대로 두고 서버의 지금 latest.json을 다시 서명해요(expires 늘리기, --halt 배포 멈춤·--unhalt 다시 풀기).
//    서버 commit이 채널 폴더에 이미 있는 설치 파일을 받아요. 판·파일·크기·sha256은 바꾸지 않아요.
//    먼저 `status-signed`로 받은 원본 latest.json·.sig가 그 채널 키로 맞는지, dist의 같은 설치 파일(또는 --exe 사본)·패키지와
//    크기·sha256·앱 판이 같은지 확인하고(resign-check.mjs), 정해진 필드만 옮겨요 — 하나라도 안 맞으면 다시 서명하지 않아요.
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

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..');
const distDir = join(buildRoot(), 'dist');

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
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
async function readPackage(exePath, pkgVersion) {
  const name = basename(exePath);
  const pkgManifest = join(dirname(exePath), `Mk42-${pkgVersion}`, 'manifest.json');
  if (!existsSync(pkgManifest)) fail(`package manifest not found: ${pkgManifest} — publish only installers built here with package.mjs --exe --update-channel ${channel}`);
  const man = JSON.parse(await fsp.readFile(pkgManifest, 'utf8'));
  const builtFor = man.update?.channel;
  if (builtFor !== channel) fail(`${name} was built for channel ${builtFor ?? '(none)'}, not ${channel} — rebuild with package.mjs --update-channel ${channel}`);
  if (channel === 'stable' && man.update?.secret) fail(`${name} carries an internal credential (update.secret) — never publish it to the public channel`);
  const pkgAppVersion = arg('--app-version') ?? man.components?.find((c) => c.name === 'app')?.version;
  if (!pkgAppVersion) fail(`app version unknown — pass --app-version (none in ${pkgManifest})`);
  const update = JSON.parse(await fsp.readFile(join(dirname(pkgManifest), man.update?.config?.file ?? 'update.json'), 'utf8'));
  return { appVersion: pkgAppVersion, pkgUpdate: update };
}

let exe;
let file;
let version;
let size;
let sha256;
let appVersion;
/** 올릴(다시 서명할 때는 서버 목록과 같은) 패키지의 update.json */
let pkgUpdate;
let manifest;
if (!resign) {
  exe = resolve(arg('--exe') ?? (await newestExe()));
  file = basename(exe);
  const m = FILE_RE.exec(file);
  if (!m) fail(`installer name must be Mk42-Setup-<version>.exe: ${file}`);
  version = m[1];
  checkMinVersion(version);
  ({ appVersion, pkgUpdate } = await readPackage(exe, version));

  size = (await fsp.stat(exe)).size;
  sha256 = await sha256Of(exe);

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
  ({ appVersion, pkgUpdate } = await readPackage(exe, version));
  size = (await fsp.stat(exe)).size;
  sha256 = await sha256Of(exe);
  try {
    matchLocalInstaller(cur, { file: basename(exe), size, sha256, appVersion });
  } catch (e) {
    fail(`${e instanceof Error ? e.message : e} — refusing to re-sign`);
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
let keyIndex;
try {
  keyIndex = checkSigningKey({
    channel,
    signerPem,
    repoPems: repoKeys.pems,
    hashlistPem: existsSync(hashlistPath) ? await fsp.readFile(hashlistPath, 'utf8') : undefined,
    trustedPems: trustedKeysOf(pkgUpdate),
    allowSpare: flag('--allow-spare'),
    keepPrimary: flag('--keep-primary'),
    resign,
  });
} catch (e) {
  fail(e instanceof Error ? e.message : String(e));
}
const signature = sign(null, body, privateKey);
if (keyIndexForSignature(body, signature, repoKeys.pems) !== keyIndex) fail('the signature does not verify with the repo key — installs would reject this update');
const sig = Buffer.from(signature.toString('base64') + '\n', 'utf8');
console.log(`signed with ${channel} key #${keyIndex} (${repoKeys.fingerprints[keyIndex]})${keyIndex > 0 ? ' — SPARE key' : ''}`);

console.log(`${resign ? 're-sign ' : ''}channel ${channel}: ${file} (${(size / 1048576).toFixed(1)} MB, sha256 ${sha256.slice(0, 16)}…), app ${appVersion ?? '?'}`);
if (dryRun) {
  console.log(body.toString('utf8'));
  console.log('dry run — nothing uploaded');
  process.exit(0);
}

try {
  // 다시 서명할 때는 설치 파일을 올리지 않아요 — 서버 commit이 채널 폴더의 것을 다시 확인해요
  if (!resign) console.log(await remote(['put', channel, file], exe));
  console.log(await remote(['put', channel, 'latest.json'], body));
  console.log(await remote(['put', channel, 'latest.json.sig'], sig));
  console.log(await remote(['commit', channel]));
} catch (e) {
  fail(`${e instanceof Error ? e.message : e} — the server keeps the previous release until commit succeeds`);
}
console.log(resign ? `re-signed ${version} on ${channel}${manifest.halted ? ' (rollout halted)' : ''}.` : `published ${version} to ${channel}. Older installers stay only in ${distDir}.`);

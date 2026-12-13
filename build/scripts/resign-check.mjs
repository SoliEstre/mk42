// publish-update.mjs --resign 의 바탕 검사 — 서버에 있는 latest.json 을 그대로 믿고 다시 서명하면, 서버 채널 폴더에 쓸 수 있는 누군가가
// 서명 없이 바꿔 둔 목록(다른 설치 파일·피싱 문구)에 진짜 채널 키로 서명해 주게 돼요(서버 침해가 서명된 업데이트로 바뀌어요).
// 그래서 다시 서명하기 전에
//   1) 서버의 latest.json 원본 바이트와 latest.json.sig 가 이 채널의 repo 공개 키 중 하나로 맞는지(`status-signed` — base64 라 바이트가 그대로 와요),
//   2) 그 목록의 설치 파일이 여기 dist 에 남은 같은 판과 이름·크기·sha256·앱 판까지 같은지 확인하고,
//   3) 그 판이 여기서 그 채널용으로 만든 가장 새 판이고 이미 만료되지 않았는지 확인하고(checkResignTarget — 털린 서버가 진짜 서명이 붙은 옛 판을
//      내밀면 그 옛 판에 새 만료를 붙여 주게 돼요: 클라이언트를 옛 판에 묶고 새 판으로 못 가게 할 수 있어요. 일부러 할 때만 --allow-older·--allow-expired),
//   4) 정해진 필드만 옮겨요(모르는 필드는 버려요). 아키텍처별 설치 파일 files(update-files.mjs)는 형식을 검사해 그대로 옮기고,
//      그 안의 arm64 설치 파일도 여기 dist 의 같은 파일과 맞춰 봐요(publish-update.mjs — 맨 위 x64 와 같은 검사).
import { keyIndexForSignature } from './update-channel.mjs';
import { checkFilesField } from './update-files.mjs';

const FILE_RE = /^Mk42-Setup-(\d+(?:\.\d+)*)\.exe$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
/** Ed25519 서명 길이(바이트) */
const SIG_BYTES = 64;

/**
 * `ssh mk42-publish status-signed <channel>` 출력(두 줄: latest.json 의 base64, latest.json.sig 파일의 base64) → 원본 바이트·서명 바이트
 * @param {string} text
 * @returns {{ jsonBytes: Buffer, sigBytes: Buffer }}
 */
export function parseSignedStatus(text) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length !== 2 || !lines.every((l) => B64_RE.test(l))) {
    throw new Error('the server did not return latest.json and latest.json.sig (is mk42-publish.sh on the server new enough for status-signed?)');
  }
  const jsonBytes = Buffer.from(lines[0], 'base64');
  // .sig 파일 자체도 base64 한 줄(+줄바꿈)이에요
  const sigText = Buffer.from(lines[1], 'base64').toString('utf8').trim();
  if (!B64_RE.test(sigText)) throw new Error('latest.json.sig on the server is not base64');
  const sigBytes = Buffer.from(sigText, 'base64');
  if (sigBytes.length !== SIG_BYTES) throw new Error('latest.json.sig on the server is not an Ed25519 signature');
  return { jsonBytes, sigBytes };
}

/**
 * 서버의 지금 목록이 이 채널 키로 서명된 것인지 확인하고 형식을 검사해요. 서명이 안 맞으면 다시 서명하지 않아요.
 * @param {{ channel: string, jsonBytes: Buffer, sigBytes: Buffer, pems: string[] }} p
 * @returns {{ cur: Record<string, unknown>, keyIndex: number }}
 */
export function verifyPublishedRelease({ channel, jsonBytes, sigBytes, pems }) {
  const keyIndex = keyIndexForSignature(jsonBytes, sigBytes, pems);
  if (keyIndex < 0) {
    throw new Error(`latest.json on ${channel} is not signed by any ${channel} key — refusing to re-sign it (check the server; publish a fresh release from a local build instead)`);
  }
  let cur;
  try {
    cur = JSON.parse(jsonBytes.toString('utf8'));
  } catch {
    throw new Error(`latest.json on ${channel} is not JSON`);
  }
  if (typeof cur !== 'object' || cur === null || Array.isArray(cur) || cur.product !== 'mk42') throw new Error(`nothing published on ${channel} to re-sign`);
  if (cur.channel !== channel) throw new Error(`the server's latest.json says channel ${cur.channel}, not ${channel}`);
  if (typeof cur.file !== 'string' || !FILE_RE.test(cur.file)) throw new Error(`the server's latest.json has a bad file name: ${cur.file}`);
  if (!Number.isSafeInteger(cur.size) || cur.size <= 0 || typeof cur.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(cur.sha256)) {
    throw new Error("the server's latest.json has no valid size/sha256");
  }
  if (typeof cur.version !== 'string' || !VERSION_RE.test(cur.version)) throw new Error("the server's latest.json has no valid version");
  if (FILE_RE.exec(cur.file)[1] !== cur.version) throw new Error(`the server's latest.json names ${cur.file} for version ${cur.version}`);
  // 아키텍처별 설치 파일(있으면) — 틀린 꼴이면 다시 서명하지 않아요(버리고 서명하면 그 아키텍처 배포가 말없이 빠져요)
  checkFilesField(cur);
  return { cur, keyIndex };
}

/**
 * 서버 목록의 설치 파일이 여기 dist 에 남은 것과 같은지 — 이름·크기·sha256·앱 판
 * @param {Record<string, unknown>} cur
 * @param {{ file: string, size: number, sha256: string, appVersion?: string }} local
 */
export function matchLocalInstaller(cur, local) {
  if (local.file !== cur.file) throw new Error(`local installer ${local.file} is not ${cur.file}`);
  if (local.size !== cur.size) throw new Error(`size of the local ${local.file} (${local.size}) differs from the server's latest.json (${cur.size})`);
  if (String(local.sha256).toLowerCase() !== String(cur.sha256).toLowerCase()) throw new Error(`sha256 of the local ${local.file} differs from the server's latest.json`);
  if (local.appVersion !== cur.appVersion) throw new Error(`app version of the local package (${local.appVersion ?? '?'}) differs from the server's latest.json (${cur.appVersion ?? '?'})`);
}

const cmpVersion = (a, b) => {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
};

/**
 * 다시 서명할 판이 맞는지 — 서버가 준 판(cur)이 여기 dist 에서 그 채널용으로 만든 가장 새 판(localVersions 가운데 가장 높은 것)이 아니거나,
 * 이미 만료된 목록이면 throw. 털린 서버가 진짜 서명이 붙은 옛 목록을 내밀어도 그 위에 새 서명(새 만료)을 붙여 주지 않게.
 * 운영자가 일부러 할 때만 allowOlder(옛 판으로 되돌리기)·allowExpired(만료를 놓친 판 되살리기).
 * @param {Record<string, unknown>} cur  verifyPublishedRelease 를 통과한 목록
 * @param {{ localVersions: string[], now?: number, allowOlder?: boolean, allowExpired?: boolean }} o
 */
export function checkResignTarget(cur, { localVersions, now = Date.now(), allowOlder = false, allowExpired = false }) {
  const version = String(cur.version);
  const newest = [...localVersions].filter((v) => VERSION_RE.test(v)).sort(cmpVersion).at(-1);
  if (!allowOlder) {
    if (newest === undefined) throw new Error(`no installer built here for this channel — cannot tell whether ${version} is the newest release (pass --allow-older to re-sign it anyway)`);
    if (cmpVersion(version, newest) < 0) {
      throw new Error(`the server's latest.json is ${version}, but ${newest} was built here for this channel — refusing to re-sign an older release (a server serving an old signed manifest?). Pass --allow-older only if you mean to roll back`);
    }
  }
  if (cur.expires !== undefined && !allowExpired) {
    const at = Date.parse(String(cur.expires));
    if (!Number.isFinite(at) || at <= now) {
      throw new Error(`the server's latest.json expired at ${cur.expires} — refusing to revive it (publish a fresh release, or pass --allow-expired if you only missed the renewal)`);
    }
  }
}

/** 다시 서명할 때 옮기는 필드(그 밖의 필드는 버려요 — files·minVersion·halted 는 resignBase 가 형식을 본 뒤 따로 옮겨요) */
export const RESIGN_FIELDS = ['schema', 'product', 'channel', 'version', 'appVersion', 'publishedAt', 'file', 'size', 'sha256', 'notes'];

/**
 * 검사를 마친 목록에서 정해진 필드만 골라요. minVersion·halted 는 형식이 맞을 때만 이어 써요(expires·signedAt 은 부르는 쪽이 새로 정해요).
 * @param {Record<string, unknown>} cur
 */
export function resignBase(cur) {
  /** @type {Record<string, unknown>} */
  const base = {};
  for (const k of RESIGN_FIELDS) {
    if (cur[k] === undefined) continue;
    if (k === 'notes') {
      const n = cur.notes;
      if (typeof n !== 'object' || n === null || Array.isArray(n) || !Object.values(n).every((v) => typeof v === 'string')) continue;
      base.notes = { ...n };
      continue;
    }
    base[k] = cur[k];
  }
  if (typeof cur.minVersion === 'string' && VERSION_RE.test(cur.minVersion)) base.minVersion = cur.minVersion;
  // files 는 verifyPublishedRelease 가 검사한 꼴만(아는 키만 남긴 사본) — 틀린 꼴이면 여기서도 throw
  const files = checkFilesField(cur);
  if (files) base.files = files;
  if (cur.halted === true) base.halted = true;
  return base;
}

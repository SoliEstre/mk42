// package.mjs의 업데이트 채널 인자(계약 C4) — 패키지 루트의 update.json {channel,url,publicKey,publicKeys}와 (내부 채널만) update.secret.
//   --update-channel internal|stable   --update-url <바탕 주소, 기본 https://mk42.estre.so/updates/>   --update-auth-file <user:password 한 줄 파일>
// 공개 키는 채널마다 build/ 아래 파일(CHANNEL_PUBLIC_KEY_FILES — 첫째가 주 키, stable은 주·예비 두 개). 개인 키는 빌드 PC ~/.secrets에만,
// 예비 키는 오프라인 매체에만 둬요. 해시 목록 키(hashlist-signing.pub.pem)는 업데이트 키로 절대 받지 않아요. 자격 증명 내용은 어디에도 출력하지 않아요.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { join, resolve } from 'node:path';

export const DEFAULT_UPDATE_URL = 'https://mk42.estre.so/updates/';
export const UPDATE_CHANNELS = ['internal', 'stable'];

/**
 * 채널 → build/ 아래 업데이트 서명 공개 키 파일(0번 = 주 키, 나머지 = 예비 키). 다 있어야 그 채널을 만들 수 있어요.
 * 채널끼리, 그리고 해시 목록 키와 겹치면 안 돼요(DER로 비교).
 */
export const CHANNEL_PUBLIC_KEY_FILES = {
  internal: ['update-signing.pub.pem'],
  stable: ['update-signing.stable.pub.pem', 'update-signing.stable-spare.pub.pem'],
};
/** 해시 목록 서명 공개 키 — 업데이트 키로는 절대 쓰지 않아요 */
export const HASHLIST_PUBLIC_KEY_FILE = 'hashlist-signing.pub.pem';
/** 채널 → 기본 서명 개인 키 파일 이름(~/.secrets 아래, 여기서 읽지 않아요). 예비 키는 기본 경로가 없어요(--key + --allow-spare) */
export const CHANNEL_SIGNING_KEY = {
  internal: 'mk42-update-signing.key',
  stable: 'mk42-stable-signing.key',
};
/** update.json publicKeys 최대 개수(데몬 updater.ts와 같아요) */
export const MAX_PUBLIC_KEYS = 4;

/** PEM → SPKI DER(형식이 틀리면 throw) */
function derOf(pem) {
  return createPublicKey({ key: pem, format: 'pem' }).export({ type: 'spki', format: 'der' });
}

/** 로그용 지문 — SPKI DER sha256의 앞 12자리 */
export function keyFingerprint(pem) {
  return createHash('sha256').update(derOf(pem)).digest('hex').slice(0, 12);
}

/** 두 PEM이 같은 공개 키인지(공백·줄바꿈 차이는 무시 — DER 비교). 읽을 수 없으면 false */
export function sameKey(pemA, pemB) {
  try {
    return derOf(pemA).equals(derOf(pemB));
  } catch {
    return false;
  }
}

/** 이 서명을 맞추는 첫 키의 번호(없으면 -1) */
export function keyIndexForSignature(body, signature, pems) {
  for (let i = 0; i < pems.length; i++) {
    try {
      if (verify(null, body, createPublicKey({ key: pems[i], format: 'pem' }), signature)) return i;
    } catch {
      // 읽을 수 없는 키는 건너뛰어요
    }
  }
  return -1;
}

/** 패키지 update.json이 믿는 키들(publicKeys, 없으면 옛 꼴 publicKey 하나) — 문자열만 */
export function trustedKeysOf(pkgUpdate) {
  const list = Array.isArray(pkgUpdate?.publicKeys) ? pkgUpdate.publicKeys : [pkgUpdate?.publicKey];
  return list.filter((p) => typeof p === 'string');
}

/**
 * publish-update.mjs의 서명 키 관문(순수 함수 — daemon/test/publishGates.test.ts가 시험해요). 맞으면 repo 키 번호, 아니면 throw(까닭).
 *  1) 해시 목록 키는 업데이트 키가 아니에요.
 *  2) 서명 키가 그 채널의 repo 공개 키(0번 주 키, 나머지 예비 키) 가운데 하나여야 해요 — 아니면 설치본이 전부 거절해요.
 *  3) 예비 키는 --allow-spare가 있어야 해요(비상용).
 *  4) 올릴(다시 서명할) 패키지의 update.json이 그 서명 키를 믿어야 해요.
 *  5) 새 판을 예비 키로 서명하는데 그 패키지가 아직 주 키를 믿으면 거절해요 — 주 키가 유출됐으면 새 설치본도 그 키를 계속 믿게 되니까
 *     먼저 키 파일을 바꿔(배포 README «키 교체») 다시 만들어야 해요. 주 키를 잃기만 했으면(유출 아님) --keep-primary로 넘길 수 있어요.
 *     다시 서명(--resign — 이미 나간 판의 배포 멈춤·만료 늘리기)은 그 판의 신뢰 집합을 바꿀 수 없어서 이 검사를 하지 않아요.
 * @param {{ channel: string, signerPem: string, repoPems: string[], hashlistPem?: string, trustedPems: string[], allowSpare?: boolean, keepPrimary?: boolean, resign?: boolean }} o
 * @returns {number}
 */
export function checkSigningKey(o) {
  if (o.hashlistPem && sameKey(o.signerPem, o.hashlistPem)) throw new Error('this is the hash-list key, not an update key');
  const keyIndex = o.repoPems.findIndex((p) => sameKey(p, o.signerPem));
  if (keyIndex < 0) {
    throw new Error(`signing key is not one of the ${o.channel} keys (${(CHANNEL_PUBLIC_KEY_FILES[o.channel] ?? []).join(', ')}) — installs would reject this update`);
  }
  if (keyIndex > 0 && !o.allowSpare) throw new Error('this is the spare key — pass --allow-spare for an emergency rotation');
  if (!o.trustedPems.some((p) => sameKey(p, o.signerPem))) {
    throw new Error(
      `the package ${o.resign ? 'of this release' : 'being published'} would not trust its own signing key — ${o.resign ? 'publish a fresh release instead' : 'rebuild after the key files are final'}`,
    );
  }
  if (keyIndex > 0 && !o.resign && !o.keepPrimary && o.trustedPems.some((p) => sameKey(p, o.repoPems[0]))) {
    throw new Error(
      'signing a new release with the spare key, but the package still trusts the primary key — if the primary leaked, replace the key files first (server README «key rotation») and rebuild; pass --keep-primary only if the primary was lost, not leaked',
    );
  }
  return keyIndex;
}

const isMissing = (e) => e?.code === 'ENOENT';

/**
 * 채널의 공개 키 파일을 읽고 검사해요 — 다 있어야 하고, Ed25519 PEM이고, 채널 안에서 중복이 없고, 다른 채널의 키 파일·해시 목록 키와 겹치지 않아야 해요
 * (다른 파일은 있을 때만 비교해요 — 공개 소스에는 internal 키가 없어요).
 * @param {string} buildDir
 * @param {string} channel
 * @param {(p: string) => Promise<string>} [readFile]
 * @returns {Promise<{ pems: string[], ders: Buffer[], fingerprints: string[] }>}
 */
export async function readChannelPublicKeys(buildDir, channel, readFile = (p) => fsp.readFile(p, 'utf8')) {
  const files = CHANNEL_PUBLIC_KEY_FILES[channel];
  if (!files) throw new Error(`no update keys are defined for channel ${channel}`);
  if (files.length > MAX_PUBLIC_KEYS) throw new Error(`channel ${channel} lists more than ${MAX_PUBLIC_KEYS} update keys`);
  const pems = [];
  const ders = [];
  for (const file of files) {
    let pem;
    try {
      pem = await readFile(join(buildDir, file));
    } catch (e) {
      if (isMissing(e)) throw new Error(`${file} not found — channel ${channel} is not available in this source tree`);
      throw e;
    }
    let key;
    try {
      key = createPublicKey({ key: pem, format: 'pem' });
    } catch {
      throw new Error(`${file} is not a PEM public key`);
    }
    if (key.asymmetricKeyType !== 'ed25519') throw new Error(`${file} is not an Ed25519 key`);
    const der = key.export({ type: 'spki', format: 'der' });
    if (ders.some((d) => d.equals(der))) throw new Error(`${file} repeats another ${channel} update key`);
    pems.push(pem);
    ders.push(der);
  }
  const others = [
    ...Object.entries(CHANNEL_PUBLIC_KEY_FILES)
      .filter(([c]) => c !== channel)
      .flatMap(([c, fs]) => fs.map((f) => ({ file: f, what: `the ${c} key ${f}` }))),
    { file: HASHLIST_PUBLIC_KEY_FILE, what: `the hash-list key ${HASHLIST_PUBLIC_KEY_FILE}` },
  ];
  for (const o of others) {
    let pem;
    try {
      pem = await readFile(join(buildDir, o.file));
    } catch (e) {
      if (isMissing(e)) continue;
      throw e;
    }
    let der;
    try {
      der = derOf(pem);
    } catch {
      continue; // 그 채널을 만들 때 그쪽 검사가 막아요
    }
    if (ders.some((d) => d.equals(der))) throw new Error(`update keys of ${channel} overlap ${o.what}`);
  }
  const fingerprints = ders.map((d) => createHash('sha256').update(d).digest('hex').slice(0, 12));
  return { pems, ders, fingerprints };
}

/**
 * @param {{ channel?: string, url?: string, authFile?: string }} opts
 * @param {{ buildDir: string, readFile?: (p: string) => Promise<string> }} deps
 * @returns {Promise<{ config: { channel: string, url: string, publicKey: string, publicKeys: string[] }, fingerprints: string[], secret?: string } | undefined>}
 *   fingerprints는 로그용(키 내용은 출력하지 않아요)
 */
export async function resolveUpdateChannel(opts, deps) {
  const readFile = deps.readFile ?? ((p) => fsp.readFile(p, 'utf8'));
  if (!opts.channel) {
    if (opts.authFile || opts.url) throw new Error('--update-url / --update-auth-file need --update-channel');
    return undefined;
  }
  if (!UPDATE_CHANNELS.includes(opts.channel)) throw new Error(`--update-channel must be one of ${UPDATE_CHANNELS.join(', ')}`);
  if (opts.channel === 'stable' && opts.authFile) {
    throw new Error('--update-auth-file is for the internal channel only — a stable (public) package must not carry a credential');
  }
  let url;
  try {
    url = new URL(opts.url ?? DEFAULT_UPDATE_URL);
  } catch {
    throw new Error('--update-url is not a URL');
  }
  if (url.protocol !== 'https:') throw new Error('--update-url must be https');
  if (url.username || url.password || url.search || url.hash) throw new Error('--update-url must not carry credentials, a query or a fragment');
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  const { pems, fingerprints } = await readChannelPublicKeys(deps.buildDir, opts.channel, readFile);
  // publicKey(주 키)는 publicKeys를 모르는 옛 데몬·설치 엔진이 읽어요
  const config = { channel: opts.channel, url: url.href, publicKey: pems[0], publicKeys: pems };
  if (!opts.authFile) return { config, fingerprints };
  let secret = await readFile(resolve(opts.authFile));
  if (secret.charCodeAt(0) === 0xfeff) secret = secret.slice(1);
  secret = secret.trim();
  // 내용은 오류에도 넣지 않아요
  if (secret.length > 512 || !/^[^:\r\n]+:[^\r\n]+$/.test(secret)) throw new Error(`${opts.authFile} must hold one line in user:password form`);
  return { config, fingerprints, secret };
}

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * 패키지 폴더에 update.json(·update.secret)을 쓰고 manifest.update 값을 돌려줘요(크기·sha256 — 엔진이 맞춰 봐요).
 * @param {string} dir 패키지(.partial) 폴더
 * @param {{ config: { channel: string, url: string, publicKey: string, publicKeys: string[] }, secret?: string }} u
 */
export async function writePackageUpdate(dir, u) {
  const configText = `${JSON.stringify(u.config, null, 2)}\n`;
  await fsp.writeFile(join(dir, 'update.json'), configText);
  const update = {
    channel: u.config.channel,
    config: { file: 'update.json', size: Buffer.byteLength(configText), sha256: sha256(configText) },
  };
  if (u.secret !== undefined) {
    await fsp.writeFile(join(dir, 'update.secret'), u.secret);
    update.secret = { file: 'update.secret', size: Buffer.byteLength(u.secret), sha256: sha256(u.secret) };
  }
  return update;
}

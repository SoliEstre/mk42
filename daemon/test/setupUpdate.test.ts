// 설치 패키지의 업데이트 채널(계약 C4) — package.mjs 인자(build/scripts/update-channel.mjs), manifest.update 검사, 설치 기록·자격 증명 처리.
import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateManifest, type PackageManifest } from '../src/setup/manifest.ts';
import { planUpdateRecord } from '../src/setup/plan.ts';
import { parseUpdateConfig } from '../src/updater.ts';
import { tempDir } from './helpers.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');

type PackageUpdateConfig = { channel: string; url: string; publicKey: string; publicKeys: string[] };
interface UpdateChannelModule {
  DEFAULT_UPDATE_URL: string;
  CHANNEL_PUBLIC_KEY_FILES: Record<string, string[]>;
  HASHLIST_PUBLIC_KEY_FILE: string;
  resolveUpdateChannel(
    opts: { channel?: string; url?: string; authFile?: string },
    deps: { buildDir: string; readFile?: (p: string) => Promise<string> },
  ): Promise<{ config: PackageUpdateConfig; fingerprints: string[]; secret?: string } | undefined>;
  writePackageUpdate(dir: string, u: { config: PackageUpdateConfig; secret?: string }): Promise<unknown>;
  readChannelPublicKeys(buildDir: string, channel: string): Promise<{ pems: string[]; ders: Buffer[]; fingerprints: string[] }>;
  keyIndexForSignature(body: Buffer, signature: Buffer, pems: string[]): number;
  sameKey(a: string, b: string): boolean;
}
const uc = (await import(pathToFileURL(join(repo, 'build', 'scripts', 'update-channel.mjs')).href)) as UpdateChannelModule;

const newKey = () => {
  const k = generateKeyPairSync('ed25519');
  return { privateKey: k.privateKey, pem: k.publicKey.export({ type: 'spki', format: 'pem' }).toString() };
};

/** 시험용 build 폴더 — 채널마다 새 Ed25519 키(파일 이름은 CHANNEL_PUBLIC_KEY_FILES 그대로) + 해시 목록 키 */
function keyDir(dir: string): Record<string, ReturnType<typeof newKey>> {
  const out: Record<string, ReturnType<typeof newKey>> = {};
  for (const f of [...Object.values(uc.CHANNEL_PUBLIC_KEY_FILES).flat(), uc.HASHLIST_PUBLIC_KEY_FILE]) {
    out[f] = newKey();
    writeFileSync(join(dir, f), out[f]!.pem);
  }
  return out;
}

/** 이 시험 파일의 build 폴더(내부 키 포함) — 파일마다 한 번 */
const shared = tempDir('mk42-pkg-keys-');
const sharedKeys = keyDir(shared.dir);
const BUILD = shared.dir;
process.on('exit', () => shared.cleanup());

const H = 'a'.repeat(64);
function manifest(over: Partial<PackageManifest> = {}): PackageManifest {
  return {
    schema: 1,
    product: 'mark42',
    version: '2026.1105.143012',
    createdAt: '2026-11-05T14:30:12.000Z',
    source: { mark42Commit: 'abc1234', dirty: false, upstreamTag: '1.143.1' },
    appExe: 'Mk42.exe',
    components: [
      { name: 'runtime', version: '24.20.0', dir: 'runtime', treeHash: H, fileCount: 1, size: 1 },
      { name: 'daemon', version: '2026.1105.143012', dir: 'daemon', treeHash: H, fileCount: 4, size: 1 },
      { name: 'app', version: '1.143.1-e646868', dir: 'app', treeHash: H, fileCount: 9, size: 1 },
      { name: 'hub', version: '2026.1105.143012', dir: 'hub', treeHash: H, fileCount: 1, size: 1 },
      { name: 'extension', version: '0.1.13178646', dir: 'extension', treeHash: H, fileCount: 1, size: 1 },
    ],
    ...over,
  };
}

test('package update channel: internal has one key, stable has primary + spare; the engine accepts what the builder writes', async () => {
  const r = await uc.resolveUpdateChannel({ channel: 'internal' }, { buildDir: BUILD });
  assert.ok(r);
  assert.equal(r.config.url, 'https://mk42.estre.so/updates/');
  assert.equal(r.secret, undefined);
  assert.deepEqual(r.config.publicKeys, [sharedKeys['update-signing.pub.pem']!.pem]);
  assert.equal(r.config.publicKey, r.config.publicKeys[0]);
  assert.deepEqual(parseUpdateConfig(r.config), r.config, 'the engine accepts what the builder writes');
  assert.equal(await uc.resolveUpdateChannel({}, { buildDir: BUILD }), undefined, 'no flag → no channel');

  const s = await uc.resolveUpdateChannel({ channel: 'stable' }, { buildDir: BUILD });
  assert.ok(s);
  assert.equal(s.config.publicKeys.length, 2);
  assert.equal(s.config.publicKey, s.config.publicKeys[0]);
  assert.equal(s.config.publicKeys[0], sharedKeys['update-signing.stable.pub.pem']!.pem);
  assert.equal(s.config.publicKeys[1], sharedKeys['update-signing.stable-spare.pub.pem']!.pem);
  assert.equal(s.fingerprints.length, 2);
  for (const fp of s.fingerprints) assert.match(fp, /^[0-9a-f]{12}$/);
  assert.deepEqual(parseUpdateConfig(s.config), s.config);
});

test('package update channel: a missing key file, overlapping keys or a non-Ed25519 key are refused', async () => {
  const t = tempDir('mk42-pkg-keys-');
  try {
    const k = keyDir(t.dir);
    const put = (f: string, pem: string) => writeFileSync(join(t.dir, f), pem);
    // 예비 키 파일이 없으면 stable을 만들 수 없어요
    rmSync(join(t.dir, 'update-signing.stable-spare.pub.pem'));
    await assert.rejects(uc.resolveUpdateChannel({ channel: 'stable' }, { buildDir: t.dir }), /update-signing\.stable-spare\.pub\.pem not found/);
    // 공개 소스처럼 internal 키가 없으면 internal은 안 되고, stable은 돼요
    put('update-signing.stable-spare.pub.pem', k['update-signing.stable-spare.pub.pem']!.pem);
    rmSync(join(t.dir, 'update-signing.pub.pem'));
    await assert.rejects(uc.resolveUpdateChannel({ channel: 'internal' }, { buildDir: t.dir }), /not available in this source tree/);
    assert.ok(await uc.resolveUpdateChannel({ channel: 'stable' }, { buildDir: t.dir }));
    // 예비 키가 internal 키와 같으면 거절(CRLF로 바꿔도 같은 키)
    put('update-signing.pub.pem', k['update-signing.stable-spare.pub.pem']!.pem.replace(/\n/g, '\r\n'));
    await assert.rejects(uc.resolveUpdateChannel({ channel: 'stable' }, { buildDir: t.dir }), /overlap/);
    await assert.rejects(uc.resolveUpdateChannel({ channel: 'internal' }, { buildDir: t.dir }), /overlap/);
    put('update-signing.pub.pem', k['update-signing.pub.pem']!.pem);
    // 해시 목록 키는 업데이트 키가 될 수 없어요
    put(uc.HASHLIST_PUBLIC_KEY_FILE, k['update-signing.stable.pub.pem']!.pem);
    await assert.rejects(uc.resolveUpdateChannel({ channel: 'stable' }, { buildDir: t.dir }), /overlap the hash-list key/);
    put(uc.HASHLIST_PUBLIC_KEY_FILE, k[uc.HASHLIST_PUBLIC_KEY_FILE]!.pem);
    // 채널 안 중복
    put('update-signing.stable-spare.pub.pem', k['update-signing.stable.pub.pem']!.pem);
    await assert.rejects(uc.resolveUpdateChannel({ channel: 'stable' }, { buildDir: t.dir }), /repeats/);
    // RSA·PEM 아님
    put('update-signing.stable-spare.pub.pem', generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ type: 'spki', format: 'pem' }).toString());
    await assert.rejects(uc.resolveUpdateChannel({ channel: 'stable' }, { buildDir: t.dir }), /Ed25519/);
    put('update-signing.stable-spare.pub.pem', 'not a key');
    await assert.rejects(uc.resolveUpdateChannel({ channel: 'stable' }, { buildDir: t.dir }), /not a PEM public key/);
  } finally {
    t.cleanup();
  }
});

test('committed public keys: stable primary + spare are distinct Ed25519 keys and the hash-list key is disjoint from every update key', async () => {
  const build = join(repo, 'build');
  const stable = await uc.readChannelPublicKeys(build, 'stable');
  assert.equal(stable.pems.length, 2);
  assert.ok(!stable.ders[0]!.equals(stable.ders[1]!));
  const hashlist = readFileSync(join(build, uc.HASHLIST_PUBLIC_KEY_FILE), 'utf8');
  assert.equal(createPublicKey(hashlist).asymmetricKeyType, 'ed25519');
  for (const p of stable.pems) assert.equal(uc.sameKey(p, hashlist), false);
});

test('signing helpers: keyIndexForSignature finds the spare, never the hash-list key; sameKey ignores PEM whitespace', () => {
  const pems = [sharedKeys['update-signing.stable.pub.pem']!.pem, sharedKeys['update-signing.stable-spare.pub.pem']!.pem];
  const body = Buffer.from('{"schema":1}\n');
  assert.equal(uc.keyIndexForSignature(body, sign(null, body, sharedKeys['update-signing.stable.pub.pem']!.privateKey), pems), 0);
  assert.equal(uc.keyIndexForSignature(body, sign(null, body, sharedKeys['update-signing.stable-spare.pub.pem']!.privateKey), pems), 1);
  assert.equal(uc.keyIndexForSignature(body, sign(null, body, sharedKeys[uc.HASHLIST_PUBLIC_KEY_FILE]!.privateKey), pems), -1);
  assert.equal(uc.keyIndexForSignature(Buffer.from('other'), sign(null, body, sharedKeys['update-signing.stable.pub.pem']!.privateKey), pems), -1);
  assert.equal(uc.sameKey(pems[0]!, pems[0]!.replace(/\n/g, '\r\n')), true);
  assert.equal(uc.sameKey(pems[0]!, `\n${pems[0]!}\n\n`), true);
  assert.equal(uc.sameKey(pems[0]!, pems[1]!), false);
  assert.equal(uc.sameKey(pems[0]!, 'junk'), false);
});

test('package update channel: refuses bad combinations and never echoes the credential', async () => {
  const t = tempDir('mk42-pkg-update-');
  try {
    const auth = join(t.dir, 'auth.txt');
    writeFileSync(auth, '﻿mk42:very-secret-value\r\n');
    const ok = await uc.resolveUpdateChannel({ channel: 'internal', url: 'https://mk42.estre.so/updates', authFile: auth }, { buildDir: BUILD });
    assert.equal(ok?.secret, 'mk42:very-secret-value');
    assert.equal(ok?.config.url, 'https://mk42.estre.so/updates/');
    await assert.rejects(uc.resolveUpdateChannel({ channel: 'stable', authFile: auth }, { buildDir: BUILD }), /internal channel only/);
    await assert.rejects(uc.resolveUpdateChannel({ authFile: auth }, { buildDir: BUILD }), /need --update-channel/);
    await assert.rejects(uc.resolveUpdateChannel({ channel: 'beta' }, { buildDir: BUILD }), /must be one of/);
    await assert.rejects(uc.resolveUpdateChannel({ channel: 'internal', url: 'http://mk42.estre.so/updates/' }, { buildDir: BUILD }), /https/);
    await assert.rejects(uc.resolveUpdateChannel({ channel: 'internal', url: 'https://u:p@mk42.estre.so/' }, { buildDir: BUILD }), /credentials/);
    writeFileSync(auth, 'no-colon-very-secret-value');
    await assert.rejects(
      uc.resolveUpdateChannel({ channel: 'internal', authFile: auth }, { buildDir: BUILD }),
      (e: Error) => /user:password/.test(e.message) && !e.message.includes('very-secret-value'),
    );
  } finally {
    t.cleanup();
  }
});

test('package update channel: update.json/update.secret hashes in manifest.update are what the engine validates', async () => {
  const t = tempDir('mk42-pkg-update-');
  try {
    const r = await uc.resolveUpdateChannel({ channel: 'internal' }, { buildDir: BUILD });
    const update = (await uc.writePackageUpdate(t.dir, { ...r!, secret: 'mk42:tok' })) as PackageManifest['update'];
    const cfgText = readFileSync(join(t.dir, 'update.json'));
    assert.equal(update!.config.sha256, createHash('sha256').update(cfgText).digest('hex'));
    assert.equal(update!.config.size, cfgText.length);
    assert.equal(update!.secret!.sha256, createHash('sha256').update('mk42:tok').digest('hex'));
    assert.deepEqual(JSON.parse(cfgText.toString('utf8')), r!.config);
    assert.equal(validateManifest(manifest({ update })).update?.channel, 'internal');
    // 형식이 틀리면 거절
    const bad = [
      { ...update!, channel: 'Bad' },
      { ...update!, config: { ...update!.config, file: '../update.json' } },
      { ...update!, config: { ...update!.config, sha256: 'x' } },
      { ...update!, secret: { ...update!.secret!, file: 'auth.secret' } },
      { ...update!, secret: { ...update!.secret!, size: 5000 } },
    ];
    for (const b of bad) assert.throws(() => validateManifest(manifest({ update: b })), /invalid manifest\.json/, JSON.stringify(b));
    assert.equal(validateManifest(manifest()).update, undefined, 'packages without a channel stay valid');
  } finally {
    t.cleanup();
  }
});

test('planUpdateRecord: keep without a package channel; write/keep/remove the credential by channel', () => {
  const internal = { channel: 'internal', url: 'https://mk42.estre.so/updates/', publicKey: 'K', publicKeys: ['K'] };
  const nulls = { channel: null, url: null, publicKey: null, publicKeys: null };
  assert.deepEqual(planUpdateRecord(undefined, undefined, false), { update: nulls, secret: 'keep' });
  assert.deepEqual(planUpdateRecord(internal, undefined, false), { update: internal, secret: 'keep' }, 'reinstall without update.json keeps the channel');
  assert.deepEqual(planUpdateRecord(nulls, internal, true), { update: internal, secret: 'write' });
  assert.deepEqual(planUpdateRecord(internal, internal, false), { update: internal, secret: 'keep' }, 'same channel, no new credential');
  const stable = { ...internal, channel: 'stable' };
  assert.deepEqual(planUpdateRecord(internal, stable, false), { update: stable, secret: 'remove' }, 'credential is not carried to another channel');
  const moved = { ...internal, url: 'https://other.example/updates/' };
  assert.equal(planUpdateRecord(internal, moved, false).secret, 'remove', 'credential is not sent to another server');
  assert.deepEqual(planUpdateRecord({ channel: 5 } as never, undefined, false).update, nulls, 'junk in the old record is dropped');
});

test('planUpdateRecord: a new package replaces the trusted key set (never merges); old records without publicKeys stay null', () => {
  const url = 'https://mk42.estre.so/updates/';
  const prev = { channel: 'stable', url, publicKey: 'X', publicKeys: ['X'] };
  const r = planUpdateRecord(prev, { channel: 'stable', url, publicKey: 'A', publicKeys: ['A', 'B'] }, false);
  assert.deepEqual(r.update, { channel: 'stable', url, publicKey: 'A', publicKeys: ['A', 'B'] }, 'no X left');
  assert.equal(r.secret, 'keep');
  assert.equal(planUpdateRecord({ channel: 'stable', url, publicKey: 'X' }, undefined, false).update.publicKeys, null, 'an old record without publicKeys');
  assert.equal(planUpdateRecord({ channel: 'stable', url, publicKey: 'X', publicKeys: [1, 'x'] } as never, undefined, false).update.publicKeys, null, 'junk dropped');
  assert.deepEqual(planUpdateRecord(prev, undefined, false).update.publicKeys, ['X'], 'reinstall without update.json keeps the set');
});

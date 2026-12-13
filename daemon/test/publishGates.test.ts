// publish-update.mjs의 서명 키 관문(build/scripts/update-channel.mjs checkSigningKey·trustedKeysOf) — 해시 목록 키 거절, 그 채널 키만,
// 예비 키는 --allow-spare, 패키지가 서명 키를 믿는지, 예비 키로 새 판을 올릴 때 패키지가 아직 주 키를 믿으면 거절(--keep-primary 예외).
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');

interface GateInput {
  channel: string;
  signerPem: string;
  repoPems: string[];
  hashlistPem?: string;
  trustedPems: string[];
  allowSpare?: boolean;
  keepPrimary?: boolean;
  resign?: boolean;
}
interface UpdateChannelModule {
  checkSigningKey(o: GateInput): number;
  trustedKeysOf(pkgUpdate: unknown): string[];
}
const uc = (await import(pathToFileURL(join(repo, 'build', 'scripts', 'update-channel.mjs')).href)) as UpdateChannelModule;

const pem = (): string => generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
const PRIMARY = pem();
const SPARE = pem();
const SPARE2 = pem();
const INTERNAL = pem();
const HASHLIST = pem();
const STABLE = [PRIMARY, SPARE];
const gate = (o: Partial<GateInput>): number =>
  uc.checkSigningKey({ channel: 'stable', signerPem: PRIMARY, repoPems: STABLE, hashlistPem: HASHLIST, trustedPems: STABLE, ...o });

test('publish gates: the primary key of the channel passes (key #0); line endings do not matter', () => {
  assert.equal(gate({}), 0);
  assert.equal(gate({ signerPem: PRIMARY.replace(/\n/g, '\r\n') }), 0);
  assert.equal(uc.checkSigningKey({ channel: 'internal', signerPem: INTERNAL, repoPems: [INTERNAL], trustedPems: [INTERNAL] }), 0, 'no hash-list file (public tree) is fine');
});

test('publish gates: the hash-list key is refused even if a package lists it; a key of another channel or a random key is refused', () => {
  assert.throws(() => gate({ signerPem: HASHLIST, repoPems: [HASHLIST], trustedPems: [HASHLIST] }), /hash-list key, not an update key/);
  assert.throws(() => gate({ signerPem: INTERNAL }), /not one of the stable keys \(update-signing\.stable\.pub\.pem, update-signing\.stable-spare\.pub\.pem\)/);
  assert.throws(() => uc.checkSigningKey({ channel: 'internal', signerPem: PRIMARY, repoPems: [INTERNAL], trustedPems: [INTERNAL] }), /not one of the internal keys/);
  assert.throws(() => gate({ signerPem: pem() }), /installs would reject this update/);
});

test('publish gates: the spare key needs --allow-spare', () => {
  assert.throws(() => gate({ signerPem: SPARE, trustedPems: [SPARE, SPARE2] }), /spare key — pass --allow-spare/);
  assert.equal(gate({ signerPem: SPARE, trustedPems: [SPARE, SPARE2], allowSpare: true }), 1);
});

test('publish gates: the package must trust its own signing key (new release and re-sign)', () => {
  assert.throws(() => gate({ trustedPems: [SPARE] }), /package being published would not trust its own signing key — rebuild/);
  assert.throws(() => gate({ trustedPems: [SPARE], resign: true }), /package of this release would not trust its own signing key — publish a fresh release/);
  assert.throws(() => gate({ trustedPems: [] }), /would not trust/);
});

test('publish gates: a new release signed with the spare key while its package still trusts the primary is refused unless --keep-primary (lost, not leaked); re-signing an existing release is allowed', () => {
  assert.throws(() => gate({ signerPem: SPARE, allowSpare: true }), /still trusts the primary key — if the primary leaked, replace the key files first/);
  assert.equal(gate({ signerPem: SPARE, allowSpare: true, keepPrimary: true }), 1, 'primary lost, not leaked');
  // 이미 나간 판의 배포 멈춤(--resign --halt)은 그 판의 신뢰 집합을 바꿀 수 없어요 — 예비 키로 멈출 수 있어야 해요
  assert.equal(gate({ signerPem: SPARE, allowSpare: true, resign: true }), 1);
  // 키 파일을 바꾼 뒤(예비 → 0번, 새 예비 → 1번)에는 예비 키가 주 키예요 — --allow-spare 없이
  assert.equal(uc.checkSigningKey({ channel: 'stable', signerPem: SPARE, repoPems: [SPARE, SPARE2], trustedPems: [SPARE, SPARE2] }), 0);
});

test('publish gates: trustedKeysOf reads publicKeys, falls back to the old single publicKey, and keeps strings only', () => {
  assert.deepEqual(uc.trustedKeysOf({ publicKey: PRIMARY, publicKeys: [PRIMARY, SPARE] }), [PRIMARY, SPARE]);
  assert.deepEqual(uc.trustedKeysOf({ publicKey: PRIMARY }), [PRIMARY]);
  assert.deepEqual(uc.trustedKeysOf({ publicKeys: [PRIMARY, 5, null] }), [PRIMARY]);
  assert.deepEqual(uc.trustedKeysOf(undefined), []);
});

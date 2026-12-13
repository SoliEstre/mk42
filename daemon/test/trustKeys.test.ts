// 데몬에 굳혀 넣은 해시 목록 키(trustKeys.ts)가 build/hashlist-signing.pub.pem과 같은지, 앱 업데이트 키들과 다른지
import assert from 'node:assert/strict';
import { createPublicKey } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { HASH_LIST_BASE_URL, HASHLIST_PUBLIC_KEYS } from '../src/trustKeys.ts';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const pem = (name: string): string => readFileSync(join(repo, 'build', name), 'utf8').replace(/\r\n/g, '\n');
const spki = (text: string): string => createPublicKey(text).export({ type: 'spki', format: 'der' }).toString('base64');

test('trust keys: the first compiled hash-list key is build/hashlist-signing.pub.pem verbatim, Ed25519', () => {
  assert.ok(HASHLIST_PUBLIC_KEYS.length >= 1);
  assert.equal(HASHLIST_PUBLIC_KEYS[0], pem('hashlist-signing.pub.pem'));
  for (const k of HASHLIST_PUBLIC_KEYS) assert.equal(createPublicKey(k).asymmetricKeyType, 'ed25519');
  assert.equal(new Set(HASHLIST_PUBLIC_KEYS.map(spki)).size, HASHLIST_PUBLIC_KEYS.length, 'no duplicate keys');
  assert.match(HASH_LIST_BASE_URL, /^https:\/\/[^/]+\/hashes\/v1\/$/);
});

test('trust keys: hash-list keys are separate from every app update key (a leaked list key cannot sign app updates)', () => {
  const updateKeys = ['update-signing.pub.pem', 'update-signing.stable.pub.pem', 'update-signing.stable-spare.pub.pem']
    .filter((n) => existsSync(join(repo, 'build', n)))
    .map((n) => spki(pem(n)));
  assert.ok(updateKeys.length >= 1);
  for (const k of HASHLIST_PUBLIC_KEYS) assert.ok(!updateKeys.includes(spki(k)));
});

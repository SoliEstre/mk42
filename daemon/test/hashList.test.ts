// 에이전트 확장 공식 해시 목록(hashList.ts) — 트리·목록 형식, 서명·만료·되돌림, 캐시, 기준 묶기(composeReferences)
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ReferenceConflictError, RevokedReferenceError, type ReferenceSource } from '../src/agentUpdates.ts';
import { NOT_A_FILE, type TreeHashes } from '../src/extVerify.ts';
import {
  composeReferences,
  HASH_INDEX_KIND,
  HashListReference,
  listedVersions,
  parseHashIndex,
  parseTree,
  serializeTree,
  treeDigest,
  type HashListOptions,
} from '../src/hashList.ts';
import type { FetchLike } from '../src/updater.ts';
import { tempDir } from './helpers.ts';

const keys = generateKeyPairSync('ed25519');
const PUB = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const other = generateKeyPairSync('ed25519');
const NOW = Date.parse('2026-12-13T00:00:00.000Z');
const DAY = 86_400_000;
const hex = (s: string): string => createHash('sha256').update(s).digest('hex');
const enc = (s: string): Uint8Array => Buffer.from(s, 'utf8');
const canon = (o: unknown): string => JSON.stringify(o, null, 1) + '\n';
const sigOf = (bytes: string | Uint8Array, k: KeyObject = keys.privateKey): string => sign(null, typeof bytes === 'string' ? enc(bytes) : bytes, k).toString('base64') + '\n';

const CLAUDE = 'anthropic.claude-code';
const FILES: TreeHashes = { 'package.json': hex('p'), 'extension.js': hex('e'), '.vsixmanifest': hex('m'), 'resources/a b.png': hex('r') };
const TREE = serializeTree(FILES);
const DIGEST = treeDigest(TREE);

function index(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 1,
    kind: HASH_INDEX_KIND,
    sequence: 5,
    issuedAt: new Date(NOW - DAY).toISOString(),
    expires: new Date(NOW + 44 * DAY).toISOString(),
    entries: [
      { gallery: 'marketplace', id: CLAUDE, version: '2.1.346', platform: 'win32-x64', tree: DIGEST, files: 4, basis: 'marketplace-via-vscode' },
      { gallery: 'openvsx', id: CLAUDE, version: '2.1.346', platform: 'win32-x64', tree: DIGEST, files: 4, basis: 'openvsx=marketplace' },
    ],
    ...over,
  };
}

// ---- tree format ----

test('hash list: serializeTree/parseTree round-trip — sorted by JS order, two spaces, LF, final newline, null-prototype result', () => {
  const files: TreeHashes = { 'b.js': hex('b'), 'B.js': hex('B'), 'a/z.js': hex('z'), __proto__x: hex('p') };
  const text = serializeTree(files);
  assert.deepEqual(
    text.split('\n').slice(0, -1).map((l) => l.slice(66)),
    ['B.js', '__proto__x', 'a/z.js', 'b.js'],
  );
  const back = parseTree(enc(text));
  assert.equal(Object.getPrototypeOf(back), null);
  assert.deepEqual({ ...back }, { ...files });
  assert.equal(treeDigest(text), treeDigest(enc(text)));
});

test('hash list: serializeTree refuses non-file entries, bad hashes, bad paths and empty trees', () => {
  assert.throws(() => serializeTree({ 'link.js': NOT_A_FILE }), /not a regular file/);
  assert.throws(() => serializeTree({ 'a.js': 'ABC' }), /not a regular file/);
  assert.throws(() => serializeTree({ '../a.js': hex('a') }), /bad path/);
  assert.throws(() => serializeTree({}), /empty/);
});

test('hash list: parseTree is strict — unsorted, duplicate, CRLF, non-hex, dot segments, absolute, backslash, no final newline, too many lines', () => {
  const h = hex('x');
  const bad = [
    `${h}  b.js\n${h}  a.js\n`,
    `${h}  a.js\n${h}  a.js\n`,
    `${h}  a.js\r\n`,
    `${h.toUpperCase()}  a.js\n`,
    `${h}  a/../b.js\n`,
    `${h}  ./a.js\n`,
    `${h}  a//b.js\n`,
    `${h}  /a.js\n`,
    `${h}  a\\b.js\n`,
    `${h}  a.js`,
    `${h} a.js\n`,
    '',
  ];
  for (const t of bad) assert.throws(() => parseTree(enc(t)), Error, JSON.stringify(t));
  assert.throws(() => parseTree(new Uint8Array([0xff, 0x0a])), Error, 'not UTF-8');
  const many = Array.from({ length: 200_001 }, (_, i) => `${h}  f${String(i).padStart(7, '0')}\n`).join('');
  assert.throws(() => parseTree(enc(many)), /too many lines/);
});

// ---- index format ----

test('hash list: parseHashIndex accepts a valid index and keeps entries, revoked and unknown fields out', () => {
  const ix = parseHashIndex(enc(canon(index({ extra: 1, revoked: [{ id: CLAUDE, version: '2.1.340', reason: 'bad' }] }))), NOW);
  assert.equal(ix.sequence, 5);
  assert.equal(ix.entries.length, 2);
  assert.deepEqual(ix.revoked, [{ id: CLAUDE, version: '2.1.340', reason: 'bad' }]);
  assert.ok(!('extra' in ix));
});

test('hash list: parseHashIndex rejects wrong schema/kind, bad fields, duplicates, cross-gallery tree disagreement and expiry', () => {
  const e0 = (index().entries as Record<string, unknown>[])[0]!;
  const bad: [Record<string, unknown>, RegExp][] = [
    [index({ schema: 2 }), /schema/],
    [index({ kind: 'other' }), /kind/],
    [index({ sequence: 0 }), /sequence/],
    [index({ sequence: 1.5 }), /sequence/],
    [index({ entries: [{ ...e0, id: 'not an id' }] }), /id/],
    [index({ entries: [{ ...e0, version: '2.1' }] }), /version/],
    [index({ entries: [{ ...e0, platform: 'Win32 x64' }] }), /platform/],
    [index({ entries: [{ ...e0, tree: 'abc' }] }), /tree/],
    [index({ entries: [{ ...e0, files: 0 }] }), /file count/],
    [index({ entries: [{ ...e0, gallery: 'github' }] }), /gallery/],
    [index({ entries: [e0, { ...e0, id: CLAUDE.toUpperCase() }] }), /duplicate/],
    [index({ entries: [e0, { ...e0, gallery: 'openvsx', tree: hex('other') }] }), /disagree across galleries/],
    [index({ expires: new Date(NOW).toISOString() }), /expired/],
    [index({ expires: new Date(NOW - 2 * DAY).toISOString() }), /expires is not after issuedAt|expired/],
    [index({ issuedAt: new Date(NOW + 50 * DAY).toISOString() }), /expires is not after issuedAt/],
    [index({ expires: 'tomorrow' }), /expires/],
    [index({ revoked: [{ id: CLAUDE }] }), /revoked version/],
  ];
  for (const [ix, re] of bad) assert.throws(() => parseHashIndex(enc(canon(ix)), NOW), re, re.source);
  assert.throws(() => parseHashIndex(enc('not json'), NOW), /not JSON/);
});

// ---- client ----

type Body = string | Uint8Array | { status: number } | (() => string | Uint8Array | { status: number });

function fakeServer(files: Record<string, Body>): { fetch: FetchLike; calls: { url: string; init: RequestInit }[]; files: Record<string, Body> } {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const name = new URL(url).pathname.replace(/^\/hashes\/v1\//, '');
    let b = files[name];
    if (typeof b === 'function') b = b();
    if (b === undefined) return new Response('nope', { status: 404 });
    if (typeof b === 'object' && 'status' in b) {
      if (b.status === 0) throw new TypeError('fetch failed');
      return new Response('x', { status: b.status });
    }
    return new Response(typeof b === 'string' ? b : Buffer.from(b), { status: 200 });
  };
  return { fetch, calls, files };
}

function published(ixObj: Record<string, unknown> = index(), k: KeyObject = keys.privateKey): Record<string, Body> {
  const text = canon(ixObj);
  return { 'index.json': text, 'index.json.sig': sigOf(text, k), [`trees/${DIGEST}.sha256`]: TREE };
}

function client(home: string, server: ReturnType<typeof fakeServer>, more: Partial<HashListOptions> = {}): HashListReference {
  return new HashListReference({
    home,
    baseUrl: 'https://mk42.example/hashes/v1/',
    publicKeys: [PUB],
    fetch: server.fetch,
    now: () => NOW,
    sigRetryMs: 0,
    ...more,
  });
}

const Q = { id: CLAUDE, version: '2.1.346', platform: 'win32-x64', gallery: 'openvsx' as const };

test('hash list client: a signed index and its tree give the files (via hashList); fetched with no redirects and no-cache; cached on disk', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const s = fakeServer(published());
    const r = await client(dir, s).reference(Q);
    assert.equal(r.via, 'hashList');
    assert.deepEqual({ ...r.files }, { ...FILES });
    for (const c of s.calls) {
      assert.equal(c.init.redirect, 'error');
      assert.equal((c.init.headers as Record<string, string>)['cache-control'], 'no-cache');
    }
    const cache = join(dir, 'verify', 'hashlist');
    assert.deepEqual(readdirSync(cache).sort(), ['index.json', 'index.json.sig', 'state.json', 'trees']);
    assert.ok(existsSync(join(cache, 'trees', `${DIGEST}.sha256`)));
  } finally {
    cleanup();
  }
});

test('hash list client: an index signed by another key is retried once, then no reference; a signature that fails first and passes on retry is fine', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const s = fakeServer(published(index(), other.privateKey));
    await assert.rejects(client(dir, s).reference(Q), /signature does not verify/);
    assert.equal(s.calls.filter((c) => c.url.endsWith('index.json.sig')).length, 2, 'retried once');

    const good = published();
    let n = 0;
    const s2 = fakeServer({ ...good, 'index.json.sig': () => (n++ === 0 ? sigOf('something else') : (good['index.json.sig'] as string)) });
    const r = await client(join(dir, 'b'), s2).reference(Q);
    assert.equal(r.via, 'hashList', 'publish race: the second read matched');
  } finally {
    cleanup();
  }
});

test('hash list client: a served sequence lower than one seen before is a rollback — ignored, the cached index kept', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const s = fakeServer(published(index({ sequence: 7 })));
    await client(dir, s).reference(Q);
    Object.assign(s.files, published(index({ sequence: 6, entries: [] })));
    const c2 = client(dir, s, { refreshMs: 0 });
    const r = await c2.reference(Q);
    assert.equal(r.via, 'hashList', 'answered from the cached (newer) index');
    // without any cache, a rollback is no reference at all
    const fresh = join(dir, 'fresh');
    mkdirSync(join(fresh, 'verify', 'hashlist'), { recursive: true });
    writeFileSync(join(fresh, 'verify', 'hashlist', 'state.json'), JSON.stringify({ sequence: 9 }));
    await assert.rejects(client(fresh, s).reference(Q), /rollback/);
  } finally {
    cleanup();
  }
});

test('hash list client: a network error falls back to the verified disk copy; a disk copy with a bad signature or past its expiry is no reference', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const s = fakeServer(published());
    await client(dir, s).reference(Q);
    const down = fakeServer({ 'index.json': { status: 0 }, 'index.json.sig': { status: 0 } });
    assert.equal((await client(dir, down).reference(Q)).via, 'hashList', 'offline: the verified copy (and its tree on disk)');
    assert.equal(down.calls.filter((c) => c.url.includes('/trees/')).length, 0, 'tree already on disk → no fetch');

    writeFileSync(join(dir, 'verify', 'hashlist', 'index.json.sig'), sigOf('tampered'));
    await assert.rejects(client(dir, down).reference(Q), /fetch failed.*signature/);

    const later = join(dir, 'later');
    await client(later, fakeServer(published())).reference(Q);
    await assert.rejects(client(later, down, { now: () => NOW + 60 * DAY }).reference(Q), /expired/);
  } finally {
    cleanup();
  }
});

test('hash list client: a served index past its expiry is no reference (fail-soft), never a block', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const s = fakeServer(published());
    await assert.rejects(
      client(dir, s, { now: () => NOW + 50 * DAY }).reference(Q),
      (e: Error) => /expired/.test(e.message) && !(e instanceof RevokedReferenceError) && !(e instanceof ReferenceConflictError),
    );
  } finally {
    cleanup();
  }
});

test('hash list client: a tree whose bytes do not match its digest is refused', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const s = fakeServer({ ...published(), [`trees/${DIGEST}.sha256`]: serializeTree({ 'evil.js': hex('evil') }) });
    await assert.rejects(client(dir, s).reference(Q), /does not match its name/);
    assert.ok(!existsSync(join(dir, 'verify', 'hashlist', 'trees', `${DIGEST}.sha256`)));
  } finally {
    cleanup();
  }
});

test('hash list client: a revoked build throws RevokedReferenceError; gallery-specific revocations skip only that gallery for a known gallery, and block a copy of unknown origin', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const s = fakeServer(published(index({ revoked: [{ id: CLAUDE, version: '2.1.346', reason: 'malicious build' }] })));
    await assert.rejects(client(dir, s).reference(Q), (e: Error) => e instanceof RevokedReferenceError && /malicious build/.test(e.message));
    await assert.rejects(client(join(dir, 'x'), s).reference({ ...Q, gallery: undefined }), RevokedReferenceError, 'installed copy too');

    const s2 = fakeServer(published(index({ revoked: [{ id: CLAUDE, version: '2.1.346', gallery: 'openvsx' }] })));
    await assert.rejects(client(join(dir, 'b'), s2).reference(Q), RevokedReferenceError);
    const viaMarketplace = await client(join(dir, 'c'), s2).reference({ ...Q, gallery: 'marketplace' });
    assert.equal(viaMarketplace.via, 'hashList', 'the Marketplace entry is not revoked');
    // 출처를 모르는 판(깔린 판·사용자가 고른 VSIX)은 같은 트리라 갤러리를 가릴 수 없어요 — 갤러리를 정한 회수도 막아요
    await assert.rejects(client(join(dir, 'd'), s2).reference({ ...Q, gallery: undefined }), RevokedReferenceError, 'unknown gallery: any matching revocation blocks');
    // 다른 플랫폼을 정한 회수는 해당하지 않아요
    const s3 = fakeServer(published(index({ revoked: [{ id: CLAUDE, version: '2.1.346', gallery: 'openvsx', platform: 'linux-x64' }] })));
    assert.equal((await client(join(dir, 'e'), s3).reference({ ...Q, gallery: undefined })).via, 'hashList');
  } finally {
    cleanup();
  }
});

test('hash list client: a candidate that says universal while the official build of that version is per platform is a conflict (blocked); an unlisted version stays «no reference»', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const s = fakeServer(published());
    const c = client(dir, s);
    await assert.rejects(c.reference({ ...Q, platform: 'universal' }), (e: Error) => e instanceof ReferenceConflictError && /per platform \(win32-x64\)/.test(e.message));
    await assert.rejects(c.reference({ ...Q, platform: 'universal', version: '2.1.999' }), (e: Error) => !(e instanceof ReferenceConflictError) && /no hash-list entry/.test(e.message));
    // 다른 플랫폼 판만 있는 플랫폼 후보는 그냥 «기준 없음»(목록이 모든 플랫폼을 담지는 않아요)
    await assert.rejects(c.reference({ ...Q, platform: 'linux-x64' }), (e: Error) => !(e instanceof ReferenceConflictError));
    // 회수된 플랫폼 판만 있으면 충돌로 보지 않아요
    const s2 = fakeServer(published(index({ revoked: [{ id: CLAUDE, version: '2.1.346', platform: 'win32-x64' }] })));
    await assert.rejects(client(join(dir, 'r'), s2).reference({ ...Q, platform: 'universal' }), (e: Error) => !(e instanceof ReferenceConflictError) && /no hash-list entry/.test(e.message));
  } finally {
    cleanup();
  }
});

test('hash list client: a gallery without its own entry falls back to the same (id, version, platform) in another gallery; a missing key is no reference', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const only = index({ entries: [(index().entries as unknown[])[0]] });
    const s = fakeServer(published(only));
    const c = client(dir, s);
    assert.equal((await c.reference(Q)).via, 'hashList');
    await assert.rejects(c.reference({ ...Q, version: '2.1.347' }), /no hash-list entry for anthropic\.claude-code 2\.1\.347 win32-x64/);
    await assert.rejects(c.reference({ ...Q, platform: 'linux-x64' }), /no hash-list entry/);
  } finally {
    cleanup();
  }
});

test('hash list client: a win32-arm64 candidate resolves the win32-arm64 entry and never the win32-x64 one (platform comes from the candidate’s .vsixmanifest)', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const ARM_FILES: TreeHashes = { 'package.json': hex('p'), 'extension.js': hex('arm64 e'), '.vsixmanifest': hex('arm64 m'), 'resources/a b.png': hex('r') };
    const ARM_TREE = serializeTree(ARM_FILES);
    const ARM_DIGEST = treeDigest(ARM_TREE);
    const armEntry = { gallery: 'marketplace', id: CLAUDE, version: '2.1.346', platform: 'win32-arm64', tree: ARM_DIGEST, files: 4, basis: 'marketplace-vsix-direct' };
    const both = index({ entries: [...(index().entries as unknown[]), armEntry] });
    const s = fakeServer({ ...published(both), [`trees/${ARM_DIGEST}.sha256`]: ARM_TREE });
    const c = client(dir, s);
    // Open VSX arm64 후보 → 같은 (ID, 버전, 플랫폼)의 Marketplace arm64 항목(갤러리 대체), x64 트리가 아니에요
    const arm = await c.reference({ ...Q, platform: 'win32-arm64' });
    assert.deepEqual({ ...arm.files }, { ...ARM_FILES });
    assert.ok(!s.calls.some((x) => x.url.endsWith(`trees/${DIGEST}.sha256`)), 'the x64 tree is not even fetched');
    assert.deepEqual({ ...(await c.reference({ ...Q, platform: 'win32-arm64', gallery: 'marketplace' })).files }, { ...ARM_FILES });
    assert.deepEqual({ ...(await c.reference(Q)).files }, { ...FILES }, 'x64 still resolves x64');
    assert.deepEqual(listedVersions(parseHashIndex(enc(canon(both)), NOW), CLAUDE, 'win32-arm64', 'marketplace'), ['2.1.346']);
    // arm64 항목이 없는 버전: x64 항목이 있어도 «기준 없음»(x64 트리로 대조하지 않아요)
    const s2 = fakeServer(published());
    await assert.rejects(client(join(dir, 'x'), s2).reference({ ...Q, platform: 'win32-arm64' }), (e: Error) => !(e instanceof ReferenceConflictError) && /no hash-list entry for anthropic\.claude-code 2\.1\.346 win32-arm64/.test(e.message));
    assert.deepEqual(listedVersions(parseHashIndex(enc(canon(index())), NOW), CLAUDE, 'win32-arm64'), [], 'x64 entries are not listed for arm64');
    // arm64 항목만 회수되면 arm64 후보는 막히고 x64는 그대로
    const s3 = fakeServer({ ...published(index({ ...both, revoked: [{ id: CLAUDE, version: '2.1.346', platform: 'win32-arm64', reason: 'bad arm64 build' }] })), [`trees/${ARM_DIGEST}.sha256`]: ARM_TREE });
    const c3 = client(join(dir, 'r'), s3);
    await assert.rejects(c3.reference({ ...Q, platform: 'win32-arm64' }), (e: Error) => e instanceof RevokedReferenceError && /bad arm64 build/.test(e.message));
    assert.deepEqual({ ...(await c3.reference(Q)).files }, { ...FILES });
  } finally {
    cleanup();
  }
});

test('hash list client: an oversize index is refused; a non-https base is refused unless loopback is allowed for tests', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const big = fakeServer({ ...published(), 'index.json': 'x'.repeat(1024 * 1024 + 1) });
    await assert.rejects(client(dir, big).reference(Q), /too large/);
    assert.throws(() => new HashListReference({ home: dir, baseUrl: 'http://mk42.example/hashes/v1/' }), /https/);
    assert.throws(() => new HashListReference({ home: dir, baseUrl: 'http://127.0.0.1:9/hashes/v1/' }), /https/);
    assert.doesNotThrow(() => new HashListReference({ home: dir, baseUrl: 'http://127.0.0.1:9/hashes/v1/', allowLoopbackHttp: true }));
    assert.throws(() => new HashListReference({ home: dir, baseUrl: 'https://u:p@mk42.example/hashes/v1/' }), /credentials/);
  } finally {
    cleanup();
  }
});

test('hash list client: concurrent lookups fetch the index once; within refreshMs it is not fetched again', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const s = fakeServer(published());
    const c = client(dir, s);
    await Promise.all([c.reference(Q), c.reference(Q), c.reference({ ...Q, gallery: 'marketplace' })]);
    assert.equal(s.calls.filter((x) => x.url.endsWith('/index.json')).length, 1);
    assert.equal(s.calls.filter((x) => x.url.includes('/trees/')).length, 1);
    await c.reference(Q);
    assert.equal(s.calls.filter((x) => x.url.endsWith('/index.json')).length, 1);
  } finally {
    cleanup();
  }
});

test('hash list client: an index close to its expiry warns in the log once per sequence', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const warnings: string[] = [];
    const log = { debug() {}, info() {}, error() {}, warn: (m: string) => void warnings.push(m), child: () => log };
    const c = client(dir, fakeServer(published(index({ expires: new Date(NOW + 10 * DAY).toISOString() }))), { log, refreshMs: 0 });
    await c.reference(Q);
    await c.reference(Q);
    assert.equal(warnings.filter((w) => /expires .*10 days left/.test(w)).length, 1, warnings.join('\n'));
  } finally {
    cleanup();
  }
});

test('hash list client: an oversize tree is refused and not stored', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const s = fakeServer({ ...published(), [`trees/${DIGEST}.sha256`]: 'x'.repeat(16 * 1024 * 1024 + 1) });
    await assert.rejects(client(dir, s).reference(Q), /too large/);
    assert.ok(!existsSync(join(dir, 'verify', 'hashlist', 'trees', `${DIGEST}.sha256`)));
  } finally {
    cleanup();
  }
});

test('hash list client: an entry whose file count does not match its tree is no reference (never a block)', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const entries = (index().entries as Record<string, unknown>[]).map((e) => ({ ...e, files: 5 }));
    const s = fakeServer(published(index({ entries })));
    await assert.rejects(
      client(dir, s).reference(Q),
      (e: Error) => /has 4 files, the index says 5/.test(e.message) && !(e instanceof RevokedReferenceError) && !(e instanceof ReferenceConflictError),
    );
  } finally {
    cleanup();
  }
});

test('hash list client: a tampered tree on disk is not trusted — it is fetched again and replaced', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const s = fakeServer(published());
    await client(dir, s).reference(Q);
    const onDisk = join(dir, 'verify', 'hashlist', 'trees', `${DIGEST}.sha256`);
    writeFileSync(onDisk, serializeTree({ ...FILES, 'extension.js': hex('evil') }));
    const before = s.calls.filter((c) => c.url.includes('/trees/')).length;
    const r = await client(dir, s).reference(Q);
    assert.deepEqual({ ...r.files }, { ...FILES }, 'the served tree, not the tampered copy');
    assert.equal(s.calls.filter((c) => c.url.includes('/trees/')).length, before + 1, 'fetched again');
    assert.equal(treeDigest(readFileSync(onDisk)), DIGEST, 'the disk copy is replaced');
    // 오프라인이면 변조된 사본을 쓰지 않고 기준 없음이에요
    writeFileSync(onDisk, serializeTree({ ...FILES, 'extension.js': hex('evil') }));
    const down = fakeServer({ 'index.json': { status: 0 }, 'index.json.sig': { status: 0 }, [`trees/${DIGEST}.sha256`]: { status: 0 } });
    await assert.rejects(client(dir, down).reference(Q), /fetch failed/);
  } finally {
    cleanup();
  }
});

test('hash list client: a corrupt, lowered or missing state.json does not lose rollback protection while the signed disk copy remains', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const s = fakeServer(published(index({ sequence: 7 })));
    await client(dir, s).reference(Q);
    const state = join(dir, 'verify', 'hashlist', 'state.json');
    Object.assign(s.files, published(index({ sequence: 6 })));
    for (const bad of ['{not json', JSON.stringify({ sequence: 1 }), JSON.stringify({ sequence: -3 }), undefined]) {
      if (bad === undefined) rmSync(state, { force: true });
      else writeFileSync(state, bad);
      const c = client(dir, s);
      // 받은 6은 되돌림 — 버리고 디스크 사본(7)으로 답해요
      assert.equal((await c.reference(Q)).via, 'hashList', String(bad));
      const kept = parseHashIndex(readFileSync(join(dir, 'verify', 'hashlist', 'index.json')), NOW);
      assert.equal(kept.sequence, 7, `the served rollback did not replace the disk copy (${String(bad)})`);
    }
    // 디스크 사본의 서명이 깨졌으면 그 sequence는 믿지 않아요(state.json도 없으면 첫 실행처럼 받아요)
    writeFileSync(join(dir, 'verify', 'hashlist', 'index.json.sig'), sigOf('tampered'));
    rmSync(state, { force: true });
    await client(dir, s).reference(Q);
    assert.equal(parseHashIndex(readFileSync(join(dir, 'verify', 'hashlist', 'index.json')), NOW).sequence, 6);
  } finally {
    cleanup();
  }
});

// ---- composing references (internal edition: this PC's official build + the hash list) ----

const src = (r: TreeHashes | Error, via: 'local' | 'hashList'): ReferenceSource => ({
  reference: async () => {
    if (r instanceof Error) throw r;
    return { files: r, via };
  },
});

test('compose: both agree → both; one missing → the other; none → reasons joined; disagree → conflict; any revoked → revoked', async () => {
  const a: TreeHashes = { 'a.js': hex('a') };
  const warnings: string[] = [];
  const log = { debug() {}, info() {}, error() {}, warn: (m: string) => void warnings.push(m), child: () => log };
  assert.equal((await composeReferences([src(a, 'local'), src({ ...a }, 'hashList')]).reference(Q)).via, 'both');
  assert.equal((await composeReferences([src(new Error('no Code.exe'), 'local'), src(a, 'hashList')]).reference(Q)).via, 'hashList');
  assert.equal((await composeReferences([src(a, 'local'), src(new Error('expired'), 'hashList')]).reference(Q)).via, 'local');
  await assert.rejects(composeReferences([src(new Error('no Code.exe'), 'local'), src(new Error('hash list expired'), 'hashList')]).reference(Q), /no Code\.exe; hash list expired/);
  await assert.rejects(
    composeReferences([src(a, 'local'), src({ 'a.js': hex('evil') }, 'hashList')], log).reference(Q),
    (e: Error) => e instanceof ReferenceConflictError && /disagree.*1 differ/.test(e.message),
  );
  assert.ok(warnings.some((w) => /disagree/.test(w)), 'logged');
  await assert.rejects(composeReferences([src(a, 'local'), src(new RevokedReferenceError('revoked'), 'hashList')]).reference(Q), RevokedReferenceError);
  await assert.rejects(composeReferences([src(new RevokedReferenceError('revoked'), 'local'), src(a, 'hashList')]).reference(Q), RevokedReferenceError);
});

test('listed versions: the platform and universal entries of that id in any gallery, without revoked ones; composeReferences merges the lists', async () => {
  const t = 'a'.repeat(64);
  const index = parseHashIndex(
    enc(
      canon({
        schema: 1,
        kind: HASH_INDEX_KIND,
        sequence: 3,
        issuedAt: '2026-12-01T00:00:00.000Z',
        expires: '2027-01-01T00:00:00.000Z',
        entries: [
          { gallery: 'marketplace', id: 'openai.chatgpt', version: '26.1201.1', platform: 'win32-x64', tree: t, files: 1 },
          { gallery: 'openvsx', id: 'openai.chatgpt', version: '26.1201.1', platform: 'win32-x64', tree: t, files: 1 },
          { gallery: 'marketplace', id: 'OpenAI.chatgpt', version: '26.1101.1', platform: 'win32-x64', tree: t, files: 1 },
          { gallery: 'marketplace', id: 'openai.chatgpt', version: '26.1301.1', platform: 'linux-x64', tree: t, files: 1 },
          { gallery: 'marketplace', id: 'openai.chatgpt', version: '26.1202.1', platform: 'win32-x64', tree: t, files: 1 },
          { gallery: 'openvsx', id: 'google.google-antigravity', version: '1.0.0', platform: 'universal', tree: t, files: 1 },
          { gallery: 'openvsx', id: 'openai.chatgpt', version: '26.51209.1', platform: 'win32-x64', tree: 'b'.repeat(64), files: 1, basis: 'openvsx-renamed:26.1209.1' },
        ],
        revoked: [{ id: 'openai.chatgpt', version: '26.1202.1', reason: 'bad' }],
      }),
    ),
    NOW,
  );
  assert.deepEqual(listedVersions(index, 'openai.chatgpt', 'win32-x64').sort(), ['26.1101.1', '26.1201.1', '26.51209.1']);
  // 공식 VSIX 길은 Marketplace 번호만 — Open VSX 번호(26.5MMDD)가 «가장 새» 판으로 끼지 않게
  assert.deepEqual(listedVersions(index, 'openai.chatgpt', 'win32-x64', 'marketplace').sort(), ['26.1101.1', '26.1201.1']);
  assert.deepEqual(listedVersions(index, 'openai.chatgpt', 'win32-x64', 'openvsx').sort(), ['26.1201.1', '26.51209.1']);
  assert.deepEqual(listedVersions(index, 'google.google-antigravity', 'win32-x64'), ['1.0.0'], 'universal builds count for every platform');
  const lister = (v: string[] | Error): ReferenceSource => ({
    reference: async () => Promise.reject(new Error('unused')),
    listed: async () => (v instanceof Error ? Promise.reject(v) : v),
  });
  const noList: ReferenceSource = { reference: async () => Promise.reject(new Error('unused')) };
  assert.deepEqual((await composeReferences([noList, lister(['1.0.0', '1.0.1']), lister(['1.0.1', '1.0.2'])]).listed!('x.y', 'win32-x64')).sort(), ['1.0.0', '1.0.1', '1.0.2']);
  assert.deepEqual(await composeReferences([noList]).listed!('x.y', 'win32-x64'), [], 'nobody lists: empty');
  assert.deepEqual(await composeReferences([lister(new Error('offline')), lister(['2.0.0'])]).listed!('x.y', 'win32-x64'), ['2.0.0']);
  await assert.rejects(composeReferences([lister(new Error('offline'))]).listed!('x.y', 'win32-x64'), /offline/);
  const asked: (string | undefined)[] = [];
  await composeReferences([{ reference: async () => Promise.reject(new Error('unused')), listed: async (_i, _p, g) => (asked.push(g), []) }]).listed!('x.y', 'win32-x64', 'marketplace');
  assert.deepEqual(asked, ['marketplace'], 'the gallery is passed through');
});

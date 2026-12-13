// 에이전트 확장 공식 해시 목록 — 갤러리 판을 깔기 전에 대조할 «같은 버전 공식 판의 파일별 sha256» 을 서명된 목록에서 가져와요.
// 목록(https://mk42.estre.so/hashes/v1/):
//   index.json        (갤러리, 확장 ID, 버전, 대상 플랫폼) → 파일 트리 다이제스트. sequence(늘 증가)·expires(만료)·revoked(회수한 판)
//   index.json.sig    index.json 바이트 그대로의 Ed25519 서명(base64 + 줄바꿈 — 앱 업데이트 latest.json.sig와 같은 꼴)
//   trees/<sha256>.sha256  한 줄에 한 파일 `<sha256 hex>␠␠<경로>\n`(경로 정렬·중복 없음·끝 줄바꿈). 이름 = 파일 바이트의 sha256이라
//                     바뀌지 않아요(오래 캐시). 해시 규칙은 extVerify.hashTree와 같아요(package.json은 __metadata 뺀 정규화, .vsixmanifest 포함).
// 서명은 데몬에 굳혀 넣은 키(trustKeys.ts) 가운데 하나로 맞아야 해요. 처음 본 sequence보다 낮은 목록(되돌림)·만료된 목록·서명이 맞지 않는
// 목록은 «기준 없음» 이에요 — 막지 않고 사용자 확인을 기다려요(공급원이 없어서 막는 일은 없어요). 대조해서 다르면 막는 것은 부르는 쪽(agentUpdates).
// 회수한 판(revoked)은 RevokedReferenceError — 막아요.
// 받은 목록·트리는 <home>\verify\hashlist\ 에 두고(트리는 최근 것 몇 개만), 받기가 실패하면 그 사본을 서명부터 다시 확인해 써요.
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import type { ExtensionReferenceVia } from '@mark42/protocol';
import {
  ReferenceConflictError,
  RevokedReferenceError,
  type ExtensionGallery,
  type ReferenceQuery,
  type ReferenceResult,
  type ReferenceSource,
} from './agentUpdates.ts';
import { compareTrees, type TreeHashes } from './extVerify.ts';
import { atomicWriteFile } from './fsutil.ts';
import { ID, PLATFORM, VERSION } from './gallery.ts';
import { errMsg, type Logger } from './log.ts';
import { HASH_LIST_BASE_URL, HASHLIST_PUBLIC_KEYS } from './trustKeys.ts';
import { verifyManifestSignature, type FetchLike } from './updater.ts';

export const HASH_INDEX_KIND = 'mk42-agent-extension-hashes';
export const HASH_INDEX_FILE = 'index.json';
export const HASH_INDEX_SIG_FILE = 'index.json.sig';
export const MAX_INDEX_BYTES = 1024 * 1024;
export const MAX_INDEX_SIG_BYTES = 1024;
export const MAX_TREE_BYTES = 16 * 1024 * 1024;
export const MAX_TREE_LINES = 200_000;
export const MAX_INDEX_ENTRIES = 5000;
export const MAX_REVOKED = 1000;
/** 만료까지 이만큼 안 남았으면 로그에 경고해요(운영자가 목록을 새로 서명할 때) */
export const HASH_LIST_EXPIRY_WARN_MS = 14 * 24 * 60 * 60_000;

const HEX64 = /^[0-9a-f]{64}$/;
const GALLERIES: readonly ExtensionGallery[] = ['openvsx', 'marketplace'];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

export interface HashIndexEntry {
  gallery: ExtensionGallery;
  id: string;
  version: string;
  platform: string;
  /** 트리 파일 다이제스트(sha256 hex) */
  tree: string;
  /** 트리의 파일 수 */
  files: number;
  /** 운영자 도구가 이 항목을 어떻게 얻었는지(예: marketplace-via-vscode, openvsx=marketplace, openvsx-renamed:<버전>) */
  basis?: string;
  addedAt?: string;
}

/** 데몬이 받은 목록·트리 사본과 본 가장 높은 sequence(state.json)를 두는 곳 */
export function hashListCacheDir(home: string): string {
  return join(home, 'verify', 'hashlist');
}

/** 회수한 판 — gallery·platform이 없으면 모든 갤러리·플랫폼 */
export interface HashIndexRevoked {
  id: string;
  version: string;
  gallery?: ExtensionGallery;
  platform?: string;
  reason?: string;
}

export interface HashIndex {
  schema: 1;
  kind: typeof HASH_INDEX_KIND;
  sequence: number;
  issuedAt: string;
  expires: string;
  entries: HashIndexEntry[];
  revoked: HashIndexRevoked[];
}

const decoder = () => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** 트리 파일 속 경로 규칙 — `/` 구분, 절대 경로·`.`·`..`·빈 조각·역슬래시·줄바꿈 없음 */
function checkTreePath(p: string): void {
  if (!p || /[\n\r\\\0]/.test(p) || p.startsWith('/') || p.split('/').some((s) => s === '' || s === '.' || s === '..')) {
    throw new Error(`bad path in tree: ${JSON.stringify(p.slice(0, 120))}`);
  }
}

/** 파일별 해시 → 트리 파일 글자(정렬은 JS 기본 정렬 = UTF-16 코드 단위). 일반 파일이 아닌 항목(NOT_A_FILE)이 있으면 throw */
export function serializeTree(files: TreeHashes): string {
  const keys = Object.keys(files).sort();
  if (!keys.length) throw new Error('empty tree');
  let out = '';
  for (const k of keys) {
    const h = files[k]!;
    if (!HEX64.test(h)) throw new Error(`not a regular file hash for ${k}: ${h.slice(0, 32)}`);
    checkTreePath(k);
    out += `${h}  ${k}\n`;
  }
  return out;
}

/** 트리 파일 바이트 → 파일별 해시(프로토타입 없는 객체 — hashTree와 같아요). 엄격해요: UTF-8·LF·끝 줄바꿈·정렬·중복 없음 */
export function parseTree(bytes: Uint8Array): TreeHashes {
  if (bytes.byteLength > MAX_TREE_BYTES) throw new Error('tree is too large');
  const text = decoder().decode(bytes);
  if (!text.endsWith('\n')) throw new Error('tree must end with a newline');
  const lines = text.slice(0, -1).split('\n');
  if (lines.length > MAX_TREE_LINES) throw new Error('tree has too many lines');
  const out = Object.create(null) as TreeHashes;
  let prev: string | undefined;
  for (const line of lines) {
    const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    if (!m) throw new Error(`bad tree line: ${JSON.stringify(line.slice(0, 120))}`);
    const path = m[2]!;
    checkTreePath(path);
    if (prev !== undefined && !(prev < path)) throw new Error(`tree is not sorted or has a duplicate at ${JSON.stringify(path.slice(0, 120))}`);
    prev = path;
    out[path] = m[1]!;
  }
  return out;
}

/** 트리 파일 다이제스트 = 그 바이트(UTF-8)의 sha256 hex */
export function treeDigest(text: string | Uint8Array): string {
  return createHash('sha256').update(text).digest('hex');
}

const keyOf = (gallery: string, id: string, version: string, platform: string): string => `${gallery}|${id.toLowerCase()}|${version}|${platform}`;

/** 서명을 맞춘 index.json 바이트 → 엄격 확인(모르는 필드는 무시). 만료됐으면 throw */
export function parseHashIndex(bytes: Uint8Array, now: number): HashIndex {
  const fail = (m: string): never => {
    throw new Error(`hash list: ${m}`);
  };
  if (bytes.byteLength > MAX_INDEX_BYTES) fail('index is too large');
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(decoder().decode(bytes)) as Record<string, unknown>;
  } catch {
    return fail('index is not JSON');
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) fail('index is not an object');
  if (j.schema !== 1) fail('unknown schema');
  if (j.kind !== HASH_INDEX_KIND) fail('wrong kind');
  const sequence = j.sequence;
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) return fail('bad sequence');
  const time = (v: unknown, what: string): number => {
    const t = typeof v === 'string' && ISO.test(v) ? Date.parse(v) : NaN;
    if (!Number.isFinite(t)) fail(`bad ${what}`);
    return t;
  };
  const issuedAt = time(j.issuedAt, 'issuedAt');
  const expires = time(j.expires, 'expires');
  if (expires <= issuedAt) fail('expires is not after issuedAt');
  if (expires <= now) fail(`expired at ${j.expires as string}`);
  if (!Array.isArray(j.entries) || j.entries.length > MAX_INDEX_ENTRIES) fail('bad entries');
  const entries: HashIndexEntry[] = [];
  const seen = new Set<string>();
  const treeOf = new Map<string, string>();
  for (const raw of j.entries as unknown[]) {
    const e = raw as Record<string, unknown>;
    if (!e || typeof e !== 'object') fail('bad entry');
    const { gallery, id, version, platform, tree, files, basis, addedAt } = e;
    if (typeof gallery !== 'string' || !GALLERIES.includes(gallery as ExtensionGallery)) fail('bad entry gallery');
    if (typeof id !== 'string' || !ID.test(id)) fail('bad entry id');
    if (typeof version !== 'string' || !VERSION.test(version)) fail(`bad entry version for ${id as string}`);
    if (typeof platform !== 'string' || !PLATFORM.test(platform)) fail(`bad entry platform for ${id as string}`);
    if (typeof tree !== 'string' || !HEX64.test(tree)) fail(`bad entry tree for ${id as string}`);
    if (typeof files !== 'number' || !Number.isInteger(files) || files < 1 || files > MAX_TREE_LINES) fail(`bad entry file count for ${id as string}`);
    if (basis !== undefined && (typeof basis !== 'string' || basis.length > 64)) fail('bad entry basis');
    if (addedAt !== undefined && typeof addedAt !== 'string') fail('bad entry addedAt');
    const g = gallery as ExtensionGallery;
    const [i, v, p, t] = [id as string, version as string, platform as string, tree as string];
    const k = keyOf(g, i, v, p);
    if (seen.has(k)) fail(`duplicate entry ${k}`);
    seen.add(k);
    // 같은 (ID, 버전, 플랫폼)은 갤러리가 달라도 같은 트리여야 해요(운영자 도구가 지키는 약속 — 어긋나면 목록 전체를 믿지 않아요)
    const anyGallery = keyOf('*', i, v, p);
    const other = treeOf.get(anyGallery);
    if (other !== undefined && other !== t) fail(`entries for ${i} ${v} ${p} disagree across galleries`);
    treeOf.set(anyGallery, t);
    entries.push({
      gallery: g,
      id: i,
      version: v,
      platform: p,
      tree: t,
      files: files as number,
      ...(basis !== undefined ? { basis: basis as string } : {}),
      ...(addedAt !== undefined ? { addedAt: addedAt as string } : {}),
    });
  }
  const revoked: HashIndexRevoked[] = [];
  if (j.revoked !== undefined) {
    if (!Array.isArray(j.revoked) || j.revoked.length > MAX_REVOKED) fail('bad revoked');
    for (const raw of j.revoked as unknown[]) {
      const r = raw as Record<string, unknown>;
      if (!r || typeof r !== 'object') fail('bad revoked item');
      const { id, version, gallery, platform, reason } = r;
      if (typeof id !== 'string' || !ID.test(id)) fail('bad revoked id');
      if (typeof version !== 'string' || !VERSION.test(version)) fail('bad revoked version');
      if (gallery !== undefined && (typeof gallery !== 'string' || !GALLERIES.includes(gallery as ExtensionGallery))) fail('bad revoked gallery');
      if (platform !== undefined && (typeof platform !== 'string' || !PLATFORM.test(platform))) fail('bad revoked platform');
      if (reason !== undefined && (typeof reason !== 'string' || reason.length > 300)) fail('bad revoked reason');
      revoked.push({
        id: id as string,
        version: version as string,
        ...(gallery !== undefined ? { gallery: gallery as ExtensionGallery } : {}),
        ...(platform !== undefined ? { platform: platform as string } : {}),
        ...(reason !== undefined ? { reason: reason as string } : {}),
      });
    }
  }
  return { schema: 1, kind: HASH_INDEX_KIND, sequence, issuedAt: j.issuedAt as string, expires: j.expires as string, entries, revoked };
}

/**
 * 회수 목록에서 이 판(그 갤러리)에 해당하는 것. gallery가 없으면(어디서 왔는지 모르는 판 — 이미 깔린 판·사용자가 고른 VSIX) 갤러리를
 * 정한 회수까지 모두 해당해요: 같은 (ID, 버전, 플랫폼)의 항목은 트리가 같다는 약속이라 바이트로는 어느 갤러리 판인지 가를 수 없어서,
 * 한 갤러리 판을 회수했으면 출처를 모르는 같은 판도 믿지 않아요(깔린 판은 «다름» 으로, 고른 파일은 막혀요)
 */
export function revocationFor(index: HashIndex, id: string, version: string, platform: string, gallery: ExtensionGallery | undefined): HashIndexRevoked | undefined {
  const idl = id.toLowerCase();
  return index.revoked.find(
    (r) => r.id.toLowerCase() === idl && r.version === version && (!r.platform || r.platform === platform) && (!r.gallery || gallery === undefined || r.gallery === gallery),
  );
}

/**
 * 목록에서 기준 항목 찾기: 같은 갤러리 항목을 먼저, 없으면 같은 (ID, 버전, 플랫폼)의 다른 갤러리 항목(트리가 같다는 약속이 있어요).
 * 회수된 항목은 건너뛰고, 쓸 수 있는 게 회수된 것뿐이면 RevokedReferenceError. 없으면 throw(기준 없음).
 * 단, 후보가 «범용(universal)» 이라는데 그 버전의 공식 판이 플랫폼별로만 올라 있으면 ReferenceConflictError(막아요) — 플랫폼은 후보 자신의
 * .vsixmanifest가 말하는 값이라, 이미 올라 있는 버전의 파일을 고치고 TargetPlatform만 지워 «기준 없음 → 사용자 확인» 으로 빠지지 않게요.
 */
export function lookupEntry(index: HashIndex, q: ReferenceQuery): HashIndexEntry {
  const revokedError = (r: HashIndexRevoked): RevokedReferenceError =>
    new RevokedReferenceError(`${q.id} ${q.version} (${q.platform}) was revoked from the official hash list${r.reason ? `: ${r.reason}` : ''}`);
  const direct = revocationFor(index, q.id, q.version, q.platform, q.gallery);
  if (direct) throw revokedError(direct);
  const idl = q.id.toLowerCase();
  const same = index.entries.filter((e) => e.id.toLowerCase() === idl && e.version === q.version && e.platform === q.platform);
  const ordered = q.gallery ? [...same.filter((e) => e.gallery === q.gallery), ...same.filter((e) => e.gallery !== q.gallery)] : same;
  for (const e of ordered) {
    const r = revocationFor(index, e.id, e.version, e.platform, e.gallery);
    if (!r) return e;
  }
  if (ordered[0]) throw revokedError(revocationFor(index, ordered[0].id, ordered[0].version, ordered[0].platform, ordered[0].gallery)!);
  if (q.platform === 'universal') {
    const perPlatform = [
      ...new Set(
        index.entries
          .filter((e) => e.id.toLowerCase() === idl && e.version === q.version && e.platform !== 'universal' && !revocationFor(index, e.id, e.version, e.platform, e.gallery))
          .map((e) => e.platform),
      ),
    ];
    if (perPlatform.length) {
      throw new ReferenceConflictError(`${q.id} ${q.version} says it is universal, but the official build is per platform (${perPlatform.slice(0, 4).join(', ')})`);
    }
  }
  throw new Error(`no hash-list entry for ${q.id} ${q.version} ${q.platform}`);
}

/**
 * 목록에서 그 확장의 버전들(같은 플랫폼 또는 범용 항목, 회수된 항목 빼고) — 겹침 없이. gallery를 주면 그 갤러리 항목만
 * (Codex는 갤러리마다 버전 문자열이 달라서 — Open VSX 26.5MMDD ↔ Marketplace 26.MMDD — 섞으면 Open VSX 번호가 늘 «가장 새» 판이 돼요)
 */
export function listedVersions(index: HashIndex, id: string, platform: string, gallery?: HashIndexEntry['gallery']): string[] {
  const idl = id.toLowerCase();
  const out = new Set<string>();
  for (const e of index.entries) {
    if (e.id.toLowerCase() !== idl || (e.platform !== platform && e.platform !== 'universal')) continue;
    if (gallery !== undefined && e.gallery !== gallery) continue;
    if (revocationFor(index, e.id, e.version, e.platform, e.gallery)) continue;
    out.add(e.version);
  }
  return [...out];
}

export interface HashListOptions {
  /** 데몬 자리 — 캐시는 <home>\verify\hashlist\ */
  home: string;
  baseUrl?: string;
  publicKeys?: readonly string[];
  fetch?: FetchLike;
  now?: () => number;
  log?: Logger;
  /** 받은 목록을 다시 받기 전까지(기본 30분) */
  refreshMs?: number;
  /** 받기가 실패한 뒤 다시 받기까지(기본 5분 — 그동안은 가진 사본) */
  failRetryMs?: number;
  /** 서명이 맞지 않을 때 한 번 더 받기 전 기다림(기본 2초 — 서버가 .sig와 index.json을 차례로 바꿔 끼우는 사이) */
  sigRetryMs?: number;
  userAgent?: string;
  /** 시험 전용: http://127.0.0.1·localhost 주소 허용 */
  allowLoopbackHttp?: boolean;
  /** 디스크에 둘 트리 수(기본 24) */
  keepTrees?: number;
}

/** 받기 실패를 «믿을 기준 없음» 으로 다뤄요 — 막지 않아요 */
class HashListUnavailable extends Error {
  override name = 'HashListUnavailable';
}

function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
}

/** 서명된 공식 해시 목록을 기준으로 — 공개판의 기본 ReferenceSource */
export class HashListReference implements ReferenceSource {
  #o: HashListOptions;
  #base: URL;
  #dir: string;
  #keys: readonly string[];
  #fetch: FetchLike;
  #now: () => number;
  #mem: { index: HashIndex; fetchedAt: number } | undefined;
  #inflight: Promise<HashIndex> | undefined;
  #failedAt: number | undefined;
  #storedSeq: number | undefined;
  #warnedSeq = 0;
  #trees = new Map<string, TreeHashes>();
  #treeInflight = new Map<string, Promise<TreeHashes>>();

  constructor(o: HashListOptions) {
    this.#o = o;
    const u = new URL(o.baseUrl ?? HASH_LIST_BASE_URL);
    const httpOk = o.allowLoopbackHttp === true && u.protocol === 'http:' && isLoopbackHost(u.hostname);
    if (u.protocol !== 'https:' && !httpOk) throw new Error('hash list url must be https');
    if (u.username || u.password || u.search || u.hash) throw new Error('hash list url must not carry credentials, a query or a fragment');
    if (!u.pathname.endsWith('/')) u.pathname += '/';
    this.#base = u;
    this.#dir = hashListCacheDir(o.home);
    this.#keys = o.publicKeys ?? HASHLIST_PUBLIC_KEYS;
    this.#fetch = o.fetch ?? ((url, init) => fetch(url, init));
    this.#now = o.now ?? Date.now;
  }

  async reference(q: ReferenceQuery): Promise<ReferenceResult> {
    const index = await this.#index();
    const entry = lookupEntry(index, q);
    const files = await this.#tree(entry.tree);
    if (Object.keys(files).length !== entry.files) throw new Error(`hash list: tree ${entry.tree.slice(0, 12)}… has ${Object.keys(files).length} files, the index says ${entry.files}`);
    const via: ExtensionReferenceVia = 'hashList';
    return { files, via };
  }

  /** 목록에 든 그 확장의 정식판 버전들(그 플랫폼 판·범용 판, 회수된 것은 빼요) — 갤러리보다 새 공식 판이 있는지 알릴 때 */
  async listed(id: string, platform: string, gallery?: HashIndexEntry['gallery']): Promise<string[]> {
    return listedVersions(await this.#index(), id, platform, gallery);
  }

  /** 믿을 수 있는 목록(서명·만료·되돌림 확인을 마친 것) */
  #index(): Promise<HashIndex> {
    const now = this.#now();
    const m = this.#mem;
    if (m && now - m.fetchedAt < (this.#o.refreshMs ?? 30 * 60_000) && Date.parse(m.index.expires) > now) return Promise.resolve(m.index);
    this.#inflight ??= this.#load().finally(() => (this.#inflight = undefined));
    return this.#inflight;
  }

  async #load(): Promise<HashIndex> {
    const now = this.#now();
    if (this.#failedAt !== undefined && now - this.#failedAt < (this.#o.failRetryMs ?? 5 * 60_000)) {
      return this.#fallback(now, new HashListUnavailable('hash list could not be fetched recently'));
    }
    try {
      const index = await this.#fetchVerified(now);
      this.#failedAt = undefined;
      this.#mem = { index, fetchedAt: now };
      this.#warnExpiry(index, now);
      return index;
    } catch (e) {
      this.#failedAt = now;
      this.#o.log?.info(`hash list not refreshed: ${errMsg(e)}`);
      return this.#fallback(now, e);
    }
  }

  /** 받기가 안 되면 가진 사본 — 메모리, 없으면 디스크(서명·만료·되돌림을 다시 확인). 둘 다 없으면 받기 오류 그대로 */
  async #fallback(now: number, cause: unknown): Promise<HashIndex> {
    const m = this.#mem;
    if (m && Date.parse(m.index.expires) > now) return m.index;
    try {
      const [bytes, sig] = await Promise.all([fsp.readFile(join(this.#dir, HASH_INDEX_FILE)), fsp.readFile(join(this.#dir, HASH_INDEX_SIG_FILE), 'latin1')]);
      if (!this.#verify(bytes, sig)) throw new Error('cached hash list signature does not verify');
      const index = parseHashIndex(bytes, now);
      if (index.sequence < (await this.#storedSequence())) throw new Error('cached hash list is older than one seen before');
      this.#mem = { index, fetchedAt: -Infinity }; // 다음 확인 때 다시 받아 봐요(failRetryMs가 지나면)
      this.#warnExpiry(index, now);
      return index;
    } catch (e) {
      const why = (e as NodeJS.ErrnoException).code === 'ENOENT' ? '' : ` (cache: ${errMsg(e)})`;
      throw new HashListUnavailable(`${errMsg(cause)}${why}`.slice(0, 400));
    }
  }

  #verify(bytes: Uint8Array, sig: string): boolean {
    return this.#keys.some((k) => verifyManifestSignature(bytes, sig, k));
  }

  async #fetchVerified(now: number): Promise<HashIndex> {
    let bytes: Uint8Array | undefined;
    let sig = '';
    for (let attempt = 0; ; attempt++) {
      const signal = AbortSignal.timeout(30_000);
      const [b, s] = await Promise.all([this.#get(HASH_INDEX_FILE, MAX_INDEX_BYTES, signal), this.#get(HASH_INDEX_SIG_FILE, MAX_INDEX_SIG_BYTES, signal)]);
      sig = Buffer.from(s).toString('latin1');
      if (this.#verify(b, sig)) {
        bytes = b;
        break;
      }
      if (attempt >= 1) throw new Error(`${HASH_INDEX_FILE} signature does not verify with the built-in hash list keys`);
      await new Promise((r) => setTimeout(r, this.#o.sigRetryMs ?? 2_000));
    }
    const index = parseHashIndex(bytes, now);
    const stored = await this.#storedSequence();
    if (index.sequence < stored) throw new Error(`served hash list sequence ${index.sequence} is older than ${stored} seen before (rollback) — ignored`);
    await atomicWriteFile(join(this.#dir, HASH_INDEX_SIG_FILE), sig);
    await atomicWriteFile(join(this.#dir, HASH_INDEX_FILE), decoder().decode(bytes));
    if (index.sequence > stored) {
      await atomicWriteFile(join(this.#dir, 'state.json'), JSON.stringify({ sequence: index.sequence }) + '\n');
      this.#storedSeq = index.sequence;
    }
    return index;
  }

  /**
   * 지금까지 본 가장 높은 sequence — state.json 과, 서명을 맞춘 디스크 사본 index.json 의 sequence(만료는 따지지 않아요) 가운데 큰 것.
   * state.json 이 깨지거나 지워지거나 낮아져도 디스크 사본이 남아 있으면 되돌림 막기를 잃지 않아요.
   */
  async #storedSequence(): Promise<number> {
    if (this.#storedSeq !== undefined) return this.#storedSeq;
    let seq = 0;
    try {
      const j = JSON.parse(await fsp.readFile(join(this.#dir, 'state.json'), 'utf8')) as { sequence?: unknown };
      if (typeof j.sequence === 'number' && Number.isSafeInteger(j.sequence) && j.sequence > 0) seq = j.sequence;
    } catch {
      // 처음(또는 깨진 state.json — 아래 디스크 사본으로 메워요)
    }
    try {
      const [bytes, sig] = await Promise.all([fsp.readFile(join(this.#dir, HASH_INDEX_FILE)), fsp.readFile(join(this.#dir, HASH_INDEX_SIG_FILE), 'latin1')]);
      if (this.#verify(bytes, sig)) seq = Math.max(seq, parseHashIndex(bytes, 0).sequence);
    } catch {
      // 사본 없음·깨짐 — state.json 만
    }
    return (this.#storedSeq = seq);
  }

  #warnExpiry(index: HashIndex, now: number): void {
    const left = Date.parse(index.expires) - now;
    if (left < HASH_LIST_EXPIRY_WARN_MS && this.#warnedSeq !== index.sequence) {
      this.#warnedSeq = index.sequence;
      this.#o.log?.warn(`hash list ${index.sequence} expires ${index.expires} (${Math.max(0, Math.floor(left / 86_400_000))} days left) — after that, gallery builds wait for the user`);
    }
  }

  async #get(name: string, max: number, signal: AbortSignal): Promise<Uint8Array> {
    const url = new URL(name, this.#base);
    const headers: Record<string, string> = { 'cache-control': 'no-cache' };
    if (this.#o.userAgent) headers['user-agent'] = this.#o.userAgent;
    const res = await this.#fetch(url.href, { headers, redirect: 'error', signal });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`${url.pathname} answered HTTP ${res.status}`);
    }
    return readCapped(res, max, name);
  }

  /** 트리 — 디스크에 같은 다이제스트가 있으면 그것, 없으면 받아서 다이제스트를 맞춘 뒤 둬요 */
  #tree(digest: string): Promise<TreeHashes> {
    const hit = this.#trees.get(digest);
    if (hit) return Promise.resolve(hit);
    let p = this.#treeInflight.get(digest);
    if (!p) {
      p = this.#loadTree(digest).finally(() => this.#treeInflight.delete(digest));
      this.#treeInflight.set(digest, p);
    }
    return p;
  }

  async #loadTree(digest: string): Promise<TreeHashes> {
    if (!HEX64.test(digest)) throw new Error('bad tree digest');
    const file = join(this.#dir, 'trees', `${digest}.sha256`);
    let files: TreeHashes | undefined;
    try {
      const b = await fsp.readFile(file);
      if (treeDigest(b) === digest) files = parseTree(b);
    } catch {
      // 없으면 받아요
    }
    if (!files) {
      const bytes = await this.#get(`trees/${digest}.sha256`, MAX_TREE_BYTES, AbortSignal.timeout(120_000));
      if (treeDigest(bytes) !== digest) throw new Error(`hash list tree ${digest.slice(0, 12)}… does not match its name`);
      files = parseTree(bytes);
      await atomicWriteFile(file, decoder().decode(bytes));
      await this.#pruneTrees();
    }
    // 메모리에는 최근 몇 개만(Codex 트리는 1만 줄이 넘어요)
    this.#trees.set(digest, files);
    while (this.#trees.size > 4) this.#trees.delete(this.#trees.keys().next().value!);
    return files;
  }

  async #pruneTrees(): Promise<void> {
    const dir = join(this.#dir, 'trees');
    const keep = this.#o.keepTrees ?? 24;
    try {
      const names = (await fsp.readdir(dir)).filter((n) => /^[0-9a-f]{64}\.sha256$/.test(n));
      if (names.length <= keep) return;
      const withTime = await Promise.all(names.map(async (n) => ({ n, t: (await fsp.stat(join(dir, n))).mtimeMs })));
      withTime.sort((a, b) => b.t - a.t);
      for (const { n } of withTime.slice(keep)) await fsp.rm(join(dir, n), { force: true }).catch(() => undefined);
    } catch {
      // 정리는 다음에
    }
  }
}

async function readCapped(res: Response, max: number, what: string): Promise<Uint8Array> {
  const len = Number(res.headers.get('content-length') ?? NaN);
  if (Number.isFinite(len) && len > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`${what} is too large`);
  }
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`${what} is too large`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * 기준 여럿을 하나로: 모두 물어서 있는 것은 다 쓰고, 둘 이상이면 서로 같아야 해요(다르면 ReferenceConflictError — 막아요).
 * 어느 하나라도 «회수» 면 막아요. 하나도 없으면 이유를 모아 throw(기준 없음). 결과 트리는 앞 기준의 것이에요(같으니까).
 * via: 공식 판(local)과 해시 목록(hashList)이 모두 맞았으면 both.
 */
export function composeReferences(sources: readonly ReferenceSource[], log?: Logger): ReferenceSource {
  return {
    reference: async (q) => {
      const settled = await Promise.allSettled(sources.map((s) => s.reference(q)));
      for (const r of settled) if (r.status === 'rejected' && r.reason instanceof RevokedReferenceError) throw r.reason;
      for (const r of settled) if (r.status === 'rejected' && r.reason instanceof ReferenceConflictError) throw r.reason;
      const ok = settled.filter((r): r is PromiseFulfilledResult<ReferenceResult> => r.status === 'fulfilled').map((r) => r.value);
      if (!ok.length) {
        throw new Error(settled.map((r) => (r.status === 'rejected' ? errMsg(r.reason) : '')).filter(Boolean).join('; ') || 'no reference');
      }
      const first = ok[0]!;
      for (const other of ok.slice(1)) {
        const cmp = compareTrees(first.files, other.files);
        if (!cmp.same) {
          const sample = [...cmp.differ, ...cmp.missing, ...cmp.extra].slice(0, 3).join(', ');
          const msg = `official references disagree for ${q.id} ${q.version} (${first.via} vs ${other.via}): ${cmp.differ.length} differ, ${cmp.missing.length} missing, ${cmp.extra.length} extra (${sample})`;
          log?.warn(msg);
          throw new ReferenceConflictError(msg.slice(0, 300));
        }
      }
      const vias = new Set(ok.flatMap((r) => (r.via === 'both' ? ['local', 'hashList'] : [r.via])));
      const via: ExtensionReferenceVia = vias.has('local') && vias.has('hashList') ? 'both' : first.via;
      return { files: first.files, via };
    },
    // 버전 목록을 주는 기준만 모아요(이 PC의 공식 판은 목록이 없어요). 모두 실패하면 throw
    listed: async (id, platform, gallery) => {
      const listers = sources.filter((s) => typeof s.listed === 'function');
      if (!listers.length) return [];
      const settled = await Promise.allSettled(listers.map((s) => s.listed!(id, platform, gallery)));
      const ok = settled.filter((r): r is PromiseFulfilledResult<string[]> => r.status === 'fulfilled');
      if (!ok.length) throw new Error(settled.map((r) => (r.status === 'rejected' ? errMsg(r.reason) : '')).filter(Boolean).join('; ') || 'no list');
      return [...new Set(ok.flatMap((r) => r.value))];
    },
  };
}

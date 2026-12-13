// publish-update.mjs --resign 의 바탕 검사(build/scripts/resign-check.mjs) — 서버에 있는 latest.json 이 그 채널 키로 서명된 것이고
// 여기 dist 의 설치 파일과 같을 때만 다시 서명해요(서버 폴더만 바꾼 목록에 진짜 키로 서명해 주지 않게).
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');

interface ResignCheckModule {
  parseSignedStatus(text: string): { jsonBytes: Buffer; sigBytes: Buffer };
  verifyPublishedRelease(p: { channel: string; jsonBytes: Buffer; sigBytes: Buffer; pems: string[] }): { cur: Record<string, unknown>; keyIndex: number };
  matchLocalInstaller(cur: Record<string, unknown>, local: { file: string; size: number; sha256: string; appVersion?: string }): void;
  resignBase(cur: Record<string, unknown>): Record<string, unknown>;
  checkResignTarget(cur: Record<string, unknown>, o: { localVersions: string[]; now?: number; allowOlder?: boolean; allowExpired?: boolean }): void;
  RESIGN_FIELDS: string[];
}
const rc = (await import(pathToFileURL(join(repo, 'build', 'scripts', 'resign-check.mjs')).href)) as ResignCheckModule;

const newKey = (): { privateKey: KeyObject; pem: string } => {
  const k = generateKeyPairSync('ed25519');
  return { privateKey: k.privateKey, pem: k.publicKey.export({ type: 'spki', format: 'pem' }).toString() };
};
const primary = newKey();
const spare = newKey();
const internalKey = newKey();
const hashlistKey = newKey();
const STABLE = [primary.pem, spare.pem];

const SHA = 'ab'.repeat(32);
function release(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 1,
    product: 'mk42',
    channel: 'stable',
    version: '2026.1213.215070',
    appVersion: '1.146.0-b386565',
    publishedAt: '2026-12-13T12:00:00.000Z',
    file: 'Mk42-Setup-2026.1213.215070.exe',
    size: 300_000_000,
    sha256: SHA,
    notes: { ko: '새 판', en: 'New release' },
    ...over,
  };
}
const bytesOf = (m: unknown): Buffer => Buffer.from(JSON.stringify(m, null, 2) + '\n', 'utf8');
/** 서버의 latest.json.sig 파일 내용(base64 한 줄 + 줄바꿈) */
const sigFile = (body: Buffer, key: KeyObject): Buffer => Buffer.from(sign(null, body, key).toString('base64') + '\n', 'utf8');
/** `status-signed` 출력 — 두 파일의 base64 두 줄 */
const statusOut = (body: Buffer, sig: Buffer): string => `${body.toString('base64')}\n${sig.toString('base64')}\n`;

function verifyStatus(text: string, pems = STABLE, channel = 'stable') {
  const { jsonBytes, sigBytes } = rc.parseSignedStatus(text);
  return rc.verifyPublishedRelease({ channel, jsonBytes, sigBytes, pems });
}

test('resign check: a list signed with the primary or spare key passes, keeping the exact bytes', () => {
  const body = bytesOf(release());
  const r = verifyStatus(statusOut(body, sigFile(body, primary.privateKey)));
  assert.equal(r.keyIndex, 0);
  assert.equal(r.cur.file, 'Mk42-Setup-2026.1213.215070.exe');
  const r2 = verifyStatus(statusOut(body, sigFile(body, spare.privateKey)));
  assert.equal(r2.keyIndex, 1);
});

test('resign check: an unsigned or foreign-signed list on the server is refused', () => {
  const body = bytesOf(release({ notes: { ko: '여기서 받으세요', en: 'phishing' } }));
  // 서버 쪽에서 바꾼 목록 + 옛 서명(다른 바이트에 대한 것)
  const oldSig = sigFile(bytesOf(release()), primary.privateKey);
  assert.throws(() => verifyStatus(statusOut(body, oldSig)), /not signed by any stable key/);
  // 다른 채널 키·해시 목록 키·아무 키로 서명한 것
  for (const k of [internalKey, hashlistKey, newKey()]) {
    assert.throws(() => verifyStatus(statusOut(body, sigFile(body, k.privateKey))), /not signed by any stable key/);
  }
  // 한 바이트만 바뀌어도(공백 하나) 거절
  const good = bytesOf(release());
  const sig = sigFile(good, primary.privateKey);
  const tampered = Buffer.from(good.toString('utf8').replace('"schema": 1', '"schema":  1'), 'utf8');
  assert.throws(() => verifyStatus(statusOut(tampered, sig)), /not signed/);
});

test('resign check: the internal channel only trusts internal keys', () => {
  const body = bytesOf(release({ channel: 'internal' }));
  assert.equal(verifyStatus(statusOut(body, sigFile(body, internalKey.privateKey)), [internalKey.pem], 'internal').keyIndex, 0);
  assert.throws(() => verifyStatus(statusOut(body, sigFile(body, primary.privateKey)), [internalKey.pem], 'internal'), /not signed by any internal key/);
});

test('resign check: a validly signed list must still be well formed for this channel', () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [release({ channel: 'internal' }), /says channel internal/],
    [release({ product: 'other' }), /nothing published/],
    [release({ file: '../evil.exe' }), /bad file name/],
    [release({ sha256: 'zz' }), /size\/sha256/],
    [release({ size: -1 }), /size\/sha256/],
    [release({ version: '1.2' }), /valid version/],
    [release({ file: 'Mk42-Setup-2026.1213.1.exe' }), /names Mk42-Setup-2026\.1213\.1\.exe for version/],
  ];
  for (const [m, re] of cases) {
    const body = bytesOf(m);
    assert.throws(() => verifyStatus(statusOut(body, sigFile(body, primary.privateKey))), re);
  }
  const notJson = Buffer.from('not json', 'utf8');
  assert.throws(() => verifyStatus(statusOut(notJson, sigFile(notJson, primary.privateKey))), /not JSON/);
});

test('resign check: status-signed output must be two base64 lines with a 64-byte signature', () => {
  const body = bytesOf(release());
  // 옛 서버(`status`만 아는) 출력 = JSON 그대로
  assert.throws(() => rc.parseSignedStatus(body.toString('utf8')), /status-signed/);
  assert.throws(() => rc.parseSignedStatus(''), /status-signed/);
  assert.throws(() => rc.parseSignedStatus(`${body.toString('base64')}\n`), /status-signed/);
  // .sig 내용이 base64가 아님
  assert.throws(() => rc.parseSignedStatus(statusOut(body, Buffer.from('not a sig!\n'))), /not base64/);
  // 길이가 틀린 서명
  assert.throws(() => rc.parseSignedStatus(statusOut(body, Buffer.from(Buffer.alloc(32).toString('base64') + '\n'))), /not an Ed25519 signature/);
  // CRLF 줄바꿈도 받아요
  const ok = rc.parseSignedStatus(statusOut(body, sigFile(body, primary.privateKey)).replace(/\n/g, '\r\n'));
  assert.ok(ok.jsonBytes.equals(body));
});

test('resign check: the local installer must match name, size, sha256 and app version', () => {
  const cur = release();
  const local = { file: 'Mk42-Setup-2026.1213.215070.exe', size: 300_000_000, sha256: SHA.toUpperCase(), appVersion: '1.146.0-b386565' };
  rc.matchLocalInstaller(cur, local); // 대소문자만 다른 sha256은 같아요
  assert.throws(() => rc.matchLocalInstaller(cur, { ...local, file: 'Mk42-Setup-2026.1213.215071.exe' }), /is not Mk42-Setup/);
  assert.throws(() => rc.matchLocalInstaller(cur, { ...local, size: 299_999_999 }), /size of the local/);
  assert.throws(() => rc.matchLocalInstaller(cur, { ...local, sha256: 'cd'.repeat(32) }), /sha256 of the local/);
  assert.throws(() => rc.matchLocalInstaller(cur, { ...local, appVersion: '1.146.0-0000000' }), /app version/);
  assert.throws(() => rc.matchLocalInstaller({ ...cur, appVersion: undefined }, local), /app version/);
});

test('resign check: only whitelisted fields carry over', () => {
  const base = rc.resignBase(
    release({
      publicKeys: ['-----BEGIN PUBLIC KEY-----attacker'],
      url: 'https://evil.example/',
      expires: '2026-12-20T00:00:00.000Z',
      signedAt: '2026-12-01T00:00:00.000Z',
      minVersion: '2026.1201.1',
      halted: true,
    }),
  );
  assert.deepEqual(Object.keys(base).sort(), [...rc.RESIGN_FIELDS, 'minVersion', 'halted'].sort());
  assert.equal(base.minVersion, '2026.1201.1');
  assert.equal(base.halted, true);
  // 형식이 틀린 선택 필드·notes는 버려요
  const odd = rc.resignBase(release({ minVersion: 'soon', halted: 'yes', notes: { ko: 1 } }));
  assert.equal(odd.minVersion, undefined);
  assert.equal(odd.halted, undefined);
  assert.equal(odd.notes, undefined);
});

test('resign: only the newest release built here for the channel, and only before it expires — an older signed manifest from the server is not given a fresh expiry', () => {
  const now = Date.parse('2026-12-13T12:00:00Z');
  const v4 = release({ version: '2026.1201.100000', file: 'Mk42-Setup-2026.1201.100000.exe', expires: '2027-01-01T00:00:00Z' });
  const local = ['2026.1201.100000', '2026.1213.215070'];
  assert.throws(() => rc.checkResignTarget(v4, { localVersions: local, now }), /is 2026\.1201\.100000, but 2026\.1213\.215070 was built here.*--allow-older/);
  assert.doesNotThrow(() => rc.checkResignTarget(v4, { localVersions: local, now, allowOlder: true }), 'explicit rollback');
  assert.doesNotThrow(() => rc.checkResignTarget(release(), { localVersions: local, now }), 'the newest, no expiry');
  assert.doesNotThrow(() => rc.checkResignTarget(release(), { localVersions: ['2026.1213.215070'], now }));
  assert.throws(() => rc.checkResignTarget(release(), { localVersions: [], now }), /no installer built here/);
  const expired = release({ expires: '2026-12-01T00:00:00Z' });
  assert.throws(() => rc.checkResignTarget(expired, { localVersions: local, now }), /expired at 2026-12-01.*--allow-expired/);
  assert.doesNotThrow(() => rc.checkResignTarget(expired, { localVersions: local, now, allowExpired: true }));
  assert.throws(() => rc.checkResignTarget(release({ expires: 'soon' }), { localVersions: local, now }), /expired at soon/, 'an unreadable expiry is treated as expired');
});

// ---- 아키텍처별 설치 파일 files(2026-12-13, ARM64 시험판 — build/scripts/update-files.mjs) ----
interface UpdateFilesModule {
  parseInstallerName(name: string): { version: string; arch: string } | undefined;
  installerName(version: string, arch?: string): string;
  packageDirName(version: string, arch?: string): string;
  packageArch(man: Record<string, unknown>): string;
  buildFilesField(builds: { arch: string; version: string; file: string; size: number; sha256: string }[]): {
    top: { version: string; file: string; size: number; sha256: string };
    files: Record<string, unknown>[];
  };
  checkFilesField(cur: Record<string, unknown>): Record<string, unknown>[] | undefined;
  carriedEntries(curFiles: Record<string, unknown>[] | undefined, given: string[], drop?: string[]): Record<string, unknown>[];
  MIN_INSTALLER_BYTES: number;
  MAX_INSTALLER_BYTES: number;
}
const uf = (await import(pathToFileURL(join(repo, 'build', 'scripts', 'update-files.mjs')).href)) as UpdateFilesModule;

const ARM_SHA = 'cd'.repeat(32);
const x64Entry = { os: 'win32', arch: 'x64', version: '2026.1213.215070', file: 'Mk42-Setup-2026.1213.215070.exe', size: 300_000_000, sha256: SHA };
const armEntry = { os: 'win32', arch: 'arm64', version: '2026.1213.215500', file: 'Mk42-Setup-2026.1213.215500-arm64.exe', size: 290_000_000, sha256: ARM_SHA, preview: true };

test('update files: installer and package names per arch', () => {
  assert.deepEqual(uf.parseInstallerName('Mk42-Setup-2026.1213.1.exe'), { version: '2026.1213.1', arch: 'x64' });
  assert.deepEqual(uf.parseInstallerName('Mk42-Setup-2026.1213.1-arm64.exe'), { version: '2026.1213.1', arch: 'arm64' });
  for (const bad of ['Mk42-Setup-arm64.exe', 'Mk42-Setup.exe', 'Mk42-Setup-2026.1213.1-x64.exe', 'Mk42-Setup-2026.1213.1-arm64.exe.part', '../Mk42-Setup-1.exe']) {
    assert.equal(uf.parseInstallerName(bad), undefined, bad);
  }
  assert.equal(uf.installerName('2026.1213.1'), 'Mk42-Setup-2026.1213.1.exe');
  assert.equal(uf.installerName('2026.1213.1', 'arm64'), 'Mk42-Setup-2026.1213.1-arm64.exe');
  assert.equal(uf.packageDirName('2026.1213.1'), 'Mk42-2026.1213.1');
  assert.equal(uf.packageDirName('2026.1213.1', 'arm64'), 'Mk42-2026.1213.1-arm64');
  assert.equal(uf.packageArch({}), 'x64', 'packages from before ARM64 carry no arch');
  assert.equal(uf.packageArch({ arch: 'arm64' }), 'arm64');
  assert.throws(() => uf.packageArch({ arch: 'ia32' }), /unknown arch/);
});

test('update files: x64 is the top level and is required; arm64 is a preview entry; names must match the arch and version', () => {
  const x64 = { arch: 'x64', version: x64Entry.version, file: x64Entry.file, size: x64Entry.size, sha256: SHA.toUpperCase() };
  const arm = { arch: 'arm64', version: armEntry.version, file: armEntry.file, size: armEntry.size, sha256: ARM_SHA };
  const r = uf.buildFilesField([arm, x64]);
  assert.deepEqual(r.top, { version: x64Entry.version, file: x64Entry.file, size: x64Entry.size, sha256: SHA });
  assert.deepEqual(r.files, [x64Entry, armEntry], 'x64 first, sha256 lower case, arm64 marked preview');
  assert.deepEqual(uf.buildFilesField([x64]).files, [x64Entry]);
  assert.throws(() => uf.buildFilesField([arm]), /x64 installer is required/);
  assert.throws(() => uf.buildFilesField([x64, { ...x64 }]), /two x64 installers/);
  assert.throws(() => uf.buildFilesField([x64, { ...arm, file: 'Mk42-Setup-2026.1213.215500.exe' }]), /not the arm64 installer name/);
  assert.throws(() => uf.buildFilesField([x64, { ...arm, version: '2026.1213.1' }]), /not the arm64 installer name/);
  assert.throws(() => uf.buildFilesField([x64, { ...arm, arch: 'ia32' }]), /unknown arch/);
  // 크기는 데몬과 같은 1MB~2GB — 벗어나면 새 데몬이 latest.json 전체를 거절해요
  assert.equal(uf.MIN_INSTALLER_BYTES, 1024 * 1024);
  assert.equal(uf.MAX_INSTALLER_BYTES, 2 * 1024 * 1024 * 1024);
  assert.throws(() => uf.buildFilesField([x64, { ...arm, size: uf.MIN_INSTALLER_BYTES - 1 }]), /1 MB to 2 GB/);
  assert.throws(() => uf.buildFilesField([{ ...x64, size: uf.MAX_INSTALLER_BYTES + 1 }]), /1 MB to 2 GB/);
  assert.doesNotThrow(() => uf.buildFilesField([x64, { ...arm, size: uf.MIN_INSTALLER_BYTES }]));
});

test('update files: a new release carries the published ARM64 entry forward unless ARM64 is given or dropped', () => {
  assert.deepEqual(uf.carriedEntries([x64Entry, armEntry], ['x64']), [armEntry], 'x64-only publish keeps the published arm64 installer');
  assert.deepEqual(uf.carriedEntries([x64Entry, armEntry], ['x64', 'arm64']), [], 'a new arm64 installer replaces it');
  assert.deepEqual(uf.carriedEntries([x64Entry, armEntry], ['x64'], ['arm64']), [], '--drop-arm64');
  assert.deepEqual(uf.carriedEntries(undefined, ['x64']), [], 'no files in the published list');
  assert.deepEqual(uf.carriedEntries([x64Entry], ['x64']), [], 'x64 is never carried — it is always this release');
});

test('resign check: a well-formed files list is verified and carried over; a malformed one is refused (never silently dropped)', () => {
  const withFiles = release({ files: [x64Entry, armEntry] });
  const body = bytesOf(withFiles);
  const r = verifyStatus(statusOut(body, sigFile(body, primary.privateKey)));
  const base = rc.resignBase(r.cur);
  assert.deepEqual(base.files, [x64Entry, armEntry]);
  // 모르는 키는 옮기지 않아요
  const extra = rc.resignBase(release({ files: [{ ...x64Entry, url: 'https://evil.example/' }, armEntry] }));
  assert.deepEqual(extra.files, [x64Entry, armEntry]);
  // 형식이 틀린 files — 서명이 맞아도 다시 서명하지 않아요
  const cases: [unknown, RegExp][] = [
    [{ 'win32-x64': {} }, /not a list/],
    [[], /not a list/],
    [[x64Entry, { ...armEntry, os: 'darwin' }], /unknown os/],
    [[x64Entry, { ...armEntry, arch: 'ia32' }], /unknown arch/],
    [[x64Entry, armEntry, armEntry], /two arm64 entries/],
    [[x64Entry, { ...armEntry, file: 'Mk42-Setup-2026.1213.215500.exe' }], /not an arm64 installer name/],
    [[x64Entry, { ...armEntry, file: '../Mk42-Setup-1-arm64.exe' }], /installer name/],
    [[x64Entry, { ...armEntry, version: '2026.1213.1' }], /named for 2026\.1213\.215500/],
    [[x64Entry, { ...armEntry, size: 0 }], /size\/sha256/],
    [[x64Entry, { ...armEntry, size: 1000 }], /1 MB to 2 GB/],
    [[x64Entry, { ...armEntry, size: 3 * 1024 * 1024 * 1024 }], /1 MB to 2 GB/],
    [[x64Entry, { ...armEntry, sha256: 'zz' }], /size\/sha256/],
    [[x64Entry, { ...armEntry, preview: 'yes' }], /preview/],
    [[{ ...x64Entry, sha256: ARM_SHA }, armEntry], /x64 entry differs from the top-level/],
    [[{ ...x64Entry, file: 'Mk42-Setup-2026.1213.1.exe', version: undefined }, armEntry], /x64 entry differs/],
  ];
  for (const [files, re] of cases) {
    const b = bytesOf(release({ files }));
    assert.throws(() => verifyStatus(statusOut(b, sigFile(b, primary.privateKey))), re, JSON.stringify(files));
    assert.throws(() => rc.resignBase(release({ files })), re);
  }
  // arm64만 있는 files(맨 위가 x64)도 괜찮아요
  assert.deepEqual(rc.resignBase(release({ files: [armEntry] })).files, [armEntry]);
  // files 항목의 arm64 설치 파일도 dist의 것과 이름·크기·sha256을 맞춰 봐요(publish-update.mjs가 matchLocalInstaller로)
  const entry = { file: armEntry.file, size: armEntry.size, sha256: armEntry.sha256 };
  rc.matchLocalInstaller(entry, { file: armEntry.file, size: armEntry.size, sha256: ARM_SHA.toUpperCase() });
  assert.throws(() => rc.matchLocalInstaller(entry, { file: armEntry.file, size: armEntry.size, sha256: SHA }), /sha256 of the local/);
});

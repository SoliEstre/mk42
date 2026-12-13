// Windows ARM64 시험판(Build/010) — build/scripts/arch.mjs의 순수 조각: --arch 해석, 이름(패키지·설치 파일·버전 폴더), ISCC 정의와 mk42.iss의 #if,
// PE 머신 형식 확인(가짜 PE 파일), Node 실행기 받기의 SHASUMS256.txt 확인(가짜 fetch — 맞지 않거나 못 받으면 실패), 작업 폴더 규칙,
// 통합 창 런타임 팩 RID(win-arm64), 패키지 manifest arch 검사.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateManifest } from '../src/setup/manifest.ts';
import { tempDir } from './helpers.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');

type Arch = 'x64' | 'arm64';
interface ArchModule {
  ARCHES: readonly Arch[];
  ARCH_LABEL: Record<Arch, string>;
  ARCH_LABEL_KO: Record<Arch, string>;
  parseArch(v: unknown): Arch;
  archFromArgv(argv: string[]): Arch;
  appBuildDirName(a: string): string;
  hubRuntimeId(a: string): string;
  packageDirName(v: string, a: string): string;
  setupExeBase(v: string, a: string): string;
  componentVersion(base: string, a: string): string;
  isccArchDefines(a: string): string[];
  INNO_ARCH: Record<Arch, { ArchitecturesAllowed: string; ArchitecturesInstallIn64BitMode: string }>;
  PE_MACHINE: Record<Arch, number>;
  peInfo(buf: Buffer): { machine: number; managed: boolean } | undefined;
  peMachine(buf: Buffer): number | undefined;
  readPeMachine(file: string): Promise<number | undefined>;
  assertPeArch(file: string, a: string, what?: string): Promise<number>;
  scanPeArch(root: string, a: string): Promise<{ count: number; bad: { rel: string; machine: string }[] }>;
  checkAppArch(appDir: string, a: string): Promise<{ count: number; problems: string[] }>;
  parseShasums(text: string): Map<string, string>;
  verifyShasum(bytes: Buffer, text: string, name: string): string;
  nodeDistUrls(v: string, a: string, base?: string): { exe: string; shasums: string; entry: string };
  ensureNodeRuntime(o: {
    version: string;
    arch: string;
    cacheDir: string;
    licenseFrom?: string;
    pinnedSha256?: string;
    fetchImpl?: (url: string, init?: unknown) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;
    base?: string;
  }): Promise<{ exe: string; dir: string; sha256: string; url: string }>;
  pinnedNodeSha256(upstream: unknown, a: string): string | undefined;
}
interface PathsModule {
  upstreamWorkdir(env?: Record<string, string | undefined>): string;
  upstreamWorkdirFor(a: string, env?: Record<string, string | undefined>): string;
  buildRootFor(a: string, env?: Record<string, string | undefined>): string;
}
interface NoticesModule {
  hubComponents(repo: string, nuget: string, o?: { restore?: boolean; rid?: string }): { name: string; version: string; texts: { text: string }[] }[];
}
const arch = (await import(pathToFileURL(join(repo, 'build', 'scripts', 'arch.mjs')).href)) as ArchModule;
const paths = (await import(pathToFileURL(join(repo, 'build', 'scripts', 'paths.mjs')).href)) as PathsModule;
const tpn = (await import(pathToFileURL(join(repo, 'build', 'scripts', 'third-party-notices.mjs')).href)) as NoticesModule;

function put(file: string, data: string | Buffer): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
}

/** 최소 PE 머리: MZ, e_lfanew=0x80, 'PE\0\0', Machine, PE32+ 선택 머리(CLR 디렉터리 14번을 managed면 채움) */
function fakePe(machine: number, { managed = false } = {}): Buffer {
  const buf = Buffer.alloc(0x400);
  buf.write('MZ', 0, 'latin1');
  buf.writeUInt32LE(0x80, 0x3c);
  buf.writeUInt32LE(0x00004550, 0x80);
  buf.writeUInt16LE(machine, 0x84);
  const opt = 0x80 + 24;
  buf.writeUInt16LE(0x20b, opt);
  buf.writeUInt32LE(16, opt + 108);
  if (managed) {
    buf.writeUInt32LE(0x2008, opt + 112 + 14 * 8);
    buf.writeUInt32LE(0x48, opt + 112 + 14 * 8 + 4);
  }
  return buf;
}

test('arch args: default x64, aliases, unknown values and a missing value fail', () => {
  assert.equal(arch.parseArch(undefined), 'x64');
  assert.equal(arch.parseArch(''), 'x64');
  assert.equal(arch.parseArch('ARM64'), 'arm64');
  assert.equal(arch.parseArch('aarch64'), 'arm64');
  assert.equal(arch.parseArch('amd64'), 'x64');
  assert.throws(() => arch.parseArch('ia32'), /unsupported --arch "ia32"/);
  assert.throws(() => arch.parseArch('arm'), /use x64 or arm64/);
  assert.equal(arch.archFromArgv(['node', 'package.mjs', '--exe']), 'x64');
  assert.equal(arch.archFromArgv(['node', 'package.mjs', '--arch', 'arm64', '--exe']), 'arm64');
  assert.equal(arch.archFromArgv(['node', 'package.mjs', '--arch=arm64']), 'arm64');
  assert.throws(() => arch.archFromArgv(['node', 'package.mjs', '--arch']), /needs a value/);
  assert.throws(() => arch.archFromArgv(['node', 'package.mjs', '--arch', '--exe']), /needs a value/);
  assert.deepEqual([...arch.ARCHES], ['x64', 'arm64']);
  assert.equal(arch.ARCH_LABEL.arm64, 'ARM64 (preview)');
  assert.equal(arch.ARCH_LABEL_KO.arm64, 'ARM64 (시험판)');
});

test('names: x64 keeps the old names; arm64 gets -arm64 on the package, installer and versioned folders', () => {
  assert.equal(arch.packageDirName('2026.1213.73032', 'x64'), 'Mk42-2026.1213.73032');
  assert.equal(arch.packageDirName('2026.1213.73032', 'arm64'), 'Mk42-2026.1213.73032-arm64');
  assert.equal(arch.setupExeBase('2026.1213.73032', 'x64'), 'Mk42-Setup-2026.1213.73032');
  assert.equal(arch.setupExeBase('2026.1213.73032', 'arm64'), 'Mk42-Setup-2026.1213.73032-arm64');
  assert.equal(arch.componentVersion('24.22.1', 'x64'), '24.22.1');
  assert.equal(arch.componentVersion('24.22.1', 'arm64'), '24.22.1-arm64');
  assert.equal(arch.componentVersion('1.146.0-c4b0fda-arm64', 'arm64'), '1.146.0-c4b0fda-arm64', 'no double suffix');
  assert.equal(arch.appBuildDirName('x64'), 'VSCode-win32-x64');
  assert.equal(arch.appBuildDirName('arm64'), 'VSCode-win32-arm64');
  assert.equal(arch.hubRuntimeId('arm64'), 'win-arm64');
  assert.ok(existsSync(join(repo, 'hub-host', 'src', 'Mark42.Hub', 'Properties', 'PublishProfiles', `${arch.hubRuntimeId('arm64')}.pubxml`)));
  assert.ok(existsSync(join(repo, 'hub-host', 'src', 'Mark42.Hub', 'Properties', 'PublishProfiles', `${arch.hubRuntimeId('x64')}.pubxml`)));
  const pubxml = readFileSync(join(repo, 'hub-host', 'src', 'Mark42.Hub', 'Properties', 'PublishProfiles', 'win-arm64.pubxml'), 'utf8');
  assert.match(pubxml, /<RuntimeIdentifier>win-arm64<\/RuntimeIdentifier>/);
  assert.doesNotMatch(pubxml.replace(/<!--[\s\S]*?-->/g, (c) => c.slice(4, -3)), /--/, 'no "--" inside XML comments (MSBuild refuses the file)');
});

test('installer defines: ISCC gets /DArch, and mk42.iss maps it to the documented ArchitecturesAllowed values', () => {
  assert.deepEqual(arch.isccArchDefines('x64'), ['/DArch=x64']);
  assert.deepEqual(arch.isccArchDefines('arm64'), ['/DArch=arm64']);
  const iss = readFileSync(join(repo, 'build', 'installer', 'mk42.iss'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(iss, /#ifndef Arch\n\s*#define Arch "x64"\n#endif/, 'x64 is the default when package.mjs does not pass Arch');
  const block = /#if Arch == "arm64"\n(ArchitecturesAllowed=.*)\n(ArchitecturesInstallIn64BitMode=.*)\n#else\n(ArchitecturesAllowed=.*)\n(ArchitecturesInstallIn64BitMode=.*)\n#endif/.exec(iss);
  assert.ok(block, 'the [Setup] architecture block');
  assert.equal(block[1], `ArchitecturesAllowed=${arch.INNO_ARCH.arm64.ArchitecturesAllowed}`);
  assert.equal(block[2], `ArchitecturesInstallIn64BitMode=${arch.INNO_ARCH.arm64.ArchitecturesInstallIn64BitMode}`);
  assert.equal(block[3], `ArchitecturesAllowed=${arch.INNO_ARCH.x64.ArchitecturesAllowed}`);
  assert.equal(block[4], `ArchitecturesInstallIn64BitMode=${arch.INNO_ARCH.x64.ArchitecturesInstallIn64BitMode}`);
  // ARM64가 아닌 PC에서 띄우면 x64 설치 파일로 안내 — 두 언어 다
  assert.match(iss, /english\.WindowsVersionNotSupported=.*ARM64 \(preview\).*x64 installer/);
  assert.match(iss, /korean\.WindowsVersionNotSupported=.*ARM64 \(시험판\).*x64 설치 파일/);
  assert.equal(iss.match(/^ArchitecturesAllowed=/gm)?.length, 2, 'only the two lines of the #if block — no unconditional ArchitecturesAllowed left');
});

test('PE header: machine type, managed AnyCPU assemblies, and non-PE input', () => {
  assert.equal(arch.peMachine(fakePe(0x8664)), arch.PE_MACHINE.x64);
  assert.equal(arch.peMachine(fakePe(0xaa64)), arch.PE_MACHINE.arm64);
  assert.deepEqual(arch.peInfo(fakePe(0x14c, { managed: true })), { machine: 0x14c, managed: true });
  assert.deepEqual(arch.peInfo(fakePe(0x14c)), { machine: 0x14c, managed: false });
  assert.equal(arch.peMachine(Buffer.from('#!/bin/sh\necho hi\n')), undefined);
  const truncated = fakePe(0x8664).subarray(0, 0x50);
  assert.equal(arch.peMachine(truncated), undefined);
  const notPe = fakePe(0x8664);
  notPe.write('XX', 0x80, 'latin1');
  assert.equal(arch.peMachine(notPe), undefined);
});

test('PE files: assertPeArch names what it found; scanPeArch flags native files of another arch and skips AnyCPU .NET', async () => {
  const t = tempDir();
  try {
    const app = join(t.dir, 'VSCode-win32-arm64');
    put(join(app, 'Mk42.exe'), fakePe(0xaa64));
    put(join(app, 'ffmpeg.dll'), fakePe(0xaa64));
    put(join(app, 'resources', 'app', 'node_modules', 'spdlog', 'build', 'Release', 'spdlog.node'), fakePe(0x8664));
    put(join(app, 'resources', 'app', 'out', 'psreadline', 'PSReadLine.dll'), fakePe(0x14c, { managed: true }));
    put(join(app, 'resources', 'app', 'out', 'readme.txt'), 'MZ but not an exe extension');
    put(join(app, 'tool.exe'), 'not really an exe');
    assert.equal(await arch.assertPeArch(join(app, 'Mk42.exe'), 'arm64'), 0xaa64);
    await assert.rejects(arch.assertPeArch(join(app, 'Mk42.exe'), 'x64', 'Mk42.exe'), /Mk42\.exe is arm64 \(PE machine 0xaa64\), expected x64 \(0x8664\)/);
    await assert.rejects(arch.assertPeArch(join(app, 'tool.exe'), 'arm64', 'tool'), /tool is not a Windows executable/);
    await assert.rejects(arch.assertPeArch(join(app, 'missing.exe'), 'arm64', 'node.exe'), /node\.exe not found/);
    const scan = await arch.scanPeArch(app, 'arm64');
    assert.equal(scan.count, 4);
    assert.deepEqual(scan.bad, [{ rel: 'resources/app/node_modules/spdlog/build/Release/spdlog.node', machine: 'x64' }]);
    const check = await arch.checkAppArch(app, 'arm64');
    assert.deepEqual(check.problems, ['resources/app/node_modules/spdlog/build/Release/spdlog.node is x64, expected arm64']);
    const asX64 = await arch.checkAppArch(app, 'x64');
    assert.match(asX64.problems[0]!, /^Mk42\.exe is arm64/);
    assert.equal(asX64.problems.length, 3, 'Mk42.exe, its PE entry and ffmpeg.dll; the x64 .node is fine for x64');
  } finally {
    t.cleanup();
  }
});

test('SHASUMS256.txt: parses entries, verifies a match, fails closed on a mismatch or a missing entry', () => {
  const exe = Buffer.from('fake arm64 node');
  const sha = createHash('sha256').update(exe).digest('hex');
  const text = [`${'0'.repeat(64)}  node-v24.22.1-win-x64.zip`, `${sha}  win-arm64/node.exe`, 'garbage line', `${'a'.repeat(64)} *win-x64/node.exe`, ''].join('\n');
  const m = arch.parseShasums(text);
  assert.equal(m.get('win-arm64/node.exe'), sha);
  assert.equal(m.get('win-x64/node.exe'), 'a'.repeat(64));
  assert.equal(m.size, 3);
  assert.equal(arch.verifyShasum(exe, text, 'win-arm64/node.exe'), sha);
  assert.throws(() => arch.verifyShasum(Buffer.from('tampered'), text, 'win-arm64/node.exe'), /does not match SHASUMS256\.txt/);
  assert.throws(() => arch.verifyShasum(exe, text, 'win-arm64/node.lib'), /no entry for win-arm64\/node\.lib/);
  assert.deepEqual(arch.nodeDistUrls('24.22.1', 'arm64'), {
    exe: 'https://nodejs.org/dist/v24.22.1/win-arm64/node.exe',
    shasums: 'https://nodejs.org/dist/v24.22.1/SHASUMS256.txt',
    entry: 'win-arm64/node.exe',
  });
  assert.throws(() => arch.nodeDistUrls('v24', 'arm64'), /bad Node version/);
});

test('ensureNodeRuntime: downloads and verifies, reuses a verified cache, replaces a tampered cache, fails closed', async () => {
  const t = tempDir();
  try {
    const exe = fakePe(0xaa64);
    let served = exe;
    const sums = () => `${createHash('sha256').update(exe).digest('hex')}  win-arm64/node.exe\n`;
    let shasumsText = sums();
    const calls: string[] = [];
    let fail404 = '';
    const fetchImpl = async (url: string, init?: unknown) => {
      calls.push(url);
      assert.equal((init as { redirect?: string }).redirect, 'error');
      if (url === fail404) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
      const body = url.endsWith('SHASUMS256.txt') ? Buffer.from(shasumsText) : served;
      return { ok: true, status: 200, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length) as ArrayBuffer };
    };
    const license = join(t.dir, 'LICENSE');
    put(license, 'Node.js is licensed for use as follows: …');
    const pinnedSha256 = createHash('sha256').update(exe).digest('hex');
    const opts = { version: '24.22.1', arch: 'arm64', cacheDir: join(t.dir, 'cache'), licenseFrom: license, pinnedSha256, fetchImpl, base: 'https://nodejs.example/dist' };

    const first = await arch.ensureNodeRuntime(opts);
    assert.equal(first.exe, join(t.dir, 'cache', 'node-v24.22.1-win-arm64', 'node.exe'));
    assert.deepEqual(readFileSync(first.exe), exe);
    assert.equal(readFileSync(join(first.dir, 'LICENSE'), 'utf8'), 'Node.js is licensed for use as follows: …');
    assert.deepEqual(calls, ['https://nodejs.example/dist/v24.22.1/SHASUMS256.txt', 'https://nodejs.example/dist/v24.22.1/win-arm64/node.exe']);

    calls.length = 0;
    await arch.ensureNodeRuntime(opts);
    assert.deepEqual(calls, ['https://nodejs.example/dist/v24.22.1/SHASUMS256.txt'], 'verified cache: only the checksums are fetched again');

    calls.length = 0;
    writeFileSync(first.exe, 'tampered');
    await arch.ensureNodeRuntime(opts);
    assert.equal(calls.length, 2, 'tampered cache is downloaded again');
    assert.deepEqual(readFileSync(first.exe), exe);

    // 서버가 다른 파일을 주면 실패하고 캐시에 남기지 않아요
    writeFileSync(first.exe, 'tampered again');
    served = Buffer.from('not the released node.exe');
    await assert.rejects(arch.ensureNodeRuntime(opts), /does not match SHASUMS256\.txt/);
    assert.equal(existsSync(first.exe), false);
    assert.equal(existsSync(`${first.exe}.partial`), false);

    served = exe;
    shasumsText = '';
    await assert.rejects(arch.ensureNodeRuntime(opts), /no entry for win-arm64\/node\.exe/);
    shasumsText = sums();
    fail404 = 'https://nodejs.example/dist/v24.22.1/SHASUMS256.txt';
    await assert.rejects(arch.ensureNodeRuntime(opts), /HTTP 404/, 'no checksums, no runtime (fail closed)');
    fail404 = '';
    await assert.rejects(arch.ensureNodeRuntime({ ...opts, licenseFrom: join(t.dir, 'nope') }), /LICENSE not found/);

    // 고정 sha256(build/upstream.json nodeWinArm64): 미러가 SHASUMS256.txt와 node.exe를 함께 바꿔도 받지 않아요
    const evil = Buffer.concat([fakePe(0xaa64), Buffer.from('evil')]);
    served = evil;
    shasumsText = `${createHash('sha256').update(evil).digest('hex')}  win-arm64/node.exe\n`;
    rmSync(first.exe, { force: true });
    await assert.rejects(arch.ensureNodeRuntime(opts), /does not match the pinned value in build\/upstream\.json/);
    assert.equal(existsSync(first.exe), false, 'nothing cached when the pin does not match');
    // 캐시에 있던 것도 고정 값과 다르면 버리고 다시 받아요(그래도 다르면 실패)
    writeFileSync(first.exe, evil);
    await assert.rejects(arch.ensureNodeRuntime(opts), /pinned value/);
    await assert.rejects(arch.ensureNodeRuntime({ ...opts, pinnedSha256: undefined }), /no pinned sha256/, 'no pin, no runtime');
  } finally {
    t.cleanup();
  }
});

test('work folders: arm64 is a sibling worktree of the x64 folder unless MK42_UPSTREAM_DIR_ARM64 says otherwise', () => {
  const env = { MK42_UPSTREAM_DIR: 'C:\\b\\vscode' };
  assert.equal(paths.upstreamWorkdirFor('x64', env), 'C:\\b\\vscode');
  assert.equal(paths.upstreamWorkdirFor('arm64', env), 'C:\\b\\vscode-arm64');
  assert.equal(paths.buildRootFor('arm64', env), 'C:\\b', 'same build root as x64 — VSCode-win32-arm64 lands next to VSCode-win32-x64');
  assert.equal(paths.upstreamWorkdirFor('arm64', { ...env, MK42_UPSTREAM_DIR_ARM64: 'D:\\arm\\vscode' }), 'D:\\arm\\vscode');
  assert.equal(paths.buildRootFor('arm64', { ...env, MK42_UPSTREAM_DIR_ARM64: 'D:\\arm\\vscode' }), 'D:\\arm');
  assert.throws(() => paths.upstreamWorkdirFor('ia32', env), /unsupported arch/);
});

test('notices: the hub runtime packs follow the RID (win-arm64 for the ARM64 package)', () => {
  const t = tempDir();
  try {
    const nuget = join(t.dir, 'nuget');
    const assets = {
      libraries: { 'Microsoft.Web.WebView2/1.0.1': { type: 'package' } },
      project: {
        frameworks: {
          net10: {
            downloadDependencies: [
              { name: 'Microsoft.NETCore.App.Runtime.win-arm64', version: '[10.0.2, 10.0.2]' },
              { name: 'Microsoft.WindowsDesktop.App.Runtime.win-arm64', version: '[10.0.2, 10.0.2]' },
            ],
          },
        },
      },
    };
    put(join(t.dir, 'hub-host', 'src', 'Mark42.Hub', 'obj', 'project.assets.json'), JSON.stringify(assets));
    put(join(nuget, 'microsoft.web.webview2', '1.0.1', 'LICENSE.txt'), 'webview2 license');
    put(join(nuget, 'microsoft.web.webview2', '1.0.1', 'NOTICE.txt'), 'webview2 notice');
    put(join(nuget, 'microsoft.netcore.app.runtime.win-arm64', '10.0.2', 'LICENSE.TXT'), 'netcore arm64 license');
    put(join(nuget, 'microsoft.netcore.app.runtime.win-arm64', '10.0.2', 'THIRD-PARTY-NOTICES.TXT'), 'netcore arm64 notices');
    put(join(nuget, 'microsoft.windowsdesktop.app.runtime.win-arm64', '10.0.2', 'LICENSE'), 'desktop arm64 license');
    assert.throws(() => tpn.hubComponents(t.dir, nuget, { restore: false }), /no win-x64 runtime packs/, 'default RID stays win-x64');
    const hub = tpn.hubComponents(t.dir, nuget, { restore: false, rid: 'win-arm64' });
    assert.deepEqual(
      hub.map((c) => [c.version, c.texts.map((x) => x.text)]),
      [
        ['1.0.1', ['webview2 license', 'webview2 notice']],
        ['10.0.2', ['netcore arm64 license', 'netcore arm64 notices']],
        ['10.0.2', ['desktop arm64 license']],
      ],
    );
    assert.throws(() => tpn.hubComponents(t.dir, nuget, { restore: false, rid: 'linux-x64' }), /unsupported hub runtime id/);
  } finally {
    t.cleanup();
  }
});

test('package manifest: arch is optional (old packages = x64) and only x64 or arm64', () => {
  const base = {
    schema: 1,
    product: 'mark42',
    version: '2026.1213.73032',
    createdAt: '2026-12-13T07:30:32.000Z',
    source: { mark42Commit: 'abc1234', dirty: false, upstreamTag: '1.146.0' },
    appExe: 'Mk42.exe',
    components: ['runtime', 'daemon', 'app', 'hub', 'extension'].map((name) => ({
      name,
      version: name === 'app' ? '1.146.0-abc1234-arm64' : '1.0.0-arm64',
      dir: name,
      treeHash: 'a'.repeat(64),
      fileCount: 1,
      size: 1,
    })),
  };
  assert.equal(validateManifest(base).arch, undefined);
  assert.equal(validateManifest({ ...base, arch: 'arm64' }).arch, 'arm64');
  assert.equal(validateManifest({ ...base, arch: 'x64' }).arch, 'x64');
  assert.throws(() => validateManifest({ ...base, arch: 'ia32' }), /unsupported arch ia32/);
});

test('pinnedNodeSha256: build/upstream.json pins win-arm64 node.exe for its node version (fail closed when missing or stale)', () => {
  const up = JSON.parse(readFileSync(join(repo, 'build', 'upstream.json'), 'utf8')) as { node: string; nodeWinArm64: { version: string; sha256: string } };
  assert.equal(up.nodeWinArm64.version, up.node, 'the pin follows the node version');
  assert.match(arch.pinnedNodeSha256(up, 'arm64')!, /^[0-9a-f]{64}$/);
  assert.equal(arch.pinnedNodeSha256(up, 'x64'), undefined, 'x64 bundles the installed Node');
  assert.throws(() => arch.pinnedNodeSha256({ node: '24.22.2', nodeWinArm64: up.nodeWinArm64 }, 'arm64'), /update nodeWinArm64 together with node/);
  assert.throws(() => arch.pinnedNodeSha256({ node: up.node }, 'arm64'), /no nodeWinArm64/);
});

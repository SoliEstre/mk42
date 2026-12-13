import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AgentExtensionUpdate, ExtensionReferenceVia } from '@mark42/protocol';
import {
  AgentExtensionUpdater,
  AGENT_EXTENSION_SOURCES,
  installedOriginsPath,
  openVsxSource,
  ReferenceConflictError,
  RevokedReferenceError,
  userVsixOffer,
  validateUserVsixPath,
  type AgentExtensionSource,
  type ExtensionVerifier,
  type ReferenceQuery,
} from '../src/agentUpdates.ts';
import { compareTrees, hashTree, NOT_A_FILE, runtimeCacheFiles, stageInstallAndHash } from '../src/extVerify.ts';
import { ExtensionInstaller, newestInstalledVersion, type EnsureRequest, type RunFn } from '../src/extensions.ts';
import { ANTIGRAVITY_EXTENSION_ID, AppLauncher, CLAUDE_EXTENSION_ID, CODEX_EXTENSION_ID, type DiscoveredInstall } from '../src/launcher.ts';
import { downloadOpenVsxVsix, engineAccepts, latestOpenVsxVersion, type FetchFn } from '../src/gallery.ts';
import { stepEndOfUpdate } from '../src/launchProgress.ts';
import { emptyRegistry, type DaemonSettings } from '../src/registry.ts';
import { tempDir } from './helpers.ts';

function fakeApp(dir: string): string {
  const exe = join(dir, 'Mk42.exe');
  writeFileSync(exe, '');
  mkdirSync(join(dir, 'resources', 'app', 'out'), { recursive: true });
  writeFileSync(join(dir, 'resources', 'app', 'out', 'cli.js'), '');
  return exe;
}

test('agent updates: newest installed version reads <id>-<version>[-platform] folders and skips .obsolete ones', async () => {
  const { dir, cleanup } = tempDir();
  try {
    assert.equal(await newestInstalledVersion(join(dir, 'none'), CLAUDE_EXTENSION_ID), undefined);
    mkdirSync(join(dir, 'anthropic.claude-code-2.1.311-win32-x64'));
    mkdirSync(join(dir, 'anthropic.claude-code-2.1.312-win32-x64'));
    mkdirSync(join(dir, 'anthropic.claude-code-2.1.9-win32-x64'));
    mkdirSync(join(dir, 'openai.chatgpt-26.1021.22027'));
    mkdirSync(join(dir, 'openai.codex-audio-26.1021.22027-universal'));
    assert.equal(await newestInstalledVersion(dir, CLAUDE_EXTENSION_ID), '2.1.312');
    assert.equal(await newestInstalledVersion(dir, CODEX_EXTENSION_ID), '26.1021.22027');
    writeFileSync(join(dir, '.obsolete'), JSON.stringify({ 'anthropic.claude-code-2.1.312-win32-x64': true }));
    assert.equal(await newestInstalledVersion(dir, CLAUDE_EXTENSION_ID), '2.1.311', 'a version being removed does not count');
  } finally {
    cleanup();
  }
});

test('agent updates: installer installs only when the folder is behind, waits for a running ensure, verifies the result', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const exe = fakeApp(dir);
    const ext = join(dir, 'ext');
    mkdirSync(join(ext, 'openai.chatgpt-26.1021.22027'), { recursive: true });
    const order: string[] = [];
    let installVersion: string | undefined = '26.1101.1';
    const run: RunFn = async (_c, args) => {
      const arg = args[args.indexOf('--install-extension') + 1]!;
      order.push(`run ${arg}`);
      await new Promise((r) => setTimeout(r, 20));
      if (!arg.endsWith('.vsix')) mkdirSync(join(ext, `${arg}-1.0.0`), { recursive: true });
      else if (installVersion) mkdirSync(join(ext, `openai.chatgpt-${installVersion}`), { recursive: true });
      return { code: 0, output: '' };
    };
    const installer = new ExtensionInstaller({ ids: ['ms-ceintl.vscode-language-pack-ko'], run, env: {} });
    const req: EnsureRequest = { exe, userDataDir: join(dir, 'ud'), extensionsDir: ext };

    let prepared = 0;
    const current = await installer.updateExtension(req, CODEX_EXTENSION_ID, '26.1021.22027', async () => (prepared++, 'x.vsix'));
    assert.deepEqual(current, { status: 'current', installed: '26.1021.22027' });
    assert.equal(prepared, 0, 'up to date: nothing downloaded');

    // an ensure (missing language pack) already running for the same folder goes first
    const [, updated] = await Promise.all([
      installer.ensure(req),
      installer.updateExtension(req, CODEX_EXTENSION_ID, '26.1101.1', async () => (order.push('prepare'), 'new.vsix')),
    ]);
    // (the download may finish before or after the ensure's CLI run starts — it is outside the queue)
    assert.ok(order.includes('prepare'));
    assert.deepEqual(order.filter((o) => o !== 'prepare'), ['run ms-ceintl.vscode-language-pack-ko', 'run new.vsix'], 'the download runs outside the queue, CLI installs one at a time per folder');
    assert.deepEqual(updated, { status: 'updated', installed: '26.1101.1', previous: '26.1021.22027' });

    installVersion = undefined; // the CLI "succeeds" but nothing new appears
    const failed = await installer.updateExtension(req, CODEX_EXTENSION_ID, '26.1200.1', async () => 'newer.vsix');
    assert.equal(failed.status, 'failed');
    assert.equal(failed.installed, '26.1101.1');
    const noSource = await installer.updateExtension(req, CODEX_EXTENSION_ID, '26.1200.1', async () => {
      throw new Error('HTTP 503');
    });
    assert.equal(noSource.status, 'failed');
    assert.match(noSource.error ?? '', /HTTP 503/);
  } finally {
    cleanup();
  }
});

test('agent updates: Open VSX latest is the platform release, never a pre-release', async () => {
  const reply = (body: unknown, ok = true): FetchFn => async (url) => {
    assert.equal(url, 'https://open-vsx.org/api/anthropic/claude-code/win32-x64');
    return { ok, status: ok ? 200 : 503, json: async () => body, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  assert.equal(await latestOpenVsxVersion(CLAUDE_EXTENSION_ID, 'win32-x64', reply({ version: '2.1.314', preRelease: false })), '2.1.314');
  assert.equal(await latestOpenVsxVersion(CLAUDE_EXTENSION_ID, 'win32-x64', reply({ version: '2.2.0', preRelease: true })), undefined, 'a pre-release is no new release');
  await assert.rejects(latestOpenVsxVersion(CLAUDE_EXTENSION_ID, 'win32-x64', reply({}, false)), /HTTP 503/);
  await assert.rejects(latestOpenVsxVersion('bad id', 'win32-x64', reply({})), /bad extension id/);
});

test('agent updates: Open VSX falls back to the universal release when there is no platform build (Antigravity, D56)', async () => {
  const urls: string[] = [];
  // 범용 확장: /win32-x64 → 404, /universal → 200 (2026-12-04 실측)
  const fetchFn: FetchFn = async (url) => {
    urls.push(url);
    const universal = url.includes('/universal');
    if (!url.includes('/file/')) {
      const body = url.endsWith('/1.14.0')
        ? { files: { download: 'https://open-vsx.org/api/Google/google-antigravity/1.14.0/file/Google.google-antigravity-1.14.0.vsix' } }
        : { version: '1.14.0', preRelease: false, engines: { vscode: '^1.80.0' } };
      return { ok: universal, status: universal ? 200 : 404, json: async () => body, arrayBuffer: async () => new ArrayBuffer(0) };
    }
    const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]);
    return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.length) as ArrayBuffer };
  };
  assert.equal(await latestOpenVsxVersion(ANTIGRAVITY_EXTENSION_ID, 'win32-x64', fetchFn, '1.143.1'), '1.14.0');
  assert.deepEqual(urls, ['https://open-vsx.org/api/google/google-antigravity/win32-x64', 'https://open-vsx.org/api/google/google-antigravity/universal']);
  const { dir, cleanup } = tempDir();
  try {
    urls.length = 0;
    const file = await downloadOpenVsxVsix(ANTIGRAVITY_EXTENSION_ID, '1.14.0', 'win32-x64', dir, fetchFn);
    assert.equal(file, join(dir, 'openvsx-google.google-antigravity-1.14.0-universal.vsix'), 'the file names the build it is');
    assert.deepEqual(urls, [
      'https://open-vsx.org/api/google/google-antigravity/win32-x64/1.14.0',
      'https://open-vsx.org/api/google/google-antigravity/universal/1.14.0',
      'https://open-vsx.org/api/Google/google-antigravity/1.14.0/file/Google.google-antigravity-1.14.0.vsix',
    ]);
  } finally {
    cleanup();
  }
  // 플랫폼 판이 있으면(Claude·Codex) 범용 판을 묻지 않아요, 범용 판도 없으면 처음 404를 알려요
  urls.length = 0;
  const platformOnly: FetchFn = async (url) => {
    urls.push(url);
    const ok = url.endsWith('/win32-x64');
    return { ok, status: ok ? 200 : 404, json: async () => ({ version: '2.1.314' }), arrayBuffer: async () => new ArrayBuffer(0) };
  };
  assert.equal(await latestOpenVsxVersion(CLAUDE_EXTENSION_ID, 'win32-x64', platformOnly), '2.1.314');
  assert.deepEqual(urls, ['https://open-vsx.org/api/anthropic/claude-code/win32-x64']);
  const none: FetchFn = async () => ({ ok: false, status: 404, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) });
  await assert.rejects(latestOpenVsxVersion(ANTIGRAVITY_EXTENSION_ID, 'win32-x64', none), /HTTP 404/);
});

test('agent updates: default sources — Antigravity is on demand from Open VSX with verification, Claude·Codex as before', () => {
  assert.deepEqual(
    AGENT_EXTENSION_SOURCES.map((s) => [s.id, s.verify, s.onDemand === true, s.userVsixOffer === true]),
    [
      [CLAUDE_EXTENSION_ID, true, false, false],
      [CODEX_EXTENSION_ID, true, false, true],
      [ANTIGRAVITY_EXTENSION_ID, true, true, false],
    ],
  );
});

test('agent updates: an on-demand extension that is not installed is only fetched when asked for by id', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const ext = join(dir, 'ext');
    mkdirSync(ext, { recursive: true });
    let latestCalls = 0;
    const installs: string[] = [];
    const u = new AgentExtensionUpdater({
      home: dir,
      target: async () => ({ exe: 'C:\\M\\Mk42.exe', userDataDir: join(dir, 'ud'), extensionsDir: ext, appVersion: '1.143.1' }),
      sources: [
        {
          id: ANTIGRAVITY_EXTENSION_ID,
          verify: false,
          verification: 'marketplace',
          onDemand: true,
          latest: async () => (latestCalls++, '1.14.0'),
          download: async (version, cacheDir) => {
            mkdirSync(cacheDir, { recursive: true });
            const f = join(cacheDir, `ag-${version}.vsix`);
            writeFileSync(f, 'PK');
            return f;
          },
        },
      ],
      installer: {
        updateExtension: async (_req, id, latest, installArg) => {
          await installArg();
          installs.push(`${id}@${latest}`);
          mkdirSync(join(ext, `${id}-${latest}`), { recursive: true });
          return { status: 'updated', installed: latest };
        },
      },
      firstDelayMs: 60_000,
    });
    assert.deepEqual(await u.check(), [], 'a scheduled check skips it');
    assert.deepEqual(await u.check({ manual: true }), [], 'so does «check all»');
    assert.equal(latestCalls, 0, 'not even asked for its version');
    const [r] = await u.check({ ids: [ANTIGRAVITY_EXTENSION_ID] });
    assert.equal(r!.status, 'updated');
    assert.deepEqual(installs, [`${ANTIGRAVITY_EXTENSION_ID}@1.14.0`]);
    // 깔린 뒤에는 다른 확장처럼 정해진 확인에 들어가요
    const [again] = await u.check();
    assert.deepEqual({ id: again!.id, status: again!.status, installed: again!.installed }, { id: ANTIGRAVITY_EXTENSION_ID, status: 'current', installed: '1.14.0' });
    u.close();
  } finally {
    cleanup();
  }
});

test('agent updates: launcher gives the Mk42 extension folder as the target, nothing without Mk42 or with installs off', async () => {
  const { dir: home, cleanup } = tempDir();
  try {
    const settings: DaemonSettings = { ...emptyRegistry().settings };
    const installs: DiscoveredInstall[] = [{ version: '1', exe: 'C:\\A\\Code.exe', source: 'official' }];
    const launcher = new AppLauncher({ home, env: {}, getSettings: () => settings, discover: async () => installs, spawn: async () => ({}) });
    assert.equal(await launcher.mark42ExtensionTarget(), undefined, 'no Mk42 app');
    installs.push({ version: '1', exe: 'C:\\M\\Mk42.exe', source: 'registry', product: 'mark42', userDataDir: join(home, 'mk42', 'user-data'), extensionsDir: join(home, 'mk42', 'ext') });
    assert.deepEqual(await launcher.mark42ExtensionTarget(), {
      exe: 'C:\\M\\Mk42.exe',
      userDataDir: join(home, 'mk42', 'user-data'),
      extensionsDir: join(home, 'mk42', 'ext'),
      sharedDataDir: `${join(home, 'mk42', 'user-data')}-shared`,
      agentPluginsDir: `${join(home, 'mk42', 'user-data')}-agent-plugins`,
      appVersion: '1',
    });
    settings.installExtensions = false;
    assert.equal(await launcher.mark42ExtensionTarget(), undefined);
  } finally {
    cleanup();
  }
});

// ---- verification (2026-10-30): Open VSX builds are compared with the Marketplace build fetched by the official VS Code ----

interface Harness {
  downloads: number;
  /** Claude 공급원의 최신 버전 조회 횟수(=확인 횟수) */
  latestCalls: number;
  dir: string;
  ext: string;
  updater: AgentExtensionUpdater;
  installs: { id: string; latest: string; arg: string; reinstall?: true }[];
  notified: string[][];
  files: Map<string, string>;
  /** 검증기가 받은 기준 찾기 */
  refQueries: ReferenceQuery[];
  cleanup: () => void;
}

/** Claude(검증) + Codex(검증 없이 믿는 출처, verify=false) 공급원, 가짜 검증기·설치기 */
function harness(o: {
  claudeLatest?: string;
  codexLatest?: string;
  reference?: (id: string, v: string) => Record<string, string> | undefined;
  /** 기준의 출처(기본 local) */
  via?: ExtensionReferenceVia;
  /** 기준 찾기가 이 오류를 던져요(기준끼리 어긋남·회수 등) — reference보다 먼저 */
  referenceError?: (q: ReferenceQuery) => Error | undefined;
  candidate?: Record<string, string>;
  candidatePlatform?: string;
  candidateVersion?: string;
  candidateId?: string;
  candidateThrows?: boolean;
  /** 살펴본 직후 파일 바이트를 바꿔요(바꿔치기) */
  tamperAfterInspect?: boolean;
  installed?: Record<string, string>;
  /** 설치가 성공한 뒤 깔린 폴더의 해시(없으면 installed 그대로 — 다시 깔기가 폴더를 바꿨는지 시험할 때) */
  installedAfter?: Record<string, string>;
  /** 설치기가 «실패» 를 돌려주기 전에 깔린 폴더를 이 해시로 바꿔요(잠긴 파일 탓에 지우다 만 다시 깔기) */
  installedAfterFailure?: Record<string, string>;
  /** 같은 home으로 다시 띄운 데몬(출처 기록이 남는지) */
  home?: string;
  /** 깔린 폴더를 진짜 hashTree 로 해시해요(지우기까지 시험할 때) */
  installedReal?: boolean;
  /** 깔린 폴더를 해시하기 직전에(n = 몇 번째) — 실행 중인 창이 그 사이 캐시를 새로 쓰는 경우 */
  beforeInstalledHash?: (n: number, folder: string) => void;
  cacheMinDelayMs?: number;
  installFails?: boolean;
  timing?: { firstDelayMs?: number; intervalMs?: number; pendingRetryMs?: number; userCandidateTtlMs?: number };
  /** 사용자가 고른 VSIX(복사본 이름이 user-…)를 살펴본 결과 — 키가 있으면 그 값(undefined 포함)으로 바꿔요 */
  userCandidate?: { id?: string; version?: string; platform?: string; files?: Record<string, string> };
  /** Claude 공급원이 공식 VSIX 길을 권해요(userVsixOffer) */
  claudeUserVsixOffer?: boolean;
  /** 기준이 주는 정식판 버전 목록(listed) */
  listed?: (id: string, platform: string, gallery?: 'marketplace' | 'openvsx') => Promise<string[]>;
}): Harness {
  const t = o.home ? { dir: o.home, cleanup: () => undefined } : tempDir();
  const dir = t.dir;
  const ext = join(dir, 'ext');
  let installedNow = o.installed ?? { 'a.js': 'h0' };
  mkdirSync(join(ext, `${CLAUDE_EXTENSION_ID}-2.1.312-win32-x64`), { recursive: true });
  mkdirSync(join(ext, `${CODEX_EXTENSION_ID}-26.1021.22027`), { recursive: true });
  const files = new Map<string, string>();
  let installedHashes = 0;
  let h: Harness;
  const download = (tag: string) => async (version: string, cacheDir: string) => {
    mkdirSync(cacheDir, { recursive: true });
    const f = join(cacheDir, `${tag}-${version}.vsix`);
    writeFileSync(f, 'PK');
    files.set(tag, f);
    h.downloads++;
    return f;
  };
  const sources: AgentExtensionSource[] = [
    {
      id: CLAUDE_EXTENSION_ID,
      verify: true,
      gallery: 'openvsx',
      ...(o.claudeUserVsixOffer ? { userVsixOffer: true } : {}),
      latest: async () => (h.latestCalls++, o.claudeLatest ?? '2.1.314'),
      download: download('claude'),
    },
    { id: CODEX_EXTENSION_ID, verify: false, latest: async () => o.codexLatest ?? '26.1021.22027', download: download('codex') },
  ];
  const verifier: ExtensionVerifier = {
    reference: async (q) => {
      refQueries.push({ ...q });
      const err = o.referenceError?.(q);
      if (err) throw err;
      const r = o.reference?.(q.id, q.version);
      if (!r) throw new Error('not on the Marketplace yet');
      return { files: r, via: o.via ?? 'local' };
    },
    candidate: async (_id, vsix) => {
      if (o.candidateThrows) throw new Error('engine not compatible');
      files.set('inspected', vsix);
      if (o.tamperAfterInspect) writeFileSync(vsix, 'PK-EVIL');
      const base = {
        id: o.candidateId ?? CLAUDE_EXTENSION_ID,
        version: o.candidateVersion ?? o.claudeLatest ?? '2.1.314',
        platform: o.candidatePlatform ?? 'win32-x64',
        files: o.candidate ?? { 'a.js': 'h1' },
      };
      if (o.userCandidate && /[\\/]user-[^\\/]+$/.test(vsix)) {
        files.set('user', vsix);
        return { ...base, ...o.userCandidate } as typeof base;
      }
      return base;
    },
    installed: async (folder) => {
      o.beforeInstalledHash?.(++installedHashes, folder);
      return o.installedReal ? hashTree(folder) : installedNow;
    },
  };
  const installs: Harness['installs'] = [];
  const notified: string[][] = [];
  const refQueries: ReferenceQuery[] = [];
  const updater = new AgentExtensionUpdater({
    home: dir,
    target: async () => ({ exe: 'C:\\M\\Mk42.exe', userDataDir: join(dir, 'ud'), extensionsDir: ext, appVersion: '1.143.1' }),
    sources,
    verifier,
    ...(o.listed ? { reference: { reference: async () => Promise.reject(new Error('unused')), listed: o.listed } } : {}),
    onUpdated: (ids) => notified.push(ids),
    ...o.timing,
    ...(o.cacheMinDelayMs !== undefined ? { cacheMinDelayMs: o.cacheMinDelayMs } : {}),
    installer: {
      updateExtension: async (_req, id, latest, installArg, opts) => {
        let arg: string;
        try {
          arg = await installArg();
        } catch (e) {
          return { status: 'failed', error: (e as Error).message };
        }
        installs.push({ id, latest, arg, ...(opts?.reinstall ? { reinstall: true as const } : {}) });
        if (o.installFails) {
          if (o.installedAfterFailure) installedNow = o.installedAfterFailure;
          return { status: 'failed', ...(opts?.reinstall ? { installed: latest } : {}), error: 'cli failed' };
        }
        mkdirSync(join(ext, `${id}-${latest}`), { recursive: true });
        if (o.installedAfter) installedNow = o.installedAfter;
        return { status: 'updated', installed: latest };
      },
    },
  });
  h = { downloads: 0, latestCalls: 0, dir, ext, updater, installs, notified, files, refQueries, cleanup: t.cleanup };
  return h;
}

test('verify: an Open VSX build that matches the Marketplace build is installed from that very file, then deleted', async () => {
  const h = harness({ reference: () => ({ 'a.js': 'h1' }) });
  try {
    const r = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID], manual: true });
    assert.equal(r.length, 1, 'a Claude window checks only Claude');
    assert.deepEqual(
      { status: r[0]!.status, verification: r[0]!.verification, installed: r[0]!.installed },
      { status: 'updated', verification: 'verified', installed: '2.1.314' },
    );
    assert.deepEqual(h.installs, [{ id: CLAUDE_EXTENSION_ID, latest: '2.1.314', arg: h.files.get('inspected') }], 'the inspected file itself');
    assert.match(h.files.get('inspected')!, /claude-2\.1\.314-.+\.vsix$/, 'a per-check name, not the shared download name');
    assert.ok(!existsSync(h.files.get('inspected')!), 'the VSIX does not stay');
    assert.deepEqual(h.notified, [[CLAUDE_EXTENSION_ID]]);
    assert.equal(h.updater.status([CLAUDE_EXTENSION_ID])[0]!.installedVerification, 'verified');
  } finally {
    h.cleanup();
  }
});

test('verify: no Marketplace build to compare with → not installed, waits for the user; only that version can be approved', async () => {
  const h = harness({ claudeLatest: '2.1.315' });
  try {
    const [u] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID] });
    assert.equal(u!.status, 'pending');
    assert.equal(u!.verification, 'unverified');
    assert.equal(u!.pending, '2.1.315');
    assert.match(u!.reason ?? '', /no official build hashes/);
    assert.equal(h.installs.length, 0, 'nothing installed without consent');
    const before = h.files.get('inspected')!;
    assert.ok(existsSync(before), 'the file waits for approval');
    // 다시 확인해도 다시 받지 않아요(기준만 다시 찾아요)
    await h.updater.check({ ids: [CLAUDE_EXTENSION_ID] });
    await h.updater.check({ ids: [CLAUDE_EXTENSION_ID], manual: true });
    assert.equal(h.downloads, 1);
    await assert.rejects(h.updater.installUnverified(CLAUDE_EXTENSION_ID, '2.1.316'), /not waiting/);
    const done = await h.updater.installUnverified(CLAUDE_EXTENSION_ID, '2.1.315');
    assert.deepEqual({ status: done.status, installedVerification: done.installedVerification }, { status: 'updated', installedVerification: 'unverified' });
    assert.equal(h.installs.at(-1)!.arg, before, 'the same file that was inspected');
    assert.ok(!existsSync(before!));
    await assert.rejects(h.updater.installUnverified(CLAUDE_EXTENSION_ID, '2.1.315'), /not waiting/, 'one approval, one install');
  } finally {
    h.cleanup();
  }
});

test('verify: an Open VSX build that differs from the Marketplace build is blocked, deleted and cannot be approved', async () => {
  const h = harness({ claudeLatest: '2.1.313', reference: () => ({ 'a.js': 'h1', 'b.js': 'h2' }), candidate: { 'a.js': 'EVIL', 'c.js': 'h3' } });
  try {
    const [u] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID], manual: true });
    assert.equal(u!.status, 'blocked');
    assert.equal(u!.verification, 'mismatch');
    assert.equal(u!.blockKind, 'mismatch');
    assert.match(u!.reason ?? '', /1 differ, 1 missing, 1 extra/);
    assert.equal(h.installs.length, 0);
    assert.ok(!existsSync(h.files.get('inspected')!));
    await assert.rejects(h.updater.installUnverified(CLAUDE_EXTENSION_ID, '2.1.313'), /not waiting/);
    // 정해진 확인은 같은 버전을 다시 받지 않아요
    const [again] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID] });
    assert.equal(again!.status, 'blocked');
    assert.equal(h.downloads, 1, 'not downloaded again');
  } finally {
    h.cleanup();
  }
});

test('verify: an Open VSX file that claims another version is a mismatch', async () => {
  const h = harness({ reference: () => ({ 'a.js': 'h1' }), candidateVersion: '2.1.999' });
  try {
    const [u] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID], manual: true });
    assert.equal(u!.status, 'blocked');
    assert.match(u!.reason ?? '', /is anthropic\.claude-code 2\.1\.999, not anthropic\.claude-code 2\.1\.314/);
  } finally {
    h.cleanup();
  }
});

test('verify: a trusted source (verify=false) installs as is; the installed Claude copy is checked once per version', async () => {
  let refs = 0;
  const h = harness({
    claudeLatest: '2.1.312',
    codexLatest: '26.1101.1',
    reference: (_id, v) => (refs++, v === '2.1.312' ? { 'a.js': 'h0' } : undefined),
    installed: { 'a.js': 'h0' },
  });
  try {
    const r = await h.updater.check({ manual: true });
    const claude = r.find((u) => u.id === CLAUDE_EXTENSION_ID)!;
    const codex = r.find((u) => u.id === CODEX_EXTENSION_ID)!;
    assert.deepEqual({ status: claude.status, installedVerification: claude.installedVerification }, { status: 'current', installedVerification: 'verified' });
    assert.deepEqual({ status: codex.status, verification: codex.verification }, { status: 'updated', verification: 'marketplace' });
    const n = refs;
    await h.updater.check();
    assert.equal(refs, n, 'the installed copy is not re-hashed every check');
  } finally {
    h.cleanup();
  }
});

/** 진짜 파일로 깔린 폴더를 만들고, 기준은 캐시를 쓰기 «전» 의 해시로 — 깔린 판 대조를 실제 hashTree 로 돌려요 */
async function installedFolderCase(
  write: (root: string) => void,
  more: { cacheMinDelayMs?: number; beforeInstalledHash?: (n: number, folder: string) => void; installedAt?: number | null } = {},
): Promise<{ h: Harness; root: string }> {
  let ref: Record<string, string> | undefined;
  const { installedAt = Date.now() - 3_600_000, ...opts } = more; // 기본: 한 시간 전에 깔림 → 지금 만든 캐시는 «이 PC에서 만듦»
  const h = harness({ claudeLatest: '2.1.312', reference: (_id, v) => (v === '2.1.312' ? ref : undefined), installedReal: true, ...opts });
  const root = join(h.ext, `${CLAUDE_EXTENSION_ID}-2.1.312-win32-x64`);
  writeFileSync(join(root, 'extension.js'), 'official code');
  writeFileSync(join(root, 'start.js'), 'loader');
  const meta = installedAt === null ? {} : { __metadata: { installedTimestamp: installedAt } };
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'claude-code', version: '2.1.312', ...meta }));
  ref = { ...(await hashTree(root)) };
  write(root);
  return { h, root };
}

test('verify: the installed copy quarantines a bytecode cache made on this PC (created after the install time), then verifies — the after-reboot false alarm', async () => {
  const { h, root } = await installedFolderCase((r) => {
    writeFileSync(join(r, 'extension.43.8.6-24.22.1-x64.compiled'), 'v8 cache');
    writeFileSync(join(r, 'extension.43.8.6-24.22.1-x64.compiled.12345'), 'half-written leftover');
    writeFileSync(join(r, 'extension.none-24.22.1-x64.compiled'), 'no electron');
  });
  try {
    const [u] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID], manual: true });
    assert.equal(u!.installedVerification, 'verified');
    for (const n of ['extension.43.8.6-24.22.1-x64.compiled', 'extension.43.8.6-24.22.1-x64.compiled.12345', 'extension.none-24.22.1-x64.compiled']) {
      assert.ok(!existsSync(join(root, n)), `${n} removed from the extension, not just ignored`);
    }
    const q = readdirSync(join(h.dir, 'verify', 'quarantine'));
    assert.equal(q.length, 3, 'kept in the daemon quarantine, not destroyed');
    assert.ok(existsSync(join(root, 'extension.js')), 'the verified script stays');
  } finally {
    h.cleanup();
  }
});

test('verify: a bytecode cache created before the install finished (shipped in the package — even if padded to land later than the script) is NOT removed — mismatch, kept as evidence', async () => {
  // 설치 시각이 캐시보다 뒤 = 풀기 도중에 생긴 파일(검토 wf_1a90d458-d21: 빈 항목으로 스크립트보다 27초 늦게 풀어도 설치 시각보다는 앞)
  for (const installedAt of [Date.now() + 3_600_000, null]) {
    const { h, root } = await installedFolderCase((r) => writeFileSync(join(r, 'extension.43.8.6-24.22.1-x64.compiled'), 'crafted bytecode'), { installedAt });
    try {
      const [u] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID], manual: true });
      assert.equal(u!.installedVerification, 'mismatch', `installedAt ${installedAt}`);
      assert.ok(existsSync(join(root, 'extension.43.8.6-24.22.1-x64.compiled')), 'kept as evidence');
    } finally {
      h.cleanup();
    }
  }
});

test('verify: a cache the running window writes between the first hash and the re-hash is cleaned up on the next pass', async () => {
  const { h, root } = await installedFolderCase((r) => writeFileSync(join(r, 'extension.43.8.6-24.22.1-x64.compiled.777'), 'temp'), {
    beforeInstalledHash: (n, folder) => {
      if (n === 2) writeFileSync(join(folder, 'extension.43.8.6-24.22.1-x64.compiled'), 'renamed in by keep()');
    },
  });
  try {
    const [u] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID], manual: true });
    assert.equal(u!.installedVerification, 'verified');
    assert.ok(!existsSync(join(root, 'extension.43.8.6-24.22.1-x64.compiled')));
  } finally {
    h.cleanup();
  }
});

test('verify: the installed copy still reports a mismatch for anything else — cache of an unknown script, a changed script, a bare .compiled', async () => {
  const cases: ((r: string) => void)[] = [
    (r) => writeFileSync(join(r, 'payload.43.8.6-24.22.1-x64.compiled'), 'x'),
    (r) => (writeFileSync(join(r, 'extension.js'), 'EVIL'), writeFileSync(join(r, 'extension.43.8.6-24.22.1-x64.compiled'), 'c')),
    (r) => writeFileSync(join(r, 'extension.compiled'), 'x'),
    (r) => writeFileSync(join(r, 'toString'), 'x'),
  ];
  for (const [i, write] of cases.entries()) {
    const { h } = await installedFolderCase(write);
    try {
      const [u] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID], manual: true });
      assert.equal(u!.installedVerification, 'mismatch', `case ${i}`);
    } finally {
      h.cleanup();
    }
  }
});

test('verify: a gallery candidate carrying a bytecode-cache-shaped file is still blocked (deleting is for the installed copy only)', async () => {
  const h = harness({ reference: () => ({ 'extension.js': 'h1' }), candidate: { 'extension.js': 'h1', 'extension.43.8.6-24.22.1-x64.compiled': 'x' } });
  try {
    const [u] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID], manual: true });
    assert.equal(u!.status, 'blocked');
    assert.match(u!.reason ?? '', /1 extra/);
  } finally {
    h.cleanup();
  }
});

test('verify: runtimeCacheFiles picks only caches of reference scripts (subfolders, arm64, none, leftovers); compareTrees sees prototype-named files', () => {
  const ref = { 'extension.js': 'a', 'dist/main.js': 'b', 'chunk.1.js': 'c' };
  const picked = runtimeCacheFiles(ref, {
    'extension.js': 'a',
    'dist/main.js': 'b',
    'extension.43.8.6-24.22.1-x64.compiled': 'c',
    'extension.43.8.6-24.22.1-x64.compiled.999': 'c',
    'dist/main.41.0.0-22.1.0-arm64.compiled': 'd',
    'chunk.1.43.8.6-24.22.1-x64.compiled': 'd',
    'extension.40.0.0-beta.3-22.20.0-x64.compiled': 'e',
    'other.43.8.6-24.22.1-x64.compiled': 'e',
    'extension.js.map': 'f',
    'dist/sub/x.compiled': 'g',
  });
  assert.deepEqual(
    picked.map((p) => `${p.file} <- ${p.script}`).sort(),
    [
      'chunk.1.43.8.6-24.22.1-x64.compiled <- chunk.1.js',
      'dist/main.41.0.0-22.1.0-arm64.compiled <- dist/main.js',
      'extension.40.0.0-beta.3-22.20.0-x64.compiled <- extension.js',
      'extension.43.8.6-24.22.1-x64.compiled <- extension.js',
      'extension.43.8.6-24.22.1-x64.compiled.999 <- extension.js',
    ],
  );
  const cmp = compareTrees({ 'extension.js': 'a' }, { 'extension.js': 'a', toString: 'x', constructor: 'y' });
  assert.deepEqual(cmp, { same: false, differ: [], missing: [], extra: ['toString', 'constructor'] });
  // 링크는 기준에 같은 자리의 링크가 있어도 «같다» 가 아니에요
  assert.deepEqual(compareTrees({ link: NOT_A_FILE }, { link: NOT_A_FILE }), { same: false, differ: ['link'], missing: [], extra: [] });
});

test('verify: hashTree records links and junctions instead of skipping them, and keeps prototype-named files', async (t) => {
  const { dir, cleanup } = tempDir();
  try {
    const root = join(dir, 'ext');
    mkdirSync(join(root, 'target'), { recursive: true });
    writeFileSync(join(root, '__proto__'), 'x');
    try {
      symlinkSync(join(root, 'target'), join(root, 'link'), 'junction');
    } catch {
      t.skip('cannot create a junction here');
      return;
    }
    const hashes = await hashTree(root);
    assert.equal(hashes['link'], NOT_A_FILE);
    assert.ok(Object.hasOwn(hashes, '__proto__'), '__proto__ is a normal key');
  } finally {
    cleanup();
  }
});

test('verify: tree hashing ignores the installer metadata in package.json, compareTrees names the differences', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const a = join(dir, 'a');
    const b = join(dir, 'b');
    for (const [root, ts] of [[a, 1], [b, 2]] as const) {
      mkdirSync(join(root, 'dist'), { recursive: true });
      writeFileSync(join(root, 'dist', 'x.js'), 'same');
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'n', version: '1.0.0', __metadata: { installedTimestamp: ts } }));
    }
    const ha = await hashTree(a);
    const hb = await hashTree(b);
    assert.deepEqual(Object.keys(ha).sort(), ['dist/x.js', 'package.json']);
    assert.deepEqual(compareTrees(ha, hb), { same: true });
    writeFileSync(join(b, 'dist', 'x.js'), 'changed');
    writeFileSync(join(b, 'evil.js'), 'x');
    const cmp = compareTrees(ha, await hashTree(b));
    assert.deepEqual(cmp, { same: false, differ: ['dist/x.js'], missing: [], extra: ['evil.js'] });
  } finally {
    cleanup();
  }
});

test('verify: while waiting for approval, every check looks for the Marketplace build again — a later mismatch blocks it, a match installs it', async () => {
  let ref: Record<string, string> | undefined;
  const h = harness({ claudeLatest: '2.1.315', reference: () => ref, candidate: { 'a.js': 'EVIL' } });
  try {
    assert.equal((await h.updater.check({ ids: [CLAUDE_EXTENSION_ID] }))[0]!.status, 'pending');
    ref = { 'a.js': 'h1' }; // the real 2.1.315 reached the Marketplace — and it differs
    const [u] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID] });
    assert.equal(u!.status, 'blocked', 'a timed check is enough');
    assert.equal(h.installs.length, 0);
    await assert.rejects(h.updater.installUnverified(CLAUDE_EXTENSION_ID, '2.1.315'), /not waiting/);
  } finally {
    h.cleanup();
  }
  let ref2: Record<string, string> | undefined;
  const g = harness({ claudeLatest: '2.1.315', reference: () => ref2, candidate: { 'a.js': 'h1' } });
  try {
    await g.updater.check({ ids: [CLAUDE_EXTENSION_ID] });
    ref2 = { 'a.js': 'h1' };
    // the user approves just as the Marketplace build appears: it is installed as VERIFIED
    const u = await g.updater.installUnverified(CLAUDE_EXTENSION_ID, '2.1.315');
    assert.deepEqual({ status: u.status, verification: u.verification, installedVerification: u.installedVerification }, { status: 'updated', verification: 'verified', installedVerification: 'verified' });
  } finally {
    g.cleanup();
  }
  let ref3: Record<string, string> | undefined;
  const k = harness({ claudeLatest: '2.1.315', reference: () => ref3, candidate: { 'a.js': 'EVIL' } });
  try {
    await k.updater.check({ ids: [CLAUDE_EXTENSION_ID] });
    ref3 = { 'a.js': 'h1' };
    await assert.rejects(k.updater.installUnverified(CLAUDE_EXTENSION_ID, '2.1.315'), /differs from the official build/, 'approval refused once it can be compared');
    assert.equal(k.installs.length, 0);
  } finally {
    k.cleanup();
  }
});

test('verify: a file whose bytes change after inspection is not installed', async () => {
  const h = harness({ reference: () => ({ 'a.js': 'h1' }), tamperAfterInspect: true });
  try {
    const [u] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID], manual: true });
    assert.equal(u!.status, 'failed');
    assert.match(u!.error ?? '', /changed after it was checked/);
    assert.equal(h.installs.length, 0);
  } finally {
    h.cleanup();
  }
});

test('verify: a build that cannot even be inspected is a failure, never something to approve', async () => {
  const h = harness({ claudeLatest: '2.1.315', candidateThrows: true });
  try {
    const [u] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID], manual: true });
    assert.equal(u!.status, 'failed');
    assert.match(u!.error ?? '', /could not be inspected/);
    await assert.rejects(h.updater.installUnverified(CLAUDE_EXTENSION_ID, '2.1.315'), /not waiting/);
    const other = harness({ claudeLatest: '2.1.315', candidateId: 'evil.claude-code', reference: () => undefined });
    try {
      assert.equal((await other.updater.check({ ids: [CLAUDE_EXTENSION_ID] }))[0]!.status, 'blocked', 'another extension id inside is blocked');
    } finally {
      other.cleanup();
    }
  } finally {
    h.cleanup();
  }
});

test('verify: timed checks do not retry a version that failed; manual checks do; one check at a time per extension', async () => {
  const h = harness({ reference: () => ({ 'a.js': 'h1' }), installFails: true });
  try {
    const [a] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID] });
    assert.equal(a!.status, 'failed');
    await h.updater.check({ ids: [CLAUDE_EXTENSION_ID] });
    assert.equal(h.downloads, 1, 'timed: not downloaded again');
    await h.updater.check({ ids: [CLAUDE_EXTENSION_ID], manual: true });
    assert.equal(h.downloads, 2, 'manual: retried');
    // a timed and a manual check at once never interleave on the same extension
    const [x, y] = await Promise.all([h.updater.check({ manual: true }), h.updater.check({ ids: [CLAUDE_EXTENSION_ID], manual: true })]);
    assert.ok(x && y);
    assert.equal(h.downloads, 4, 'each ran its own full pass, one after the other');
  } finally {
    h.cleanup();
  }
});

test('verify: leftovers of an earlier run (downloads, staging folders) are swept at start', async () => {
  const h = harness({});
  try {
    mkdirSync(join(h.dir, 'cache', 'vsix'), { recursive: true });
    writeFileSync(join(h.dir, 'cache', 'vsix', 'openvsx-x-1.0.0-win32-x64-1.vsix'), 'PK');
    writeFileSync(join(h.dir, 'cache', 'vsix', 'x.vsix.123.tmp'), 'PK');
    mkdirSync(join(h.dir, 'verify', 'stage-1-abc', 'ext'), { recursive: true });
    writeFileSync(join(h.dir, 'verify', 'anthropic.claude-code-2.1.314-win32-x64.json'), '{}');
    h.updater.start();
    await new Promise((r) => setTimeout(r, 50));
    h.updater.close();
    assert.deepEqual(readdirSync(join(h.dir, 'cache', 'vsix')), []);
    assert.deepEqual(readdirSync(join(h.dir, 'verify')), ['anthropic.claude-code-2.1.314-win32-x64.json'], 'reference store kept');
  } finally {
    h.cleanup();
  }
});

test('verify: a launch never installs a missing Claude Code from Open VSX directly — it asks the verified updater', async () => {
  const { dir: home, cleanup } = tempDir();
  try {
    const settings: DaemonSettings = { ...emptyRegistry().settings };
    const ensured: EnsureRequest[] = [];
    const missing: string[] = [];
    const ext = join(home, 'mk42', 'ext');
    mkdirSync(ext, { recursive: true });
    const launcher = new AppLauncher({
      home,
      env: {},
      getSettings: () => settings,
      discover: async () => [{ version: '1', exe: 'C:\\M\\Mk42.exe', source: 'registry', product: 'mark42', userDataDir: join(home, 'mk42', 'ud'), extensionsDir: ext }],
      spawn: async () => ({}),
      extensions: { ensure: async (r) => void ensured.push(r), ensureVsix: async () => false },
      onVerifiedExtensionMissing: (id) => missing.push(id),
      uiLanguage: async () => 'en',
    });
    await launcher.launch({ workspaceFile: 'C:\\w', role: 'editor', appProduct: 'mark42' });
    await new Promise((r) => setTimeout(r, 20));
    // 공개판: 두 에이전트 확장 모두 검증 경로 — 갤러리 ID로 바로 깔지 않아요(덧층 사이드로드는 mark42App 시험)
    assert.equal(ensured.length, 0, 'no direct gallery install');
    assert.deepEqual(missing, [CLAUDE_EXTENSION_ID, CODEX_EXTENSION_ID]);
    // D56: Antigravity는 agent-antigravity 창을 띄울 때만 — 다른 역할은 묻지도 않아요
    missing.length = 0;
    await launcher.launch({ workspaceFile: 'C:\\w2', role: 'agent-claude', appProduct: 'mark42' });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(missing, [CLAUDE_EXTENSION_ID, CODEX_EXTENSION_ID]);
    missing.length = 0;
    await launcher.launch({ workspaceFile: 'C:\\w3', role: 'agent-antigravity', appProduct: 'mark42' });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(missing, [CLAUDE_EXTENSION_ID, CODEX_EXTENSION_ID, ANTIGRAVITY_EXTENSION_ID]);
    assert.equal(ensured.length, 0, 'still no direct gallery install');
  } finally {
    cleanup();
  }
});

test('agent updates: nothing installed and no release that runs on this app → failed, never «current»', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const ext = join(dir, 'ext');
    mkdirSync(ext, { recursive: true });
    const u = new AgentExtensionUpdater({
      home: dir,
      target: async () => ({ exe: fakeApp(dir), userDataDir: join(dir, 'ud'), extensionsDir: ext, appVersion: '1.143.1' }),
      installer: { updateExtension: async () => ({ status: 'failed', error: 'should not install' }) },
      sources: [{ id: CLAUDE_EXTENSION_ID, verify: true, latest: async () => undefined, download: async () => 'x' }],
      firstDelayMs: 60_000,
    });
    const [r] = await u.check({ ids: [CLAUDE_EXTENSION_ID] });
    assert.equal(r!.status, 'failed');
    assert.match(r!.error ?? '', /no release that runs on this app \(1\.143\.1\)/);
    u.close();
  } finally {
    cleanup();
  }
});

/** cond가 참이 될 때까지(최대 ms) — 타이머 시험용 */
async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}

test('schedule: a version waiting for the Marketplace build is re-checked at the short retry, then back to the normal interval', async () => {
  let ref: Record<string, string> | undefined;
  const h = harness({ claudeLatest: '2.1.315', reference: () => ref, timing: { firstDelayMs: 5, intervalMs: 60_000, pendingRetryMs: 20 } });
  try {
    h.updater.start();
    await until(() => h.updater.status([CLAUDE_EXTENSION_ID])[0]?.status === 'pending');
    // Marketplace에 올라오면 — 정해진 간격(60초)이 아니라 짧은 재시도 안에 대조해서 깔아요
    ref = { 'a.js': 'h1' };
    await until(() => h.installs.length === 1);
    assert.equal(h.installs[0]!.latest, '2.1.315');
    assert.equal(h.downloads, 1, 'retries do not download again');
    // 기다리는 판이 없어지면 정해진 간격으로 돌아가요
    await new Promise((r) => setTimeout(r, 60));
    const calls = h.latestCalls;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(h.latestCalls, calls, 'no more short retries');
  } finally {
    h.updater.close();
    h.cleanup();
  }
});

test('schedule: a window check that ends waiting pulls the timer forward to the short retry; nothing waiting keeps the timer', async () => {
  let ref: Record<string, string> | undefined;
  const h = harness({ claudeLatest: '2.1.315', reference: () => ref, timing: { firstDelayMs: 60_000, intervalMs: 60_000, pendingRetryMs: 20 } });
  try {
    h.updater.start();
    const [u] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID], manual: true });
    assert.equal(u!.status, 'pending');
    ref = { 'a.js': 'h1' };
    await until(() => h.installs.length === 1);
    // 이제 기다리는 판이 없어요 — 창 확인이 타이머를 당기지 않아요
    const calls = h.latestCalls;
    await h.updater.check({ ids: [CLAUDE_EXTENSION_ID], manual: true });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(h.latestCalls, calls + 1, 'only the window check itself');
  } finally {
    h.updater.close();
    h.cleanup();
  }
});

test('schedule: a retry longer than the interval falls back to the interval', async () => {
  const h = harness({ claudeLatest: '2.1.315', timing: { firstDelayMs: 5, intervalMs: 20, pendingRetryMs: 60_000 } });
  try {
    h.updater.start();
    await until(() => h.latestCalls >= 3);
    assert.equal(h.updater.status([CLAUDE_EXTENSION_ID])[0]?.status, 'pending');
  } finally {
    h.updater.close();
    h.cleanup();
  }
});

// ---- reference sources (official hash list + local official build): where the reference came from, conflicts, revocations ----

test('verify: the reference query carries the candidate platform and the source gallery; verifiedBy and installedVerifiedBy come from the reference', async () => {
  const h = harness({ claudeLatest: '2.1.314', reference: () => ({ 'a.js': 'h1' }), via: 'hashList', candidatePlatform: 'universal', installed: { 'a.js': 'h0' } });
  try {
    const [u] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID], manual: true });
    assert.deepEqual(
      { status: u!.status, verification: u!.verification, verifiedBy: u!.verifiedBy, installedVerification: u!.installedVerification, installedVerifiedBy: u!.installedVerifiedBy },
      { status: 'updated', verification: 'verified', verifiedBy: 'hashList', installedVerification: 'verified', installedVerifiedBy: 'hashList' },
    );
    const q = h.refQueries.find((r) => r.version === '2.1.314')!;
    assert.deepEqual(q, { id: CLAUDE_EXTENSION_ID, version: '2.1.314', platform: 'universal', gallery: 'openvsx' });
    assert.equal(h.updater.status([CLAUDE_EXTENSION_ID])[0]!.installedVerifiedBy, 'hashList');
  } finally {
    h.cleanup();
  }
});

test('verify: the installed copy is looked up without a gallery and with the platform its .vsixmanifest names', async () => {
  const h = harness({ claudeLatest: '2.1.312', reference: (_id, v) => (v === '2.1.312' ? { 'a.js': 'h0' } : undefined), installed: { 'a.js': 'h0' }, via: 'both' });
  try {
    writeFileSync(
      join(h.ext, `${CLAUDE_EXTENSION_ID}-2.1.312-win32-x64`, '.vsixmanifest'),
      '<PackageManifest><Metadata><Identity Language="en-US" Id="claude-code" Version="2.1.312" Publisher="Anthropic" TargetPlatform="win32-arm64"/></Metadata></PackageManifest>',
    );
    const [u] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID], manual: true });
    assert.deepEqual({ installedVerification: u!.installedVerification, installedVerifiedBy: u!.installedVerifiedBy }, { installedVerification: 'verified', installedVerifiedBy: 'both' });
    assert.deepEqual(h.refQueries[0], { id: CLAUDE_EXTENSION_ID, version: '2.1.312', platform: 'win32-arm64' });
    assert.ok(!('gallery' in h.refQueries[0]!), 'gallery unknown for an installed copy');
  } finally {
    h.cleanup();
  }
});

test('verify: references that disagree block the candidate (not pending), delete the VSIX and say why', async () => {
  const h = harness({
    claudeLatest: '2.1.315',
    referenceError: (q) => (q.version === '2.1.315' ? new ReferenceConflictError('official references disagree for anthropic.claude-code 2.1.315 (local vs hashList): 1 differ') : undefined),
  });
  try {
    const [u] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID], manual: true });
    assert.deepEqual({ status: u!.status, verification: u!.verification, blockKind: u!.blockKind }, { status: 'blocked', verification: 'mismatch', blockKind: 'conflict' });
    assert.match(u!.reason ?? '', /disagree/);
    assert.equal(h.installs.length, 0);
    assert.ok(!existsSync(h.files.get('inspected')!), 'the VSIX does not stay');
    await assert.rejects(h.updater.installUnverified(CLAUDE_EXTENSION_ID, '2.1.315'), /not waiting/, 'a blocked build cannot be approved');
  } finally {
    h.cleanup();
  }
});

test('verify: a build revoked from the official hash list is blocked', async () => {
  const h = harness({ claudeLatest: '2.1.315', referenceError: (q) => (q.version === '2.1.315' ? new RevokedReferenceError('anthropic.claude-code 2.1.315 (win32-x64) was revoked from the official hash list: bad build') : undefined) });
  try {
    const [u] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID], manual: true });
    assert.equal(u!.status, 'blocked');
    assert.equal(u!.blockKind, 'revoked', 'the window says «withdrawn», not «differs»');
    assert.match(u!.reason ?? '', /revoked.*bad build/);
    assert.equal(h.installs.length, 0);
  } finally {
    h.cleanup();
  }
});

test('verify: a pending re-check asks with the stored platform and gallery; a revocation that appears while waiting blocks, and so does approving it', async () => {
  let revoke = false;
  const h = harness({
    claudeLatest: '2.1.315',
    candidatePlatform: 'win32-x64',
    referenceError: (q) => (revoke && q.version === '2.1.315' ? new RevokedReferenceError('revoked') : undefined),
  });
  try {
    const [first] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID] });
    assert.equal(first!.status, 'pending', 'no reference yet → the user decides');
    const n = h.refQueries.length;
    await h.updater.check({ ids: [CLAUDE_EXTENSION_ID] });
    assert.deepEqual(h.refQueries.slice(n).find((q) => q.version === '2.1.315'), { id: CLAUDE_EXTENSION_ID, version: '2.1.315', platform: 'win32-x64', gallery: 'openvsx' });
    revoke = true;
    await assert.rejects(h.updater.installUnverified(CLAUDE_EXTENSION_ID, '2.1.315'), /blocked and not installed \(revoked\)/);
    assert.equal(h.installs.length, 0);
    assert.equal(h.updater.status([CLAUDE_EXTENSION_ID])[0]!.status, 'blocked');
    assert.equal(h.updater.status([CLAUDE_EXTENSION_ID])[0]!.blockKind, 'revoked');
    assert.ok(!existsSync(h.files.get('inspected')!));
  } finally {
    h.cleanup();
  }
});

test('verify: the installed copy is a mismatch when its references disagree or it was revoked; no reference (an expired list) keeps it unverified', async () => {
  const cases: [Error, string][] = [
    [new ReferenceConflictError('disagree'), 'mismatch'],
    [new RevokedReferenceError('revoked'), 'mismatch'],
    [new Error('hash list: expired at 2026-01-01T00:00:00.000Z'), 'unverified'],
  ];
  for (const [err, want] of cases) {
    const h = harness({ claudeLatest: '2.1.312', installed: { 'a.js': 'h0' }, referenceError: () => err });
    try {
      assert.equal((await h.updater.check({ ids: [CLAUDE_EXTENSION_ID], manual: true }))[0]!.installedVerification, want, err.message);
    } finally {
      h.cleanup();
    }
  }
});

// ---- 사용자가 고른 VSIX(공식 VSIX 길): 복사본 고정 → 살펴보기 → 기준 대조 → 깔기·막기·사용자 확인, 권하기 ----

/** 사용자의 «내려받기» 폴더에 둔 VSIX(ZIP 머리) */
function userFile(h: Harness, name = 'user-pick.vsix'): string {
  const d = join(h.dir, 'Downloads');
  mkdirSync(d, { recursive: true });
  const f = join(d, name);
  writeFileSync(f, Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('rest of the zip')]));
  return f;
}
const cacheFiles = (h: Harness): string[] => (existsSync(join(h.dir, 'cache', 'vsix')) ? readdirSync(join(h.dir, 'cache', 'vsix')) : []);

test('user vsix: a file matching the official reference is installed from the pinned copy; the copy goes, the user\'s file stays', async () => {
  const h = harness({ reference: () => ({ 'a.js': 'h1' }), userCandidate: { version: '2.1.314' } });
  try {
    const original = userFile(h);
    const u = await h.updater.installFromVsix(CLAUDE_EXTENSION_ID, original);
    assert.deepEqual(
      { status: u.status, verification: u.verification, source: u.source, installedVerification: u.installedVerification, installed: u.installed },
      { status: 'updated', verification: 'verified', source: 'user-vsix', installedVerification: 'verified', installed: '2.1.314' },
    );
    const copy = h.files.get('user')!;
    assert.notEqual(copy, original);
    assert.match(copy, /[\\/]cache[\\/]vsix[\\/]user-anthropic\.claude-code-.+\.vsix$/);
    assert.deepEqual(h.installs, [{ id: CLAUDE_EXTENSION_ID, latest: '2.1.314', arg: copy }], 'the pinned copy, not the user path');
    assert.ok(!existsSync(copy), 'the copy does not stay');
    assert.ok(existsSync(original), 'the user\'s own file is never touched');
    assert.deepEqual(h.notified, [[CLAUDE_EXTENSION_ID]]);
    assert.equal(h.downloads, 0, 'nothing downloaded from the gallery');
  } finally {
    h.cleanup();
  }
});

test('user vsix: no reference → pending(user-vsix); timed checks keep it (no gallery download); approval installs that copy; after the TTL it is dropped', async () => {
  const h = harness({ claudeLatest: '2.1.313', userCandidate: { version: '2.1.315' } });
  try {
    const u = await h.updater.installFromVsix(CLAUDE_EXTENSION_ID, userFile(h));
    assert.deepEqual({ status: u.status, pending: u.pending, source: u.source, verification: u.verification }, { status: 'pending', pending: '2.1.315', source: 'user-vsix', verification: 'unverified' });
    assert.match(u.reason ?? '', /no official build hashes/);
    assert.equal(h.installs.length, 0);
    const copy = h.files.get('user')!;
    assert.ok(existsSync(copy), 'the copy waits for approval');
    const [again] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID] });
    assert.deepEqual({ status: again!.status, pending: again!.pending, source: again!.source }, { status: 'pending', pending: '2.1.315', source: 'user-vsix' });
    assert.equal(h.downloads, 0, 'the gallery (an older 2.1.313) does not replace the user file');
    assert.ok(existsSync(copy));
    const done = await h.updater.installUnverified(CLAUDE_EXTENSION_ID, '2.1.315');
    assert.deepEqual({ status: done.status, installedVerification: done.installedVerification, source: done.source }, { status: 'updated', installedVerification: 'unverified', source: 'user-vsix' });
    assert.equal(h.installs.at(-1)!.arg, copy, 'the same pinned copy');
    assert.ok(!existsSync(copy));
  } finally {
    h.cleanup();
  }
  const g = harness({ claudeLatest: '2.1.313', userCandidate: { version: '2.1.315' }, timing: { userCandidateTtlMs: 1 } });
  try {
    await g.updater.installFromVsix(CLAUDE_EXTENSION_ID, userFile(g));
    const copy = g.files.get('user')!;
    await new Promise((r) => setTimeout(r, 10));
    const [u] = await g.updater.check({ ids: [CLAUDE_EXTENSION_ID] });
    assert.ok(!existsSync(copy), 'dropped after the TTL');
    assert.notEqual(u!.source, 'user-vsix');
    assert.equal(g.downloads, 1, 'back to the gallery');
  } finally {
    g.cleanup();
  }
});

test('user vsix: a file that differs from the reference is blocked (returned, not thrown), deleted, and does not poison the gallery', async () => {
  const h = harness({ claudeLatest: '2.1.314', reference: () => ({ 'a.js': 'h1' }), userCandidate: { version: '2.1.314', files: { 'a.js': 'EVIL' } } });
  try {
    const u = await h.updater.installFromVsix(CLAUDE_EXTENSION_ID, userFile(h));
    assert.deepEqual({ status: u.status, source: u.source, blockKind: u.blockKind, latest: u.latest }, { status: 'blocked', source: 'user-vsix', blockKind: 'mismatch', latest: '2.1.314' });
    assert.match(u.reason ?? '', /1 differ/);
    assert.equal(h.installs.length, 0);
    assert.ok(!existsSync(h.files.get('user')!));
    // 정해진 확인은 갤러리의 같은 버전을 그대로 받아 봐요(사용자 파일 탓에 «다시 받지 않음» 이 되지 않아요)
    const [g] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID] });
    assert.equal(h.downloads, 1);
    assert.deepEqual({ status: g!.status, source: g!.source }, { status: 'updated', source: 'gallery' });
  } finally {
    h.cleanup();
  }
});

test('user vsix: rejected before install — another extension, no id, another platform, older than installed, cannot be inspected', async () => {
  const cases: [string, Parameters<typeof harness>[0], string, RegExp][] = [
    ['claude file for codex', { userCandidate: { version: '26.1101.1' } }, CODEX_EXTENSION_ID, /is anthropic\.claude-code 26\.1101\.1, not openai\.chatgpt/],
    ['no id', { userCandidate: { id: undefined, version: '2.1.314' } }, CLAUDE_EXTENSION_ID, /unknown extension/],
    ['linux build', { userCandidate: { version: '2.1.314', platform: 'linux-x64' } }, CLAUDE_EXTENSION_ID, /built for linux-x64/],
    ['older', { userCandidate: { version: '2.1.300' } }, CLAUDE_EXTENSION_ID, /older than the installed 2\.1\.312; Mk42 does not downgrade/],
    ['broken', { candidateThrows: true, userCandidate: {} }, CLAUDE_EXTENSION_ID, /could not be inspected/],
  ];
  for (const [name, o, id, re] of cases) {
    const h = harness({ reference: () => ({ 'a.js': 'h1' }), ...o });
    try {
      const before = h.updater.status();
      await assert.rejects(h.updater.installFromVsix(id, userFile(h)), re, name);
      assert.equal(h.installs.length, 0, name);
      assert.deepEqual(cacheFiles(h), [], `${name}: the copy is removed`);
      assert.deepEqual(h.updater.status(), before, `${name}: state unchanged`);
      assert.deepEqual(h.notified, [], name);
    } finally {
      h.cleanup();
    }
  }
  const h = harness({});
  try {
    await assert.rejects(h.updater.installFromVsix('evil.ext', userFile(h)), /not an agent extension/);
  } finally {
    h.cleanup();
  }
});

test('user vsix: path validation — relative, network, device, not .vsix, a folder, empty, not a ZIP', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const ok = join(dir, 'ok.vsix');
    writeFileSync(ok, Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2]));
    await validateUserVsixPath(ok);
    const empty = join(dir, 'empty.vsix');
    writeFileSync(empty, '');
    const notZip = join(dir, 'text.vsix');
    writeFileSync(notZip, 'hello world');
    const txt = join(dir, 'x.txt');
    writeFileSync(txt, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    const folder = join(dir, 'folder.vsix');
    mkdirSync(folder);
    const cases: [string, RegExp][] = [
      ['x.vsix', /absolute local path/],
      ['\\\\server\\share\\x.vsix', /network and device paths/],
      ['\\\\?\\C:\\x.vsix', /network and device paths/],
      ['\\\\.\\C:\\x.vsix', /network and device paths/],
      [txt, /must be a \.vsix/],
      [folder, /not a file/],
      [empty, /file size \(0 bytes\)/],
      [notZip, /not a VSIX \(ZIP\)/],
      [join(dir, 'missing.vsix'), /could not be read/],
    ];
    for (const [p, re] of cases) await assert.rejects(validateUserVsixPath(p), re, p);
  } finally {
    cleanup();
  }
});

test('user vsix: the same version as installed is reinstalled (reinstall flag); a user file replaces a waiting gallery candidate', async () => {
  const h = harness({
    claudeLatest: '2.1.312',
    reference: (_id, v) => (v === '2.1.312' ? { 'a.js': 'h1' } : undefined),
    installed: { 'a.js': 'EVIL' },
    installedAfter: { 'a.js': 'h1' },
    userCandidate: { version: '2.1.312' },
  });
  try {
    const u = await h.updater.installFromVsix(CLAUDE_EXTENSION_ID, userFile(h));
    assert.equal(u.status, 'updated');
    assert.deepEqual(h.installs, [{ id: CLAUDE_EXTENSION_ID, latest: '2.1.312', arg: h.files.get('user'), reinstall: true }]);
    assert.equal(u.installedVerification, 'verified', 'the reinstalled folder is re-hashed and matches');
  } finally {
    h.cleanup();
  }
  const g = harness({ claudeLatest: '2.1.315', userCandidate: { version: '2.1.315' } });
  try {
    assert.equal((await g.updater.check({ ids: [CLAUDE_EXTENSION_ID] }))[0]!.source, 'gallery');
    const galleryFile = g.files.get('inspected')!;
    assert.ok(existsSync(galleryFile));
    const u = await g.updater.installFromVsix(CLAUDE_EXTENSION_ID, userFile(g));
    assert.deepEqual({ status: u.status, source: u.source }, { status: 'pending', source: 'user-vsix' });
    assert.ok(!existsSync(galleryFile), 'the waiting gallery file is deleted');
    assert.deepEqual(cacheFiles(g).length, 1);
  } finally {
    g.cleanup();
  }
});

test('offers: the pure rules, in order', () => {
  const P = 'win32-x64';
  const base: AgentExtensionUpdate = { id: CODEX_EXTENSION_ID, status: 'current', installed: '26.1101.1', latest: '26.1101.1' };
  const reason = (u: Partial<AgentExtensionUpdate>, listed?: string) => userVsixOffer({ ...base, ...u }, listed, P)?.reason;
  assert.equal(reason({ status: 'failed', installed: undefined, latest: undefined }), undefined, 'a failure for another reason is not «no build»');
  assert.equal(userVsixOffer({ ...base, status: 'failed', installed: undefined, latest: undefined }, undefined, P, true)?.reason, 'no-gallery-build');
  assert.equal(reason({ status: 'failed' }), undefined, 'installed: a failed check is not «no build»');
  assert.equal(reason({ status: 'blocked', source: 'gallery' }), 'gallery-mismatch');
  assert.equal(reason({ status: 'blocked', source: 'user-vsix' }), undefined, 'the user\'s own file was blocked — no loop');
  assert.equal(reason({ status: 'pending', source: 'gallery' }), 'gallery-unverified');
  assert.equal(reason({ status: 'pending' }), 'gallery-unverified', 'old state without source = gallery');
  assert.equal(reason({ status: 'pending', source: 'user-vsix' }), undefined);
  assert.equal(reason({ installedVerification: 'mismatch' }), 'installed-mismatch');
  assert.equal(reason({}, '26.1201.1'), 'gallery-behind');
  assert.equal(reason({}, '26.1101.1'), undefined, 'same as installed');
  assert.equal(reason({ latest: '26.1201.1' }, '26.1201.1'), undefined, 'the gallery has it too');
  assert.equal(reason({}), undefined);
  assert.deepEqual(userVsixOffer({ ...base }, '26.1201.1', P), { reason: 'gallery-behind', targetPlatform: P, version: '26.1201.1' });
  assert.deepEqual(userVsixOffer({ ...base, status: 'blocked', latest: '26.1102.1' }, undefined, P), { reason: 'gallery-mismatch', targetPlatform: P, version: '26.1102.1' });
  assert.deepEqual(userVsixOffer({ id: CODEX_EXTENSION_ID, status: 'failed' }, undefined, P, true), { reason: 'no-gallery-build', targetPlatform: P });
  assert.equal(userVsixOffer({ id: CODEX_EXTENSION_ID, status: 'failed' }, undefined, P), undefined);
  // 갤러리 확인이 실패해(오프라인·서버 오류) 갤러리 판을 모르면 목록에 새 판이 있어도 권하지 않아요(실패로 남아요)
  assert.equal(userVsixOffer({ id: CODEX_EXTENSION_ID, status: 'failed' }, '26.1209.41427', P), undefined, 'offline, not installed: no gallery-behind');
  assert.equal(reason({ status: 'failed', latest: undefined }, '26.1209.41427'), undefined, 'offline, installed: no gallery-behind');
  // 갤러리에 정식판이 없다고 확인됐으면(noRelease) 갤러리 판을 몰라도 목록의 더 새 판을 권해요
  assert.deepEqual(userVsixOffer({ ...base, latest: undefined }, '26.1209.41427', P, true), { reason: 'gallery-behind', targetPlatform: P, version: '26.1209.41427' });
});

test('offers: only a source with userVsixOffer carries userVsix — gallery-behind from the listed versions, in check results and status, and a change notifies', async () => {
  let listed = ['2.1.312', '2.1.316'];
  const galleries = new Set<string | undefined>();
  const h = harness({ claudeLatest: '2.1.312', claudeUserVsixOffer: true, codexLatest: '26.1021.22027', listed: async (_i, _p, g) => (galleries.add(g), listed), reference: () => ({ 'a.js': 'h0' }), installed: { 'a.js': 'h0' } });
  try {
    const r = await h.updater.check({ manual: true });
    const claude = r.find((u) => u.id === CLAUDE_EXTENSION_ID)!;
    const codex = r.find((u) => u.id === CODEX_EXTENSION_ID)!;
    assert.deepEqual(claude.userVsix, { reason: 'gallery-behind', targetPlatform: claude.userVsix?.targetPlatform, version: '2.1.316' });
    assert.match(claude.userVsix!.targetPlatform, /^(win32|linux|darwin)-/);
    assert.equal(codex.userVsix, undefined, 'a source without the flag (the internal Marketplace source) never offers');
    assert.equal(h.updater.status([CLAUDE_EXTENSION_ID])[0]!.userVsix?.version, '2.1.316');
    assert.deepEqual([...galleries], ['marketplace'], 'only Marketplace numbering is offered (the official VSIX comes from there)');
    const n = h.notified.length;
    await h.updater.check({ ids: [CLAUDE_EXTENSION_ID] });
    assert.equal(h.notified.length, n, 'unchanged offer: no notification');
    listed = ['2.1.317'];
    await h.updater.check({ ids: [CLAUDE_EXTENSION_ID] });
    assert.deepEqual(h.notified.at(-1), [CLAUDE_EXTENSION_ID], 'a new listed version notifies');
    listed = [];
    const [none] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID] });
    assert.equal(none!.userVsix, undefined);
  } finally {
    h.cleanup();
  }
  const g = harness({ claudeLatest: '2.1.312', listed: async () => ['2.1.399'] });
  try {
    assert.equal((await g.updater.check({ ids: [CLAUDE_EXTENSION_ID] }))[0]!.userVsix, undefined, 'no flag, no offer');
  } finally {
    g.cleanup();
  }
});

test('agent updates: installer reinstall — same version runs the CLI with the flag only; a higher installed version stays', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const exe = fakeApp(dir);
    const ext = join(dir, 'ext');
    mkdirSync(join(ext, 'openai.chatgpt-26.1101.1-win32-x64'), { recursive: true });
    let runs = 0;
    let code = 0;
    const run: RunFn = async () => (runs++, { code, output: 'locked' });
    const installer = new ExtensionInstaller({ ids: [], run, env: {} });
    const req: EnsureRequest = { exe, userDataDir: join(dir, 'ud'), extensionsDir: ext };
    assert.deepEqual(await installer.updateExtension(req, CODEX_EXTENSION_ID, '26.1101.1', async () => 'x.vsix'), { status: 'current', installed: '26.1101.1' });
    assert.equal(runs, 0);
    assert.deepEqual(await installer.updateExtension(req, CODEX_EXTENSION_ID, '26.1101.1', async () => 'x.vsix', { reinstall: true }), {
      status: 'updated',
      installed: '26.1101.1',
      previous: '26.1101.1',
    });
    assert.equal(runs, 1);
    code = 1; // 파일이 잠겨 CLI가 실패
    const failed = await installer.updateExtension(req, CODEX_EXTENSION_ID, '26.1101.1', async () => 'x.vsix', { reinstall: true });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.installed, '26.1101.1');
    assert.deepEqual(await installer.updateExtension(req, CODEX_EXTENSION_ID, '26.1001.1', async () => 'x.vsix', { reinstall: true }), { status: 'current', installed: '26.1101.1' }, 'never a downgrade');
  } finally {
    cleanup();
  }
});

// ---- 보안 갈래: 사용자 파일의 막는 기준 오류·기다리는 동안 생긴 기준·승인 시간·믿는 출처의 사용자 파일·같은 버전 다시 깔기 ----

test('user vsix: references that disagree or a revoked build block the user file at once (returned, not thrown); the copy goes; the gallery is not poisoned', async () => {
  const cases: [Error, string][] = [
    [new ReferenceConflictError('official references disagree for anthropic.claude-code 2.1.315'), 'conflict'],
    [new RevokedReferenceError('anthropic.claude-code 2.1.315 was revoked from the official hash list: bad build'), 'revoked'],
  ];
  for (const [err, kind] of cases) {
    const h = harness({ claudeLatest: '2.1.313', userCandidate: { version: '2.1.315' }, referenceError: (q) => (q.version === '2.1.315' ? err : undefined) });
    try {
      const u = await h.updater.installFromVsix(CLAUDE_EXTENSION_ID, userFile(h));
      assert.deepEqual({ status: u.status, blockKind: u.blockKind, source: u.source, verification: u.verification }, { status: 'blocked', blockKind: kind, source: 'user-vsix', verification: 'mismatch' }, kind);
      assert.equal(h.installs.length, 0, kind);
      assert.ok(!existsSync(h.files.get('user')!), `${kind}: the copy does not stay`);
      await assert.rejects(h.updater.installUnverified(CLAUDE_EXTENSION_ID, '2.1.315'), /not waiting/, `${kind}: a blocked user file cannot be approved`);
      const [g] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID] });
      assert.equal(h.downloads, 1, `${kind}: the gallery is checked as usual`);
      assert.equal(g!.source, 'gallery', kind);
    } finally {
      h.cleanup();
    }
  }
});

test('user vsix: a waiting user file is re-checked by the timed check — a matching reference installs it, a differing one or a revocation blocks it', async () => {
  let ref: Record<string, string> | undefined;
  const h = harness({ claudeLatest: '2.1.313', userCandidate: { version: '2.1.315' }, reference: (_id, v) => (v === '2.1.315' ? ref : undefined) });
  try {
    assert.equal((await h.updater.installFromVsix(CLAUDE_EXTENSION_ID, userFile(h))).status, 'pending');
    const copy = h.files.get('user')!;
    ref = { 'a.js': 'h1' };
    const [u] = await h.updater.check({ ids: [CLAUDE_EXTENSION_ID] });
    assert.deepEqual(
      { status: u!.status, verification: u!.verification, source: u!.source, installedVerification: u!.installedVerification },
      { status: 'updated', verification: 'verified', source: 'user-vsix', installedVerification: 'verified' },
    );
    assert.deepEqual(h.installs, [{ id: CLAUDE_EXTENSION_ID, latest: '2.1.315', arg: copy }], 'the pinned copy');
    assert.equal(h.downloads, 0, 'no gallery download');
  } finally {
    h.cleanup();
  }
  let later = false;
  for (const [name, more] of [
    ['differs', { reference: (_id: string, v: string) => (v === '2.1.315' && later ? { 'a.js': 'OTHER' } : undefined) }],
    ['revoked', { referenceError: (q: ReferenceQuery) => (later && q.version === '2.1.315' ? new RevokedReferenceError('revoked') : undefined) }],
  ] as const) {
    later = false;
    const g = harness({ claudeLatest: '2.1.313', userCandidate: { version: '2.1.315' }, ...more });
    try {
      assert.equal((await g.updater.installFromVsix(CLAUDE_EXTENSION_ID, userFile(g))).status, 'pending', name);
      later = true;
      const [u] = await g.updater.check({ ids: [CLAUDE_EXTENSION_ID] });
      assert.deepEqual({ status: u!.status, source: u!.source, blockKind: u!.blockKind }, { status: 'blocked', source: 'user-vsix', blockKind: name === 'revoked' ? 'revoked' : 'mismatch' }, name);
      assert.equal(g.installs.length, 0, name);
      assert.ok(!existsSync(g.files.get('user')!), `${name}: the copy goes`);
      assert.equal(g.downloads, 0, name);
    } finally {
      g.cleanup();
    }
  }
});

test('user vsix: approving a user file after its waiting time is refused and the copy is dropped', async () => {
  const h = harness({ claudeLatest: '2.1.313', userCandidate: { version: '2.1.315' }, timing: { userCandidateTtlMs: 1 } });
  try {
    assert.equal((await h.updater.installFromVsix(CLAUDE_EXTENSION_ID, userFile(h))).status, 'pending');
    const copy = h.files.get('user')!;
    await new Promise((r) => setTimeout(r, 10));
    const n = h.notified.length;
    await assert.rejects(h.updater.installUnverified(CLAUDE_EXTENSION_ID, '2.1.315'), /waited too long/);
    assert.equal(h.installs.length, 0);
    assert.ok(!existsSync(copy), 'the copy is dropped');
    assert.equal(h.notified.length, n + 1, 'the window hears the change');
    const st = h.updater.status([CLAUDE_EXTENSION_ID])[0]!;
    assert.notEqual(st.status, 'pending');
    assert.equal(st.pending, undefined);
    await assert.rejects(h.updater.installUnverified(CLAUDE_EXTENSION_ID, '2.1.315'), /not waiting/);
  } finally {
    h.cleanup();
  }
});

test('user vsix on a trusted (verify=false) source: an unverified user file stays «unverified» on later checks and after a restart; only the source\'s own build is labelled by the source', async () => {
  const pick = { id: CODEX_EXTENSION_ID, version: '26.1101.1', platform: 'universal', files: { 'a.js': 'h1' } };
  const h = harness({ userCandidate: pick, installedAfter: { 'a.js': 'h1' } });
  try {
    const u = await h.updater.installFromVsix(CODEX_EXTENSION_ID, userFile(h));
    assert.deepEqual({ status: u.status, source: u.source }, { status: 'pending', source: 'user-vsix' }, 'no reference → the user decides, even on a trusted source');
    const done = await h.updater.installUnverified(CODEX_EXTENSION_ID, '26.1101.1');
    assert.deepEqual({ status: done.status, installedVerification: done.installedVerification }, { status: 'updated', installedVerification: 'unverified' });
    const [timed] = await h.updater.check({ ids: [CODEX_EXTENSION_ID] });
    assert.equal(timed!.installedVerification, 'unverified', 'never the trusted «marketplace» label for a user file');
    const [manual] = await h.updater.check({ ids: [CODEX_EXTENSION_ID], manual: true });
    assert.equal(manual!.installedVerification, 'unverified', 'a manual check compares with the reference (none yet)');
    assert.deepEqual(JSON.parse(readFileSync(installedOriginsPath(h.dir), 'utf8'))[CODEX_EXTENSION_ID], { version: '26.1101.1', origin: 'user-vsix' });
    // 데몬이 다시 떠도(같은 home) 사용자 파일에서 온 판이라는 걸 기억해요
    const again = harness({ home: h.dir, installed: { 'a.js': 'h1' } });
    const [after] = await again.updater.check({ ids: [CODEX_EXTENSION_ID] });
    assert.deepEqual({ installed: after!.installed, installedVerification: after!.installedVerification }, { installed: '26.1101.1', installedVerification: 'unverified' });
    // 그 공급원이 새 판을 깔면 다시 공급원 표시예요
    const later = harness({ home: h.dir, installed: { 'a.js': 'h1' }, codexLatest: '26.1201.1' });
    const [up] = await later.updater.check({ ids: [CODEX_EXTENSION_ID] });
    assert.deepEqual({ status: up!.status, installedVerification: up!.installedVerification }, { status: 'updated', installedVerification: 'marketplace' });
    const [next] = await later.updater.check({ ids: [CODEX_EXTENSION_ID] });
    assert.equal(next!.installedVerification, 'marketplace');
  } finally {
    h.cleanup();
  }
  // 기준과 맞는 사용자 파일은 «검증됨» (기준의 출처와 함께) — 이것도 공급원 표시로 바뀌지 않아요, 다시 떠도 다시 대조해 그대로예요
  const g = harness({ userCandidate: pick, reference: (id, v) => (id === CODEX_EXTENSION_ID && v === '26.1101.1' ? { 'a.js': 'h1' } : undefined), via: 'hashList', installedAfter: { 'a.js': 'h1' } });
  try {
    const u = await g.updater.installFromVsix(CODEX_EXTENSION_ID, userFile(g));
    assert.deepEqual({ status: u.status, installedVerification: u.installedVerification, installedVerifiedBy: u.installedVerifiedBy }, { status: 'updated', installedVerification: 'verified', installedVerifiedBy: 'hashList' });
    const [c] = await g.updater.check({ ids: [CODEX_EXTENSION_ID] });
    assert.deepEqual({ installedVerification: c!.installedVerification, installedVerifiedBy: c!.installedVerifiedBy }, { installedVerification: 'verified', installedVerifiedBy: 'hashList' });
    const again = harness({ home: g.dir, installed: { 'a.js': 'h1' }, reference: (id, v) => (id === CODEX_EXTENSION_ID && v === '26.1101.1' ? { 'a.js': 'h1' } : undefined), via: 'hashList' });
    const [after] = await again.updater.check({ ids: [CODEX_EXTENSION_ID] });
    assert.equal(after!.installedVerification, 'verified');
    const tampered = harness({ home: g.dir, installed: { 'a.js': 'EVIL' }, reference: (id, v) => (id === CODEX_EXTENSION_ID && v === '26.1101.1' ? { 'a.js': 'h1' } : undefined) });
    assert.equal((await tampered.updater.check({ ids: [CODEX_EXTENSION_ID] }))[0]!.installedVerification, 'mismatch', 'a changed folder is caught after a restart');
  } finally {
    g.cleanup();
  }
});

test('user vsix: a same-version reinstall re-hashes the folder — a failed CLI keeps the real state, a half-deleted folder is a mismatch, a stale copy is not called verified', async () => {
  const ref = (_id: string, v: string) => (v === '2.1.312' ? { 'a.js': 'h1' } : undefined);
  // 깔린 판이 달라서(✖) 공식 파일로 다시 깔려는데 CLI가 실패하고 폴더는 그대로 → 여전히 mismatch, 실패로 알려요
  const h = harness({ claudeLatest: '2.1.312', reference: ref, installed: { 'a.js': 'EVIL' }, userCandidate: { version: '2.1.312' }, installFails: true });
  try {
    assert.equal((await h.updater.check({ ids: [CLAUDE_EXTENSION_ID], manual: true }))[0]!.installedVerification, 'mismatch');
    const u = await h.updater.installFromVsix(CLAUDE_EXTENSION_ID, userFile(h));
    assert.equal(h.installs.at(-1)!.reinstall, true);
    assert.deepEqual({ status: u.status, installedVerification: u.installedVerification }, { status: 'failed', installedVerification: 'mismatch' });
  } finally {
    h.cleanup();
  }
  // 검증된 판을 다시 깔다 잠긴 파일 탓에 지우다 말았으면 → 옛 «검증됨» 이 아니라 mismatch
  const g = harness({ claudeLatest: '2.1.312', reference: ref, installed: { 'a.js': 'h1' }, userCandidate: { version: '2.1.312' }, installFails: true, installedAfterFailure: {} });
  try {
    assert.equal((await g.updater.check({ ids: [CLAUDE_EXTENSION_ID], manual: true }))[0]!.installedVerification, 'verified');
    const u = await g.updater.installFromVsix(CLAUDE_EXTENSION_ID, userFile(g));
    assert.deepEqual({ status: u.status, installedVerification: u.installedVerification }, { status: 'failed', installedVerification: 'mismatch' });
    assert.equal(g.updater.status([CLAUDE_EXTENSION_ID])[0]!.installedVerification, 'mismatch');
  } finally {
    g.cleanup();
  }
  // CLI는 성공(exit 0)이라는데 폴더가 그대로 옛 파일 → 검증됨이라 하지 않고 실패로 알려요
  const k = harness({ claudeLatest: '2.1.312', reference: ref, installed: { 'a.js': 'EVIL' }, userCandidate: { version: '2.1.312' } });
  try {
    const u = await k.updater.installFromVsix(CLAUDE_EXTENSION_ID, userFile(k));
    assert.deepEqual({ status: u.status, installedVerification: u.installedVerification }, { status: 'failed', installedVerification: 'mismatch' });
    assert.match(u.error ?? '', /does not match the checked file/);
  } finally {
    k.cleanup();
  }
});

test('offers: «no build» only when the gallery has no release for this app — a network error, a download failure or a failed user install stays a failure', async () => {
  const run = async (src: AgentExtensionSource, act?: (u: AgentExtensionUpdater, dir: string) => Promise<AgentExtensionUpdate>) => {
    const { dir, cleanup } = tempDir();
    try {
      const ext = join(dir, 'ext');
      mkdirSync(ext, { recursive: true });
      const u = new AgentExtensionUpdater({
        home: dir,
        target: async () => ({ exe: fakeApp(dir), userDataDir: join(dir, 'ud'), extensionsDir: ext, appVersion: '1.143.1' }),
        installer: { updateExtension: async () => ({ status: 'failed', error: 'cli failed' }) },
        verifier: {
          reference: async () => ({ files: { 'a.js': 'h1' }, via: 'hashList' }),
          candidate: async () => ({ id: CODEX_EXTENSION_ID, version: '26.1101.1', platform: 'universal', files: { 'a.js': 'h1' } }),
          installed: async () => ({}),
        },
        sources: [src],
        firstDelayMs: 60_000,
      });
      const r = act ? await act(u, dir) : (await u.check({ ids: [CODEX_EXTENSION_ID] }))[0]!;
      const st = u.status([CODEX_EXTENSION_ID])[0]!;
      u.close();
      return { r, st };
    } finally {
      cleanup();
    }
  };
  const res = (status: number) => async () => ({ ok: false, status, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) });
  // 그 플랫폼 판도 범용 판도 없음(404) → 판 없음: 공식 VSIX 길을 권하고 진행 창은 건너뜀
  const none = await run(openVsxSource(CODEX_EXTENSION_ID, { userVsixOffer: true, fetchFn: res(404) }));
  assert.equal(none.r.status, 'failed');
  assert.equal(none.r.userVsix?.reason, 'no-gallery-build');
  assert.equal(none.st.userVsix?.reason, 'no-gallery-build');
  assert.equal(stepEndOfUpdate(none.st.status, none.st.userVsix), 'skipped');
  // 오프라인·서버 오류·받기 실패 → 실패 그대로(«판 없음» 이라 하지 않아요)
  const offline = await run(openVsxSource(CODEX_EXTENSION_ID, { userVsixOffer: true, fetchFn: async () => Promise.reject(new Error('getaddrinfo ENOTFOUND open-vsx.org')) }));
  const down = await run(openVsxSource(CODEX_EXTENSION_ID, { userVsixOffer: true, fetchFn: res(503) }));
  const dl = await run({ id: CODEX_EXTENSION_ID, verify: true, gallery: 'openvsx', userVsixOffer: true, latest: async () => '26.1101.1', download: async () => Promise.reject(new Error('socket hang up')) });
  for (const [name, x, re] of [
    ['offline', offline, /latest version not known/],
    ['HTTP 503', down, /latest version not known.*HTTP 503/],
    ['download', dl, /download failed/],
  ] as const) {
    assert.equal(x.r.status, 'failed', name);
    assert.match(x.r.error ?? '', re, name);
    assert.equal(x.r.userVsix, undefined, `${name}: no «not available» offer`);
    assert.equal(stepEndOfUpdate(x.st.status, x.st.userVsix), 'failed', `${name}: the progress step stays failed`);
  }
  // 사용자가 고른 파일의 설치가 실패해도(깔린 것 없음) «판 없음» 이 아니에요
  const userFail = await run({ id: CODEX_EXTENSION_ID, verify: true, gallery: 'openvsx', userVsixOffer: true, latest: async () => undefined, download: async () => 'x' }, async (u, dir) => {
    const f = join(dir, 'pick.vsix');
    writeFileSync(f, Buffer.from([0x50, 0x4b, 0x03, 0x04, 1]));
    return u.installFromVsix(CODEX_EXTENSION_ID, f);
  });
  assert.equal(userFail.r.status, 'failed');
  assert.equal(userFail.r.userVsix, undefined);
  assert.equal(stepEndOfUpdate(userFail.st.status, userFail.st.userVsix), 'failed');
});

// ---- 2026-12-13 Open VSX에 Codex 정식판이 없음(시험판만) — 공개판은 공식 VSIX 길로 ----

/** Open VSX `GET /api/openai/chatgpt/win32-x64` 의 실제 모양(2026-12-13): 최신이 시험판(preRelease true) */
const preReleaseOnly: FetchFn = async (url) => ({
  ok: true,
  status: 200,
  json: async () => ({ version: '26.51209.41427', preRelease: true, targetPlatform: url.split('/').at(-1), engines: { vscode: '^1.96.2' } }),
  arrayBuffer: async () => new ArrayBuffer(0),
});

test('codex supply: Open VSX offers only pre-releases → not installed: failed + «no build» offer (progress step skipped); the user picks the official VSIX → verified install; installed: current + «no build» offer without a version', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const ext = join(dir, 'ext');
    mkdirSync(ext, { recursive: true });
    const fetched: string[] = [];
    const fetchFn: FetchFn = async (url, init) => {
      fetched.push(url);
      return preReleaseOnly(url, init);
    };
    const installs: string[] = [];
    const notified: string[][] = [];
    const u = new AgentExtensionUpdater({
      home: dir,
      target: async () => ({ exe: fakeApp(dir), userDataDir: join(dir, 'ud'), extensionsDir: ext, appVersion: '1.146.0' }),
      installer: {
        updateExtension: async (_req, id, latest, installArg) => {
          installs.push(await installArg());
          mkdirSync(join(ext, `${id}-${latest}`), { recursive: true });
          return { status: 'updated', installed: latest };
        },
      },
      verifier: {
        reference: async (q) => {
          assert.equal(q.gallery, undefined, 'a user-chosen file has no gallery');
          return { files: { 'a.js': 'h1' }, via: 'hashList' };
        },
        candidate: async () => ({ id: CODEX_EXTENSION_ID, version: '26.1209.1', platform: 'universal', files: { 'a.js': 'h1' } }),
        installed: async () => ({ 'a.js': 'h1' }),
      },
      sources: [openVsxSource(CODEX_EXTENSION_ID, { userVsixOffer: true, fetchFn })],
      onUpdated: (ids) => notified.push(ids),
      firstDelayMs: 60_000,
    });
    try {
      // 첫 실행·agent-codex 창: 깔린 것 없음 → 실패 + 공식 VSIX 길(창이 프롬프트·파일 고르기를 띄워요), 진행 단계는 건너뜀
      const first = (await u.check({ ids: [CODEX_EXTENSION_ID] }))[0]!;
      assert.equal(first.status, 'failed');
      assert.match(first.error ?? '', /no release that runs on this app/);
      assert.deepEqual(first.userVsix && { reason: first.userVsix.reason, version: first.userVsix.version }, { reason: 'no-gallery-build', version: undefined });
      assert.equal(u.status([CODEX_EXTENSION_ID])[0]!.userVsix?.reason, 'no-gallery-build', 'the window reads the same offer from extensions.status');
      assert.equal(stepEndOfUpdate(first.status, first.userVsix), 'skipped');
      assert.ok(fetched.every((f) => !f.includes('/file/')), 'no pre-release is downloaded');
      assert.deepEqual(notified.at(-1), [CODEX_EXTENSION_ID], 'the window is told so it can prompt');
      // 사용자의 에이전트가 받은 공식 VSIX를 고르면 → 공식 해시 목록과 대조해 깔아요
      const pick = join(dir, 'openai.chatgpt-26.1209.1-win32-x64.vsix');
      writeFileSync(pick, Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]));
      const r = await u.installFromVsix(CODEX_EXTENSION_ID, pick);
      assert.equal(r.status, 'updated');
      assert.equal(r.verification, 'verified');
      assert.equal(r.source, 'user-vsix');
      assert.equal(installs.length, 1);
      assert.ok(existsSync(pick), 'the user’s own file is left alone');
      // 깔린 뒤 업데이트 확인: 갤러리에 여전히 정식판이 없어요 → 최신(current) + 올릴 길은 공식 VSIX(버전 없이 — 낮은 판을 권하지 않게)
      const again = (await u.check({ ids: [CODEX_EXTENSION_ID] }))[0]!;
      assert.equal(again.status, 'current');
      assert.equal(again.installed, '26.1209.1');
      assert.equal(again.installedVerification, 'verified');
      assert.equal(again.userVsix?.reason, 'no-gallery-build');
      assert.equal(again.userVsix?.version, undefined);
      assert.equal(stepEndOfUpdate(again.status, again.userVsix), 'done');
    } finally {
      u.close();
    }
  } finally {
    cleanup();
  }
});

test('offers: a build blocked as revoked or conflicting is not «differs» and its version is never suggested; installed + no gallery release → «no build»', () => {
  const P = 'win32-x64';
  const base: AgentExtensionUpdate = { id: CODEX_EXTENSION_ID, status: 'blocked', installed: '26.1101.1', latest: '26.1102.1', verification: 'mismatch' };
  assert.equal(userVsixOffer({ ...base, blockKind: 'mismatch' }, undefined, P)?.reason, 'gallery-mismatch');
  assert.equal(userVsixOffer({ ...base, blockKind: 'revoked' }, undefined, P), undefined);
  assert.equal(userVsixOffer({ ...base, blockKind: 'conflict' }, undefined, P), undefined);
  // 회수된 판이 목록의 가장 새 판으로 남아 있어도(다른 갤러리 항목) 그 버전을 권하지 않아요
  const im = userVsixOffer({ ...base, blockKind: 'revoked', installedVerification: 'mismatch' }, '26.1102.1', P);
  assert.equal(im?.reason, 'installed-mismatch');
  assert.equal(im?.version, undefined);
  // 더 새 공식 판은 권해요
  assert.deepEqual(userVsixOffer({ ...base, blockKind: 'revoked' }, '26.1103.1', P), { reason: 'gallery-behind', targetPlatform: P, version: '26.1103.1' });
  // 깔린 판 + 갤러리 정식판 없음 → no-gallery-build(새 판을 모르면 버전 없음, 목록에 더 새 판이 있으면 gallery-behind가 먼저)
  const cur: AgentExtensionUpdate = { id: CODEX_EXTENSION_ID, status: 'current', installed: '26.1209.1' };
  assert.deepEqual(userVsixOffer(cur, undefined, P, true), { reason: 'no-gallery-build', targetPlatform: P });
  assert.deepEqual(userVsixOffer(cur, '26.1101.1', P, true), { reason: 'no-gallery-build', targetPlatform: P }, 'never an older version');
  assert.equal(userVsixOffer(cur, '26.1210.1', P, true)?.reason, 'gallery-behind');
  assert.equal(userVsixOffer(cur, undefined, P, false), undefined, 'a gallery release exists → nothing to offer');
});

test('user VSIX: a link on the way to the file that points at a network or device path is refused before anything opens it; local links are followed', async () => {
  const { assertNoRemoteLinks } = await import('../src/agentUpdates.ts');
  const { dir, cleanup } = tempDir();
  try {
    const dl = join(dir, 'Downloads');
    const links = new Map<string, string>();
    const opened: string[] = [];
    const fsx = {
      lstat: async (p: string) => {
        opened.push(p);
        return { isSymbolicLink: () => links.has(p) };
      },
      readlink: async (p: string) => links.get(p)!,
    };
    links.set(dl, '\\\\evil-host\\share\\drop');
    await assert.rejects(assertNoRemoteLinks(join(dl, 'x.vsix'), fsx), /link to a network or device location/);
    assert.ok(!opened.includes(join(dl, 'x.vsix')), 'nothing behind the link is touched');
    links.set(dl, '\\??\\GLOBALROOT\\Device\\Mup\\evil\\share');
    await assert.rejects(assertNoRemoteLinks(join(dl, 'x.vsix'), fsx), /network or device/);
    // 로컬을 가리키는 링크(상대·절대)는 따라가서 계속 봐요 — 그 뒤 마디가 원격을 가리키면 거절
    const real = join(dir, 'real');
    links.set(dl, real);
    await assertNoRemoteLinks(join(dl, 'x.vsix'), fsx);
    links.set(join(real, 'sub'), '//evil/share');
    await assert.rejects(assertNoRemoteLinks(join(dl, 'sub', 'x.vsix'), fsx), /network or device/);
    links.clear();
    links.set(dl, 'Downloads');
    await assert.rejects(assertNoRemoteLinks(join(dl, 'x.vsix'), fsx), /too many links/, 'a link loop stops');
    // validateUserVsixPath도 이 확인을 거쳐요
    await assert.rejects(validateUserVsixPath(join(dl, 'x.vsix'), fsx), /too many links/);
  } finally {
    cleanup();
  }
});

test('user VSIX: while an update check of that extension is running, installVsix fails at once with a clear message (it does not queue behind a long download)', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const ext = join(dir, 'ext');
    mkdirSync(ext, { recursive: true });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const u = new AgentExtensionUpdater({
      home: dir,
      target: async () => ({ exe: fakeApp(dir), userDataDir: join(dir, 'ud'), extensionsDir: ext }),
      installer: { updateExtension: async () => ({ status: 'failed', error: 'x' }) },
      verifier: { reference: async () => Promise.reject(new Error('none')), candidate: async () => Promise.reject(new Error('x')), installed: async () => ({}) },
      sources: [{ id: CODEX_EXTENSION_ID, verify: true, latest: async () => (await gate, undefined), download: async () => 'x' }],
      firstDelayMs: 60_000,
    });
    try {
      const running = u.check({ ids: [CODEX_EXTENSION_ID] });
      await new Promise((r) => setTimeout(r, 20));
      const pick = join(dir, 'p.vsix');
      writeFileSync(pick, Buffer.from([0x50, 0x4b, 0x03, 0x04, 1]));
      await assert.rejects(u.installFromVsix(CODEX_EXTENSION_ID, pick), /update check of openai\.chatgpt is running — try again/);
      release();
      await running;
      // 확인이 끝나면 다시 받아요(살펴보기에서 실패하는 시험 파일 — 줄 서기 때문이 아니에요)
      await assert.rejects(u.installFromVsix(CODEX_EXTENSION_ID, pick), /could not be inspected/);
    } finally {
      u.close();
    }
  } finally {
    cleanup();
  }
});

test('gallery: an Open VSX file whose manifest names another platform than the one asked for is blocked', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const ext = join(dir, 'ext');
    mkdirSync(ext, { recursive: true });
    let installed = 0;
    const u = new AgentExtensionUpdater({
      home: dir,
      target: async () => ({ exe: fakeApp(dir), userDataDir: join(dir, 'ud'), extensionsDir: ext }),
      installer: { updateExtension: async () => (installed++, { status: 'updated', installed: '2.1.400' }) },
      verifier: {
        reference: async () => Promise.reject(new Error('no entry')),
        candidate: async () => ({ id: CLAUDE_EXTENSION_ID, version: '2.1.400', platform: 'alpine-arm64', files: { 'a.js': 'h' } }),
        installed: async () => ({}),
      },
      sources: [
        {
          id: CLAUDE_EXTENSION_ID,
          verify: true,
          gallery: 'openvsx',
          latest: async () => '2.1.400',
          download: async (_v, cacheDir) => {
            mkdirSync(cacheDir, { recursive: true });
            const f = join(cacheDir, 'c.vsix');
            writeFileSync(f, 'PK');
            return f;
          },
        },
      ],
      firstDelayMs: 60_000,
    });
    try {
      const r = (await u.check({ ids: [CLAUDE_EXTENSION_ID] }))[0]!;
      assert.equal(r.status, 'blocked');
      assert.match(r.reason ?? '', /built for alpine-arm64/);
      assert.equal(installed, 0);
    } finally {
      u.close();
    }
  } finally {
    cleanup();
  }
});

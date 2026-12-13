// C3: 창 띄우기 준비 진행 파일·진행 창, C2: 한국어 언어 팩·argv.json을 창보다 먼저, Mark42 확장 .vsix는 차례에서 앞에
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ExtensionInstaller, type EnsureRequest, type RunFn } from '../src/extensions.ts';
import { AppLauncher, type DiscoveredInstall } from '../src/launcher.ts';
import { formatBytesDetail, LaunchProgress, launchProgressPath, stepEndOfUpdate, type LaunchProgressDoc, type LaunchProgressOptions } from '../src/launchProgress.ts';
import { emptyRegistry, type DaemonSettings } from '../src/registry.ts';
import { tempDir } from './helpers.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, what: string, ms = 2000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) assert.fail(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

function readDoc(home: string): LaunchProgressDoc | undefined {
  try {
    return JSON.parse(readFileSync(launchProgressPath(home), 'utf8')) as LaunchProgressDoc;
  } catch {
    return undefined;
  }
}

function progressIn(home: string, spawned: string[], extra: Partial<LaunchProgressOptions> = {}): LaunchProgress {
  return new LaunchProgress({
    home,
    language: async () => 'ko',
    showDelayMs: 30,
    writeDelayMs: 1,
    spawnWindow: async (file) => (spawned.push(file), { pid: 777 }),
    isAlive: () => false,
    ...extra,
  });
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

test('progress: helpers — MB detail, update status to step end', () => {
  assert.equal(formatBytesDetail(120 * 1024 * 1024, 600 * 1024 * 1024), '120 / 600 MB');
  assert.equal(formatBytesDetail(5 * 1024 * 1024), '5 MB');
  assert.equal(stepEndOfUpdate('updated'), 'done');
  assert.equal(stepEndOfUpdate('current'), 'done');
  assert.equal(stepEndOfUpdate('pending'), 'skipped');
  assert.equal(stepEndOfUpdate('blocked'), 'failed');
  assert.equal(stepEndOfUpdate(undefined), 'failed');
  // 갤러리에 이 PC용 판이 없고 공식 VSIX 길을 권하면 사용자가 할 일 — 빨간 실패가 아니라 건너뜀
  assert.equal(stepEndOfUpdate('failed', { reason: 'no-gallery-build' }), 'skipped');
  assert.equal(stepEndOfUpdate('failed', { reason: 'gallery-mismatch' }), 'failed');
  assert.equal(stepEndOfUpdate('failed'), 'failed');
});

test('progress: an ordinary launch (nothing to prepare) writes no file and opens no window', async () => {
  const { dir: home, cleanup } = tempDir();
  try {
    const spawned: string[] = [];
    const p = progressIn(home, spawned);
    const t = p.begin();
    t.waitForWindow('C:\\w\\a.code-workspace'); // no preparation: not a step
    t.seal();
    await sleep(80);
    assert.equal(existsSync(launchProgressPath(home)), false);
    assert.deepEqual(spawned, []);
    assert.equal(p.snapshot(), undefined);
  } finally {
    cleanup();
  }
});

test('progress: quick preparation (done before the delay) opens no window', async () => {
  const { dir: home, cleanup } = tempDir();
  try {
    const spawned: string[] = [];
    const p = progressIn(home, spawned, { showDelayMs: 60 });
    const t = p.begin();
    t.start('mark42-extension');
    t.finish('mark42-extension', 'done');
    t.seal();
    await sleep(120);
    assert.deepEqual(spawned, []);
  } finally {
    cleanup();
  }
});

test('progress: slow preparation — file in C3 shape, one window after the delay, open-window until hello, then done', async () => {
  const { dir: home, cleanup } = tempDir();
  try {
    const spawned: string[] = [];
    const p = progressIn(home, spawned);
    const t = p.begin();
    t.start('mark42-extension');
    await waitFor(() => spawned.length === 1, 'progress window');
    assert.deepEqual(spawned, [launchProgressPath(home)]);
    let doc = readDoc(home)!;
    assert.equal(doc.schema, 1);
    assert.equal(doc.lang, 'ko');
    assert.equal(doc.title, 'Mk42 준비 중');
    assert.equal(doc.done, false);
    assert.equal(doc.error, null);
    assert.deepEqual(doc.steps, [{ id: 'mark42-extension', label: 'Mark42 확장 설치', state: 'running' }]);
    assert.ok(!Number.isNaN(Date.parse(doc.updatedAt)));

    t.finish('mark42-extension', 'done');
    t.waitForWindow('C:\\Users\\u\\AppData\\Local\\Mark42\\ws\\a.code-workspace');
    t.seal();
    await waitFor(() => readDoc(home)?.steps.some((s) => s.id === 'open-window') === true, 'open-window step');
    doc = readDoc(home)!;
    assert.equal(doc.done, false, 'still waiting for the window');
    assert.deepEqual(doc.steps.map((s) => [s.id, s.state]), [['mark42-extension', 'done'], ['open-window', 'running']]);
    assert.equal(doc.steps[1]!.label, '창 여는 중');

    p.windowHello('c:/users/u/appdata/local/mark42/ws/A.code-workspace'); // same path, other spelling
    await waitFor(() => readDoc(home)?.done === true, 'done');
    doc = readDoc(home)!;
    assert.equal(doc.error, null);
    assert.deepEqual(doc.steps.map((s) => s.state), ['done', 'done']);
    assert.equal(spawned.length, 1);
  } finally {
    cleanup();
  }
});

test('progress: concurrent launches share one file — done only when all finished; a failure becomes the error line', async () => {
  const { dir: home, cleanup } = tempDir();
  try {
    const spawned: string[] = [];
    const p = progressIn(home, spawned, { language: async () => 'en', logFile: 'C:\\H\\logs\\mk42d.log' });
    const a = p.begin();
    const b = p.begin();
    a.start('mark42-extension');
    b.start('mark42-extension'); // the same shared install
    b.start('codex-extension');
    b.bytes('codex-extension', 120 * 1024 * 1024, 600 * 1024 * 1024);
    a.seal();
    b.seal();
    await waitFor(() => spawned.length === 1, 'window');
    await waitFor(() => readDoc(home)?.steps.find((s) => s.id === 'codex-extension')?.detail === '120 / 600 MB', 'byte detail');
    assert.equal(readDoc(home)!.title, 'Preparing Mk42');
    a.finish('mark42-extension', 'done');
    b.finish('mark42-extension', 'done');
    await sleep(20);
    assert.equal(readDoc(home)!.done, false, 'Codex still downloading');
    b.finish('codex-extension', 'failed');
    await waitFor(() => readDoc(home)?.done === true, 'done');
    const doc = readDoc(home)!;
    assert.equal(doc.error, null, 'background agent-extension failure: a ✕ step, no error line');
    assert.deepEqual(doc.steps.map((s) => [s.id, s.state]), [['mark42-extension', 'done'], ['codex-extension', 'failed']]);
    assert.equal(doc.steps[1]!.label, 'Downloading the Codex extension');

    // the same failing step on a later launch is not shown again; a step the user waits on that fails gives the error line
    const c = p.begin();
    c.start('codex-extension');
    c.finish('codex-extension', 'failed');
    c.start('language-pack');
    c.finish('language-pack', 'failed');
    c.seal();
    await waitFor(() => readDoc(home)?.done === true && readDoc(home)!.steps.some((s) => s.id === 'language-pack'), 'third run done');
    const doc3 = readDoc(home)!;
    assert.deepEqual(doc3.steps.map((s) => s.id), ['language-pack']);
    assert.equal(doc3.error, 'Something went wrong while preparing — log: C:\\H\\logs\\mk42d.log');
  } finally {
    cleanup();
  }
});

test('progress: no hello in time → open-window skipped; a live progress window is reused, not spawned again', async () => {
  const { dir: home, cleanup } = tempDir();
  try {
    const spawned: string[] = [];
    let alive = true;
    const p = progressIn(home, spawned, { windowTimeoutMs: 40, isAlive: () => alive });
    const t = p.begin();
    t.start('language-pack');
    await waitFor(() => spawned.length === 1, 'window');
    t.finish('language-pack', 'done');
    t.waitForWindow('C:\\w');
    t.seal();
    await waitFor(() => readDoc(home)?.done === true, 'done after timeout');
    assert.equal(readDoc(home)!.steps.find((s) => s.id === 'open-window')!.state, 'skipped');
    assert.equal(readDoc(home)!.error, null);

    // next run while the first window is still up: it just reads the new file
    const t2 = p.begin();
    t2.start('claude-extension');
    // 쓰기는 150 ms씩 묶여요 — 고정 대기 대신 새 판이 쓰일 때까지(부하가 큰 전체 시험에서 80 ms는 모자랐어요)
    await waitFor(() => readDoc(home)?.done === false, 'second run written');
    await sleep(80);
    assert.equal(spawned.length, 1);
    t2.finish('claude-extension', 'done');
    t2.seal();
    await waitFor(() => readDoc(home)?.done === true, 'second run done');

    alive = false; // window gone (closed or hidden): the next slow run opens one again
    const t3 = p.begin();
    t3.start('codex-extension');
    await waitFor(() => spawned.length === 2, 'second window');
    t3.finish('codex-extension', 'done');
    t3.seal();
    await waitFor(() => readDoc(home)?.done === true, 'third run done');
  } finally {
    cleanup();
  }
});

test('progress: a stale file from an earlier daemon run is removed', async () => {
  const { dir: home, cleanup } = tempDir();
  try {
    mkdirSync(join(home, 'run'));
    writeFileSync(launchProgressPath(home), '{"schema":1,"done":false}');
    await progressIn(home, []).clearStale();
    assert.equal(existsSync(launchProgressPath(home)), false);
  } finally {
    cleanup();
  }
});

// ---- launcher: C2 + priority ----

const KO = 'ms-ceintl.vscode-language-pack-ko';

function mk42(home: string): DiscoveredInstall {
  return {
    version: '1.143.1',
    exe: 'C:\\Mk42\\Mk42.exe',
    product: 'mark42',
    source: 'registry',
    userDataDir: join(home, '.mk42', 'user-data'),
    extensionsDir: join(home, '.mk42', 'extensions'),
  };
}

test('launcher (Korean Windows): language pack + Mark42 vsix before the window, argv locale ko, Codex keeps going in the background', async () => {
  const { dir: home, cleanup } = tempDir();
  try {
    writeFileSync(join(home, 'mark42-0.1.7.vsix'), '');
    const settings: DaemonSettings = { ...emptyRegistry().settings, extensionVsix: home, separateFromUserVsCode: false };
    const install = mk42(home);
    const ext = install.extensionsDir!;
    const order: string[] = [];
    const codex = deferred();
    const spawned: string[] = [];
    const progress = progressIn(home, spawned, { showDelayMs: 0 });
    const argv = join(home, 'user-home', '.mk42', 'argv.json');
    const launcher = new AppLauncher({ defaultAppProduct: 'vscode',
      home,
      env: {},
      getSettings: () => settings,
      discover: async () => [install],
      spawn: async () => (order.push('spawn'), { pid: 1 }),
      uiLanguage: async () => 'ko',
      argvJsonPath: argv,
      progress,
      extensions: {
        ensure: async (r: EnsureRequest) => {
          if (r.ids?.includes(KO)) {
            assert.equal(r.priority, true, 'the window waits for it: priority');
            await sleep(10);
            mkdirSync(join(ext, `${KO}-1.143.0`), { recursive: true });
            order.push('language-pack');
            return;
          }
          assert.ok(!r.ids?.includes(KO), 'language pack is not in the background list');
          order.push('background-start');
          await r.sideload!['openai.chatgpt']!();
          await codex.promise;
          mkdirSync(join(ext, 'openai.chatgpt-26.1.1-win32-x64'), { recursive: true });
          order.push('background-done');
        },
        ensureVsix: async () => {
          if (existsSync(join(ext, 'mark42.mark42-0.1.7'))) return true; // like the real installer: present = no install
          await sleep(10);
          mkdirSync(join(ext, 'mark42.mark42-0.1.7'), { recursive: true });
          order.push('vsix');
          return true;
        },
      },
      // 판 덧층이 Codex를 사이드로드로 마련하는 경우(받은 바이트가 진행 창에 보여요)
      overlay: {
        sideloadIds: ['openai.chatgpt'],
        sideload: () => ({
          'openai.chatgpt': async (onProgress) => {
            onProgress?.(50 * 1024 * 1024, 600 * 1024 * 1024);
            return 'C:\\cache\\codex.vsix';
          },
        }),
      },
    });
    const r = await launcher.launch({ workspaceFile: 'C:\\w\\a.code-workspace', role: 'agent-claude', appProduct: 'mark42' });
    assert.equal(r.exe, install.exe);
    assert.ok(order.indexOf('language-pack') < order.indexOf('spawn'), order.join(','));
    assert.ok(order.indexOf('vsix') < order.indexOf('spawn'), order.join(','));
    assert.ok(!order.includes('background-done'), 'the window does not wait for Codex');
    assert.deepEqual(JSON.parse(readFileSync(argv, 'utf8')), { locale: 'ko' });

    await waitFor(() => readDoc(home)?.steps.some((s) => s.id === 'open-window') === true, 'open-window');
    let doc = readDoc(home)!;
    assert.equal(doc.steps.find((s) => s.id === 'codex-extension')?.detail, '50 / 600 MB');
    // (Claude Code is missing too, but without onVerifiedExtensionMissing there is nothing to track)
    assert.deepEqual(
      doc.steps.map((s) => [s.id, s.state]),
      [
        ['mark42-extension', 'done'],
        ['language-pack', 'done'],
        ['open-window', 'running'],
        ['codex-extension', 'running'],
      ],
    );
    progress.windowHello('C:\\w\\a.code-workspace');
    await sleep(20);
    assert.equal(readDoc(home)!.done, false, 'Codex still running');
    codex.resolve();
    await waitFor(() => readDoc(home)?.done === true, 'done');
    doc = readDoc(home)!;
    assert.deepEqual(doc.steps.map((s) => s.state), ['done', 'done', 'done', 'done']);
    assert.equal(doc.error, null);
    assert.equal(spawned.length, 1);

    // second launch: everything in place — no steps, no window, argv untouched
    const before = readFileSync(argv, 'utf8');
    order.length = 0;
    await launcher.launch({ workspaceFile: 'C:\\w\\b.code-workspace', role: 'editor', appProduct: 'mark42' });
    assert.ok(!order.includes('language-pack') && !order.includes('vsix'), `nothing to install before the window: ${order.join(',')}`);
    assert.equal(readFileSync(argv, 'utf8'), before);
    await sleep(30);
    assert.equal(spawned.length, 1);
  } finally {
    cleanup();
  }
});

test('launcher (non-Korean Windows): no language pack, no argv.json; a missing Claude Code shows as a step until the verified install ends', async () => {
  const { dir: home, cleanup } = tempDir();
  try {
    const settings: DaemonSettings = { ...emptyRegistry().settings, separateFromUserVsCode: false };
    const install = mk42(home);
    mkdirSync(join(install.extensionsDir!, 'openai.chatgpt-26.1.1-win32-x64'), { recursive: true });
    const ensured: EnsureRequest[] = [];
    const claude = deferred<unknown>();
    const spawned: string[] = [];
    const progress = progressIn(home, spawned, { showDelayMs: 0, language: async () => 'en' });
    const argv = join(home, 'user-home', '.mk42', 'argv.json');
    const launcher = new AppLauncher({ defaultAppProduct: 'vscode',
      home,
      env: {},
      getSettings: () => settings,
      discover: async () => [install],
      spawn: async () => ({ pid: 1 }),
      uiLanguage: async () => 'en',
      argvJsonPath: argv,
      progress,
      extensions: { ensure: async (r) => void ensured.push(r), ensureVsix: async () => true },
      onVerifiedExtensionMissing: () => claude.promise,
    });
    await launcher.launch({ workspaceFile: 'C:\\w', role: 'agent-claude', appProduct: 'mark42' });
    assert.ok(ensured.every((r) => !r.ids?.includes(KO)), 'no language pack on English Windows');
    assert.equal(existsSync(argv), false);
    await waitFor(() => readDoc(home)?.steps.some((s) => s.id === 'open-window') === true, 'claude step + open-window');
    assert.deepEqual(readDoc(home)!.steps.map((s) => [s.id, s.state]), [['open-window', 'running'], ['claude-extension', 'running']]);
    assert.equal(readDoc(home)!.steps[1]!.label, 'Installing the Claude Code extension');
    progress.windowHello('C:\\w');
    claude.resolve('skipped'); // waiting for the user's approval in the window
    await waitFor(() => readDoc(home)?.done === true, 'done');
    assert.deepEqual(readDoc(home)!.steps.map((s) => s.state), ['done', 'skipped']);
  } finally {
    cleanup();
  }
});

test('launcher: an Antigravity window installs its missing extension on demand as the antigravity-extension step (D56)', async () => {
  const { dir: home, cleanup } = tempDir();
  try {
    const settings: DaemonSettings = { ...emptyRegistry().settings, separateFromUserVsCode: false };
    const install = mk42(home);
    // Claude·Codex는 깔려 있고 Antigravity만 빠졌어요
    mkdirSync(join(install.extensionsDir!, 'openai.chatgpt-26.1.1-win32-x64'), { recursive: true });
    mkdirSync(join(install.extensionsDir!, 'anthropic.claude-code-2.1.1-win32-x64'), { recursive: true });
    const asked: string[] = [];
    const antigravity = deferred<unknown>();
    const spawned: string[] = [];
    const progress = progressIn(home, spawned, { showDelayMs: 0 });
    const launcher = new AppLauncher({
      defaultAppProduct: 'vscode',
      home,
      env: {},
      getSettings: () => settings,
      discover: async () => [install],
      spawn: async () => ({ pid: 1 }),
      uiLanguage: async () => 'en',
      argvJsonPath: join(home, 'argv.json'),
      progress,
      extensions: { ensure: async () => undefined, ensureVsix: async () => true },
      onVerifiedExtensionMissing: (id) => (asked.push(id), antigravity.promise),
    });
    // 다른 역할의 창은 Antigravity를 깔지 않아요
    await launcher.launch({ workspaceFile: 'C:\\w0', role: 'agent-codex', appProduct: 'mark42' });
    assert.deepEqual(asked, []);
    await launcher.launch({ workspaceFile: 'C:\\w', role: 'agent-antigravity', appProduct: 'mark42' });
    assert.deepEqual(asked, ['google.google-antigravity']);
    await waitFor(() => readDoc(home)?.steps.some((s) => s.id === 'antigravity-extension') === true, 'antigravity step');
    const step = readDoc(home)!.steps.find((s) => s.id === 'antigravity-extension')!;
    assert.deepEqual([step.label, step.state], ['Antigravity 확장', 'running']);
    progress.windowHello('C:\\w');
    antigravity.resolve('done');
    await waitFor(() => readDoc(home)?.done === true, 'done');
    assert.equal(readDoc(home)!.steps.find((s) => s.id === 'antigravity-extension')!.state, 'done');
  } finally {
    cleanup();
  }
});

test('installer: Mark42 vsix and the language pack jump the queue; the Codex download does not hold the queue', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const exe = join(dir, 'Mk42.exe');
    mkdirSync(join(dir, 'resources', 'app', 'out'), { recursive: true });
    writeFileSync(join(dir, 'resources', 'app', 'out', 'cli.js'), '');
    const ext = join(dir, 'ext');
    const runs: string[] = [];
    const gate = deferred();
    let first = true;
    const run: RunFn = async (_c, args) => {
      const what = args.filter((_, i) => args[i - 1] === '--install-extension').join('+');
      runs.push(what);
      if (first) {
        first = false;
        await gate.promise; // a long background install already running
      }
      for (let i = 0; i < args.length; i++) {
        if (args[i] !== '--install-extension') continue;
        const a = args[i + 1]!;
        const folder = a.endsWith('mark42-0.1.7.vsix') ? 'mark42.mark42-0.1.7' : a.endsWith('.vsix') ? 'openai.chatgpt-1.0.0' : `${a}-1.0.0`;
        mkdirSync(join(ext, folder), { recursive: true });
      }
      return { code: 0, output: '' };
    };
    const installer = new ExtensionInstaller({ ids: [], run, env: {} });
    const req: EnsureRequest = { exe, userDataDir: join(dir, 'ud'), extensionsDir: ext };

    // 1) the Codex VSIX is still downloading: the Mark42 vsix installs right away
    const download = deferred<string>();
    const codexDone = installer.ensure({ ...req, ids: ['openai.chatgpt'], sideload: { 'openai.chatgpt': () => download.promise } });
    const busy = installer.ensure({ ...req, ids: ['a.background'] }); // starts running, held by the gate
    await sleep(10);
    const later = installer.ensure({ ...req, ids: ['b.background'] }); // queued (not priority)
    const vsix = installer.ensureVsix(req, { path: join(dir, 'mark42-0.1.7.vsix'), version: '0.1.7' });
    const ko = installer.ensure({ ...req, ids: [KO], priority: true });
    await sleep(10);
    assert.deepEqual(runs, ['a.background'], 'one CLI at a time');
    gate.resolve();
    assert.equal(await vsix, true);
    await Promise.all([busy, later, ko]);
    assert.equal(runs.length, 4);
    assert.equal(runs[0], 'a.background');
    assert.deepEqual(runs.slice(1, 3).sort(), [KO, join(dir, 'mark42-0.1.7.vsix')].sort(), 'priority before the queued background install');
    assert.equal(runs[3], 'b.background');
    download.resolve('C:\\c\\codex.vsix');
    await codexDone;
    assert.equal(runs.at(-1), 'C:\\c\\codex.vsix');
  } finally {
    cleanup();
  }
});

// ---- 재개 창 목록(beginBatch, 2026-12-11)

const winRows = (doc: LaunchProgressDoc | undefined) => (doc?.steps ?? []).filter((s) => s.id.startsWith('window:'));

test('batch: a single window with nothing to install writes no file and opens no window', async () => {
  const { dir: home, cleanup } = tempDir();
  try {
    const spawned: string[] = [];
    const p = progressIn(home, spawned);
    const b = p.beginBatch([{ pinId: 'a', folderPath: 'C:\\w\\proj', agent: 'claude' }]);
    b.launching('a');
    b.launched('a', { status: 'focused' }); // 이미 열린 창 → 바로 끝
    b.end();
    await sleep(80);
    assert.equal(existsSync(launchProgressPath(home)), false);
    assert.deepEqual(spawned, []);
    assert.equal(p.snapshot(), undefined, 'run finished');
  } finally {
    cleanup();
  }
});

test('batch: three windows show at once — title, window rows (group windows), waiting stage, no open-window row', async () => {
  const { dir: home, cleanup } = tempDir();
  try {
    const spawned: string[] = [];
    const p = progressIn(home, spawned, { showDelayMs: 10_000 });
    const t = p.begin(); // 같은 준비의 창 띄우기(설치 없음)
    t.waitForWindow('C:\\w\\a.code-workspace');
    p.beginBatch([
      { pinId: 'a', folderPath: 'C:\\w\\proj', agent: 'claude', title: 'fix the build' },
      { pinId: 'b', folderPath: 'C:\\w\\other', agent: 'codex' },
      { pinId: 'c', folderPath: 'C:\\w\\third', agent: 'antigravity', title: 'x'.repeat(80) },
    ]);
    await waitFor(() => spawned.length === 1, 'progress window without the show delay');
    const doc = readDoc(home)!;
    assert.equal(doc.schema, 1);
    assert.equal(doc.title, '에이전트 창 여는 중');
    assert.equal(doc.done, false);
    assert.ok(!doc.steps.some((s) => s.id === 'open-window'));
    assert.deepEqual(
      doc.steps.map((s) => [s.label.slice(0, 40), s.state, s.detail, s.group]),
      [
        ['proj · Claude Code — fix the build', 'pending', '대기 중', 'windows'],
        ['other · Codex', 'pending', '대기 중', 'windows'],
        [`third · Antigravity — ${'x'.repeat(18)}`, 'pending', '대기 중', 'windows'],
      ],
    );
    assert.ok(doc.steps[2]!.label.endsWith('…'), 'long titles are clipped');
    assert.match(doc.steps[0]!.id, /^window:\d+:a$/);
    t.seal();
  } finally {
    cleanup();
  }
});

test('batch: two single-window resumes queued in one run make it visible (run-wide count)', async () => {
  const { dir: home, cleanup } = tempDir();
  try {
    const spawned: string[] = [];
    const p = progressIn(home, spawned, { showDelayMs: 10_000 });
    const b1 = p.beginBatch([{ pinId: 'a', folderPath: 'C:\\w\\a', agent: 'claude' }]);
    b1.launching('a');
    await sleep(30);
    assert.deepEqual(spawned, [], 'one window: no list');
    p.beginBatch([{ pinId: 'b', folderPath: 'C:\\w\\b', agent: 'claude' }]);
    await waitFor(() => spawned.length === 1, 'list shown once the second resume joins');
    assert.deepEqual(winRows(readDoc(home)).map((s) => s.detail), ['창 띄우는 중', '대기 중']);
  } finally {
    cleanup();
  }
});

test('batch: stage walk to done; backwards stages and stages after the end are ignored; end() + all terminal finishes the run', async () => {
  const { dir: home, cleanup } = tempDir();
  try {
    const spawned: string[] = [];
    const p = progressIn(home, spawned);
    const b = p.beginBatch([
      { pinId: 'a', folderPath: 'C:\\w\\a', agent: 'claude' },
      { pinId: 'b', folderPath: 'C:\\w\\b', agent: 'claude' },
    ]);
    const detail = () => winRows(p.snapshot('ko')).map((s) => `${s.state}:${s.detail}`);
    b.launching('a');
    b.launched('a', { status: 'launched', slotId: 's1', requestId: 'r1' });
    assert.deepEqual(detail(), ['running:창 뜨는 중', 'pending:대기 중']);
    p.windowHello({ slotId: 's1' });
    assert.deepEqual(detail()[0], 'running:세션 여는 중');
    p.windowStage('r1', 'panel');
    p.windowStage('r1', 'settings', '/effort high');
    assert.deepEqual(detail()[0], 'running:설정 적용 중 /effort high');
    p.windowStage('r1', 'agent'); // 뒤로는 안 가요
    assert.deepEqual(detail()[0], 'running:설정 적용 중 /effort high');
    p.windowResult('r1', true, 'send; steps 2, sent 2; verified 2');
    assert.deepEqual(detail()[0], 'done:준비됨');
    p.windowStage('r1', 'prompt'); // 끝난 뒤에는 무시
    assert.deepEqual(detail()[0], 'done:준비됨');
    b.launching('b');
    b.launched('b', { status: 'launched', slotId: 's2', requestId: 'r2' });
    p.windowHello({ slotId: 's2' });
    p.windowResult('r2', true, 'fill-only(not-requested); opened');
    assert.equal(p.snapshot()?.done, false, 'end() not called yet');
    b.end();
    await waitFor(() => readDoc(home)?.done === true, 'done');
    const doc = readDoc(home)!;
    assert.equal(doc.error, null, 'plain opens are not «filled»');
    assert.deepEqual(winRows(doc).map((s) => s.state), ['done', 'done']);
  } finally {
    cleanup();
  }
});

test('batch: filled results (pending command, fill-only reasons, clipboard) keep the window with the filled line; failures with the log line', async () => {
  const { dir: home, cleanup } = tempDir();
  try {
    const spawned: string[] = [];
    const p = progressIn(home, spawned, { language: async () => 'en', logFile: 'C:\\H\\mk42d.log' });
    const items = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => ({ pinId: id, folderPath: `C:\\w\\${id}`, agent: 'claude' as const }));
    const b = p.beginBatch(items);
    const results: [string, boolean, string][] = [
      // 확장이 실제로 보내는 모양 — «적용 안 됨»을 남긴 결과(#pendingOutcome)는 ok:false + `pending …` 조각이에요
      ['a', false, 'send; sent 1/2; foreground is another window (hwnd 7); pending /effort ultracode'],
      ['b', true, 'fill-only(not-focused); steps 1, sent 0'],
      ['c', true, 'prompt copied to clipboard'],
      ['d', true, 'fill-only(not-requested); settings…; opened'],
      ['e', false, 'send; steps 1, sent 0; window lost focus'],
      // ok:false인데 pending 조각 없이 fill-only 메모만 있으면 그대로 실패예요
      ['f', false, 'fill-only(not-focused); not opened'],
      // Codex: 붙였지만 Enter를 못 보냈어요(ok:false, pending 조각)
      ['g', false, 'send; settings 0/0; filled but not sent (user active); pending prompt'],
    ];
    results.forEach(([id], i) => {
      b.launching(id);
      b.launched(id, { status: 'launched', slotId: `s${i}`, requestId: `r-${id}` });
      p.windowHello({ slotId: `s${i}` });
    });
    for (const [id, ok, detail] of results) p.windowResult(`r-${id}`, ok, detail);
    b.end();
    await waitFor(() => readDoc(home)?.done === true, 'done');
    const doc = readDoc(home)!;
    assert.deepEqual(
      winRows(doc).map((s) => `${s.state}:${s.detail}`),
      [
        'done:Filled, not sent',
        'done:Filled, not sent',
        'done:Filled, not sent',
        'done:Ready',
        'failed:Failed · window lost focus',
        'failed:Failed · not opened',
        'done:Filled, not sent',
      ],
    );
    assert.equal(
      doc.error,
      "2 window(s) need attention — log: C:\\H\\mk42d.log · 4 window(s) were only filled — apply from that window's status bar",
    );
  } finally {
    cleanup();
  }
});

test('batch: the Korean filled line', async () => {
  const { dir: home, cleanup } = tempDir();
  try {
    const p = progressIn(home, []);
    const b = p.beginBatch([
      { pinId: 'a', folderPath: 'C:\\w\\a', agent: 'claude' },
      { pinId: 'b', folderPath: 'C:\\w\\b', agent: 'claude' },
    ]);
    for (const [i, id] of ['a', 'b'].entries()) {
      b.launching(id);
      b.launched(id, { status: 'focused', slotId: `s${i}`, requestId: `r${i}` });
    }
    p.windowResult('r0', false, 'send; sent 0/1; foreground is another window (hwnd 7); pending /effort high');
    p.windowResult('r1', true, 'send; steps 1, sent 1; verified 1');
    b.end();
    await waitFor(() => readDoc(home)?.done === true, 'done');
    assert.equal(readDoc(home)!.error, '창 1개는 입력만 됐어요 — 그 창 아래 상태 표시줄에서 적용');
  } finally {
    cleanup();
  }
});

test('batch: focused without a request is «already open»; focused with one goes to the session stage; pre-skips are listed with their reason', () => {
  const { dir: home, cleanup } = tempDir();
  try {
    const p = progressIn(home, []);
    const b = p.beginBatch([
      { pinId: 'a', folderPath: 'C:\\w\\a', agent: 'claude' },
      { pinId: 'b', folderPath: 'C:\\w\\b', agent: 'codex' },
      { pinId: 'c', folderPath: 'C:\\w\\c', agent: 'claude', skip: { reason: 'open' } },
      { pinId: 'd', folderPath: 'C:\\w\\d', agent: 'claude', skip: { reason: 'alive' } },
      { pinId: 'e', folderPath: 'C:\\w\\e', agent: 'claude', skip: { reason: 'launch-failed', detail: 'boom' } },
    ]);
    b.launched('a', { status: 'focused', slotId: 's-a' });
    b.launched('b', { status: 'focused', slotId: 's-b', requestId: 'r-b' });
    b.end();
    assert.deepEqual(
      winRows(p.snapshot('ko')).map((s) => `${s.state}:${s.detail}`),
      ['done:이미 열려 있어요', 'running:세션 여는 중', 'skipped:이미 열려 있어요', 'skipped:다른 곳에서 실행 중', 'failed:실패 · boom'],
    );
  } finally {
    cleanup();
  }
});

test('batch: hello and result that arrive before launched() are not lost', () => {
  const { dir: home, cleanup } = tempDir();
  try {
    const p = progressIn(home, []);
    const b = p.beginBatch([
      { pinId: 'a', folderPath: 'C:\\w\\a', agent: 'claude' },
      { pinId: 'b', folderPath: 'C:\\w\\b', agent: 'claude' },
    ]);
    b.launching('a');
    p.windowHello({ slotId: 's-a' });
    b.launched('a', { status: 'launched', slotId: 's-a', requestId: 'r-a' });
    b.launching('b');
    p.windowHello({ slotId: 's-b' });
    p.windowStage('r-b', 'panel');
    p.windowResult('r-b', true, 'send; steps 1, sent 1');
    b.launched('b', { status: 'launched', slotId: 's-b', requestId: 'r-b' });
    assert.deepEqual(winRows(p.snapshot('ko')).map((s) => s.detail), ['세션 여는 중', '준비됨']);
    b.end();
  } finally {
    cleanup();
  }
});

test('batch: no hello → failed «no response» and the error line; no result → «no report», a late result still lands', async () => {
  const { dir: home, cleanup } = tempDir();
  try {
    const spawned: string[] = [];
    const p = progressIn(home, spawned, { windowTimeoutMs: 30 });
    const b = p.beginBatch(
      [
        { pinId: 'a', folderPath: 'C:\\w\\a', agent: 'claude' },
        { pinId: 'b', folderPath: 'C:\\w\\b', agent: 'claude' },
      ],
      { resultTimeoutMs: 30 },
    );
    b.launching('a');
    b.launched('a', { status: 'launched', slotId: 's-a', requestId: 'r-a' });
    b.launching('b');
    b.launched('b', { status: 'launched', slotId: 's-b', requestId: 'r-b' });
    p.windowHello({ slotId: 's-b' });
    await waitFor(() => winRows(p.snapshot('ko')).map((s) => s.detail).join() === '창이 응답하지 않아요,보고 없음', 'timers');
    assert.deepEqual(winRows(p.snapshot('ko')).map((s) => s.state), ['failed', 'skipped']);
    p.windowResult('r-b', true, 'send; steps 1, sent 1'); // 늦게 온 결과(Antigravity 확장 기다림 등)
    assert.deepEqual(winRows(p.snapshot('ko')).map((s) => s.detail), ['창이 응답하지 않아요', '준비됨']);
    b.end();
    await waitFor(() => readDoc(home)?.done === true, 'done');
    assert.match(readDoc(home)!.error ?? '', /^창 1개는 확인이 필요해요 — 로그: /);
  } finally {
    cleanup();
  }
});

test('batch: end() while windows are still queued/launching (the resume threw) fails them and finishes the run', async () => {
  const { dir: home, cleanup } = tempDir();
  try {
    const p = progressIn(home, [], { language: async () => 'en' });
    const b = p.beginBatch([
      { pinId: 'a', folderPath: 'C:\\w\\a', agent: 'claude' },
      { pinId: 'b', folderPath: 'C:\\w\\b', agent: 'claude' },
    ]);
    b.launching('a');
    b.end();
    await waitFor(() => readDoc(home)?.done === true, 'done');
    assert.deepEqual(
      winRows(readDoc(home)).map((s) => `${s.state}:${s.detail}`),
      ['failed:Failed · not launched', 'failed:Failed · not launched'],
    );
    assert.equal(p.snapshot(), undefined, 'the next launch starts a new run');
  } finally {
    cleanup();
  }
});

test('batch: install rows come first; the window rows share the 12-row cap with a «+N more» row', () => {
  const { dir: home, cleanup } = tempDir();
  try {
    const p = progressIn(home, [], { showDelayMs: 10_000 });
    const t = p.begin();
    t.start('mark42-extension');
    const items = Array.from({ length: 14 }, (_, i) => ({ pinId: `p${i}`, folderPath: `C:\\w\\f${i}`, agent: 'claude' as const }));
    const b = p.beginBatch(items);
    const doc = p.snapshot('ko')!;
    assert.equal(doc.steps.length, 12);
    assert.equal(doc.steps[0]!.id, 'mark42-extension');
    assert.equal(doc.steps[11]!.id, 'window:more');
    assert.equal(doc.steps[11]!.label, '외 4개');
    assert.equal(doc.steps[11]!.state, 'pending');
    t.finish('mark42-extension', 'done');
    t.seal();
    b.end();
  } finally {
    cleanup();
  }
});

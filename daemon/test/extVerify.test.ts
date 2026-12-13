// 갤러리 확장 검증 도우미(extVerify.ts) — 실제 대상 플랫폼 읽기, 시험 설치 결과의 플랫폼·살펴보기 훅
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { RunFn } from '../src/extensions.ts';
import { hashTree, normalizeManifestText, stageInstallAndHash, vsixTargetPlatform } from '../src/extVerify.ts';
import { tempDir } from './helpers.ts';

const manifest = (attrs: string): string => `<?xml version="1.0" encoding="utf-8"?>\n<PackageManifest Version="2.0.0"><Metadata><Identity Language="en-US" Id="chatgpt" Version="26.1209.41427" Publisher="openai"${attrs}/></Metadata></PackageManifest>`;

test('extVerify: vsixTargetPlatform reads the Identity TargetPlatform, universal when absent or no manifest', async () => {
  const { dir, cleanup } = tempDir();
  try {
    assert.equal(await vsixTargetPlatform(dir), 'universal', 'no file');
    writeFileSync(join(dir, '.vsixmanifest'), manifest(' TargetPlatform="win32-x64"'));
    assert.equal(await vsixTargetPlatform(dir), 'win32-x64');
    writeFileSync(join(dir, '.vsixmanifest'), manifest(''));
    assert.equal(await vsixTargetPlatform(dir), 'universal');
    writeFileSync(join(dir, '.vsixmanifest'), `<PackageManifest><Metadata><Identity Id="x" Version="1.0.0"/><Tags>TargetPlatform="darwin-arm64"</Tags></Metadata></PackageManifest>`);
    assert.equal(await vsixTargetPlatform(dir), 'universal', 'only the Identity element counts');
  } finally {
    cleanup();
  }
});

test('extVerify: normalizeManifestText is what hashTree hashes for package.json (no __metadata, sorted keys)', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const raw = JSON.stringify({ version: '1.0.0', name: 'x', __metadata: { installedTimestamp: 1 } });
    writeFileSync(join(dir, 'package.json'), raw);
    const files = await hashTree(dir);
    assert.equal(files['package.json'], createHash('sha256').update(normalizeManifestText(raw)).digest('hex'));
    assert.equal(normalizeManifestText(raw), '{"name":"x","version":"1.0.0"}');
    assert.equal(normalizeManifestText('not json'), 'not json');
  } finally {
    cleanup();
  }
});

test('extVerify: stageInstallAndHash returns the real platform and calls inspect before the staging folder is removed', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const app = join(dir, 'app');
    mkdirSync(join(app, 'resources', 'app', 'out'), { recursive: true });
    writeFileSync(join(app, 'Code.exe'), '');
    writeFileSync(join(app, 'resources', 'app', 'out', 'cli.js'), '');
    const run: RunFn = async (_c, args) => {
      const folder = join(args[args.indexOf('--extensions-dir') + 1]!, 'openai.chatgpt-26.1209.41427');
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'package.json'), JSON.stringify({ publisher: 'openai', name: 'chatgpt', version: '26.1209.41427' }));
      writeFileSync(join(folder, '.vsixmanifest'), manifest(' TargetPlatform="win32-x64"'));
      return { code: 0, output: '' };
    };
    const work = join(dir, 'work');
    let inspected: string[] = [];
    const r = await stageInstallAndHash({
      exe: join(app, 'Code.exe'),
      installArg: 'x.vsix',
      id: 'openai.chatgpt',
      workDir: work,
      env: {},
      run,
      inspect: async (root) => void (inspected = readdirSync(root).sort()),
    });
    assert.deepEqual({ id: r.id, version: r.version, platform: r.platform }, { id: 'openai.chatgpt', version: '26.1209.41427', platform: 'win32-x64' });
    assert.deepEqual(Object.keys(r.files).sort(), ['.vsixmanifest', 'package.json']);
    assert.deepEqual(inspected, ['.vsixmanifest', 'package.json']);
    assert.deepEqual(readdirSync(work), [], 'staging removed afterwards');
  } finally {
    cleanup();
  }
});

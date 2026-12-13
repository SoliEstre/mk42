// THIRD-PARTY-NOTICES.md 만들기(build/scripts/third-party-notices.mjs) — node_modules 경로 해석, npm 라이선스 허용 목록·LICENSE 파일 검사,
// Node.js LICENSE 검사, 통합 창 NuGet·런타임 팩 찾기(가짜 project.assets.json·NuGet 캐시), 커밋된 파일에 이 PC 경로가 없는지.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tempDir } from './helpers.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');

interface Component {
  name: string;
  version: string;
  license: string;
  usedBy?: string[];
  texts: { name: string; text: string }[];
}
interface NoticesModule {
  NOTICES_FILE: string;
  packageDirOf(input: string): string | undefined;
  npmEntry(repo: string, relDir: string, usedBy: Iterable<string>): Component;
  nodeComponent(nodeExe: string, version: string): Component;
  hubComponents(repo: string, nuget: string, o?: { restore?: boolean }): Component[];
  electronComponent(repo: string, upstreamDir?: string): Component;
}
const tpn = (await import(pathToFileURL(join(repo, 'build', 'scripts', 'third-party-notices.mjs')).href)) as NoticesModule;

function put(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

test('packageDirOf: package folder of a metafile input, scoped or not; inputs outside node_modules are ignored', () => {
  assert.equal(tpn.packageDirOf('node_modules/ws/lib/websocket.js'), 'node_modules/ws');
  assert.equal(tpn.packageDirOf('node_modules/@scope/pkg/dist/index.js'), 'node_modules/@scope/pkg');
  assert.equal(tpn.packageDirOf('node_modules/a/node_modules/b/index.js'), 'node_modules/a/node_modules/b');
  assert.equal(tpn.packageDirOf('daemon\\src\\main.ts'), undefined);
  assert.equal(tpn.packageDirOf('packages/protocol/src/index.ts'), undefined);
});

test('npmEntry: MIT package with LICENSE is taken with its full text; missing LICENSE or a license off the allowlist fails', () => {
  const t = tempDir();
  try {
    put(join(t.dir, 'node_modules', 'ok', 'package.json'), JSON.stringify({ name: 'ok', version: '1.2.3', license: 'MIT', repository: { url: 'git+https://example.invalid/ok.git' } }));
    put(join(t.dir, 'node_modules', 'ok', 'LICENSE'), 'MIT License\r\n\r\nCopyright (c) ok\r\n');
    const e = tpn.npmEntry(t.dir, 'node_modules/ok', ['daemon']);
    assert.equal(e.name, 'ok');
    assert.equal(e.version, '1.2.3');
    assert.deepEqual(e.usedBy, ['daemon']);
    assert.equal(e.texts[0]!.text, 'MIT License\n\nCopyright (c) ok');

    put(join(t.dir, 'node_modules', 'nolicense', 'package.json'), JSON.stringify({ name: 'nolicense', version: '1.0.0', license: 'MIT' }));
    assert.throws(() => tpn.npmEntry(t.dir, 'node_modules/nolicense', ['daemon']), /no LICENSE file/);

    put(join(t.dir, 'node_modules', 'gpl', 'package.json'), JSON.stringify({ name: 'gpl', version: '1.0.0', license: 'GPL-3.0' }));
    put(join(t.dir, 'node_modules', 'gpl', 'LICENSE'), 'GPL');
    assert.throws(() => tpn.npmEntry(t.dir, 'node_modules/gpl', ['daemon']), /not on the allowlist/);
  } finally {
    t.cleanup();
  }
});

test('nodeComponent: the LICENSE next to node.exe is required', () => {
  const t = tempDir();
  try {
    assert.throws(() => tpn.nodeComponent(join(t.dir, 'node.exe'), '24.0.0'), /Node\.js LICENSE not found/);
    put(join(t.dir, 'LICENSE'), 'Node.js is licensed for use as follows:');
    assert.equal(tpn.nodeComponent(join(t.dir, 'node.exe'), '24.0.0').texts[0]!.text, 'Node.js is licensed for use as follows:');
  } finally {
    t.cleanup();
  }
});

test('hubComponents: WebView2 and the win-x64 runtime packs come from project.assets.json and the NuGet cache', () => {
  const t = tempDir();
  try {
    const nuget = join(t.dir, 'nuget');
    const assets = {
      libraries: { 'Microsoft.NET.ILLink.Tasks/10.0.1': { type: 'package' }, 'Microsoft.Web.WebView2/1.0.1': { type: 'package' } },
      project: {
        frameworks: {
          net10: {
            downloadDependencies: [
              { name: 'Microsoft.AspNetCore.App.Runtime.win-x64', version: '[10.0.1, 10.0.1]' },
              { name: 'Microsoft.NETCore.App.Runtime.win-x64', version: '[10.0.1, 10.0.1]' },
              { name: 'Microsoft.WindowsDesktop.App.Runtime.win-x64', version: '[10.0.1, 10.0.1]' },
            ],
          },
        },
      },
    };
    put(join(t.dir, 'hub-host', 'src', 'Mark42.Hub', 'obj', 'project.assets.json'), JSON.stringify(assets));
    assert.throws(() => tpn.hubComponents(t.dir, nuget, { restore: false }), /not in the NuGet cache/);
    put(join(nuget, 'microsoft.web.webview2', '1.0.1', 'LICENSE.txt'), 'webview2 license');
    put(join(nuget, 'microsoft.web.webview2', '1.0.1', 'NOTICE.txt'), 'webview2 notice');
    put(join(nuget, 'microsoft.netcore.app.runtime.win-x64', '10.0.1', 'LICENSE.TXT'), 'netcore license');
    put(join(nuget, 'microsoft.netcore.app.runtime.win-x64', '10.0.1', 'THIRD-PARTY-NOTICES.TXT'), 'netcore notices');
    put(join(nuget, 'microsoft.windowsdesktop.app.runtime.win-x64', '10.0.1', 'LICENSE'), 'desktop license');
    const hub = tpn.hubComponents(t.dir, nuget, { restore: false });
    assert.deepEqual(
      hub.map((c) => [c.version, c.texts.map((x) => x.text)]),
      [
        ['1.0.1', ['webview2 license', 'webview2 notice']],
        ['10.0.1', ['netcore license', 'netcore notices']],
        ['10.0.1', ['desktop license']],
      ],
    );
    assert.ok(!hub.some((c) => /AspNetCore|ILLink/i.test(c.name)), 'build tools and the ASP.NET Core pack are not in the hub exe');
  } finally {
    t.cleanup();
  }
});

test('electronComponent: version from build/upstream.json with the MIT text; a different Electron in the upstream work folder fails', () => {
  const t = tempDir();
  try {
    put(join(t.dir, 'build', 'upstream.json'), JSON.stringify({ tag: '1.0.0' }));
    assert.throws(() => tpn.electronComponent(t.dir), /no "electron" version/);
    put(join(t.dir, 'build', 'upstream.json'), JSON.stringify({ tag: '1.0.0', electron: '40.1.2' }));
    const e = tpn.electronComponent(t.dir, join(t.dir, 'missing'));
    assert.equal(e.version, '40.1.2');
    assert.equal(e.license, 'MIT');
    assert.match(e.texts[0]!.text, /^Copyright \(c\) Electron contributors\n[\s\S]*included in all copies or substantial portions of the Software\./);
    put(join(t.dir, 'up', 'package.json'), JSON.stringify({ nativeBuild: { target: '40.1.2' } }));
    assert.equal(tpn.electronComponent(t.dir, join(t.dir, 'up')).version, '40.1.2');
    put(join(t.dir, 'up', 'package.json'), JSON.stringify({ nativeBuild: { target: '41.0.0' } }));
    assert.throws(() => tpn.electronComponent(t.dir, join(t.dir, 'up')), /builds on Electron 41\.0\.0/);
  } finally {
    t.cleanup();
  }
});

test('the committed THIRD-PARTY-NOTICES.md names its sections and carries no local paths', () => {
  const text = readFileSync(join(repo, tpn.NOTICES_FILE), 'utf8');
  for (const h of ['## 1. Code - OSS', '### Electron ', 'Copyright (c) Electron contributors', '## 2. npm packages', '### ws ', '## 3. Node.js runtime', '### Node.js ', 'Microsoft.Web.WebView2', 'Microsoft.NETCore.App', 'Microsoft.WindowsDesktop.App']) {
    assert.ok(text.includes(h), `missing ${h}`);
  }
  assert.doesNotMatch(text, /[A-Z]:[\\/]Users[\\/]|\.nuget[\\/]packages|nvm4w/i);
});

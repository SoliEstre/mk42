// THIRD-PARTY-NOTICES.md 만들기 — Mk42 설치 패키지에 함께 들어가는 남의 구성 요소와 그 라이선스 전문.
//   node build/scripts/third-party-notices.mjs            repo 루트의 THIRD-PARTY-NOTICES.md를 다시 써요(커밋해요)
//   node build/scripts/third-party-notices.mjs --check    다시 만든 내용이 커밋된 파일과 같은지만(다르면 종료 코드 1)
// package.mjs도 collectNotices()로 같은 내용을 만들어 패키지에 넣어요(패키지에 실제로 담는 Node·.NET 판과 늘 맞게).
// 담는 것:
//   1) npm 패키지 — 데몬·설치 엔진·확장·통합 창 화면 번들(esbuild, 각 빌드 설정과 같은 진입점)의 metafile 입력 중 node_modules 아래 것.
//      package.json license가 허용 목록에 없거나 LICENSE 파일이 없으면 실패해요
//   2) Node.js 실행기 — 이 스크립트를 돌리는 node.exe 옆 LICENSE(패키지의 runtime\node.exe가 바로 그 파일이에요)
//   3) 통합 창(mk42-hub.exe, self-contained 단일 파일) — obj/project.assets.json의 NuGet 패키지(WebView2)와 .NET 런타임 팩(NETCore·WindowsDesktop)의
//      LICENSE·THIRD-PARTY-NOTICES를 NuGet 캐시(NUGET_PACKAGES 또는 ~/.nuget/packages)에서. 런타임 팩이 assets에 없으면(RID 없이 dotnet build한 뒤)
//      게시 프로필로 dotnet restore를 한 번 돌려요. 그래도 없으면 실패해요. 런타임 팩 RID는 기본 win-x64, ARM64 패키지는 win-arm64(rid 인자, Build/010)
//   4) Code - OSS·Chromium — 앱 폴더에 이미 들어 있는 ThirdPartyNotices.txt·LICENSES.chromium.html을 가리키기만 해요(수 MB라 복사하지 않음)
//   5) Electron — Code - OSS 빌드가 Electron 배포본의 LICENSE를 앱 폴더에 넣지 않고 LICENSES.chromium.html에도 없어서 MIT 전문을 여기 담아요.
//      판은 build/upstream.json electron. 업스트림 작업 폴더가 있으면 그 package.json nativeBuild.target과 같은지 확인해요(태그를 올리면 같이 올려요)
// 이 PC의 경로(사용자 폴더 등)는 파일에 쓰지 않아요 — 패키지 이름·판·라이선스만.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { upstreamWorkdir } from './paths.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(here, '..', '..');
export const NOTICES_FILE = 'THIRD-PARTY-NOTICES.md';

/** 번들에 들어가도 되는 npm 라이선스(SPDX) */
export const ALLOWED_NPM_LICENSES = new Set(['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD']);

/** 각 번들의 esbuild 설정(daemon/package.json scripts.build·build:setup, extension/build.mjs와 같은 진입점·플랫폼) */
export function bundleSpecs(repo = REPO) {
  return [
    { name: 'daemon (mk42d)', entryPoints: [join(repo, 'daemon', 'src', 'main.ts')], platform: 'node', format: 'esm', target: 'node24' },
    { name: 'setup engine (mk42-setup)', entryPoints: [join(repo, 'daemon', 'src', 'setup', 'main.ts')], platform: 'node', format: 'esm', target: 'node24' },
    { name: 'extension', entryPoints: [join(repo, 'extension', 'src', 'extension.ts')], platform: 'node', format: 'cjs', target: 'node20', external: ['vscode'] },
    { name: 'hub window UI', entryPoints: [join(repo, 'extension', 'hub-ui', 'src', 'main.ts')], platform: 'browser', format: 'iife', target: 'es2022' },
  ];
}

/** metafile 입력 경로 → node_modules 패키지 폴더(repo 기준). node_modules 밖이면 undefined */
export function packageDirOf(input) {
  const p = input.replace(/\\/g, '/');
  const i = p.lastIndexOf('node_modules/');
  if (i < 0) return undefined;
  const rest = p.slice(i + 'node_modules/'.length).split('/');
  const n = rest[0]?.startsWith('@') ? 2 : 1;
  if (rest.length <= n) return undefined;
  return p.slice(0, i) + 'node_modules/' + rest.slice(0, n).join('/');
}

/** 번들마다 실제로 들어간 npm 패키지 폴더 — esbuild metafile(쓰지 않고 분석만) */
export async function bundledPackageDirs(repo = REPO) {
  const { build } = await import('esbuild');
  const dirs = new Map(); // dir → Set(bundle name)
  for (const spec of bundleSpecs(repo)) {
    const { name, ...opts } = spec;
    const r = await build({ ...opts, bundle: true, write: false, metafile: true, logLevel: 'silent', absWorkingDir: repo, outdir: join(repo, '.notices-tmp') });
    for (const input of Object.keys(r.metafile.inputs)) {
      const d = packageDirOf(input);
      if (!d) continue;
      if (!dirs.has(d)) dirs.set(d, new Set());
      dirs.get(d).add(name);
    }
  }
  return dirs;
}

const LICENSE_FILE = /^(LICEN[CS]E|COPYING)(\.(md|txt))?$/i;
const NOTICE_FILE = /^NOTICE(\.(md|txt))?$/i;

function readText(file) {
  return readFileSync(file, 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n').trimEnd();
}

/** 폴더 안 라이선스·고지 파일(이름순) */
function legalFiles(dir) {
  const names = readdirSync(dir).sort();
  return {
    licenses: names.filter((n) => LICENSE_FILE.test(n)).map((n) => ({ name: n, text: readText(join(dir, n)) })),
    notices: names.filter((n) => NOTICE_FILE.test(n)).map((n) => ({ name: n, text: readText(join(dir, n)) })),
  };
}

/** npm 패키지 → { name, version, license, usedBy, texts } — 허용 목록·LICENSE 파일 검사 */
export function npmEntry(repo, relDir, usedBy) {
  const dir = join(repo, ...relDir.split('/'));
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const license = typeof pkg.license === 'string' ? pkg.license : pkg.license?.type;
  if (!license || !ALLOWED_NPM_LICENSES.has(license)) throw new Error(`npm package ${pkg.name}@${pkg.version}: license ${JSON.stringify(license)} is not on the allowlist (${[...ALLOWED_NPM_LICENSES].join(', ')})`);
  const { licenses, notices } = legalFiles(dir);
  if (licenses.length === 0) throw new Error(`npm package ${pkg.name}@${pkg.version}: no LICENSE file`);
  const repoUrl = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
  return { name: pkg.name, version: pkg.version, license, usedBy: [...usedBy].sort(), source: repoUrl ?? pkg.homepage, texts: [...licenses, ...notices] };
}

export function nugetRoot(env = process.env) {
  return env.NUGET_PACKAGES || join(homedir(), '.nuget', 'packages');
}

/** 통합 창이 담는 NuGet 패키지·런타임 팩(project.assets.json) — WebView2, NETCore·WindowsDesktop 런타임, Windows SDK 투영 */
export function hubComponents(repo = REPO, nuget = nugetRoot(), { restore = true, rid = 'win-x64' } = {}) {
  if (!/^win-(x64|arm64)$/.test(rid)) throw new Error(`unsupported hub runtime id ${rid}`);
  const project = join(repo, 'hub-host', 'src', 'Mark42.Hub');
  const assetsFile = join(project, 'obj', 'project.assets.json');
  const hasRuntimePacks = () => existsSync(assetsFile) && new RegExp(`Microsoft\\.NETCore\\.App\\.Runtime\\.${rid}`, 'i').test(readFileSync(assetsFile, 'utf8'));
  // self-contained 게시(<rid>)의 restore여야 런타임 팩 판이 assets에 있어요(게시 프로필 이름 = RID)
  if (restore && !hasRuntimePacks()) execFileSync('dotnet', ['restore', project, `-p:PublishProfile=${rid}`], { stdio: ['ignore', 'ignore', 'inherit'] });
  if (!existsSync(assetsFile)) throw new Error(`hub-host/src/Mark42.Hub/obj/project.assets.json not found — run dotnet restore hub-host/src/Mark42.Hub -p:PublishProfile=${rid} first`);
  const assets = JSON.parse(readFileSync(assetsFile, 'utf8'));
  const out = [];
  const pkgDir = (id, version) => {
    const d = join(nuget, id.toLowerCase(), version);
    if (!existsSync(d)) throw new Error(`NuGet package ${id} ${version} not in the NuGet cache — run dotnet restore hub-host/src/Mark42.Hub first`);
    return d;
  };
  const files = (d, names) =>
    names.map((n) => {
      const hit = readdirSync(d).find((f) => f.toLowerCase() === n.toLowerCase());
      if (!hit) throw new Error(`${n} missing in NuGet package folder ${d.split(sep).slice(-2).join('/')}`);
      return { name: hit, text: readText(join(d, hit)) };
    });
  // 패키지 참조(빌드 도구 ILLink는 exe에 들어가지 않아요)
  for (const key of Object.keys(assets.libraries ?? {})) {
    const [id, version] = key.split('/');
    if (assets.libraries[key].type !== 'package' || /^Microsoft\.NET\.ILLink\.Tasks$/i.test(id)) continue;
    if (/^Microsoft\.Web\.WebView2$/i.test(id)) {
      out.push({ name: 'Microsoft Edge WebView2 SDK (Microsoft.Web.WebView2)', version, license: 'BSD-3-Clause-style (Microsoft)', source: 'https://www.nuget.org/packages/Microsoft.Web.WebView2', texts: files(pkgDir(id, version), ['LICENSE.txt', 'NOTICE.txt']) });
    } else {
      throw new Error(`hub-host references NuGet package ${id} ${version} — add its license to build/scripts/third-party-notices.mjs`);
    }
  }
  // self-contained 런타임 팩(downloadDependencies). ASP.NET Core 팩은 WinForms exe에 들어가지 않아요
  const deps = Object.values(assets.project?.frameworks ?? {}).flatMap((f) => f.downloadDependencies ?? []);
  const versionOf = (name) => {
    const d = deps.find((x) => x.name.toLowerCase() === name.toLowerCase());
    return d ? /\[([^,\]]+)/.exec(d.version)?.[1] : undefined;
  };
  const netcore = versionOf(`Microsoft.NETCore.App.Runtime.${rid}`);
  const desktop = versionOf(`Microsoft.WindowsDesktop.App.Runtime.${rid}`);
  if (!netcore || !desktop) throw new Error(`project.assets.json has no ${rid} runtime packs — restore with the ${rid} publish profile (dotnet restore -p:PublishProfile=${rid})`);
  out.push({ name: '.NET runtime (Microsoft.NETCore.App)', version: netcore, license: 'MIT', source: 'https://github.com/dotnet/runtime', texts: files(pkgDir(`Microsoft.NETCore.App.Runtime.${rid}`, netcore), ['LICENSE.TXT', 'THIRD-PARTY-NOTICES.TXT']) });
  out.push({ name: 'Windows Desktop runtime / Windows Forms (Microsoft.WindowsDesktop.App)', version: desktop, license: 'MIT', source: 'https://github.com/dotnet/windowsdesktop', texts: files(pkgDir(`Microsoft.WindowsDesktop.App.Runtime.${rid}`, desktop), ['LICENSE']) });
  const sdkRef = versionOf('Microsoft.Windows.SDK.NET.Ref');
  if (sdkRef) {
    out.push({
      name: 'Windows SDK .NET projection (Microsoft.Windows.SDK.NET.Ref — Microsoft.Windows.SDK.NET.dll, WinRT.Runtime.dll)',
      version: sdkRef,
      license: 'Microsoft Windows SDK license; WinRT.Runtime (C#/WinRT) MIT',
      source: 'https://aka.ms/WinSDKLicenseURL · https://github.com/microsoft/CsWinRT',
      texts: [],
    });
  }
  return out;
}

/** Node.js 실행기 LICENSE(node.exe 옆) */
export function nodeComponent(nodeExe = process.execPath, version = process.versions.node) {
  const file = join(dirname(nodeExe), 'LICENSE');
  if (!existsSync(file)) throw new Error(`Node.js LICENSE not found next to ${nodeExe} — the bundled runtime must ship with its license`);
  return { name: 'Node.js', version, license: 'MIT (with the licenses of its bundled components)', source: 'https://github.com/nodejs/node', texts: [{ name: 'LICENSE', text: readText(file) }] };
}

/** Electron 배포본(electron-v<판>-win32-x64.zip)의 LICENSE 전문 — 판이 바뀌어도 같은 글이에요 */
export const ELECTRON_LICENSE = `Copyright (c) Electron contributors
Copyright (c) 2013-2020 GitHub Inc.

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;

/** Electron — 판은 build/upstream.json electron. upstreamDir에 package.json이 있으면 nativeBuild.target과 맞춰 봐요 */
export function electronComponent(repo = REPO, upstreamDir = undefined) {
  const version = JSON.parse(readFileSync(join(repo, 'build', 'upstream.json'), 'utf8')).electron;
  if (!version) throw new Error('build/upstream.json has no "electron" version');
  const upstreamPkg = upstreamDir ? join(upstreamDir, 'package.json') : undefined;
  if (upstreamPkg && existsSync(upstreamPkg)) {
    const target = JSON.parse(readFileSync(upstreamPkg, 'utf8')).nativeBuild?.target;
    if (target && target !== version) throw new Error(`build/upstream.json electron is ${version} but the upstream work folder builds on Electron ${target} — update build/upstream.json`);
  }
  return { name: 'Electron', version, license: 'MIT', source: 'https://github.com/electron/electron', texts: [{ name: 'LICENSE', text: ELECTRON_LICENSE }] };
}

/** 본문 안 가장 긴 백틱 줄보다 긴 펜스 */
function fenceFor(text) {
  let longest = 2;
  for (const m of text.matchAll(/`{3,}/g)) longest = Math.max(longest, m[0].length);
  return '`'.repeat(longest + 1);
}

function section(c) {
  const lines = [`### ${c.name} ${c.version}`, '', `- License: ${c.license}`];
  if (c.source) lines.push(`- Source: ${String(c.source).replace(/^git\+/, '')}`);
  if (c.usedBy) lines.push(`- Bundled into: ${c.usedBy.join(', ')}`);
  lines.push('');
  for (const t of c.texts) {
    const f = fenceFor(t.text);
    lines.push(`${t.name}:`, '', `${f}text`, t.text, f, '');
  }
  return lines.join('\n');
}

/** THIRD-PARTY-NOTICES.md 내용 */
export async function collectNotices({ repo = REPO, nodeExe = process.execPath, nodeVersion = process.versions.node, nuget = nugetRoot(), upstreamDir = upstreamWorkdir(), rid = 'win-x64' } = {}) {
  const electron = electronComponent(repo, upstreamDir);
  const dirs = await bundledPackageDirs(repo);
  const npm = [...dirs.entries()].map(([d, used]) => npmEntry(repo, d, used)).sort((a, b) => a.name.localeCompare(b.name));
  const node = nodeComponent(nodeExe, nodeVersion);
  const hub = hubComponents(repo, nuget, { rid });
  const out = [
    '# Third-party notices',
    '',
    'Mk42 is licensed under the Apache License, Version 2.0 (see `LICENSE` and `NOTICE`).',
    'A Mk42 installation also contains the third-party software listed below, each under its own license.',
    `This file is generated by \`node build/scripts/third-party-notices.mjs\` — do not edit it by hand.`,
    '',
    '## 1. Code - OSS, Electron and Chromium (the Mk42 app)',
    '',
    'The Mk42 app (`app\\Mk42-<version>\\Mk42.exe`) is built from Code - OSS (https://github.com/microsoft/vscode, MIT License,',
    'Copyright (c) Microsoft Corporation) on Electron and Chromium. These notices ship inside the app folder:',
    '',
    '- `app\\Mk42-<version>\\resources\\app\\LICENSE.txt` — the Code - OSS license',
    '- `app\\Mk42-<version>\\resources\\app\\ThirdPartyNotices.txt` — the third-party components of Code - OSS',
    '- `app\\Mk42-<version>\\LICENSES.chromium.html` — Chromium and its components',
    '',
    'The Electron license is below. The Mk42 changes to Code - OSS are in `build/patches` of the Mk42 source.',
    '',
    section(electron),
    '## 2. npm packages bundled into the Mk42 daemon, setup engine, extension and hub window',
    '',
    ...(npm.length ? npm.map(section) : ['(none)', '']),
    '## 3. Node.js runtime',
    '',
    'Mk42 runs its daemon and setup engine on a bundled copy of Node.js (`runtime\\node-<version>\\node.exe`).',
    '',
    section(node),
    '## 4. Mk42 hub window (mk42-hub.exe)',
    '',
    'The hub window is a self-contained .NET application. It contains the .NET runtime, Windows Forms and the Microsoft Edge WebView2 SDK.',
    'It uses the Microsoft Edge WebView2 Runtime that is installed with Windows; that runtime is not part of Mk42.',
    '',
    ...hub.map(section),
    '## 5. Agent extensions',
    '',
    'Mk42 does not include the Claude Code, Codex or Antigravity extensions or their command-line tools. They are installed into',
    "Mk42's own extensions folder from Open VSX, or from a VSIX file you provide, and are subject to the terms of their publishers.",
    '',
  ];
  return out.join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const text = await collectNotices();
  const file = join(REPO, NOTICES_FILE);
  const old = existsSync(file) ? readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : undefined;
  if (process.argv.includes('--check')) {
    console.log(old === text ? `${NOTICES_FILE}: up to date` : `${NOTICES_FILE}: OUT OF DATE — run node build/scripts/third-party-notices.mjs`);
    process.exit(old === text ? 0 : 1);
  }
  if (old === text) console.log(`${NOTICES_FILE}: unchanged`);
  else {
    writeFileSync(file, text);
    console.log(`${NOTICES_FILE}: written (${(Buffer.byteLength(text) / 1024).toFixed(0)} KB)`);
  }
}

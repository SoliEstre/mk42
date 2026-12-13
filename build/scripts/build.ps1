# Mark42 패치 빌드(PM/005 §4): 업스트림 작업 폴더에 Mark42를 적용하고 Windows 앱 폴더를 만들어요.
#   powershell -File build\scripts\build.ps1 [-Arch x64|arm64] [-SkipInstall]
# 결과: <workdir 부모>\VSCode-win32-<arch> (Mk42.exe). 설치기·서명·CLI는 만들지 않아요. 패키지 설치는 업스트림이 pnpm이면 corepack pnpm, 아니면 npm ci.
# 스펙터 완화 라이브러리가 있는 Build Tools 개발자 셸에서 돌려요(Community 설치에는 없어서 node-gyp가 MSB8040으로 실패 — 2026-10-27).
# 이 파일은 BOM 있는 UTF-8이어야 해요 — Windows PowerShell 5.1은 BOM이 없으면 ANSI(CP949)로 읽어서 한국어로 끝나는 주석이 다음 줄을 삼킬 수 있어요(2026-12-13).
# 오류 문구는 ASCII로 둬요(콘솔 코드 페이지와 상관없이 읽히게).
# -Arch arm64(시험판, Build/010): 업스트림 제품 빌드처럼 x64 PC에서 교차 빌드해요 — npm_config_arch=arm64로 설치(네이티브 모듈을 arm64로),
#   gulp vscode-win32-arm64-min. node_modules가 아키텍처마다 달라서 작업 폴더 옆 git worktree(<작업 폴더>-arm64, MK42_UPSTREAM_DIR_ARM64로
#   바꿔요)에서 빌드해요 — x64 작업 폴더·VSCode-win32-x64는 그대로예요. VS에 «MSVC ARM64/ARM64EC build tools»·«MSVC ARM64/ARM64EC
#   Spectre-mitigated libs» 개별 구성 요소가 있어야 해요.
param(
    [ValidateSet('x64', 'arm64')][string]$Arch = 'x64',
    [switch]$SkipInstall
)
$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$upstream = Get-Content (Join-Path $here '..\upstream.json') -Raw | ConvertFrom-Json
# 작업 폴더: MK42_UPSTREAM_DIR → build\internal\upstream.local.json(판 덧층) → upstream.json workdir(repo 루트 기준, paths.mjs와 같은 규칙)
$local = Join-Path $here '..\internal\upstream.local.json'
$work = if ($env:MK42_UPSTREAM_DIR) { $env:MK42_UPSTREAM_DIR } elseif (Test-Path $local) { (Get-Content $local -Raw | ConvertFrom-Json).workdir } else { $upstream.workdir }
if (-not [System.IO.Path]::IsPathRooted($work)) { $work = [System.IO.Path]::GetFullPath((Join-Path (Join-Path $here '..\..') $work)) }

# arm64: 같은 저장소의 worktree(paths.mjs upstreamWorkdirFor와 같은 규칙). 없으면 아래(빌드 도구 확인 뒤)에서 고정 커밋으로 만들어요
if ($Arch -eq 'arm64') {
    $baseWork = $work
    $work = if ($env:MK42_UPSTREAM_DIR_ARM64) { $env:MK42_UPSTREAM_DIR_ARM64 } else { "$baseWork-arm64" }
    if (-not [System.IO.Path]::IsPathRooted($work)) { $work = [System.IO.Path]::GetFullPath((Join-Path (Join-Path $here '..\..') $work)) }
}
$outName = "VSCode-win32-$Arch"
$gulpTask = "vscode-win32-$Arch-min"

# 스펙터 라이브러리가 있는 VS(Build Tools 2026·2022 등)를 vswhere로 찾아요 — PC마다 판이 달라요(옛 PC 2026, 새 PC 2022)
# arm64는 x64 스펙터(빌드 도구용 build\ 네이티브 모듈은 이 PC 아키텍처로) + ARM64 빌드 도구 + ARM64 스펙터가 다 있어야 해요
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$requires = @('Microsoft.VisualStudio.Component.VC.Runtimes.x86.x64.Spectre')
$missingHelp = "'MSVC x64/x86 Spectre-mitigated libs' (Microsoft.VisualStudio.Component.VC.Runtimes.x86.x64.Spectre)"
if ($Arch -eq 'arm64') {
    $requires += 'Microsoft.VisualStudio.Component.VC.Tools.ARM64', 'Microsoft.VisualStudio.Component.VC.Runtimes.ARM64.Spectre'
    $missingHelp = "$missingHelp, 'MSVC ARM64/ARM64EC build tools (Latest)' (Microsoft.VisualStudio.Component.VC.Tools.ARM64) and 'MSVC ARM64/ARM64EC Spectre-mitigated libs (Latest)' (Microsoft.VisualStudio.Component.VC.Runtimes.ARM64.Spectre)"
}
if (-not $env:VCINSTALLDIR) {
    $vs = & $vswhere -products * -latest -requires @requires -property installationPath
    if (-not $vs) { throw "no Visual Studio with $missingHelp - add these individual components in the VS Installer (Modify > Individual components)" }
    & (Join-Path $vs 'Common7\Tools\Launch-VsDevShell.ps1') -Arch amd64 -HostArch amd64 -SkipAutomaticLocation | Out-Null
} elseif ($Arch -eq 'arm64') {
    # 이미 개발자 셸이면 그 VS에 ARM64 구성 요소가 있는지만 봐요(node-gyp는 VCINSTALLDIR의 VS를 써요)
    $ok = @(& $vswhere -products * -requires @requires -property installationPath) | Where-Object { $_ -and $env:VCINSTALLDIR.StartsWith($_, [System.StringComparison]::OrdinalIgnoreCase) }
    if (-not $ok) { throw "the Visual Studio of this developer shell ($env:VCINSTALLDIR) lacks $missingHelp - add them in the VS Installer, or run from a plain PowerShell" }
}

# arm64 worktree — 도구 확인 뒤에 만들어요(도구가 없으면 아무것도 바꾸지 않고 멈추게). 업스트림 태그를 올리면 지우고 다시 만들어요(Build/010)
if ($Arch -eq 'arm64' -and -not (Test-Path (Join-Path $work '.git'))) {
    if (Test-Path $work) { throw "$work exists but is not a git checkout - remove it, or set MK42_UPSTREAM_DIR_ARM64" }
    Write-Host "arm64 worktree: git -C $baseWork worktree add --detach $work $($upstream.commit)"
    git -C $baseWork worktree add --detach $work $upstream.commit
    if ($LASTEXITCODE -ne 0) { throw "git worktree add failed ($work)" }
}

# apply.mjs는 MK42_UPSTREAM_DIR의 작업 폴더에 적용해요 — arm64는 worktree로 잠깐 바꿨다가 되돌려요(같은 셸의 다음 x64 빌드가 worktree를 쓰지 않게)
$savedUpstreamDir = $env:MK42_UPSTREAM_DIR
try {
    $env:MK42_UPSTREAM_DIR = $work
    node (Join-Path $here 'apply.mjs')
    if ($LASTEXITCODE -ne 0) { throw 'apply failed' }
}
finally { $env:MK42_UPSTREAM_DIR = $savedUpstreamDir }

# product.json commit: upstream reads .git, which is a file (not a folder) in the arm64 worktree, so the value went missing. Pass the pinned commit explicitly
$env:BUILD_SOURCEVERSION = $upstream.commit
$env:ELECTRON_SKIP_BINARY_DOWNLOAD = '1'
$env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = '1'
$env:FOUNDRY_LOCAL_SKIP_INSTALL = '1'
# 업스트림과 같이: 루트·extensions 네이티브 모듈은 npm_config_arch로, build\ 도구 모듈은 이 PC 아키텍처로(build\.pnpmfile.mjs hostArch)
$env:npm_config_arch = $Arch
Push-Location $work
try {
    # 업스트림 1.146부터 pnpm(package.json packageManager, pnpm-lock.yaml) — corepack이 그 판을 받아 써요. 그 전 판은 npm(package-lock.json)
    $usePnpm = Test-Path (Join-Path $work 'pnpm-lock.yaml')
    if ($usePnpm) { $env:COREPACK_ENABLE_DOWNLOAD_PROMPT = '0' }
    if (-not $SkipInstall) {
        if ($usePnpm) { corepack pnpm install --frozen-lockfile --config.confirmModulesPurge=false } else { npm ci }
        if ($LASTEXITCODE -ne 0) { throw 'package install failed' }
    }
    # 메모리를 넉넉히(번들 단계)
    $env:NODE_OPTIONS = '--max-old-space-size=16384'
    $started = Get-Date
    if ($usePnpm) { corepack pnpm run gulp $gulpTask } else { npm run gulp $gulpTask }
    if ($LASTEXITCODE -ne 0) {
        # 마지막 단계(컴파일 캐시)만 가끔 경합으로 실패해요 — 묶기가 이번에 끝났으면(main.js가 새것) 그 단계만 다시.
        # 업스트림은 win32에서 x64만 컴파일 캐시를 만들어요(nodeCompileCache.ts) — arm64는 그 단계가 없어서 실패면 실패예요
        $mainJs = Join-Path (Split-Path -Parent $work) "$outName\resources\app\out\main.js"
        if ($Arch -ne 'x64' -or -not ((Test-Path $mainJs) -and (Get-Item $mainJs).LastWriteTime -gt $started)) { throw "gulp $gulpTask failed" }
        Write-Host 'gulp failed after packaging: retrying the Node.js compile cache step'
        node (Join-Path $here 'compile-cache-retry.mjs') $work
        if ($LASTEXITCODE -ne 0) { throw "gulp $gulpTask failed (compile cache)" }
    }
}
finally { Pop-Location }

$out = Join-Path (Split-Path -Parent $work) $outName
# 뺀 기본 확장(ipynb·notebook-renderers·simple-browser 등)의 화면 빌드 찌꺼기 — package.json 없는 폴더는 VS Code가 무시하지만 치워요
Get-ChildItem (Join-Path $out 'resources\app\extensions') -Directory |
    Where-Object { $_.Name -ne 'node_modules' -and -not (Test-Path (Join-Path $_.FullName 'package.json')) } |
    ForEach-Object { Write-Host "remove leftover extensions\$($_.Name)"; Remove-Item -Recurse -Force $_.FullName }
$exe = Join-Path $out 'Mk42.exe'
if (-not (Test-Path $exe)) { throw "Mk42.exe not found in $out" }
(Get-Item $exe).VersionInfo | Select-Object FileDescription, ProductName, CompanyName, ProductVersion | Format-List
# 앱 폴더의 실행 파일·네이티브 모듈이 모두 그 아키텍처인지(AnyCPU .NET dll 빼고) — 기기 시험 없는 arm64는 여기서 먼저 막아요
node (Join-Path $here 'arch.mjs') check-app $out $Arch
if ($LASTEXITCODE -ne 0) { throw "$outName has executables of another architecture (see above)" }
Write-Host "app: $out ($Arch)"

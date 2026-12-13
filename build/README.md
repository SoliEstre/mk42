# build — Mark42 패치 빌드 (단계 5)

**Mark42 앱(`Mk42.exe`)**을 업스트림 Code - OSS에서 만들어요. 결정 D7·D21·D41·D47.

| 파일 | 내용 |
|---|---|
| `upstream.json` | 고정한 업스트림 태그·커밋·Electron 판(THIRD-PARTY-NOTICES의 Electron 항목, 작업 폴더 `package.json`의 `nativeBuild.target`과 맞춰 봐요), 작업 폴더(기본 repo 옆 `../mk42-build/vscode` — 공백 없는 경로로. `MK42_UPSTREAM_DIR`로 바꿔요, 규칙은 `scripts/paths.mjs`) |
| `product.overlay.json` | `product.json`에 합치는 값 — 이름(`Mk42.exe`·«Mark42»), 데이터 폴더 `.mk42`, `mark42://`, Open VSX, Codex API 제안 허용, `quality: stable`, 내장 Copilot 계정 무력화. `null`은 키 지우기 |
| `patches/*.patch` | 업스트림 소스 패치(아래) |
| `scripts/apply.mjs` | 작업 폴더 확인 → 패치 적용(이미 적용된 건 건너뜀) → overlay 합치기 → Mk42 아이콘. `--check`는 상태만 |
| `scripts/build.ps1` | Build Tools 개발자 셸 → apply → 패키지 설치(업스트림이 pnpm이면 `corepack pnpm install --frozen-lockfile`, 1.145 이하는 `npm ci`) → `gulp vscode-win32-<arch>-min` → `<작업 폴더의 부모>\VSCode-win32-<arch>\Mk42.exe` → 앱 폴더 PE 아키텍처 확인. `-Arch x64\|arm64`(기본 x64, arm64는 아래 «Windows ARM64 (시험판)»), `-SkipInstall`은 설치 건너뛰기. BOM 있는 UTF-8로 둬요(Windows PowerShell 5.1) |
| `scripts/install.ps1` | (개발용) 빌드한 앱을 `%LOCALAPPDATA%\Mark42\app\Mk42-<태그>-<커밋>`에 복사만 |
| `scripts/package.mjs` | **설치 패키지** — 아래 «설치 패키지» |
| `scripts/arch.mjs` | 아키텍처(x64·arm64) 도우미 — `--arch` 해석, 이름(앱 폴더·패키지·설치 파일·버전 폴더), PE 머신 형식 확인(`node build/scripts/arch.mjs check-app <앱 폴더> <arch>`), Node win-arm64 실행기 받기(SHASUMS256.txt 확인), ISCC `/DArch`. 시험 `daemon/test/buildArch.test.ts` |
| `installer/mk42.iss` | 설치 마법사(Inno Setup 6) — `package.mjs --exe`가 컴파일 |
| `scripts/third-party-notices.mjs` | repo 루트 `THIRD-PARTY-NOTICES.md` 만들기(`--check`는 확인만) — 번들된 npm 패키지(esbuild metafile)·Node.js·통합 창의 .NET 런타임·WebView2 SDK 라이선스 전문, Code - OSS·Electron·Chromium 고지 위치. 의존성이나 Node·.NET 판이 바뀌면 다시 돌려 커밋해요 |

## 패치 `0001-mark42-core.patch`

| 바꾼 곳 | 내용 |
|---|---|
| `build/lib/electron.ts`, `build/gulpfile.vscode.ts` rcedit | 실행 파일 버전 정보의 회사·저작권을 Mark42로(설명·제품 이름은 `nameLong` = «Mark42» → 작업 관리자 표시) |
| `build/gulpfile.vscode.ts` | 내장 Copilot Chat 확장 빌드·copilot 셸 심·ripgrep 심 빼기, `quality: stable`이어도 `win32ContextMenu`가 없으면 AppX 건너뛰기 |
| `build/lib/extensions.ts` | 쓰지 않는 기본 확장 빼기: microsoft-authentication, tunnel-forwarding, grunt, gulp, jake, ipynb, notebook-renderers, debug-server-ready, debug-auto-launch, simple-browser, extension-editing, terminal-suggest |
| `agentHostEnablementService.ts` | Agent Host 끄기(D21 — copilot-runtime.exe·agentHost 프로세스 없음) |
| `windowsMainService.ts` | Agents 창 열기 막기(Mk42) |
| `extensionManagementService.ts` + 기본값 `extensions.verifySignature: false` | Code - OSS에는 Microsoft 서명 검사 모듈이 없어서 갤러리(Open VSX) 설치가 모두 «Signature verification was not executed»로 실패 → 서명 검사 기본 끔(VSCodium과 같음, 사용자 결정 2026-10-27). 설정에서 켤 수는 있어요 |
| `src/vs/code/electron-main/main.ts` `claimInstance` | 다른 판 main이 같은 `--user-data-dir`로 떠 있으면(Windows `\\.\pipe\<스코프>-<판>-main-sock` 목록, 연결하지 않음) 자기 파이프를 놓고 안내 대화 상자를 띄운 뒤 끝내요 — 한 프로필에 main 둘이면 웹뷰가 모두 실패해서(교훈 012). 같은 user-data 경로로 뜨는 실행만 막아요(데몬·판을 지정한 실행·같은 `--user-data-dir`). `mark42://` 처리기와 손 실행은 `--user-data-dir` 없이 `%APPDATA%/Mk42`로 떠서 데몬 프로필(`~/.mk42/user-data`)과 스코프가 달라 여기 걸리지 않아요(다른 프로필이라 웹뷰 충돌도 없음). 두 판이 같은 순간에 뜨면 둘 다 물러설 수 있어요(다시 열면 돼요) |
| `src/vs/mark42/common/mark42Defaults.ts` (+ `main.ts`·`workbench.desktop.main.ts`에서 import) | 기본값: 내장 AI·Agent Host 끔, 텔레메트리·실험·업데이트 끔, 창 복원은 데몬이, 시작 화면·팁·추천 끔 |
| `src/vs/workbench/contrib/mark42/browser/mark42Views.contribution.ts` | Mark42 확장 보기를 에이전트 확장 컨테이너(Claude·Codex 보조 사이드바)에 놓기 — 프로필마다 보기별로 한 번(`mark42.tasksViewOnTop.v2.<id>`) 위에서부터 «EG»(`mark42.eg.*`, EG 폴더에서만 보임)·«작업»·«실행», 그 뒤엔 사용자 배치 존중(이미 «작업»·«실행»을 놓은 프로필은 «EG»만 맨 위로 한 번). 숨은 «EG»가 맨 앞이면 «작업»은 그 바로 뒤(모델)·맨 앞(창). `mark42.views.resetAgentLayout`(보기 제목 메뉴 `^mark42\.(eg\|tasks\|runs)\.`, «작업» 높이는 id로), `mark42.views.fitHeight`(보기별 자동 맞춤 — Claude·Codex·Antigravity의 «EG»·«작업»·«실행», 기본 켬, 프로필마다 끈 것만 `mark42.views.autoFitOff.<id>`로 저장. 사용자가 sash 끌기·더블클릭으로 크기를 바꾼 보기를 끔 — paneview root DOM(capture)에서 끌기 전후 크기를 견줘서, 최소 크기인 옆 창 너머로 밀린 먼 보기도 잡고 끌지 않은 클릭은 무시, paneview 방향이 뒤집혀도 계속 잡혀요(DOM으로 못 본 끌기는 `onDidSashChange`에서 sash 바깥쪽 최소 크기 창들을 지나 첫 최소 아닌 창까지 끔). 끄는 동안·가로 paneview에선 맞추지 않음, 보기 «…» 메뉴 체크 «영역 자동 맞춤»(`mark42.views.toggleAutoFit.<id>`, 체크는 컨텍스트 키 `mark42.views.autoFitOff`)로 켜고 끔, 배치 되돌리기는 그 창 종류 것을 다시 켬. 끈 보기 크기만큼 «합쳐서 반»에서 빼요. «EG» 창 최소 본문 24px — 기본 120px이면 한 줄 띠가 줄지 못해요. 창을 만들 때부터 넣는 건 아래 `viewPaneContainer.ts`, 여기선 대비로 다시 넣어요), `mark42.views.setTitleLabel`. Antigravity 창은 Mk42 자체 컨테이너라 package.json 순서 |
| `src/vs/workbench/browser/parts/views/viewPaneContainer.ts` `onDidAddViewDescriptors` | `mark42.eg.*` 창을 만들 때 `minimumBodySize: 24`(`mark42Views.contribution.ts`의 `EG_MIN_BODY_PX`와 같은 값) — 창 다시 불러오기 뒤 처음 크기 복원(`restoreViewSizes`)이 기본 최소 120px(+머리 22px)에 걸려 자동 맞춤을 끈 «EG»의 142px보다 낮은 크기를 잃지 않게 |

패치를 고칠 때는 작업 폴더에서 고친 뒤 `git add -N <새 파일>; git diff -- . ':!product.json' ':!resources/win32/code.ico' ':!src/vs/workbench/browser/media/code-icon.svg' > <repo>\build\patches\0001-mark42-core.patch`로 다시 뽑아요(아이콘 두 개는 `apply.mjs`가 복사해요).

## 설치 패키지 (`scripts/package.mjs`, D51)

다른 PC(또는 이 PC)에 Mk42 전체(앱·데몬·통합 창·확장·Node 실행기)를 설치하는 폴더를 만들고, 원하면 **설치 마법사 exe**(`--exe`)·zip도 만들어요.

```powershell
node build\scripts\package.mjs [--arch x64|arm64] [--app <Mk42 앱 폴더>] [--app-version <태그-커밋>] [--out <폴더>] [--exe] [--zip] [--skip-build]
# → <작업 폴더의 부모>\dist\Mk42-<YYYY.MMDD.HHmmss>[-arm64]\  (--exe이면 옆에 Mk42-Setup-<버전>[-arm64].exe, --zip이면 .zip)
```

- **설치 마법사**(`installer/mk42.iss`, Inno Setup 6 — `winget install JRSoftware.InnoSetup --scope user`, 또는 `ISCC` 환경 변수): 패키지 폴더를 lzma2로 통째로 담아요. «설치»를 누르면 준비 단계에서 임시 폴더에 풀고 같은 설치 엔진을 돌려요(엔진이 실패하면 거기서 멈춰 제거 항목도 남지 않아요). 관리자 권한 없이 사용자 계정에만, 설치 위치는 home으로 정해져 있고, «로그온할 때 자동 실행» 선택·끝 화면 «통합 창 열기»가 있어요. «설정 → 앱»의 제거는 엔진 `uninstall`(아래)을 돌려요. 창을 닫는 Inno 기본 동작은 꺼요.
- 시험 빌드: ISCC에 `/DTest`를 주면 제거 항목 ID·이름이 다르고 압축하지 않아요. 설치 위치는 `/MK42HOME=<dir>`, 엔진 인자는 `/MK42ARGS="…"`(예: `--mk42-data <dir> --no-shortcut`), 조용히는 `/VERYSILENT /SUPPRESSMSGBOXES /TASKS=""`.

- 앱은 기본으로 **이 PC 데몬이 지금 쓰는 Mark42 앱 폴더**(registry.json)를 넣어요. 새 빌드를 넣으려면 `build.ps1` → `install.ps1` 뒤 그 폴더를 `--app`으로.
- 데몬·확장은 빌드해서(`npm run build`, `npm run package -w extension`), 통합 창 exe는 임시 폴더로 `dotnet publish`(게시 프로필 `win-<arch>`)해서 넣어요. Node 실행기는 x64면 이 스크립트를 돌리는 `node.exe`(24 이상), arm64면 아래.
- 담기 전에 `Mk42.exe`·`node.exe`·`mk42-hub.exe`의 PE 머신 형식(x64 `0x8664`, arm64 `0xAA64`)과 앱 폴더의 `.exe`·`.dll`·`.node`가 모두 그 아키텍처인지 확인해요(AnyCPU .NET dll은 빼요). 하나라도 다르면 실패해요. `manifest.json`에 `arch`를 적어요.
- 법적 고지·개인정보 안내: 패키지 루트와 `daemon\legal\`(설치 엔진이 `<home>\daemon\<버전>\legal\`에)에 `LICENSE.txt`·`NOTICE.txt`·`THIRD-PARTY-NOTICES.md`(지금 담는 Node·.NET 판으로 다시 만들어요 — 커밋된 파일과 다르면 경고)·`PRIVACY.md`·`PRIVACY.ko.md`. 설치 마법사는 LICENSE를 라이선스 화면으로, PRIVACY를 일반 글로 바꾼 `setup\privacy.<en|ko>.txt`를 설치 전 안내 화면(InfoBeforeFile)으로 보여 주고, 같은 파일을 `<home>` 바로 아래에도 놓아요(제거하면 마법사가 지워요).
- 패키지: `Setup.cmd`, `manifest.json`(구성 요소별 버전·트리 해시), `files\<구성 요소>.json`(파일별 sha256), `runtime\`·`daemon\`·`app\`·`hub\`·`extension\`, `setup\mk42-setup.mjs`(설치 엔진 — `daemon/src/setup/`).
- 설치 엔진: 해시 확인 → `%LOCALAPPDATA%\Mark42`의 버전 폴더(`runtime\node-<v>`·`daemon\<v>`·`app\Mk42-<v>`)와 한 자리(`hub\mk42-hub.exe`·`extension\`)에 복사(같은 버전은 건너뜀) → 데몬 끄기(`$/shutdown`, 옛 데몬은 파이프로 찾아 프로세스 종료 — Mk42 창은 그대로) → registry.json 백업·반영 → 로그온 작업(이 home 것일 때만) → 시작 메뉴 «Mk42»(기본 home만) → `install.json` → 데몬 다시 띄우기. `Setup.cmd --dry-run`은 검사·계획만, `node setup\mk42-setup.mjs status|stop`. 엔진 사본은 `home\setup\mk42-setup.mjs`에도 둬요(제거·나중 업데이트용).
- 제거 엔진(`uninstall [--check] [--purge]`): Mk42 home인지(설치 기록) 확인 → 관리자 권한 거절 → home 아래 실행 중인 Mk42 창·통합 창이 있으면 종료 코드 3으로 멈춤(창을 대신 닫지 않아요) → 데몬 끄기(설치 기록의 파이프) → 로그온 작업(이 home 것일 때만)·시작 메뉴 지우기 → registry.json에서 이 home 앱 항목만 빼기 → 프로그램 폴더(`runtime·daemon·app·hub·extension·setup`)·`install.json` 지우기. 설정·기록은 남겨요. `--purge`는 아는 파일(설정·로그·roles 등)도 지워요. Mk42 앱 데이터(`.mk42`)는 늘 남아요. 마법사는 home 밖에 node·엔진을 복사해 돌리고(자기 자신을 지울 수 없어서), 엔진이 멈추면 제거 항목을 남겨 둬요. 로그는 `%TEMP%\mk42-uninstall.log`.

## Windows ARM64 (시험판) (Build/010)

ARM64 기기 없이 내는 시험판이에요(사용자에게 보이는 곳은 «ARM64 (시험판)» / "ARM64 (preview)"). x64 PC에서 업스트림 제품 빌드와 같은 방식으로 교차 빌드해요.

```powershell
powershell -File build\scripts\build.ps1 -Arch arm64          # → <작업 폴더의 부모>\VSCode-win32-arm64\Mk42.exe (ARM64)
node build\internal\derive-public-app.mjs --arch arm64       # 공개판(stable)만 — → VSCode-win32-arm64-public
node build\scripts\package.mjs --arch arm64 --app <…\VSCode-win32-arm64[-public]> --app-version <태그-커밋> --exe [--update-channel …]
# → dist\Mk42-<버전>-arm64\, dist\Mk42-Setup-<버전>-arm64.exe
```

- **준비물(추가)**: VS Installer → 수정 → 개별 구성 요소에서 «MSVC ARM64/ARM64EC build tools (Latest)»(`Microsoft.VisualStudio.Component.VC.Tools.ARM64`)·«MSVC ARM64/ARM64EC Spectre-mitigated libs (Latest)»(`Microsoft.VisualStudio.Component.VC.Runtimes.ARM64.Spectre`). x64 스펙터 라이브러리도 그대로 필요해요(`build\` 도구 모듈은 이 PC 아키텍처로 빌드돼요). 없으면 `build.ps1`이 구성 요소 이름을 적어 멈춰요(아무것도 바꾸지 않고).
- **업스트림 방식 그대로**: `npm_config_arch=arm64`로 `pnpm install --frozen-lockfile`(루트·extensions 네이티브 모듈은 arm64, `build\.pnpmfile.mjs`가 `hostArch`로 도구 모듈은 x64) → `gulp vscode-win32-arm64-min`(Electron arm64를 받아요). 업스트림은 win32 arm64에 Node 컴파일 캐시 단계를 두지 않아서, x64의 «컴파일 캐시만 다시» 재시도도 없어요.
- **x64와 같이 두기**: `node_modules`는 아키텍처마다 달라서(같은 폴더에서 다시 설치하면 pnpm이 «이미 최신»으로 네이티브 모듈을 다시 빌드하지 않을 수 있어요), arm64는 작업 폴더 옆 **git worktree** `<작업 폴더>-arm64`(같은 저장소, 고정 커밋, `MK42_UPSTREAM_DIR_ARM64`로 바꿔요)에서 빌드해요. 처음 `build.ps1 -Arch arm64`가 만들어요. 결과 `VSCode-win32-arm64`는 x64의 `VSCode-win32-x64` 옆(같은 빌드 폴더)에 생겨요. 업스트림 태그를 올리면 `git -C <작업 폴더> worktree remove --force <작업 폴더>-arm64` 뒤 다시 빌드해요(설치를 처음부터 다시 해요). 디스크는 작업 폴더 하나만큼 더 써요.
- **패키지**(`--arch arm64`): 앱 기본값은 `<빌드 폴더>\VSCode-win32-arm64`, `--update-channel stable`이면 공개판 사본 `VSCode-win32-arm64-public`(폴더 이름에 판이 없어서 `--app-version` 필요). stable 패키지는 앱 `product.json`에 내부 덧층에만 있는 키가 남아 있으면 멈춰요(x64도 같아요 — `derive-public-app.mjs`와 같은 확인). Node 실행기는 `build/upstream.json` `node` 판의 공식 `https://nodejs.org/dist/v<판>/win-arm64/node.exe`를 `<빌드 폴더>\cache\node\node-v<판>-win-arm64\`에 받아 같은 릴리스 `SHASUMS256.txt`(https)의 `win-arm64/node.exe` 줄, **그리고 repo에 고정한 `build/upstream.json` `nodeWinArm64.sha256`**과 둘 다 맞을 때만 써요 — 줄이 없거나 다르거나 못 받으면 실패(캐시도 매번 다시 맞춰 봐요). `node` 판을 올리면 `nodeWinArm64`(판·sha256 — 그 판 `SHASUMS256.txt`의 `win-arm64/node.exe` 줄)도 같이 바꿔요 — 판이 다르면 패키지가 멈춰요. Node LICENSE는 같은 판인 이 스크립트의 Node 옆 파일(플랫폼마다 같은 글)이라, `--arch arm64`는 그 판 Node로 돌려야 해요. 통합 창은 `win-arm64` 게시 프로필, THIRD-PARTY-NOTICES의 .NET 런타임 팩도 `win-arm64`.
- **버전 폴더**: arm64 패키지는 runtime·daemon·app 버전에 `-arm64`를 붙여요(`runtime\node-24.22.1-arm64`, `app\Mk42-<태그-커밋>-arm64`) — x64로 깔린 PC에 같은 판 arm64를 깔아도 설치 엔진이 «같은 폴더, 다른 내용»으로 멈추지 않게.
- **설치 마법사**: ISCC `/DArch=arm64` → `ArchitecturesAllowed=arm64`·`ArchitecturesInstallIn64BitMode=arm64`. ARM64가 아닌 PC에서는 설치 전에 «ARM64 Windows 10 이상에서만 — x64 설치 파일을 받아 주세요» 안내로 끝나요(Inno 6.3+ `WindowsVersionNotSupported` 문구를 이 판에서만 바꿔요). 창 제목 끝에 «ARM64 (시험판)», 설치 준비 화면에 시험판 안내. x64(`/DArch=x64`, 기본)는 예전 그대로 `x64compatible`(ARM64 Windows의 x64 에뮬레이션에도 깔려요).
- **게시**: `publish-update.mjs --exe <x64> --exe-arm64 <arm64>` — 서명된 `latest.json` `files`에 둘 다(계약 mk42d-ipc §8). 다음에 x64만 올리면 서버의 지금 arm64 항목을 dist의 같은 파일과 맞춰 본 뒤 이어 실어요(다시 올리지 않아요). ARM64 배포를 일부러 멈출 때만 `--drop-arm64`. 홈페이지는 `files`에 arm64가 있을 때만 «ARM64 (시험판)» 단추·크기·SHA-256과 지원 플랫폼 글을 보여요.
- **아직 안 하는 것**: ARM64 기기 시험(없어요 — 그래서 시험판).

## 준비물

Node 24.x(업스트림 `.nvmrc` — 1.146.0은 24.22.1 이상, corepack 포함 — pnpm은 corepack이 `packageManager` 판으로 받아요), Python 3, **VS 2026 Build Tools(C++ 워크로드 + 스펙터 완화 라이브러리, ARM64 시험판은 ARM64 빌드 도구·ARM64 스펙터 라이브러리도)** — Community 설치에는 스펙터 라이브러리가 없어서 `build.ps1`이 Build Tools 개발자 셸을 써요. Git. Rust·7-Zip은 필요 없어요(업스트림 설치기·CLI를 만들지 않아요). 설치 마법사(`package.mjs --exe`)에는 Inno Setup 6이 필요해요.

# Mk42

**Mk42**(Mark42)는 오픈 소스 [Code - OSS](https://github.com/microsoft/vscode)를 바탕으로 AI 코딩 에이전트를 위해 만든 가벼운 편집기입니다. **Claude Code**, **Codex**, **Antigravity(Gemini)**의 공식 편집기 확장을 터미널 CLI가 아닌 GUI 에이전트 창으로 띄웁니다. 채팅 패널·버튼·diff·파일 링크·설정 메뉴를 그대로 쓸 수 있고, 통합 창과 작은 백그라운드 서비스가 여러 프로젝트와 세션을 정리해 줍니다. 명령줄보다 그래픽 화면을 선호하는 분께 잘 맞습니다.

Windows 10·11 x64 · 무료 오픈 소스(Apache-2.0) · 한국어·English

[내려받기](https://mk42.estre.so) · [English](README.md) · [개인정보](PRIVACY.ko.md) · [보안](SECURITY.md) · [기여](CONTRIBUTING.md)

<p align="center">
  <img src="https://mk42.estre.so/assets/shots/workspace.jpg" width="900" alt="왼쪽에 Mk42 통합 창, 오른쪽에 에이전트 창 다섯 개를 나란히 띄워 쓰는 실제 화면">
</p>

## 특징

**GUI 에이전트 창.** 에이전트 세션마다 전용 역할 창이 열리고, 창 하나에서는 에이전트 확장 하나(Claude Code, Codex, Antigravity 중 하나)만 실행됩니다. 활동 표시줄을 숨겨 에이전트 패널이 창을 채웁니다. 링크와 미리보기는 같은 폴더의 간소한 편집기 창에서 따로 열립니다.

**통합 창(Hub).** 에이전트 주변의 일을 한 창에 모았습니다. 탭 여러 개를 나란히 띄울 수 있습니다.

- **폴더** — 로컬 프로젝트 폴더를 등록하거나 Git URL에서 바로 클론하고, 폴더마다 편집기 창이나 에이전트 창을 엽니다.
- **세션** — 각 에이전트가 로컬에 남긴 세션 기록을 최신순으로 보여 주며, 지난 세션도 다시 열 수 있습니다.
- **고정 세션** — 자주 돌아오는 세션에 별표를 달아 그룹으로 묶고 재개 프롬프트를 저장합니다. 하나만, 그룹 단위로, 선택한 것만, 또는 전부 다시 열 수 있습니다. 재개할 때 Claude Code의 effort·ultracode 설정과 Codex의 모델·추론 설정을 적용합니다.
- **작업** — Claude Code, Codex, Antigravity 세션의 백그라운드 워크플로·서브에이전트·에이전트 CLI 실행을 실시간으로 보여 줍니다.
- **사용량** — 에이전트·날짜·시간·프로젝트·세션·워크플로·모델별 토큰 사용량과, 각 에이전트 자체 로그인으로 불러온 남은 한도를 보여 줍니다. 값이 오래되었으면 그 이유를 알려 줍니다.
- **분할 보기** — 탭 여러 개를 드래그로 나란히 배치하고 프리셋으로 저장합니다. 통합 창은 편집기 테마를 따릅니다.

**끊긴 자리에서 그대로.** 켜 두면 Windows에 로그인할 때 고정 세션을 다시 엽니다. 창을 차례대로 띄우며 진행 목록을 보여 주고, Mk42가 대신 입력하는 명령(`/effort` 등)은 세션 기록에서 적용 여부를 확인해 다시 보냅니다. 그래도 보내지 못하면 조용히 넘기지 않고 **적용** 버튼을 띄웁니다.

**EstreGenesis·Constellation.** EstreGenesis로 구성한 프로젝트에서는 통합 창에 EG 현황이 표시되고 프로젝트의 Constellation 보드를 편집기 탭으로 열 수 있으며, 에이전트 창에는 수신함·발신 표시가 담긴 간결한 EG·보드 막대가 나타납니다. 읽기 전용이며 일반 프로젝트에서는 보이지 않습니다.

**처음부터 가볍게.** 내장 Copilot 채팅과 에이전트 호스트를 빼고, 잘 쓰지 않는 기본 확장을 덜어냈습니다. 원격 측정·실험 기능·오류 보고는 기본으로 꺼져 있습니다.

**서명된 자동 업데이트.** 업데이트는 백그라운드에서 받아 Ed25519 서명과 SHA-256으로 확인하고, 설치는 사용자가 정할 때 진행합니다. 열린 창은 닫지 않습니다.

화면 모음(폴더·고정 세션·작업·사용량·분할 보기)은 [English README](README.md#features)와 [홈페이지](https://mk42.estre.so)에서 볼 수 있습니다.

## 설치

1. **[mk42.estre.so](https://mk42.estre.so)**에서 `Mk42-Setup-<버전>.exe`를 내려받습니다. 지금은 Windows 10·11 x64만 지원합니다.
2. 실행합니다. 관리자 권한 없이 현재 사용자 계정에만 설치되며, 로그인할 때 Mk42 백그라운드 서비스를 시작할지 고를 수 있습니다.
3. 설치 프로그램에 **아직 코드 서명이 되어 있지 않아** Windows SmartScreen의 «Windows의 PC 보호» 화면이 나올 수 있습니다. **추가 정보 → 실행**을 누르면 설치가 진행됩니다. **스마트 앱 컨트롤**이 켜진 PC에서는 당분간 설치할 수 없습니다.

실행 전에 내려받은 파일을 확인하려면, 아래 명령으로 얻은 SHA-256이 서명된 [`latest.json`](https://mk42.estre.so/updates/stable/latest.json)의 `sha256` 값과 같은지 비교하십시오(대소문자는 구분하지 않습니다).

```powershell
Get-FileHash .\Mk42-Setup-<버전>.exe -Algorithm SHA256
```

Mk42는 개인 오픈 소스 프로젝트이며, 회사 소프트웨어 정책으로 관리되는 PC용으로 만들지 않았습니다. 제거는 Windows **설정 → 앱**에서 합니다. 설정과 기록은 남겨 둡니다.

## 에이전트 확장의 공급과 검증

Mk42는 에이전트 확장을 **동봉하지 않습니다**. Mk42 전용 확장 폴더에 설치하며, 설치 전에 빌드마다 확인합니다.

- **Claude Code**와 **Antigravity**는 [Open VSX](https://open-vsx.org)에서 받습니다.
- 받은 빌드는 `https://mk42.estre.so/hashes/v1/`에 게시된 **서명된 해시 목록**을 기준으로, 같은 버전 공식 빌드와 파일 단위(SHA-256)로 비교합니다. 목록은 Mk42에 내장된 Ed25519 키로 서명되며(지문은 [SECURITY.md](SECURITY.md)), 만료되었거나 이전으로 되돌려졌거나 서명이 맞지 않는 목록은 쓰지 않습니다.
- 공식 빌드와 **다른** 빌드나 회수된 버전은 설치를 막습니다. 아직 기준이 없는 버전은 사용자가 동의할 때만 설치합니다.
- **Codex:** Open VSX에는 Codex 정식 빌드가 없어서, Mk42가 공식 빌드를 받는 과정을 돕습니다. 에이전트 창이 사용자의 에이전트에게 붙여 넣을 수 있는 프롬프트를 복사해 주고, 그 에이전트가 Visual Studio Marketplace 등록 페이지에서 공식 VSIX를 내려받습니다. 사용자가 그 파일을 고르면 Mk42가 해시 목록과 대조한 뒤 설치합니다. Claude Code와 Antigravity는 Open VSX 빌드가 차단되었거나 검증되지 않거나 설치에 실패한 경우, 또는 설치된 빌드가 공식 빌드와 다른 경우에만 같은 방법을 안내합니다.

에이전트 확장은 각 공급자의 별도 제품이며, 해당 약관과 개인정보 정책을 따릅니다. Mk42는 그 로그인 토큰을 읽지 않습니다.

## 업데이트

- Mk42는 실행 2분 뒤, 그 뒤 6시간마다(그리고 통합 창의 **확인**을 누르거나 명령 팔레트에서 **Mk42 업데이트 확인**을 실행할 때) stable 업데이트 채널을 확인합니다.
- `latest.json`은 설치된 Mk42에 저장된 키 가운데 하나로 Ed25519 서명이 맞아야 합니다. 서버가 주는 키는 쓰지 않습니다. 설치 파일은 크기와 SHA-256이 서명된 값과 같을 때만 받아들이며, 만료된 목록은 거절하고 배포를 멈춘 판은 받지 않습니다.
- 새 판은 백그라운드에서 받아 두고, 자동 설치를 켜지 않았다면 사용자가 정할 때 설치합니다. 설치된 판이 더 이상 지원되지 않으면 통합 창과 에이전트 창에 **꼭 필요한 업데이트**로 표시됩니다.
- 서명 키 지문과 검증 항목은 [SECURITY.md](SECURITY.md)에 있습니다.

## 개인정보

- **Mk42 자체 원격 측정은 없습니다.** 편집기의 원격 측정·실험 기능·오류 보고는 기본으로 꺼져 있습니다.
- 백그라운드 서비스는 세션·작업·사용량을 보여 주기 위해 이 PC의 에이전트 로컬 기록(`~/.claude`, `~/.codex`, `~/.gemini/antigravity`)을 **읽기만** 하며, Mk42가 그 내용을 외부로 보내지 않습니다.
- 연결하는 곳: Open VSX(확장), `raw.githubusercontent.com`(Open VSX 확장 제어 목록), `mk42.estre.so`(업데이트 확인·내려받기·해시 목록). 해시 목록은 에이전트 확장을 설치하기 전, 설치된 에이전트 확장을 검증할 때, 그리고 정기 에이전트 확장 확인(실행 몇 분 뒤, 그 뒤 약 1시간마다) 때 읽습니다. 남은 한도 새로 고침은 각 에이전트 자체 로그인으로 해당 공급자에게 묻습니다.
- 업데이트 서버는 줄인 IP 주소(IPv4 /24, IPv6 /48)를 14일 동안 보관하고, 고유 방문자·내려받기·업데이트 확인 집계를 위해 키를 둔 IP 해시를 남깁니다. 전체 IP 주소는 저장하지 않습니다.

자세한 내용: [PRIVACY.ko.md](PRIVACY.ko.md).

## 소스에서 빌드

준비물: Windows 10·11 x64, Node.js 24([`build/upstream.json`](build/upstream.json)의 버전), .NET SDK 10(통합 창), C++ 워크로드를 포함한 Visual Studio Build Tools(앱 빌드에만), Inno Setup 6(설치 프로그램에만).

```powershell
npm ci
npm run build      # 데몬·확장·통합 창 화면 번들
npm run typecheck
npm test           # 실제 ~/.claude, ~/.codex, ~/.gemini는 건드리지 않습니다
dotnet test hub-host\Mark42.Hub.slnx
```

앱 자체는 고정한 태그의 Code - OSS에 패치 하나와 product 덧붙임을 더해 만들고, 설치 프로그램은 `build/scripts/package.mjs`가 만듭니다. 자세한 내용은 [build/README.md](build/README.md)를 보십시오. 업스트림 작업 폴더는 기본으로 이 저장소 옆의 `../mk42-build/vscode`이며, `MK42_UPSTREAM_DIR`로 바꿀 수 있습니다. 공식 stable 패키지는 이 저장소의 트리로 빌드합니다.

| 폴더 | 내용 |
| --- | --- |
| `packages/protocol` | 공용 타입, IPC 메서드 표, NDJSON JSON-RPC, 경로 |
| `daemon` | `mk42d` — 폴더·고정 세션 레지스트리, 세션 색인, 작업·사용량, 창 실행, 재개, 확장 검증, 자동 업데이트, 설치 엔진 |
| `extension` | Mk42 내장 확장(창 역할, 에이전트 패널 제어)과 `hub-ui`(통합 창 화면, 순수 TS + DOM) |
| `hub-host` | `mk42-hub.exe` — 통합 창(.NET WinForms + WebView2) |
| `build` | 고정한 업스트림, product 덧붙임, 코어 패치, 패키징, 설치 프로그램 |

## 기여

이슈와 풀 리퀘스트를 환영합니다. [CONTRIBUTING.md](CONTRIBUTING.md)를 참고하십시오(DCO 서명 필요). 보안 문제는 [SECURITY.md](SECURITY.md)에 적힌 대로 비공개로 알려 주십시오.

## 라이선스와 상표

Mk42 자체 코드는 [Apache License 2.0](LICENSE)으로 배포합니다. Code - OSS와 함께 들어가는 구성 요소는 각자의 라이선스를 따릅니다([NOTICE](NOTICE), [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)). **Mk42**·**Mark42** 이름과 Mk42 아이콘은 라이선스에 포함되지 않습니다([TRADEMARKS.md](TRADEMARKS.md)).

Mk42는 SoliEstre의 독립 프로젝트이며 **Anthropic, OpenAI, Google, Microsoft와 관계가 없고 이들의 보증을 받지 않았습니다**. Claude와 Claude Code는 Anthropic의, Codex는 OpenAI의, Antigravity와 Gemini는 Google의, Visual Studio Marketplace는 Microsoft의 상표입니다. Mk42는 함께 동작하는 대상을 설명할 때만 이 이름들을 씁니다.

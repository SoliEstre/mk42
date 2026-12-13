# Contributing

Thanks for helping. Issues (bugs, ideas) and pull requests are welcome.

## Sign-off (DCO)

Every commit must carry a `Signed-off-by: Your Name <you@example.com>` line, certifying the [Developer Certificate of Origin 1.1](https://developercertificate.org/). `git commit -s` adds it for you, and CI checks it on pull requests. Contributions are accepted under the [Apache License 2.0](LICENSE).

## Before a pull request

You need Windows 10/11 x64, Node.js 24 (the version in [`build/upstream.json`](build/upstream.json)) and the .NET SDK 10.

```powershell
npm ci
npm run typecheck                      # all TypeScript projects
npm test                               # node --test over packages, daemon, extension and hub UI
npm run build                          # daemon, extension and hub UI bundles
dotnet test hub-host\Mark42.Hub.slnx   # hub window
```

To run one test file: `node --test daemon/test/updater.test.ts`.

All of these run in CI on every push and pull request (`.github/workflows/ci.yml`). Building the app itself (Code - OSS) and the installer is described in [build/README.md](build/README.md) and is not needed for most changes.

## Guidelines

- **Tests must never touch your real agent data** (`~/.claude`, `~/.codex`, `~/.gemini`) or your real Mk42 installation. Use temporary folders and the existing test helpers. Tests must not depend on one particular PC: no absolute paths to your own folders, and skip cleanly when something optional (such as symbolic-link rights) is not available.
- **Keep changes focused.** For larger features, open an issue first.
- **User-facing strings need English and Korean**: `extension/l10n`, `extension/package.nls*.json`, `extension/hub-ui/src/i18n.ts`, `hub-host/src/Mark42.Hub/Strings.cs`, `daemon/src/i18n.ts`, `daemon/src/setup/messages.ts` and the installer's `[CustomMessages]`.
- **Comments and docs.** Much of the code is commented in Korean. English or Korean are both fine in new code.
- **Security issues** go through [SECURITY.md](SECURITY.md), not public issues.

---

**한국어:** 이슈와 풀 리퀘스트를 환영합니다. 커밋마다 DCO 서명(`git commit -s`)이 필요하며(풀 리퀘스트에서는 CI가 확인합니다), 기여는 Apache License 2.0으로 받습니다. 풀 리퀘스트 전에 위의 타입 검사와 시험(`npm run typecheck`, `npm test`, `dotnet test hub-host\Mark42.Hub.slnx`)이 통과해야 하며, CI도 같은 항목을 확인합니다. 시험은 실제 `~/.claude`·`~/.codex`·`~/.gemini`를 건드리지 않아야 합니다. 화면 문구는 영어와 한국어를 함께 넣어 주십시오. 보안 문제는 공개 이슈 대신 [SECURITY.md](SECURITY.md)로 알려 주십시오.

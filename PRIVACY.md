# Mk42 privacy notice

Last updated: 2026-12-13. Latest version: https://github.com/SoliEstre/mk42/blob/main/PRIVACY.md (Korean: PRIVACY.ko.md)

Mk42 runs on your PC. It has no account, no telemetry and no server that receives your data.
This notice lists what Mk42 reads on your PC and every place it connects to.

## What Mk42 reads on your PC

To show your agent sessions, usage and tasks, the Mk42 daemon reads the local history that the agents themselves keep. It only reads these files; it never uploads them.

- Claude Code: the `~/.claude` folder (or `CLAUDE_CONFIG_DIR`) — session transcripts under `projects`, the running-session files `sessions/<pid>.json`, the installed plugin list (`settings.json`, `plugins/installed_plugins.json`), and from `~/.claude.json` only the plan name and the usage-limit values Claude Code cached there. It does not open credential files and does not read your e-mail, name or account IDs.
- Codex: the `~/.codex` folder (or `CODEX_HOME`) — the session database and session files, opened read-only. (An advanced setting, `codexIndexer` in Mk42's `registry.json`, can have Codex's own `codex app-server` read them instead; it is off by default.)
- Antigravity: `~/.gemini/antigravity` (`conversation_summaries.db` and the file times in `conversations`) and, for usage, `~/.gemini/antigravity-cli`; in both folders it opens `conversations/<id>.db` read-only and takes only the time and token/model metadata of each step (prompt text is not read). It does not open the account or token files in `~/.gemini`.
- Folders you register in Mk42: project settings such as `.claude/settings.json` and the `.agent` folder, to show folder status.
- To find each agent's own command-line tool, Mk42 looks in its extensions folder (`~/.mk42/extensions`), in `~/.vscode/extensions` and in the agents' install folders.

Mk42 keeps what it needs in its own folders on your PC: `%LOCALAPPDATA%\Mark42` (settings, logs, update files, and a usage index with session IDs, session titles — which can be the start of a prompt —, folder paths, model names and token counts) and `~/.mk42` (the Mk42 app's settings and extensions). Mk42 does not copy conversation text into these folders. When you uninstall and choose to also remove settings and records, the settings and logs in `%LOCALAPPDATA%\Mark42` are deleted; `~/.mk42` is kept.

## What goes over the network

Mk42 itself connects only to these places:

- Open VSX (https://open-vsx.org): to install and update the Claude Code and Antigravity extensions, the Korean language pack on Korean Windows, and extensions you install yourself. The daemon checks for new agent extension versions a few minutes after it starts and then every hour.
- raw.githubusercontent.com: the Mk42 app reads the Eclipse Foundation's extension control list for Open VSX (malicious or deprecated extensions).
- mk42.estre.so, run by the Mk42 author:
  - updates of Mk42 itself — a check 2 minutes after the daemon starts, then every 6 hours, and when you press "Check"; the installer file is downloaded only when there is a new version;
  - the signed list of hashes of the official agent extension builds (`/hashes/v1/`), read before an agent extension is installed, when installed agent extensions are verified, and during the regular agent extension check (a few minutes after the daemon starts, then about every hour). This check cannot be turned off.
  - These requests carry only the Mk42 version in the User-Agent header. There is no account, cookie or ID.
  - Access log on this server: the IP address is shortened (IPv4 to /24, IPv6 to /48) and the shortened address is kept for 14 days. For counting unique visitors, downloads and update checks, a keyed hash (HMAC) of the IP address is kept without time limit; it cannot be turned back into the address without the secret key. The full IP address is not stored.
- Git hosts, only when you ask Mk42 to clone a repository.

Mk42 does not send your prompts, code, session history, file paths or usage numbers anywhere.

## The agents themselves

Claude Code, Codex and Antigravity are made by their publishers (Anthropic, OpenAI and Google). Their extensions and command-line tools connect to their own services and follow their own privacy policies and settings — Mk42 does not change or see that traffic.

When you refresh usage limits (the "Refresh limits" button, and every 5 minutes while the Usage tab is shown), Mk42 starts each agent's own command-line tool, which asks its service with your own sign-in. Mk42 does not read your tokens. Codex: you provide the official VSIX file yourself (Open VSX has no stable Codex build); Mk42 checks the file against the hash list before installing it.

## No telemetry

- The Mk42 daemon, hub window and Mk42 extension contain no telemetry, analytics or crash upload.
- The Mk42 app (built from Code - OSS) has no telemetry, crash-report or experiment endpoints, and `telemetry.telemetryLevel` defaults to `off`.
- The hub window shows a local page served by the daemon on 127.0.0.1, in the Microsoft Edge WebView2 Runtime that comes with Windows.

## Your choices

- Automatic update download: in the hub window, open the update settings (the gear button next to "Check" at the top) and clear "Download new versions automatically". Mk42 then only checks and shows that a new version is available; it downloads it when you press "Download". "Install automatically once downloaded" is off by default.
- If you do not use an agent, its history folder simply does not exist and nothing is read. The Antigravity extension is installed only when you first open an Antigravity window.
- The usage-limit refresh runs only when you press "Refresh limits" or keep the Usage tab open.

## Contact

Questions and corrections: https://github.com/SoliEstre/mk42/issues

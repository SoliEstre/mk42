# Mk42

**Mk42** (Mark42) is a lightweight editor built on [Code - OSS](https://github.com/microsoft/vscode) for working with AI coding agents. It runs the official editor extensions of **Claude Code**, **Codex** and **Antigravity (Gemini)** as GUI agent windows — chat panel, buttons, diffs, file links and settings menus, not a terminal CLI — and adds a hub window and a small background service to keep many projects and sessions in order. If you prefer a graphical interface to a command line, Mk42 is made for you.

Windows 10/11 x64 · free and open source (Apache-2.0) · English and Korean

[Download](https://mk42.estre.so) · [한국어](README.ko.md) · [Privacy](PRIVACY.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

<p align="center">
  <img src="https://mk42.estre.so/assets/shots/workspace.jpg" width="900" alt="Mk42 in daily use: the hub window on the left and five agent windows side by side">
</p>

## Features

**GUI agent windows.** Each agent session opens in its own role window running exactly one agent extension (Claude Code, Codex or Antigravity). The activity bar is hidden so the agent panel fills the window. Links and previews open in a separate, simplified editor window for the same folder.

**Hub window.** One window for everything around the agents. Tabs can be shown side by side.

- **Folders** — register local project folders or clone a Git URL, then open an editor window or an agent window for each.
- **Sessions** — each agent's local session history, newest first; reopen any past session.
- **Pinned** — star sessions you come back to, group them and save resume prompts. Resume one, a group, a selection or all of them. On resume Mk42 applies Claude Code's effort / ultracode setting and Codex's model and reasoning effort.
- **Tasks** — background workflows, subagents and agent CLI runs of Claude Code, Codex and Antigravity sessions, live.
- **Usage** — token usage by agent, day, hour, project, session, workflow and model, plus remaining limits fetched through each agent's own sign-in. Stale values say why they are stale.
- **Split view** — drag several tabs side by side and save the layout as a preset. The hub follows your editor theme.

**Resume where you left off.** Optionally, pinned sessions reopen when you sign in to Windows. Windows open one after another with a live progress list, and commands Mk42 types for you (such as `/effort`) are checked against the session record and retried; if one still cannot be sent, you get an **Apply** button instead of a silent failure.

**EstreGenesis and Constellation.** In projects set up with EstreGenesis, the hub shows the EG status and opens the project's Constellation board in an editor tab, and agent windows show a compact EG / board strip with inbox and sent indicators. Read-only, and hidden in other projects.

**Light by default.** The built-in Copilot chat and agent host are removed, rarely used built-in extensions are left out, and telemetry, experiments and crash reporting are off by default.

**Signed self-update.** Updates download in the background, are verified (Ed25519 signature + SHA-256) and install when you say so. Open windows are not closed.

<table>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="https://mk42.estre.so/assets/shots/hub-folders-dark.jpg">
        <img src="https://mk42.estre.so/assets/shots/hub-folders-light.jpg" alt="Hub, Folders tab: registered folders with their Claude Code, Codex and Antigravity sessions">
      </picture>
      <p align="center">Folders</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="https://mk42.estre.so/assets/shots/hub-pinned-dark.jpg">
        <img src="https://mk42.estre.so/assets/shots/hub-pinned-light.jpg" alt="Hub, Pinned tab: pinned sessions with resume-at-sign-in, effort settings and saved resume prompts">
      </picture>
      <p align="center">Pinned</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="https://mk42.estre.so/assets/shots/hub-tasks-dark.jpg">
        <img src="https://mk42.estre.so/assets/shots/hub-tasks-light.jpg" alt="Hub, Tasks tab: live workflows, subagents and agent CLI runs">
      </picture>
      <p align="center">Tasks</p>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="https://mk42.estre.so/assets/shots/hub-usage-dark.jpg">
        <img src="https://mk42.estre.so/assets/shots/hub-usage-light.jpg" alt="Hub, Usage tab: remaining limits per agent, daily token chart and per-project table">
      </picture>
      <p align="center">Usage</p>
    </td>
  </tr>
  <tr>
    <td colspan="2">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="https://mk42.estre.so/assets/shots/hub-split-dark.jpg">
        <img src="https://mk42.estre.so/assets/shots/hub-split-light.jpg" alt="Hub split view: Pinned, Tasks and Usage side by side">
      </picture>
      <p align="center">Split view (screenshots use sample data)</p>
    </td>
  </tr>
</table>

## Install

1. Download `Mk42-Setup-<version>.exe` from **[mk42.estre.so](https://mk42.estre.so)**. Windows 10/11 x64 only for now.
2. Run it. It installs for your user account only and needs no administrator rights. You can choose to start the Mk42 background service at sign-in.
3. The installer is **not code-signed yet**, so Windows SmartScreen may show "Windows protected your PC". Choose **More info → Run anyway**. On PCs with **Smart App Control** turned on, Mk42 cannot be installed for now.

To check the download before running it, compare its SHA-256 with the `sha256` value in the signed [`latest.json`](https://mk42.estre.so/updates/stable/latest.json) (case does not matter):

```powershell
Get-FileHash .\Mk42-Setup-<version>.exe -Algorithm SHA256
```

Mk42 is a personal open-source project. It is not meant for PCs managed under a corporate software policy. To uninstall, use Windows **Settings → Apps**; your settings and records are kept.

## How agent extensions are supplied and verified

Mk42 does **not** bundle the agent extensions. It installs them into its own extensions folder and checks each build before installing it:

- **Claude Code** and **Antigravity** come from [Open VSX](https://open-vsx.org).
- Each candidate is compared file by file (SHA-256) with the official build of the same version, using a **signed hash list** published at `https://mk42.estre.so/hashes/v1/`. The list is signed with an Ed25519 key built into Mk42 (fingerprint in [SECURITY.md](SECURITY.md)); expired, rolled-back or badly signed lists are ignored.
- A build that **differs** from the official one, or a version that was revoked, is blocked. A version that has no reference yet is installed only if you agree.
- **Codex:** Open VSX has no stable Codex build, so Mk42 helps you get the official one. The agent window offers a prompt you can copy to your own agent, which downloads the official VSIX from its Visual Studio Marketplace listing. You choose the file, and Mk42 verifies it against the hash list before installing it. For Claude Code and Antigravity the same path is offered only when the Open VSX build is blocked, cannot be verified or fails to install, or when the installed build differs from the official one.

The agent extensions are separate products of their publishers and follow their own terms and privacy policies. Mk42 never reads their sign-in tokens.

## Updates

- Mk42 checks the stable update channel 2 minutes after start and then every 6 hours (and when you click **Check** in the hub window or run **Check for Mk42 Updates** from the command palette).
- `latest.json` must carry a valid Ed25519 signature from one of the keys stored in your installation — never a key supplied by the server. The installer is accepted only if its size and SHA-256 match the signed values. Expired manifests are refused, and a halted rollout is not downloaded.
- New versions download in the background; installing waits for you unless you turn on automatic install. When your version is no longer supported, the hub and agent windows mark the update as **required**.
- Signing-key fingerprints and what exactly is verified: [SECURITY.md](SECURITY.md).

## Privacy

- **No telemetry from Mk42.** The editor's telemetry, experiments and crash reports are off by default.
- The background service **reads** the agents' local records on your PC (`~/.claude`, `~/.codex`, `~/.gemini/antigravity`) to list sessions, tasks and usage. None of it is sent anywhere by Mk42.
- Network: Open VSX (extensions), `raw.githubusercontent.com` (the Open VSX extension-control list) and `mk42.estre.so` (update checks, downloads, the hash list). The hash list is read before an agent extension is installed, when installed agent extensions are verified, and during the regular agent extension check (a few minutes after start, then about every hour). Refreshing remaining limits asks each agent's own provider through that agent's own sign-in.
- The update server keeps a shortened IP address (IPv4 /24, IPv6 /48) for 14 days and a keyed hash of the IP for aggregate counts (unique visitors, downloads, update checks). The full IP address is not stored.

Details: [PRIVACY.md](PRIVACY.md).

## Building from source

Requirements: Windows 10/11 x64, Node.js 24 (the version in [`build/upstream.json`](build/upstream.json)), .NET SDK 10 (hub window), Visual Studio Build Tools with the C++ workload (app build only), Inno Setup 6 (installer only).

```powershell
npm ci
npm run build      # daemon, extension and hub UI bundles
npm run typecheck
npm test           # never touches your real ~/.claude, ~/.codex or ~/.gemini
dotnet test hub-host\Mark42.Hub.slnx
```

The app itself is Code - OSS at a pinned tag plus one patch and a product overlay; the installer is made by `build/scripts/package.mjs`. See [build/README.md](build/README.md) (written in Korean). The upstream work folder defaults to `../mk42-build/vscode` next to this repository; set `MK42_UPSTREAM_DIR` to use another one. Official stable packages are built from this repository's tree.

| Folder | Contents |
| --- | --- |
| `packages/protocol` | Shared types, IPC method table, NDJSON JSON-RPC, paths |
| `daemon` | `mk42d` — folder and pinned-session registry, session indexers, tasks and usage, window launcher, resume, extension verification, self-update, setup engine |
| `extension` | The built-in Mk42 extension (window roles, agent panel control) and `hub-ui` (the hub screen, plain TS + DOM) |
| `hub-host` | `mk42-hub.exe` — the hub window (.NET WinForms + WebView2) |
| `build` | Pinned upstream, product overlay, core patch, packaging and installer |

## Contributing

Issues and pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) (DCO sign-off). Report security problems privately as described in [SECURITY.md](SECURITY.md).

## License and trademarks

Mk42's own code is licensed under the [Apache License 2.0](LICENSE). Code - OSS and the other bundled components keep their own licenses — see [NOTICE](NOTICE) and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). The names **Mk42** and **Mark42** and the Mk42 icon are not covered by the license — see [TRADEMARKS.md](TRADEMARKS.md).

Mk42 is an independent project by SoliEstre and is **not affiliated with or endorsed by Anthropic, OpenAI, Google or Microsoft**. Claude and Claude Code are trademarks of Anthropic; Codex is a trademark of OpenAI; Antigravity and Gemini are trademarks of Google; Visual Studio Marketplace is a trademark of Microsoft. Mk42 uses these names only to describe what it works with.

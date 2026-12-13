# Security

## Reporting a vulnerability

Please report security problems **privately** through GitHub's private vulnerability reporting: open this repository's **Security** tab and choose **Report a vulnerability**. Do not open a public issue, and do not send reports by email.

Include what you found, how to reproduce it, and the Mk42 version (Windows **Settings → Apps → Mk42**, or the hub window's update menu). You will get an answer within a few days.

**In scope:** the background service (`mk42d`) and its local IPC, the hub window and its local server, the built-in Mk42 extension, the self-updater and its update channel, the agent-extension verification (hash list client, VSIX checks), the setup engine and installer, and the patch applied to Code - OSS.

**Out of scope:** vulnerabilities in Code - OSS itself, Electron, Node.js or .NET, and in the Claude Code, Codex or Antigravity extensions — please report those to their upstream projects. If a problem in one of them is made worse by how Mk42 uses it, report it here too.

## Supported versions

Only the latest release on the **stable** channel gets security fixes. Older versions may be marked as a *required update* in the app once they are no longer supported.

## Signing keys

All signatures are **Ed25519**. A key's fingerprint is the SHA-256 of its public key in SPKI DER form. The public keys are in this repository; the private keys never are.

| Key | Public key file | SHA-256 fingerprint (SPKI DER) |
| --- | --- | --- |
| Stable updates — primary | [`build/update-signing.stable.pub.pem`](build/update-signing.stable.pub.pem) | `a676d2ef630ab404cbcff33f1ba0087c325877b23a2d0a0468d9a738bf8e4328` |
| Stable updates — spare | [`build/update-signing.stable-spare.pub.pem`](build/update-signing.stable-spare.pub.pem) | `ca52a4f61b65e096d3528c3a23185a912ff18f488a263e75f08265c103f2604e` |
| Agent-extension hash list | [`build/hashlist-signing.pub.pem`](build/hashlist-signing.pub.pem) | `3f97dc71a99172b8981c074564de5399f41626956b4da25eca75f93e94fa13e7` |

- Both stable update keys are written into every stable installation, so the spare key can take over if the primary key ever has to be retired. The spare private key is kept off the build machine.
- The hash-list key is built into the background service and is never accepted as an update key; the update keys are never accepted for the hash list. A leak of one cannot be used to forge the other.

To check a fingerprint yourself:

```sh
openssl pkey -pubin -in build/update-signing.stable.pub.pem -outform DER | openssl dgst -sha256
```

```powershell
node -e "const c=require('crypto');console.log(c.createHash('sha256').update(c.createPublicKey(require('fs').readFileSync(process.argv[1])).export({type:'spki',format:'der'})).digest('hex'))" build\update-signing.stable.pub.pem
```

## What is verified

**App updates** (`https://mk42.estre.so/updates/stable/latest.json` and `latest.json.sig`):

- The signature of `latest.json` must match one of the keys stored in your installation. Keys offered by the server are never used.
- Fields are checked strictly. A manifest whose `expires` time has passed is refused (so an old manifest cannot be replayed). If the rollout is `halted`, nothing is downloaded and an already downloaded installer is deleted.
- The installer file name must look like `Mk42-Setup-<version>.exe`, and its size and **SHA-256** must match the signed manifest. The SHA-256 is checked again right before the installer runs.
- Downloads use HTTPS only and do not follow redirects.
- If your version is below the manifest's minimum supported version, the update is shown as **required**.

**Agent extensions** (`https://mk42.estre.so/hashes/v1/index.json`, `index.json.sig`, `trees/<sha256>.sha256`):

- The index must be signed by the hash-list key and must not be expired or older (lower `sequence`) than one already seen. Otherwise it is treated as "no reference".
- Before an agent extension from Open VSX — or a VSIX file you chose — is installed, it is unpacked into a test folder and every file's SHA-256 is compared with the official build's file tree for the same extension, version and platform (`package.json` is compared without the install-time `__metadata`; links and other non-regular files always count as different).
- A build that differs from the official tree, or a version listed as revoked, is blocked. A version without a reference is installed only after you confirm it.

**The installer itself** is not code-signed yet. Compare its SHA-256 with the signed `latest.json` as described in the [README](README.md#install).

---

**한국어:** 보안 문제는 이 저장소의 **Security** 탭 → **Report a vulnerability**(GitHub 비공개 취약점 보고)로 알려 주십시오. 공개 이슈나 이메일로 보내지 말아 주십시오. 찾은 내용, 재현 방법, Mk42 판을 적어 주시면 며칠 안에 답하겠습니다. 보안 수정은 stable 채널의 최신 판에만 제공합니다. 서명 키 지문과 검증 항목은 위 표와 목록을 참고하십시오.

// 에이전트 확장 업데이트 (Mk42). 데몬이 시작 몇 분 뒤와 1시간마다(기준을 기다리는 판이 있으면 30분마다), 그리고 창의 «업데이트 확인» 요청 때 최신 정식판을 확인해
// 더 높으면(또는 빠졌으면) Mk42 확장 폴더에 깔아요. 떠 있는 창은 그대로 옛 버전을 쓰고, 창의 «업데이트 적용» 때 새 버전으로 바뀌어요.
// - Claude Code·Codex: Open VSX(Mk42 갤러리)에서 받되 **검증한 뒤에만** 깔아요(extVerify.ts) — 받은 VSIX를 시험 폴더에 깔아
//   해시하고(ID·버전·실제 대상 플랫폼도 확인), 같은 버전의 기준 해시(ReferenceSource)와 같으면 **그 파일**로 깔아요(받은 바이트의 sha256을
//   고정해 두고 깔기 직전에 다시 확인). 기준은 서명된 공식 해시 목록(hashList.ts — 공개판 기본)이고, 판 덧층이 이 PC의 공식 판을 더할 수
//   있어요(둘 다 있으면 서로 같아야 해요). 기준이 아직 없으면(목록에 없음·목록이 만료·확인 못 함) 깔지 않고 사용자 확인(면책)을 기다리는데,
//   기다리는 동안에도 확인할 때마다 기준을 다시 찾아서 생기면 그때 대조해요(같으면 깔고 다르면 막아요). 다르면 막아요. 기준끼리 어긋나거나
//   목록이 그 판을 회수했으면(revoked) 막아요. 시험 폴더에 깔리지도 않는 파일은 실패예요(확인 대상 아님).
//   Mk42 앱 자체의 확장 자동 업데이트는 꺼요(검증을 건너뛰지 않게 — userData.ts MANAGED_USER_SETTINGS).
// - 공급원은 판(edition)이 바꿀 수 있어요 — verify가 false인 공급원은 출처 자체를 기준으로 봐요. 단 깔린 판이 사용자가 고른 VSIX에서
//   왔으면(출처 기록 verify/installed-origins.json — 데몬이 다시 떠도 남아요) 출처 표시를 빌리지 않고 기준과 대조해요.
// - Antigravity(범용 VSIX)는 필요할 때 깔기(onDemand, D56): 깔려 있지 않으면 그 ID를 콕 집은 확인(agent-antigravity 창 띄우기)에서만 깔고,
//   정해진 확인·전체 확인에서는 건너뛰어요(쓰지 않는 사용자에게 깔지 않게). 깔린 뒤에는 다른 확장처럼 올려요.
// - 사용자가 고른 VSIX(installFromVsix): 사용자의 에이전트가 게시자의 공식 페이지에서 받은 파일을 창이 넘기면, 갤러리 판과 같은 길로
//   검증해요(복사본의 sha256 고정 → 시험 설치로 ID·버전·대상 플랫폼 확인 → 기준과 대조 → 깔기·막기·사용자 확인). 사용자의 원본 파일은 건드리지
//   않아요. 기준이 없어 기다리는 사용자 파일은 정해진 확인이 갤러리 판으로 바꿔치지 않고, 일정 시간(USER_CANDIDATE_TTL_MS)이 지나면 버려요.
//   같은 버전은 다시 깔기(깔린 판을 공식 판으로 바꿀 때 — 깐 뒤 깔린 폴더를 다시 대조해요), 낮은 버전은 거절해요(내리지 않아요).
// - 공식 VSIX 길 권하기(userVsixOffer가 켜진 공급원 — 공개판 Codex): 갤러리에 판이 없음·갤러리 판이 막힘/검증 안 됨·깔린 판이 다름·공식 해시
//   목록에 갤러리보다 새 판이 있음일 때 결과의 userVsix로 알려요(창이 프롬프트 복사·파일 고르기를 안내해요).
// 확장마다 확인은 한 번에 하나(같은 파일을 두 확인이 건드리지 않게). 받은 VSIX(Claude 약 300MB, Codex 약 600MB)는 설치·차단 뒤 지우고,
// 확인을 기다리는 것만 하나 남겨요. 데몬이 다시 뜨면 남은 받은 파일·시험 폴더를 치워요.
import { createHash } from 'node:crypto';
import { constants as fsConstants, createReadStream, promises as fsp } from 'node:fs';
import { extname, isAbsolute, join, parse as parsePath, resolve as resolvePath } from 'node:path';
import type { AgentExtensionUpdate, ExtensionBlockKind, ExtensionReferenceVia, ExtensionVerification, UserVsixOffer } from '@mark42/protocol';
import { galleryTargetPlatform } from './edition.ts';
import {
  cacheOrigin,
  compareTrees,
  describeFile,
  hashTree,
  installedTimestamp,
  quarantineFile,
  runtimeCacheFiles,
  stageInstallAndHash,
  vsixTargetPlatform,
  type TreeHashes,
} from './extVerify.ts';
import { compareVersions, newestInstalledVersion, type EnsureRequest, type ExtensionUpdateResult } from './extensions.ts';
import { ANTIGRAVITY_EXTENSION_ID, CLAUDE_EXTENSION_ID, CODEX_EXTENSION_ID } from './launcher.ts';
import { errMsg, type Logger } from './log.ts';
import { downloadOpenVsxVsix, latestOpenVsxVersion, MAX_VSIX_BYTES, VERSION, type FetchFn } from './gallery.ts';

const TARGET_PLATFORM = galleryTargetPlatform();
/** 정해진 확인 간격 — 새 판이 없으면 버전 조회 한 번뿐이라(받기는 새 판일 때만) 짧게 둬요 */
const DEFAULT_INTERVAL_MS = 60 * 60_000;
const DEFAULT_FIRST_DELAY_MS = 3 * 60_000;
/** 기준이 없어 확인을 기다리는 판이 있을 때 — Marketplace가 Open VSX보다 늦게 올라오면 그만큼 빨리 다시 대조해요(받은 파일은 그대로) */
const DEFAULT_PENDING_RETRY_MS = 30 * 60_000;
/** 기준이 없어 사용자 확인을 기다리는 «사용자가 고른 VSIX» 를 들고 있는 시간 — 지나면 버려요(다시 고르면 돼요) */
export const USER_CANDIDATE_TTL_MS = 60 * 60_000;

/** Mk42 확장 폴더 설치 대상 + 앱 버전(엔진 호환 확인) */
export type AgentUpdateTarget = EnsureRequest & { appVersion?: string };

/**
 * 확장마다: 최신 정식판(없으면 undefined — 새 정식판 없음)과 그 버전의 VSIX 받기.
 * verify면 깔기 전에 기준 해시와 대조해요. 아니면 출처 자체가 기준(verification 표시).
 */
export interface AgentExtensionSource {
  id: string;
  verify: boolean;
  /** 받는 갤러리(기준 찾기에 같은 갤러리 항목을 먼저 써요). 없으면 모름 */
  gallery?: ExtensionGallery;
  /** verify가 false일 때 붙이는 표시(기본 'marketplace' — 신뢰하는 출처) */
  verification?: ExtensionVerification;
  /**
   * 필요할 때 깔기(R1 목록 밖 — Antigravity, D56). 깔려 있지 않으면 ids로 그 확장을 콕 집은 확인에서만 받아 깔아요 —
   * 정해진 확인·ids 없는 확인에서는 결과에도 넣지 않아요.
   */
  onDemand?: boolean;
  /** 공식 VSIX 길(사용자의 에이전트가 받은 공식 VSIX를 골라 검증 설치)을 결과의 userVsix로 권해요 — 공개판 Codex */
  userVsixOffer?: boolean;
  latest(appVersion: string | undefined): Promise<string | undefined>;
  download(version: string, cacheDir: string): Promise<string>;
}

/** 확장 갤러리 — 공식 해시 목록의 항목 열쇠 가운데 하나 */
export type ExtensionGallery = 'openvsx' | 'marketplace';

/** 기준 찾기 — platform은 후보(또는 깔린 폴더)의 .vsixmanifest가 말하는 실제 대상 플랫폼 */
export interface ReferenceQuery {
  id: string;
  version: string;
  platform: string;
  /** 후보를 받은 갤러리. undefined = 모름(사용자가 고른 VSIX·이미 깔린 판) — 어느 갤러리 항목이든 써요 */
  gallery?: ExtensionGallery;
}

export interface ReferenceResult {
  files: TreeHashes;
  /** 기준의 출처(창의 «검증됨» 설명) */
  via: ExtensionReferenceVia;
}

/**
 * 검증 기준 — 같은 버전의 기준 해시. 기준이 없으면 throw(검증 안 됨 → 사용자 확인을 기다려요).
 * 단, ReferenceConflictError(기준끼리 어긋남)·RevokedReferenceError(공식 목록이 그 판을 회수)는 «막아요».
 */
export interface ReferenceSource {
  reference(q: ReferenceQuery): Promise<ReferenceResult>;
  /**
   * 기준에 든 그 확장의 정식판 버전들(그 플랫폼·범용) — 갤러리보다 새 공식 판이 있는지 알릴 때. 없으면 모름.
   * gallery를 주면 그 갤러리 항목만(공식 VSIX 길은 Marketplace 번호 — Codex는 갤러리마다 버전 문자열이 달라요)
   */
  listed?(id: string, platform: string, gallery?: 'marketplace' | 'openvsx'): Promise<string[]>;
}

/** 기준이 둘 이상 있는데 서로 다름 — 막아요(어느 쪽이 맞는지 모르니 깔지 않아요) */
export class ReferenceConflictError extends Error {
  override name = 'ReferenceConflictError';
}

/** 공식 해시 목록이 회수한 판 — 막아요 */
export class RevokedReferenceError extends Error {
  override name = 'RevokedReferenceError';
}

/** 막아야 하는 기준 오류인지(다른 오류는 «기준 없음») */
export function isBlockingReferenceError(e: unknown): e is ReferenceConflictError | RevokedReferenceError {
  return e instanceof ReferenceConflictError || e instanceof RevokedReferenceError;
}

/** 막는 기준 오류의 까닭(창이 알맞은 문구를 고르게) */
export function blockKindOf(e: ReferenceConflictError | RevokedReferenceError): ExtensionBlockKind {
  return e instanceof RevokedReferenceError ? 'revoked' : 'conflict';
}

/**
 * Open VSX 공급원. 그 플랫폼 판도 범용 판도 없으면(HTTP 404) «깔 수 있는 정식판 없음»(undefined)으로 봐요 — 네트워크·서버 오류와 달리
 * 다시 해 봐도 같아서, 깔린 게 없으면 공식 VSIX 길(no-gallery-build)을 권할 수 있게요. fetchFn은 시험에서 바꿔요
 */
export function openVsxSource(id: string, o: { onDemand?: boolean; userVsixOffer?: boolean; fetchFn?: FetchFn } = {}): AgentExtensionSource {
  return {
    id,
    verify: true,
    gallery: 'openvsx',
    ...(o.onDemand ? { onDemand: true } : {}),
    ...(o.userVsixOffer ? { userVsixOffer: true } : {}),
    latest: async (appVersion) => {
      try {
        return await latestOpenVsxVersion(id, TARGET_PLATFORM, o.fetchFn, appVersion);
      } catch (e) {
        if (/: HTTP 404$/.test(errMsg(e))) return undefined;
        throw e;
      }
    },
    download: (version, dir) => downloadOpenVsxVsix(id, version, TARGET_PLATFORM, dir, o.fetchFn),
  };
}

/**
 * 기본 공급원: 모두 Open VSX + 검증. Antigravity는 범용 판(Open VSX에 플랫폼 판이 없어 gallery.ts가 universal로 물러서요)이고
 * 기준이 없으면 사용자 확인(unverified)으로 끝나요 — 필요할 때 깔기(onDemand). Codex는 Open VSX가 늦거나 판이 없을 때가 있어
 * 공식 VSIX 길을 권해요(userVsixOffer)
 */
export const AGENT_EXTENSION_SOURCES: readonly AgentExtensionSource[] = [
  openVsxSource(CLAUDE_EXTENSION_ID),
  openVsxSource(CODEX_EXTENSION_ID, { userVsixOffer: true }),
  openVsxSource(ANTIGRAVITY_EXTENSION_ID, { onDemand: true }),
];

/** 링크 따라가기 확인에 쓰는 파일 시스템(시험에서 바꿔요) — lstat·readlink는 링크를 따라 열지 않아요 */
export interface LinkFs {
  lstat(p: string): Promise<{ isSymbolicLink(): boolean }>;
  readlink(p: string): Promise<string>;
}
const REAL_LINK_FS: LinkFs = { lstat: (p) => fsp.lstat(p), readlink: (p) => fsp.readlink(p) };
/** UNC(`\\서버\공유`)·장치(`\\.\`·`\\?\`)·NT 이름 공간(`\??\`) 경로 */
const isRemoteOrDevicePath = (p: string): boolean => /^[\\/]{2}/.test(p) || /^\\\?\?\\/.test(p);
const MAX_LINK_HOPS = 40;

/**
 * 경로의 마디를 뿌리부터 하나씩 lstat해서, 링크(심볼릭 링크·정션)면 readlink로 대상을 보고 네트워크·장치 경로를 가리키면 거절해요 —
 * 글자로는 로컬 경로여도 링크가 원격 공유를 가리키면 stat·open·복사가 그리로 따라가 인증(NTLM)을 보낼 수 있어서요. 따라가 열기 전에
 * 확인하려고 realpath(핸들을 열어요) 대신 마디마다 lstat·readlink만 써요. 로컬을 가리키는 링크는 따라가서 이어 봐요(40번까지).
 * 없는 마디를 만나면 그만둬요(뒤의 stat이 까닭을 알려요).
 */
export async function assertNoRemoteLinks(path: string, fsx: LinkFs = REAL_LINK_FS): Promise<void> {
  let pending = path;
  let hops = 0;
  for (;;) {
    const root = parsePath(pending).root;
    const parts = pending.slice(root.length).split(/[\\/]+/).filter(Boolean);
    let cur = root;
    let followed = false;
    for (let i = 0; i < parts.length; i++) {
      const next = join(cur, parts[i]!);
      let st: { isSymbolicLink(): boolean };
      try {
        st = await fsx.lstat(next);
      } catch {
        return;
      }
      if (st.isSymbolicLink()) {
        if (++hops > MAX_LINK_HOPS) throw new Error('the path has too many links');
        const target = await fsx.readlink(next);
        const abs = isAbsolute(target) ? target : resolvePath(cur, target);
        if (isRemoteOrDevicePath(target) || isRemoteOrDevicePath(abs)) {
          throw new Error('the path goes through a link to a network or device location — copy the file to a local folder first');
        }
        pending = join(abs, ...parts.slice(i + 1));
        followed = true;
        break;
      }
      cur = next;
    }
    if (!followed) return;
  }
}

/**
 * 사용자가 고른 VSIX 경로 확인 — 로컬 절대 경로(UNC·장치 경로는 원격 서버에 인증을 보낼 수 있어 거절 — 마디의 링크가 그리로 가도 거절),
 * .vsix, 일반 파일, 0 < 크기 ≤ MAX_VSIX_BYTES, ZIP 머리(PK\x03\x04). 아니면 throw(사용자에게 보일 까닭과 함께)
 */
export async function validateUserVsixPath(path: string, fsx: LinkFs = REAL_LINK_FS): Promise<void> {
  if (!path || path.includes('\0') || !isAbsolute(path)) throw new Error('the VSIX path must be an absolute local path');
  if (isRemoteOrDevicePath(path)) throw new Error('network and device paths are not accepted — copy the file to a local folder first');
  if (extname(path).toLowerCase() !== '.vsix') throw new Error('the file must be a .vsix package');
  await assertNoRemoteLinks(path, fsx);
  let st: Awaited<ReturnType<typeof fsp.stat>>;
  try {
    st = await fsp.stat(path);
  } catch (e) {
    throw new Error(`the file could not be read (${errMsg(e)})`);
  }
  if (!st.isFile()) throw new Error('the path is not a file');
  if (st.size <= 0 || st.size > MAX_VSIX_BYTES) throw new Error(`the file size (${st.size} bytes) is not that of a VSIX package`);
  const fh = await fsp.open(path, 'r');
  try {
    const head = Buffer.alloc(4);
    const { bytesRead } = await fh.read(head, 0, 4, 0);
    if (bytesRead < 4 || head[0] !== 0x50 || head[1] !== 0x4b || head[2] !== 0x03 || head[3] !== 0x04) throw new Error('the file is not a VSIX (ZIP) package');
  } finally {
    await fh.close();
  }
}

/**
 * 공식 VSIX 길을 권할지(공급원에 userVsixOffer가 있을 때만 불러요) — 차례대로: 깔린 것도 깔 판도 없음 → no-gallery-build,
 * 갤러리 판이 공식 판과 다름 → gallery-mismatch, 갤러리 판이 확인을 기다림 → gallery-unverified, 깔린 판이 다름 → installed-mismatch,
 * 공식 목록의 가장 새 판이 깔린·갤러리 판보다 새로움(갤러리 판을 알거나 갤러리에 정식판이 없다고 확인됐을 때만) → gallery-behind, 깔려 있지만 갤러리에 정식판이 없음(올릴 길이 공식 VSIX뿐) →
 * no-gallery-build. 권하는 버전 = 목록의 가장 새 판, 없으면 갤러리 최신판.
 * no-gallery-build는 noRelease(확인이 «갤러리에 이 앱에서 도는 정식판이 없음» 으로 끝남)일 때만이에요 — 네트워크 오류·받기 실패·
 * 살펴보기 실패·사용자 파일 설치 실패처럼 다른 까닭의 실패를 «판 없음» 으로 잘못 설명하지 않게(진행 창에서도 실패로 남아요).
 * 회수(revoked)·기준 어긋남(conflict)으로 막힌 판은 «갤러리 판이 다름» 이 아니라서(파일이 공식 판과 같을 수도 있어요) gallery-mismatch로
 * 권하지 않고, 막힌 그 버전을 권하는 버전으로 내놓지도 않아요.
 */
export function userVsixOffer(u: AgentExtensionUpdate, newestListed: string | undefined, platform: string, noRelease = false): UserVsixOffer | undefined {
  const fromUser = u.source === 'user-vsix';
  const hardBlocked = u.status === 'blocked' && (u.blockKind === 'revoked' || u.blockKind === 'conflict');
  let reason: UserVsixOffer['reason'] | undefined;
  if (u.status === 'failed' && !u.installed && noRelease) reason = 'no-gallery-build';
  else if (u.status === 'blocked' && !fromUser && !hardBlocked) reason = 'gallery-mismatch';
  else if (u.status === 'pending' && !fromUser) reason = 'gallery-unverified';
  else if (u.installedVerification === 'mismatch') reason = 'installed-mismatch';
  else if (newestListed && (u.latest !== undefined || noRelease)) {
    // 갤러리 판을 알 때(또는 갤러리에 정식판이 없다고 확인됐을 때)만 «갤러리가 뒤처짐» — 갤러리 확인이 다른 까닭으로 실패해(오프라인·서버 오류)
    // 판을 모르면 권하지 않아요(실패로 남아요)
    const known = [u.installed, u.latest].filter((v): v is string => v !== undefined);
    if (known.every((v) => compareVersions(newestListed, v) > 0)) reason = 'gallery-behind';
  }
  // 깔린 판은 있는데 갤러리에 정식판이 없어요(공개판 Codex: Open VSX에 시험판만) — 올릴 길은 공식 VSIX뿐이에요
  if (!reason && noRelease && u.installed && u.status === 'current') reason = 'no-gallery-build';
  if (!reason) return undefined;
  let version = newestListed ?? u.latest;
  if (hardBlocked && version === u.latest) version = undefined;
  // 깔린 판보다 새 판을 모르면 버전 없이(«가장 새 정식판» — 낮은 판을 권하지 않게)
  if (reason === 'no-gallery-build' && u.installed && version !== undefined && compareVersions(version, u.installed) <= 0) version = undefined;
  return { reason, targetPlatform: platform, ...(version ? { version } : {}) };
}

/** 검증 — 시험에서 바꿔 끼워요. 기준이 없으면 reference가 throw해요(검증 안 됨) */
export interface ExtensionVerifier {
  reference(q: ReferenceQuery): Promise<ReferenceResult>;
  /** 후보 VSIX를 시험 폴더에 깔아 그 확장 ID·버전·실제 대상 플랫폼과 해시(플랫폼이 없으면 이 PC의 갤러리 플랫폼으로 봐요) */
  candidate(id: string, vsix: string): Promise<{ id?: string; version: string; platform?: string; files: TreeHashes }>;
  /** 이미 깔린 확장 폴더의 해시 */
  installed(folder: string): Promise<TreeHashes>;
}

export interface AgentExtensionUpdaterOptions {
  home: string;
  /** Mk42 확장 폴더 설치 대상(AppLauncher.mark42ExtensionTarget). 없으면 확인하지 않아요 */
  target: () => Promise<AgentUpdateTarget | undefined>;
  installer: {
    updateExtension(req: EnsureRequest, id: string, latest: string, installArg: () => Promise<string>, opts?: { reinstall?: boolean }): Promise<ExtensionUpdateResult>;
  };
  /** 검증 기준(같은 버전의 기준 해시). 없으면 새 버전은 «검증 안 됨»(사용자 확인을 기다려요) */
  reference?: ReferenceSource;
  /** 시험 설치 CLI에 줄 환경(VSCODE_*·ELECTRON_* 뺀 것) */
  env?: NodeJS.ProcessEnv;
  verifier?: ExtensionVerifier;
  /** 상태가 바뀌었을 때(새 버전이 깔림·확인 기다림·막힘·깔린 판 검증 결과) — 창에 알려요 */
  onUpdated?: (ids: string[]) => void;
  log?: Logger;
  sources?: readonly AgentExtensionSource[];
  intervalMs?: number;
  firstDelayMs?: number;
  /** 확인을 기다리는 판이 있을 때의 간격(intervalMs보다 길면 intervalMs) */
  pendingRetryMs?: number;
  /** 기다리는 사용자 VSIX를 들고 있는 시간(기본 USER_CANDIDATE_TTL_MS) — 시험에서 바꿔요 */
  userCandidateTtlMs?: number;
  /**
   * 깔린 판의 바이트코드 캐시를 «이 PC에서 만든 것» 으로 볼 최소 늦음(설치 시각 installedTimestamp 보다 늦게 만들어진 시간, 기본 5초 —
   * 꾸러미의 파일은 늘 설치 시각보다 앞이고, Claude Code start.js는 불러오고 20초 뒤에 써요). 시험에서 바꿔요.
   */
  cacheMinDelayMs?: number;
}

export interface AgentUpdateCheck {
  /** 이 확장만(창은 제 에이전트만 — Claude 창이 Codex 600MB를 기다리지 않게). 없으면 모두 */
  ids?: readonly string[];
  /** 사용자가 누른 확인 — 정해진 확인과 달리 지난번에 깔리지 않은 같은 버전도 다시 해 봐요 */
  manual?: boolean;
}

/** 살펴본 Open VSX 판 — 받은 바이트의 sha256을 고정해 두고 깔기 직전에 다시 확인해요 */
interface Candidate {
  version: string;
  file: string;
  sha256: string;
  files: TreeHashes;
  /** 후보의 실제 대상 플랫폼(기준 찾기 열쇠) */
  platform: string;
  gallery?: ExtensionGallery;
  /** 어디서 왔는지 — 갤러리에서 받음 / 사용자가 고른 VSIX(복사본) */
  origin: 'gallery' | 'user-vsix';
  /** 후보가 된 때(사용자 VSIX의 보관 시간) */
  addedAt: number;
}

/** 깔린 판이 어디서 왔는지(확장마다 마지막으로 Mk42가 깐 판) — 데몬이 다시 떠도 남게 파일에 둬요 */
interface InstalledOrigin {
  version: string;
  origin: Candidate['origin'];
}

/** 깔린 판의 출처 기록 파일 */
export function installedOriginsPath(home: string): string {
  return join(home, 'verify', 'installed-origins.json');
}

interface ExtState {
  update: AgentExtensionUpdate;
  /** 확인을 기다리는(검증 안 된) 후보 */
  candidate?: Candidate;
  /** 깔린 버전의 검증을 마친 버전 */
  checkedInstalled?: string;
  /** 깔린 버전이 verified 일 때 그 기준의 출처 */
  installedVerifiedBy?: ExtensionReferenceVia;
}

/** 기준 찾기 결과: 기준 / 막아야 함(까닭과 함께) / 없음(undefined) */
type ReferenceOutcome = ReferenceResult | { block: string; kind: ExtensionBlockKind } | undefined;

export class AgentExtensionUpdater {
  #opts: AgentExtensionUpdaterOptions;
  #running = new Map<string, Promise<AgentExtensionUpdate[]>>();
  /** 확장마다 한 번에 하나 */
  #locks = new Map<string, Promise<unknown>>();
  /** 정해진 확인에서 깔리지 않은·막힌 버전 — 같은 버전이면 다시 받지 않아요(엔진 비호환 등으로 수백 MB를 정해진 확인마다 받지 않게) */
  #failed = new Map<string, string>();
  #state = new Map<string, ExtState>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** 걸어 둔 타이머가 울릴 때(performance.now 기준 — 타이머와 같은 단조 시계라 벽시계가 바뀌어도 어긋나지 않아요) */
  #timerDue = 0;
  #closed = false;
  #seq = 0;
  /** 공식 VSIX 길을 권하는 공급원마다 공식 목록의 가장 새 판(확인마다 다시 읽어요) */
  #newestListed = new Map<string, string | undefined>();
  /** «갤러리에 이 앱에서 도는 정식판이 없음» 으로 끝난 결과(그 결과 객체만 — 다음 결과가 st.update를 바꾸면 저절로 빠져요) */
  #noRelease = new WeakSet<AgentExtensionUpdate>();
  /** 깔린 판의 출처(확장 ID 소문자 → 기록). 처음 쓸 때 파일에서 읽어요 */
  #origins: Map<string, InstalledOrigin> | undefined;

  constructor(opts: AgentExtensionUpdaterOptions) {
    this.#opts = opts;
  }

  /** 지난 실행이 남긴 받은 파일·시험 폴더를 치우고, 시작 몇 분 뒤 한 번, 그 뒤로 간격마다 */
  start(): void {
    void this.#sweepLeftovers();
    this.#schedule(this.#opts.firstDelayMs ?? DEFAULT_FIRST_DELAY_MS);
  }

  close(): void {
    this.#closed = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** 마지막으로 확인한 상태(네트워크 없이) */
  status(ids?: readonly string[]): AgentExtensionUpdate[] {
    const out: AgentExtensionUpdate[] = [];
    for (const s of this.#sources(ids)) {
      const u = this.#state.get(s.id)?.update;
      if (u) out.push(this.#withOffer(s, u));
    }
    return out;
  }

  /** 결과 사본 + 공식 VSIX 길 권하기(그 공급원이 권하게 돼 있을 때만) */
  #withOffer(src: AgentExtensionSource | undefined, u: AgentExtensionUpdate): AgentExtensionUpdate {
    const { userVsix: _old, ...rest } = u;
    if (!src?.userVsixOffer) return { ...rest };
    const offer = userVsixOffer(rest, this.#newestListed.get(src.id), TARGET_PLATFORM, this.#noRelease.has(u));
    return offer ? { ...rest, userVsix: offer } : { ...rest };
  }

  /** 지금 확인해요. 같은 확인이 이미 돌고 있으면 그 결과를 같이 기다려요 */
  check(req: AgentUpdateCheck = {}): Promise<AgentExtensionUpdate[]> {
    const sources = this.#sources(req.ids);
    // ids로 콕 집은 확인만 깔려 있지 않은 필요할 때 깔기(onDemand) 확장을 받아요
    const explicit = req.ids !== undefined;
    const key = `${req.manual ? 'm' : 'a'}|${explicit ? 'e' : 'all'}|${sources.map((s) => s.id).join(',')}`;
    let p = this.#running.get(key);
    if (!p) {
      p = this.#check(sources, req.manual === true, explicit).finally(() => {
        this.#running.delete(key);
        this.#pullTimerForward();
      });
      this.#running.set(key, p);
    }
    return p;
  }

  /**
   * 사용자가 위험을 감수하고 검증되지 않은 버전을 깔아요 — 그 버전이 지금 확인을 기다리는 것일 때만. 깔기 전에 기준을 한 번 더 찾아서,
   * 그사이 기준이 생겼으면 대조해요(같으면 검증된 것으로 깔고, 다르면 막고 거절해요). 막힌 버전·다른 버전은 거절해요.
   */
  installUnverified(id: string, version: string): Promise<AgentExtensionUpdate> {
    return this.#withLock(id, async () => {
      const st = this.#state.get(id);
      const c = st?.candidate;
      if (!st || st.update.status !== 'pending' || !c || c.version !== version) throw new Error(`${id} ${version} is not waiting for approval`);
      // 오래 기다린 사용자 파일은 정해진 확인을 기다리지 않고 여기서도 버려요 — 고른 지 오래된 파일을 나중에 승인하지 않게
      if (c.origin === 'user-vsix' && Date.now() - c.addedAt > (this.#opts.userCandidateTtlMs ?? USER_CANDIDATE_TTL_MS)) {
        await this.#dropCandidate(st);
        // 다음 확인이 갤러리 판으로 다시 채워요 — 그때까지는 기다리는 것 없이
        const { pending: _p, verification: _v, reason: _r, source: _s, latest: _l, ...rest } = st.update;
        st.update = { ...rest, status: 'current' };
        this.#opts.onUpdated?.([id]);
        throw new Error(`${id} ${version}: the chosen file waited too long for approval and was dropped — choose it again`);
      }
      const target = await this.#opts.target();
      if (!target) throw new Error('no Mark42 app to install into');
      const ref = await this.#tryReference(target, { id, version, platform: c.platform, gallery: c.gallery });
      if (ref && 'block' in ref) {
        await this.#block(st, id, this.#baseOf(st, id, await newestInstalledVersion(target.extensionsDir, id)), c, ref.block, ref.kind);
        this.#opts.onUpdated?.([id]);
        throw new Error(`${id} ${version} was blocked and not installed (${ref.block})`);
      }
      if (ref) {
        const u = await this.#decide(st, id, target, c, ref);
        this.#opts.onUpdated?.([id]);
        if (u.status === 'blocked') throw new Error(`${id} ${version} differs from the official build and was not installed`);
        return this.#withOffer(this.#sources([id])[0], u);
      }
      this.#opts.log?.warn(`agent extension ${id} ${version}: installing an UNVERIFIED ${c.origin === 'user-vsix' ? 'user-chosen VSIX' : 'build'} at the user's request`);
      const u = await this.#install(st, id, target, c, 'unverified');
      this.#opts.onUpdated?.([id]);
      return this.#withOffer(this.#sources([id])[0], u);
    });
  }

  /**
   * 사용자가 고른 VSIX로 깔아요(창의 «공식 VSIX 고르기»). 원본은 건드리지 않고 제 캐시로 복사해 sha256을 고정한 뒤, 갤러리 판과 같은 길로
   * 살펴보고 대조해요: 기준과 같으면 깔고(verified), 다르면 막아서 blocked를 돌려주고(던지지 않아요 — 창이 설명해요), 기준이 없으면
   * pending(source user-vsix)으로 두고 사용자 확인(installUnverified)을 기다려요. 경로가 맞지 않거나·살펴볼 수 없거나·다른 확장·다른
   * 플랫폼·더 낮은 버전이면 복사본을 지우고 throw해요(상태는 그대로). 같은 버전이면 다시 깔아요.
   */
  installFromVsix(id: string, path: string): Promise<AgentExtensionUpdate> {
    const src = this.#sources([id])[0];
    if (!src) return Promise.reject(new Error(`${id} is not an agent extension Mk42 manages`));
    // 그 확장의 확인(받기 수백 MB·시험 설치·설치)이 돌고 있으면 줄 서지 않고 바로 알려요 — 뒤에서 기다리다 창의 기다림이 먼저 끝나면
    // 창은 «실패» 를 보이는데 데몬은 나중에 그 파일을 깔거나 확인 대기로 둘 수 있어서요
    if (this.#locks.has(src.id)) return Promise.reject(new Error(`an update check of ${src.id} is running — try again in a few minutes`));
    return this.#withLock(src.id, () => this.#installFromVsix(src, path));
  }

  async #installFromVsix(src: AgentExtensionSource, path: string): Promise<AgentExtensionUpdate> {
    const id = src.id;
    const target = await this.#opts.target();
    if (!target) throw new Error('no Mark42 app to install into');
    await validateUserVsixPath(path);
    const dir = join(this.#opts.home, 'cache', 'vsix');
    await fsp.mkdir(dir, { recursive: true });
    const file = join(dir, `user-${id}-${process.pid}-${Date.now().toString(36)}-${++this.#seq}.vsix`);
    try {
      await fsp.copyFile(path, file, fsConstants.COPYFILE_EXCL);
    } catch (e) {
      await fsp.rm(file, { force: true }).catch(() => undefined);
      throw new Error(`the chosen file could not be copied (${errMsg(e)})`);
    }
    const reject = async (msg: string): Promise<never> => {
      await fsp.rm(file, { force: true }).catch(() => undefined);
      throw new Error(msg.slice(0, 400));
    };
    let sha256: string;
    let inspected: { id?: string; version: string; platform?: string; files: TreeHashes };
    try {
      sha256 = await sha256File(file);
      inspected = await this.#verifier(target).candidate(id, file);
    } catch (e) {
      // 갤러리 판의 «다시 받지 않음» 기록(#failed)은 건드리지 않아요 — 사용자 파일 탓이에요
      return reject(`the chosen file could not be inspected (${errMsg(e)})`);
    }
    const version = inspected.version;
    if (!inspected.id || inspected.id.toLowerCase() !== id.toLowerCase()) {
      return reject(`the chosen file is ${inspected.id ?? 'an unknown extension'} ${version}, not ${id}`);
    }
    if (!VERSION.test(version)) return reject(`the chosen file has no release version (${version})`);
    const platform = inspected.platform ?? 'universal';
    if (platform !== 'universal' && platform !== TARGET_PLATFORM) return reject(`the chosen file is built for ${platform}; this PC needs ${TARGET_PLATFORM}`);
    const installed = await newestInstalledVersion(target.extensionsDir, id);
    if (installed && compareVersions(version, installed) < 0) return reject(`the chosen file (${version}) is older than the installed ${installed}; Mk42 does not downgrade`);
    let st = this.#state.get(id);
    if (!st) {
      st = { update: { id, status: 'current' } };
      this.#state.set(id, st);
    }
    // 고른 파일이 기다리던 후보(갤러리 판이든 앞서 고른 파일이든)를 대신해요
    await this.#dropCandidate(st);
    const c: Candidate = { version, file, sha256, files: inspected.files, platform, origin: 'user-vsix', addedAt: Date.now() };
    const base = this.#baseOf(st, id, installed);
    this.#opts.log?.info(`agent extension ${id} ${version}: checking a user-chosen VSIX (${platform})`);
    const ref = await this.#tryReference(target, { id, version, platform });
    let u: AgentExtensionUpdate;
    if (ref && 'block' in ref) u = await this.#block(st, id, base, c, ref.block, ref.kind);
    else if (ref) u = await this.#decide(st, id, target, c, ref);
    else {
      st.candidate = c;
      const reason = this.#lastReferenceError ?? 'no official build hashes to compare with';
      this.#opts.log?.warn(`agent extension ${id} ${version}: user-chosen VSIX not verified against the official build (${reason}); waiting for the user`);
      u = st.update = { ...base, latest: version, status: 'pending', verification: 'unverified', pending: version, reason, source: 'user-vsix' };
    }
    this.#opts.onUpdated?.([id]);
    return this.#withOffer(src, u);
  }

  #sources(ids?: readonly string[]): AgentExtensionSource[] {
    return (this.#opts.sources ?? AGENT_EXTENSION_SOURCES).filter((s) => !ids || ids.some((id) => id.toLowerCase() === s.id.toLowerCase()));
  }

  #withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const p = (this.#locks.get(id) ?? Promise.resolve()).then(fn, fn);
    const tail = p.then(
      () => undefined,
      () => undefined,
    );
    this.#locks.set(id, tail);
    void tail.then(() => {
      if (this.#locks.get(id) === tail) this.#locks.delete(id);
    });
    return p;
  }

  #schedule(ms: number): void {
    if (this.#closed) return;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timerDue = performance.now() + ms;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.check()
        .catch((e) => this.#opts.log?.warn(`agent extension update check failed: ${errMsg(e)}`))
        .finally(() => this.#schedule(this.#nextDelay()));
    }, ms);
    this.#timer.unref?.();
  }

  /** 확인을 기다리는 판이 있으면 더 자주(기준이 생겼는지만 다시 봐요), 아니면 정해진 간격 */
  #nextDelay(): number {
    const interval = this.#opts.intervalMs ?? DEFAULT_INTERVAL_MS;
    return this.#waitingForReference() ? Math.min(interval, this.#opts.pendingRetryMs ?? DEFAULT_PENDING_RETRY_MS) : interval;
  }

  #waitingForReference(): boolean {
    for (const st of this.#state.values()) if (st.candidate) return true;
    return false;
  }

  /**
   * 창이 부른 확인(정해진 타이머 밖)이 «확인 대기»로 끝났으면, 걸어 둔 타이머가 더 늦을 때 다시 대조할 시점으로 당겨요.
   * 정해진 확인이 도는 중(타이머 없음)이면 그 확인이 끝나며 알아서 정해요.
   */
  #pullTimerForward(): void {
    if (this.#closed || !this.#timer || !this.#waitingForReference()) return;
    const ms = this.#nextDelay();
    if (this.#timerDue - performance.now() > ms) this.#schedule(ms);
  }

  #verifier(target: AgentUpdateTarget): ExtensionVerifier {
    if (this.#opts.verifier) return this.#opts.verifier;
    const env = this.#opts.env ?? {};
    const log = this.#opts.log;
    const home = this.#opts.home;
    return {
      reference: async (q) => {
        if (!this.#opts.reference) throw new Error(`no reference hashes for ${q.id} ${q.version} yet`);
        return this.#opts.reference.reference(q);
      },
      candidate: (id, vsix) => stageInstallAndHash({ exe: target.exe, installArg: vsix, id, workDir: join(home, 'verify'), env, log }),
      installed: (folder) => hashTree(folder),
    };
  }

  async #check(sources: readonly AgentExtensionSource[], manual: boolean, explicit: boolean): Promise<AgentExtensionUpdate[]> {
    const target = await this.#opts.target();
    if (!target) return [];
    const cacheDir = join(this.#opts.home, 'cache', 'vsix');
    const changed: string[] = [];
    const out: AgentExtensionUpdate[] = [];
    await this.#refreshListed(sources);
    for (const src of sources) {
      // 필요할 때 깔기 확장이 깔려 있지 않으면 콕 집은 확인이 아닌 한 건너뛰어요(쓰지 않는 사용자에게 받아 깔지 않게)
      if (src.onDemand && !explicit && !this.#state.get(src.id)?.candidate && !(await newestInstalledVersion(target.extensionsDir, src.id))) continue;
      const before = this.#state.get(src.id)?.update;
      const beforeOffer = this.#lastOffer.get(src.id);
      const u = this.#withOffer(src, await this.#withLock(src.id, () => this.#checkOne(src, target, cacheDir, manual)));
      const offerKey = u.userVsix ? `${u.userVsix.reason}|${u.userVsix.version ?? ''}` : '';
      this.#lastOffer.set(src.id, offerKey);
      if (
        !before ||
        before.status !== u.status ||
        before.installed !== u.installed ||
        before.pending !== u.pending ||
        before.installedVerification !== u.installedVerification ||
        before.installedVerifiedBy !== u.installedVerifiedBy ||
        before.verifiedBy !== u.verifiedBy ||
        before.blockKind !== u.blockKind ||
        before.source !== u.source ||
        (beforeOffer ?? '') !== offerKey ||
        u.status === 'updated'
      ) {
        changed.push(src.id);
      }
      out.push(u);
    }
    if (changed.length > 0) this.#opts.onUpdated?.(changed);
    return out;
  }

  /** 지난 확인 때 알린 권하기(까닭|버전) — 바뀌면 창에 알려요 */
  #lastOffer = new Map<string, string>();

  /** 공식 VSIX 길을 권하는 공급원마다 공식 목록의 가장 새 판을 다시 읽어요(못 읽으면 모름) */
  async #refreshListed(sources: readonly AgentExtensionSource[]): Promise<void> {
    const ref = this.#opts.reference;
    for (const src of sources) {
      if (!src.userVsixOffer) continue;
      let newest: string | undefined;
      try {
        // 공식 VSIX는 Marketplace에서 받으니 Marketplace 항목의 번호만(Open VSX 번호 26.5MMDD가 늘 더 커 보여서 섞지 않아요)
        for (const v of (await ref?.listed?.(src.id, TARGET_PLATFORM, 'marketplace')) ?? []) if (VERSION.test(v) && (!newest || compareVersions(v, newest) > 0)) newest = v;
      } catch (e) {
        this.#opts.log?.info(`agent extension ${src.id}: official versions not listed (${errMsg(e)})`);
      }
      this.#newestListed.set(src.id, newest);
    }
  }

  async #checkOne(src: AgentExtensionSource, target: AgentUpdateTarget, cacheDir: string, manual: boolean): Promise<AgentExtensionUpdate> {
    let st = this.#state.get(src.id);
    if (!st) {
      st = { update: { id: src.id, status: 'current' } };
      this.#state.set(src.id, st);
    }
    const installed = await newestInstalledVersion(target.extensionsDir, src.id);
    const installedVerification = await this.#installedVerification(src, target, st, installed, manual);
    const base = this.#baseOf(st, src.id, installed, installedVerification);
    // 사용자가 고른 VSIX가 기다리는 동안에는 갤러리 판으로 바꿔치지 않고 기준만 다시 찾아요 — 더 높은 판이 깔렸거나 오래되면 버려요
    if (st.candidate?.origin === 'user-vsix') {
      const c = st.candidate;
      if ((installed && compareVersions(installed, c.version) > 0) || Date.now() - c.addedAt > (this.#opts.userCandidateTtlMs ?? USER_CANDIDATE_TTL_MS)) {
        this.#opts.log?.info(`agent extension ${src.id} ${c.version}: dropping the user-chosen VSIX that was waiting for approval`);
        await this.#dropCandidate(st);
      } else {
        const ref = await this.#tryReference(target, { id: src.id, version: c.version, platform: c.platform });
        if (ref && 'block' in ref) return this.#block(st, src.id, base, c, ref.block, ref.kind);
        if (ref) return this.#decide(st, src.id, target, c, ref);
        return (st.update = { ...base, latest: c.version, status: 'pending', verification: 'unverified', pending: c.version, reason: st.update.reason, source: 'user-vsix' });
      }
    }
    let latest: string | undefined;
    try {
      latest = await src.latest(target.appVersion);
    } catch (e) {
      return (st.update = { ...base, ...this.#pendingFields(st), status: st.candidate ? 'pending' : 'failed', error: `latest version not known (${errMsg(e)})` });
    }
    if (!latest && !installed) {
      // 깔린 것도 없고 깔 수 있는 정식판도 없어요(최신이 시험판이거나 이 앱보다 새 엔진을 요구) — «최신»이 아니라 실패로 알려요
      await this.#dropCandidate(st);
      const u: AgentExtensionUpdate = (st.update = { ...base, status: 'failed', error: `no release that runs on this app${target.appVersion ? ` (${target.appVersion})` : ''} yet` });
      this.#noRelease.add(u);
      return u;
    }
    if (!latest || (installed && compareVersions(installed, latest) >= 0)) {
      await this.#dropCandidate(st);
      const u: AgentExtensionUpdate = (st.update = { ...base, ...(latest ? { latest } : {}), status: 'current' });
      // 깔린 판은 있는데 갤러리에 정식판이 없어요 — 공식 VSIX 길을 권할 수 있게 표시해요(올릴 길이 그것뿐)
      if (!latest) this.#noRelease.add(u);
      return u;
    }
    // 확인을 기다리는 같은 버전 — 다시 받지 않고, 그사이 기준이 생겼는지만 다시 봐요
    if (st.candidate && st.candidate.version === latest) {
      const c = st.candidate;
      const ref = await this.#tryReference(target, { id: src.id, version: latest, platform: c.platform, gallery: c.gallery });
      if (ref && 'block' in ref) return this.#block(st, src.id, base, c, ref.block, ref.kind);
      if (ref) return this.#decide(st, src.id, target, c, ref);
      return (st.update = { ...base, latest, status: 'pending', verification: 'unverified', pending: latest, reason: st.update.reason, source: c.origin });
    }
    if (!manual && this.#failed.get(src.id) === latest) {
      const prev = (st.update.status === 'blocked' || st.update.status === 'failed') && st.update.latest === latest ? st.update : undefined;
      return (st.update = prev
        ? { ...prev, ...base }
        : { ...base, latest, status: 'failed', error: `${latest} did not install last time; press the update button to retry` });
    }
    await this.#dropCandidate(st);
    let file: string;
    let sha256: string;
    try {
      file = await this.#uniqueCopy(await src.download(latest, cacheDir));
      sha256 = await sha256File(file);
    } catch (e) {
      this.#failed.set(src.id, latest);
      return (st.update = { ...base, latest, status: 'failed', error: `download failed (${errMsg(e)})`.slice(0, 400) });
    }
    if (!src.verify) {
      return this.#install(
        st,
        src.id,
        target,
        { version: latest, file, sha256, files: {}, platform: TARGET_PLATFORM, gallery: src.gallery, origin: 'gallery', addedAt: Date.now() },
        src.verification ?? 'marketplace',
      );
    }
    // 시험 폴더에 깔아 살펴봐요 — 깔리지도 않으면(엔진 비호환·깨진 파일·다른 ID) 실패예요, 사용자 확인 대상이 아니에요
    let inspected: { id?: string; version: string; platform?: string; files: TreeHashes };
    try {
      inspected = await this.#verifier(target).candidate(src.id, file);
    } catch (e) {
      await fsp.rm(file, { force: true }).catch(() => undefined);
      this.#failed.set(src.id, latest);
      return (st.update = { ...base, latest, status: 'failed', error: `the Open VSX build could not be inspected (${errMsg(e)})`.slice(0, 400) });
    }
    const candidate: Candidate = {
      version: latest,
      file,
      sha256,
      files: inspected.files,
      platform: inspected.platform ?? TARGET_PLATFORM,
      gallery: src.gallery,
      origin: 'gallery',
      addedAt: Date.now(),
    };
    if (inspected.version !== latest || (inspected.id !== undefined && inspected.id.toLowerCase() !== src.id.toLowerCase())) {
      return this.#block(st, src.id, base, candidate, `the Open VSX file is ${inspected.id ?? src.id} ${inspected.version}, not ${src.id} ${latest}`);
    }
    // 갤러리에는 이 PC 플랫폼 판(없으면 범용 판)을 물었어요 — 다른 플랫폼이라는 파일은 물은 것이 아니에요
    if (candidate.platform !== TARGET_PLATFORM && candidate.platform !== 'universal') {
      return this.#block(st, src.id, base, candidate, `the Open VSX file is built for ${candidate.platform}, not ${TARGET_PLATFORM}`);
    }
    const ref = await this.#tryReference(target, { id: src.id, version: latest, platform: candidate.platform, gallery: candidate.gallery });
    if (ref && 'block' in ref) return this.#block(st, src.id, base, candidate, ref.block, ref.kind);
    if (ref) return this.#decide(st, src.id, target, candidate, ref);
    st.candidate = candidate;
    const reason = this.#lastReferenceError ?? 'no official build hashes to compare with';
    this.#opts.log?.warn(`agent extension ${src.id} ${latest}: not verified against the official build (${reason}); waiting for the user`);
    return (st.update = { ...base, latest, status: 'pending', verification: 'unverified', pending: latest, reason, source: 'gallery' });
  }

  #lastReferenceError: string | undefined;

  /**
   * 기준 해시 — 없으면 undefined(이유는 #lastReferenceError). 기준끼리 어긋남·회수된 판은 { block }(막아요).
   * 목록 만료·서명 확인 실패·되돌림처럼 «믿을 기준이 없음»은 막지 않고 undefined예요(사용자 확인 길).
   */
  async #tryReference(target: AgentUpdateTarget, q: ReferenceQuery): Promise<ReferenceOutcome> {
    try {
      const r = await this.#verifier(target).reference(q);
      this.#lastReferenceError = undefined;
      return r;
    } catch (e) {
      if (isBlockingReferenceError(e)) {
        this.#lastReferenceError = undefined;
        return { block: errMsg(e).slice(0, 300), kind: blockKindOf(e) };
      }
      this.#lastReferenceError = `no official build hashes to compare with (${errMsg(e)})`.slice(0, 300);
      return undefined;
    }
  }

  /** 결과의 앞부분(ID·깔린 버전·깔린 판 검증) */
  #baseOf(
    st: ExtState,
    id: string,
    installed: string | undefined,
    iv: ExtensionVerification | undefined = st.update.installedVerification,
  ): Pick<AgentExtensionUpdate, 'id' | 'installed' | 'installedVerification' | 'installedVerifiedBy'> {
    return {
      id,
      installed,
      ...(iv ? { installedVerification: iv } : {}),
      ...(iv === 'verified' && st.installedVerifiedBy ? { installedVerifiedBy: st.installedVerifiedBy } : {}),
    };
  }

  /** 기준과 대조해 같으면 깔고 다르면 막아요 */
  async #decide(st: ExtState, id: string, target: AgentUpdateTarget, c: Candidate, ref: ReferenceResult): Promise<AgentExtensionUpdate> {
    const cmp = compareTrees(ref.files, c.files);
    const base = this.#baseOf(st, id, await newestInstalledVersion(target.extensionsDir, id));
    if (!cmp.same) {
      const sample = [...cmp.differ, ...cmp.missing, ...cmp.extra].slice(0, 3).join(', ');
      return this.#block(st, id, base, c, `${cmp.differ.length} differ, ${cmp.missing.length} missing, ${cmp.extra.length} extra files (${sample})`.slice(0, 300));
    }
    const what = c.origin === 'user-vsix' ? 'user-chosen VSIX' : 'gallery build';
    this.#opts.log?.info(`agent extension ${id} ${c.version}: ${what} matches the official build (${Object.keys(ref.files).length} files, via ${ref.via})`);
    return this.#install(st, id, target, c, 'verified', ref.via);
  }

  async #block(
    st: ExtState,
    id: string,
    base: Partial<AgentExtensionUpdate>,
    c: Candidate,
    reason: string,
    blockKind: ExtensionBlockKind = 'mismatch',
  ): Promise<AgentExtensionUpdate> {
    await fsp.rm(c.file, { force: true }).catch(() => undefined);
    if (st.candidate === c) st.candidate = undefined;
    // 사용자 파일이 막혔다고 갤러리의 같은 버전을 «다시 받지 않음» 으로 두지 않아요
    if (c.origin === 'gallery') this.#failed.set(id, c.version);
    const what =
      blockKind === 'revoked'
        ? 'revoked from the official hash list'
        : blockKind === 'conflict'
          ? 'the official references disagree'
          : c.origin === 'user-vsix'
            ? 'user-chosen VSIX differs from the official build'
            : 'gallery build differs from the official build';
    this.#opts.log?.warn(`agent extension ${id} ${c.version}: ${what} — BLOCKED (${reason})`);
    // verification은 옛 창도 막힘(✖)으로 보이게 mismatch 그대로 두고, 까닭은 blockKind로 알려요
    return (st.update = { ...base, id, latest: c.version, status: 'blocked', verification: 'mismatch', reason, blockKind, source: c.origin });
  }

  /** 고정한 바이트 그대로인지 다시 확인하고 그 파일로 깔아요 */
  async #install(
    st: ExtState,
    id: string,
    target: AgentUpdateTarget,
    c: Candidate,
    verification: ExtensionVerification,
    verifiedBy?: ExtensionReferenceVia,
  ): Promise<AgentExtensionUpdate> {
    // 같은 버전이 깔려 있으면 다시 깔기(사용자가 고른 공식 VSIX로 깔린 판을 바꿀 때)
    const reinstall = (await newestInstalledVersion(target.extensionsDir, id)) === c.version;
    const r = await this.#opts.installer.updateExtension(
      target,
      id,
      c.version,
      async () => {
        if ((await sha256File(c.file)) !== c.sha256) throw new Error('the VSIX changed after it was checked');
        return c.file;
      },
      { reinstall },
    );
    await fsp.rm(c.file, { force: true }).catch(() => undefined);
    if (st.candidate === c) st.candidate = undefined;
    if (r.status === 'failed') {
      if (c.origin === 'gallery') this.#failed.set(id, c.version);
      this.#opts.log?.warn(`agent extension ${id} ${reinstall ? 'reinstall of' : 'update to'} ${c.version} failed: ${r.error ?? '?'}`);
    } else {
      this.#failed.delete(id);
    }
    if (r.status === 'updated') {
      st.checkedInstalled = r.installed;
      st.installedVerifiedBy = verification === 'verified' ? verifiedBy : undefined;
      if (r.installed) await this.#recordOrigin(id, r.installed, c.origin);
    }
    let installedVerification = r.status === 'updated' ? verification : st.update.installedVerification;
    let status = r.status;
    let error = r.error;
    const src = this.#sources([id])[0];
    if (reinstall && src && r.status !== 'current') {
      // 같은 버전 다시 깔기는 폴더 이름이 그대로라 CLI 결과만으로는 몰라요 — 다른 창이 쓰는 파일이 잠겨 지우다 말았거나 옛 파일이
      // 남았을 수 있어요. 성공이든 실패든 깔린 폴더를 같은 기준과 다시 대조해 그 결과를 알려요
      st.checkedInstalled = undefined;
      const now = r.installed ?? (await newestInstalledVersion(target.extensionsDir, id));
      installedVerification = await this.#installedVerification(src, target, st, now, false);
      if (r.status === 'updated' && installedVerification === 'mismatch') {
        status = 'failed';
        // 창은 같은 버전 실패에 «다른 창이 쓰는 중이면 닫고 다시» 를 덧붙여요
        error = `the reinstalled ${id} ${c.version} does not match the checked file`;
        this.#opts.log?.warn(`agent extension ${id} ${c.version}: reinstalled, but the INSTALLED copy differs from the checked file`);
      }
    }
    return (st.update = {
      id,
      installed: r.installed,
      ...(installedVerification ? { installedVerification } : {}),
      ...(installedVerification === 'verified' && st.installedVerifiedBy ? { installedVerifiedBy: st.installedVerifiedBy } : {}),
      latest: c.version,
      status,
      verification,
      ...(verification === 'verified' && verifiedBy ? { verifiedBy } : {}),
      source: c.origin,
      ...(error ? { error: error.slice(0, 400) } : {}),
    });
  }

  /** 깔린 판 출처 기록(처음 부를 때 파일에서 읽어요 — 없거나 깨졌으면 빈 기록) */
  async #loadOrigins(): Promise<Map<string, InstalledOrigin>> {
    if (this.#origins) return this.#origins;
    const m = new Map<string, InstalledOrigin>();
    try {
      const raw = JSON.parse(await fsp.readFile(installedOriginsPath(this.#opts.home), 'utf8')) as unknown;
      if (raw && typeof raw === 'object') {
        for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
          const o = v as Partial<InstalledOrigin> | null;
          if (o && typeof o.version === 'string' && (o.origin === 'gallery' || o.origin === 'user-vsix')) m.set(k.toLowerCase(), { version: o.version, origin: o.origin });
        }
      }
    } catch {
      // 없거나 깨졌으면 빈 기록 — 출처를 모르는 판은 공급원 판으로 봐요(예전과 같아요)
    }
    this.#origins ??= m;
    return this.#origins;
  }

  /** Mk42가 깐 판의 출처를 남겨요(임시 파일에 쓰고 이름 바꾸기) — 못 써도 설치는 그대로(로그만) */
  async #recordOrigin(id: string, version: string, origin: Candidate['origin']): Promise<void> {
    const m = await this.#loadOrigins();
    m.set(id.toLowerCase(), { version, origin });
    const file = installedOriginsPath(this.#opts.home);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      await fsp.mkdir(join(this.#opts.home, 'verify'), { recursive: true });
      await fsp.writeFile(tmp, JSON.stringify(Object.fromEntries(m), null, 2));
      await fsp.rename(tmp, file);
    } catch (e) {
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
      this.#opts.log?.warn(`agent extension ${id} ${version}: could not record where the installed copy came from (${errMsg(e)})`);
    }
  }

  /** 깔린 그 버전을 Mk42가 사용자가 고른 VSIX로 깔았는지 */
  async #installedFromUserFile(id: string, installed: string): Promise<boolean> {
    const o = (await this.#loadOrigins()).get(id.toLowerCase());
    return o?.version === installed && o.origin === 'user-vsix';
  }

  #pendingFields(st: ExtState): Partial<AgentExtensionUpdate> {
    return st.candidate
      ? { latest: st.candidate.version, pending: st.candidate.version, verification: 'unverified', reason: st.update.reason, source: st.candidate.origin }
      : {};
  }

  /**
   * 깔린 버전도 한 번 대조해 둬요(버전마다 한 번 — 검증 못 했으면 수동 확인 때 다시). 믿는 출처(verify false)는 그 출처에서 깐 판만
   * 출처 표시(marketplace 등)를 붙이고, 사용자가 고른 VSIX로 깐 판은 출처 표시를 빌리지 않고 기준과 대조해요(깐 때의 결과를 그대로 두고,
   * 데몬이 다시 뜨면 다시 대조).
   */
  async #installedVerification(
    src: AgentExtensionSource,
    target: AgentUpdateTarget,
    st: ExtState,
    installed: string | undefined,
    manual: boolean,
  ): Promise<ExtensionVerification | undefined> {
    if (!installed) return undefined;
    if (!src.verify && !(await this.#installedFromUserFile(src.id, installed))) return src.verification ?? 'marketplace';
    if (st.checkedInstalled === installed && !(manual && st.update.installedVerification === 'unverified')) return st.update.installedVerification;
    const prefix = `${src.id}-${installed}`.toLowerCase();
    let folder: string | undefined;
    try {
      folder = (await fsp.readdir(target.extensionsDir, { withFileTypes: true }))
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .find((n) => n.toLowerCase() === prefix || n.toLowerCase().startsWith(`${prefix}-`));
    } catch {
      return undefined;
    }
    if (!folder) return undefined;
    const verifier = this.#verifier(target);
    let result: ExtensionVerification;
    let via: ExtensionReferenceVia | undefined;
    const dir = join(target.extensionsDir, folder);
    try {
      // 깔린 판은 어느 갤러리에서 왔는지 모르니(사용자가 고른 VSIX일 수도) 갤러리는 비워요 — 플랫폼은 깔린 폴더의 실제 값
      const ref = await verifier.reference({ id: src.id, version: installed, platform: await vsixTargetPlatform(dir) });
      const reference = ref.files;
      via = ref.via;
      let files = await verifier.installed(dir);
      // 깔린 폴더에는 창이 확장을 불러오며 쓴 바이트코드 캐시가 생겨요 — 실행되는 코드라 «무시» 하지 않아요.
      // 이 PC에서 만든 것(스크립트보다 늦게 만들어짐)만 기록을 남기고 지운 뒤 다시 해시하고(다음 시작 때 검증된 스크립트에서
      // 다시 만들어져요), 꾸러미에 들어 있던 듯한 것은 지우지 않고 «다름» — 이미 실행됐을 수 있는 코드의 증거라서.
      // 실행 중인 창이 그 사이 캐시를 새로 쓸 수 있어 몇 번까지 되풀이해요. 갤러리 후보 대조는 그대로 엄격.
      const minDelay = this.#opts.cacheMinDelayMs ?? 5_000;
      const installedAt = await installedTimestamp(dir);
      const quarantine = join(this.#opts.home, 'verify', 'quarantine');
      const fromPackage = new Set<string>();
      for (let pass = 0; pass < 3; pass++) {
        const caches = runtimeCacheFiles(reference, files);
        if (!caches.length) break;
        const local: string[] = [];
        for (const c of caches) {
          const origin = await cacheOrigin(dir, c.file, installedAt, minDelay);
          if (origin === 'local') local.push(c.file);
          else if (origin === 'package') fromPackage.add(c.file);
        }
        if (fromPackage.size) break;
        for (const c of local) {
          const p = join(dir, ...c.split('/'));
          const what = await describeFile(p);
          const moved = await quarantineFile(p, quarantine, `${src.id}-${installed}-${c}`).catch((e) => {
            if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; // 그새 사라짐 — 다음 차례에 다시 봐요
            throw e;
          });
          if (moved) this.#opts.log?.info(`agent extension ${src.id} ${installed}: moved runtime bytecode cache ${c} (${what}) to ${moved} — rebuilt from the verified script on next start`);
        }
        files = await verifier.installed(dir);
      }
      const cmp = compareTrees(reference, files);
      result = !fromPackage.size && cmp.same ? 'verified' : 'mismatch';
      if (result === 'mismatch') {
        const detail = fromPackage.size
          ? `bytecode cache that came with the package (created before the install finished${installedAt === undefined ? ' — no install time' : ''}), kept as evidence: ${[...fromPackage].join(', ')}. If you know it is harmless, delete that file and press «check»`
          : cmp.same
            ? ''
            : `${cmp.differ.length} differ, ${cmp.missing.length} missing, ${cmp.extra.length} extra (${[...cmp.differ, ...cmp.missing, ...cmp.extra].slice(0, 3).join(', ')})`;
        this.#opts.log?.warn(`agent extension ${src.id} ${installed}: the INSTALLED copy differs from the official build — ${detail}`.slice(0, 700));
      }
    } catch (e) {
      if (isBlockingReferenceError(e)) {
        this.#opts.log?.warn(`agent extension ${src.id} ${installed}: the INSTALLED copy cannot be trusted — ${errMsg(e)}`.slice(0, 700));
        result = 'mismatch';
      } else {
        this.#opts.log?.info(`agent extension ${src.id} ${installed}: installed copy not verified (${errMsg(e)})`);
        result = 'unverified';
      }
    }
    st.checkedInstalled = installed;
    st.installedVerifiedBy = result === 'verified' ? via : undefined;
    const { installedVerifiedBy: _old, ...rest } = st.update;
    st.update = { ...rest, installedVerification: result, ...(st.installedVerifiedBy ? { installedVerifiedBy: st.installedVerifiedBy } : {}) };
    return result;
  }

  /** 받은 파일을 이 확인만의 이름으로 — 같은 버전을 다시 받아도 살펴본 파일을 덮지 않게 */
  async #uniqueCopy(file: string): Promise<string> {
    const unique = file.replace(/\.vsix$/i, '') + `-${process.pid}-${Date.now().toString(36)}-${++this.#seq}.vsix`;
    await fsp.rename(file, unique);
    return unique;
  }

  async #dropCandidate(st: ExtState): Promise<void> {
    if (st.candidate) await fsp.rm(st.candidate.file, { force: true }).catch(() => undefined);
    st.candidate = undefined;
  }

  /** 지난 실행(꺼짐·강제 종료)이 남긴 받은 VSIX·임시 파일·시험 폴더 — 확인 대기 상태는 메모리라 다시 받아요 */
  async #sweepLeftovers(): Promise<void> {
    const sweep = async (dir: string, match: (name: string) => boolean) => {
      let names: string[] = [];
      try {
        names = await fsp.readdir(dir);
      } catch {
        return;
      }
      for (const n of names.filter(match)) await fsp.rm(join(dir, n), { recursive: true, force: true }).catch(() => undefined);
    };
    await sweep(join(this.#opts.home, 'cache', 'vsix'), (n) => /\.(vsix|tmp)$/i.test(n));
    await sweep(join(this.#opts.home, 'verify'), (n) => n.startsWith('stage-'));
  }
}

async function sha256File(file: string): Promise<string> {
  const h = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    createReadStream(file)
      .on('data', (c) => h.update(c))
      .on('end', resolve)
      .on('error', reject);
  });
  return h.digest('hex');
}

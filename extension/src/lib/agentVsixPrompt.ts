// 공식 VSIX 길 — 사용자가 제 에이전트(Claude Code·Codex 등)에게 줄 프롬프트. 에이전트가 게시자의 공식 Visual Studio Marketplace 페이지에서
// 그 확장의 VSIX를 내려받아 «내려받기» 폴더에 두면, 사용자가 그 파일을 고르고 데몬이 공식 판과 대조해 깔아요. Mk42는 직접 받지 않아요.
// vscode 없이 시험할 수 있게 번역 함수를 받아요 — 아래 번역 원문들이 언어 번들 점검(l10n.test.ts)에 잡혀요.
import type { Translate } from './l10n.ts';

export type { Translate };

/** 게시자의 공식 페이지(Visual Studio Marketplace 목록 페이지 — 받기 API 주소는 쓰지 않아요) */
export const OFFICIAL_VSIX_SOURCES: Readonly<Record<string, { publisher: string; listing: string }>> = {
  'openai.chatgpt': { publisher: 'OpenAI', listing: 'https://marketplace.visualstudio.com/items?itemName=openai.chatgpt' },
  'anthropic.claude-code': { publisher: 'Anthropic', listing: 'https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code' },
  'google.google-antigravity': { publisher: 'Google', listing: 'https://marketplace.visualstudio.com/items?itemName=google.google-antigravity' },
};

/** 모르는 확장이면 ID로 목록 페이지 주소를 만들어요(게시자 이름은 ID 앞부분) */
export function officialSource(id: string): { publisher: string; listing: string } {
  const known = OFFICIAL_VSIX_SOURCES[id.toLowerCase()];
  if (known) return known;
  return { publisher: id.split('.')[0] ?? id, listing: `https://marketplace.visualstudio.com/items?itemName=${encodeURIComponent(id)}` };
}

/** 이 PC의 대상 플랫폼(데몬 galleryTargetPlatform과 같은 규칙) — 데몬이 알려 주지 않을 때 */
export function localTargetPlatform(platform: string = process.platform, arch: string = process.arch): string {
  const os = platform === 'win32' ? 'win32' : platform === 'darwin' ? 'darwin' : 'linux';
  const a = arch === 'arm64' ? 'arm64' : arch === 'arm' ? 'armhf' : 'x64';
  return `${os}-${a}`;
}

export interface OfficialVsixPromptOptions {
  id: string;
  /** 확장 이름(Codex 등) */
  name: string;
  /** 대상 플랫폼(예: win32-x64) */
  platform: string;
  /** 권하는 버전 — 없으면 최신 정식판 */
  version?: string;
  /** 저장할 폴더(사용자의 «내려받기» 폴더) */
  saveDir: string;
}

/**
 * 프롬프트에 적을 버전 — 데몬이 권한 버전, 없으면 갤러리 최신판이 쓸모 있을 때만. 회수·기준 어긋남으로 막힌 판(그 판을 다시 받아 오면 또 막혀요)이나
 * 이미 깔린 판이면 버전 없이(«가장 새 정식판»).
 */
export function promptVersion(
  offer: { version?: string } | undefined,
  st: { status?: string; blockKind?: string; latest?: string; installed?: string } | undefined,
): string | undefined {
  if (offer?.version) return offer.version;
  const latest = st?.latest;
  if (!latest) return undefined;
  if (st.status === 'blocked' && (st.blockKind === 'revoked' || st.blockKind === 'conflict')) return undefined;
  if (st.installed !== undefined && st.installed === latest) return undefined;
  return latest;
}

/** 에이전트에게 줄 프롬프트(줄바꿈으로 이은 여러 줄) */
export function officialVsixPrompt(t: Translate, o: OfficialVsixPromptOptions): string {
  const src = officialSource(o.id);
  const fileName = `${o.id}-${o.version ?? t('<version>')}-${o.platform}.vsix`;
  return [
    t('Please download the official VSIX package of the {0} extension for me. Do not install it.', o.name),
    t('- Extension ID: {0} (publisher: {1})', o.id, src.publisher),
    t('- Target platform: {0}', o.platform),
    o.version
      ? t('- Version: {0} (if that version is not offered, the latest stable release, never a pre-release)', o.version)
      : t('- Version: the latest stable release (never a pre-release)'),
    t('- Source: only the publisher\'s official listing page on the Visual Studio Marketplace: {0}. Do not use mirrors or third-party sites.', src.listing),
    t('- Save the file unchanged (do not unpack or repack it) in {0}, named like {1}. If you cannot write there, save it in the current working folder.', o.saveDir, fileName),
    t('When you are done, tell me the full path of the saved file, its size and its SHA-256.'),
  ].join('\n');
}

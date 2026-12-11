// Claude Code 플러그인 레지스트리(~/.claude/plugins/installed_plugins.json) — EG 마켓(@estregenesis-plugins·@eg-os)만, 이름·마켓·판·범위만.
// installPath·gitCommitSha·설치 시각은 꺼내지 않아요. 기계 수준 데이터라 폴더마다 같고, mtime으로 캐시해요.
import { join } from 'node:path';
import type { EgPlugin } from '@mark42/protocol';
import { samePath } from '@mark42/protocol/paths';
import { readGuarded } from './fsGuard.ts';
import { safeText } from './redact.ts';

export const EG_MARKETPLACES = ['estregenesis-plugins', 'eg-os'] as const;

interface RawEntry {
  scope: 'user' | 'project' | 'local' | null;
  projectPath: string | null;
  version: string | null;
}
interface Registry {
  sig: string;
  /** name@market → 항목들 */
  byKey: Map<string, RawEntry[]>;
}
let cached: { path: string; reg: Registry | null } | undefined;

function parse(text: string): Map<string, RawEntry[]> | null {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  const plugins = j && typeof j === 'object' ? (j as Record<string, unknown>).plugins : undefined;
  if (!plugins || typeof plugins !== 'object' || Array.isArray(plugins)) return null;
  const out = new Map<string, RawEntry[]>();
  for (const [key, list] of Object.entries(plugins as Record<string, unknown>)) {
    const at = key.lastIndexOf('@');
    if (at <= 0) continue;
    const market = key.slice(at + 1);
    if (!(EG_MARKETPLACES as readonly string[]).includes(market)) continue;
    if (!Array.isArray(list)) continue;
    const entries: RawEntry[] = [];
    for (const e of list) {
      if (!e || typeof e !== 'object') continue;
      const o = e as Record<string, unknown>;
      const scope = o.scope === 'user' || o.scope === 'project' || o.scope === 'local' ? o.scope : null;
      const version = typeof o.version === 'string' && /^[\w.+-]{1,40}$/.test(o.version) ? o.version : null;
      const projectPath = typeof o.projectPath === 'string' && o.projectPath.length < 1024 ? o.projectPath : null;
      entries.push({ scope, projectPath, version });
    }
    out.set(key, entries);
  }
  return out;
}

async function load(claudeDir: string): Promise<Registry | null> {
  const path = join(claudeDir, 'plugins', 'installed_plugins.json');
  const r = await readGuarded(path, 'plugins', { maxBytes: 4 * 1024 * 1024 });
  if (!r.ok) {
    cached = { path, reg: null };
    return null;
  }
  const sig = `${r.size}:${r.mtimeMs}`;
  if (cached?.path === path && cached.reg?.sig === sig) return cached.reg;
  const byKey = parse(r.text);
  const reg = byKey ? { sig, byKey } : null;
  cached = { path, reg };
  return reg;
}

/**
 * 그 폴더에서 보이는 EG 플러그인 — 그 폴더(projectPath)의 project/local 항목이 있으면 그것, 없으면 user 항목.
 * enabled = enabledPlugins(겹친 값)에 있으면 그 값, 없으면 null. 레지스트리를 못 읽으면 null
 */
export async function egPluginsFor(folder: string, claudeDir: string, enabled: ReadonlyMap<string, boolean>): Promise<EgPlugin[] | null> {
  const reg = await load(claudeDir);
  if (!reg) return null;
  const out: EgPlugin[] = [];
  for (const [key, entries] of reg.byKey) {
    const local = entries.find((e) => (e.scope === 'project' || e.scope === 'local') && e.projectPath && samePath(e.projectPath, folder));
    const user = entries.find((e) => e.scope === 'user');
    const e = local ?? user;
    if (!e) continue;
    const at = key.lastIndexOf('@');
    out.push({
      name: safeText(key.slice(0, at), 128) ?? '?', // 레지스트리 키 — IPC로 나가요
      marketplace: key.slice(at + 1),
      version: e.version,
      scope: e.scope,
      enabled: enabled.has(key) ? enabled.get(key)! : null,
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/** 시험용 */
export function clearPluginCache(): void {
  cached = undefined;
}

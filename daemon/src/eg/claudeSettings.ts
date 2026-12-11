// Claude 설정(settings.json·settings.local.json) 좁은 추출 — 이 파일 밖에서는 Claude 설정 JSON을 파싱하지 않아요(사용자 결정 U1).
// 돌려주는 건 셋뿐이에요: enabledPlugins 키(켜짐 여부), env 중 정해진 7개 이름의 값, 'pre-send-probe'를 담은 Stop 훅 명령 문자열.
// 파싱한 객체는 바로 버려요. 값은 메모리에만 — 로그·IPC로 그대로 내보내지 않아요(파생된 파일 이름·수만).
// EG가 채널 선언(.constellation-channels.json)이나 inbox-status 출력을 내면 그쪽이 먼저예요(bindings.ts).
import { join } from 'node:path';
import { lstatQuiet, readGuarded } from './fsGuard.ts';

/** env에서 꺼내는 이름(그 밖의 env는 보지도 담지도 않아요) */
export const PROBE_ENV_NAMES = [
  'INBOX_PATH',
  'CURSOR_FILE_PATH',
  'SELF_AGENT_ID',
  'CONSTELLATION_AGENT_ID',
  'AGENT_SESSIONS_PATH',
  'PROBE_RUNAWAY_BYTES',
  'LAST_SURFACED_CURSOR',
] as const;
export type ProbeEnvName = (typeof PROBE_ENV_NAMES)[number];
export type ProbeEnv = Partial<Record<ProbeEnvName, string>>;

export type SettingsScope = 'user' | 'project' | 'local';

export interface NarrowSettings {
  scope: SettingsScope;
  /** enabledPlugins 키 → 켜짐(불리언이 아니면 빼요) */
  enabledPlugins: Map<string, boolean>;
  env: ProbeEnv;
  /** Stop 훅 명령 중 'pre-send-probe'를 담은 것만 */
  probeHooks: string[];
}

const SETTINGS_MAX = 512 * 1024;
const MAX_HOOKS = 16;
const MAX_VALUE = 1024;

/** 텍스트 하나를 좁게 추출해요(시험용으로 따로 내보내요) */
export function extractNarrow(text: string, scope: SettingsScope): NarrowSettings | undefined {
  let j: unknown;
  try {
    j = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return undefined;
  const o = j as Record<string, unknown>;
  const out: NarrowSettings = { scope, enabledPlugins: new Map(), env: {}, probeHooks: [] };
  const ep = o.enabledPlugins;
  if (ep && typeof ep === 'object' && !Array.isArray(ep)) {
    for (const [k, v] of Object.entries(ep as Record<string, unknown>)) {
      if (typeof v === 'boolean' && k.length <= 200) out.enabledPlugins.set(k, v);
    }
  }
  const env = o.env;
  if (env && typeof env === 'object' && !Array.isArray(env)) {
    const e = env as Record<string, unknown>;
    for (const name of PROBE_ENV_NAMES) {
      const v = e[name];
      if (typeof v === 'string' && v.length <= MAX_VALUE) out.env[name] = v;
      else if (typeof v === 'number' && Number.isFinite(v)) out.env[name] = String(v);
    }
  }
  const hooks = o.hooks;
  const stop = hooks && typeof hooks === 'object' ? (hooks as Record<string, unknown>).Stop : undefined;
  if (Array.isArray(stop)) {
    for (const group of stop) {
      const list = group && typeof group === 'object' ? (group as Record<string, unknown>).hooks : undefined;
      if (!Array.isArray(list)) continue;
      for (const h of list) {
        const cmd = h && typeof h === 'object' ? (h as Record<string, unknown>).command : undefined;
        if (typeof cmd === 'string' && cmd.includes('pre-send-probe') && cmd.length <= 4096 && out.probeHooks.length < MAX_HOOKS)
          out.probeHooks.push(cmd);
      }
    }
  }
  return out;
}

interface CacheEntry {
  sig: string;
  value: NarrowSettings | undefined;
}
const cache = new Map<string, CacheEntry>();

async function readScope(path: string, scope: SettingsScope): Promise<NarrowSettings | undefined> {
  // 서명(크기·시각·inode)을 먼저 재요 — 같으면 열지 않아요(비밀이 섞일 수 있는 원문을 메모리에 덜 올려요, U1)
  const st = await lstatQuiet(path);
  if (!st || !st.isFile()) {
    cache.delete(path);
    return undefined;
  }
  const hit = cache.get(path);
  if (hit && hit.sig === `${Number(st.size)}:${Number(st.mtimeMs)}:${st.ino}`) return hit.value;
  const r = await readGuarded(path, 'settings', { maxBytes: SETTINGS_MAX });
  if (!r.ok) {
    cache.delete(path);
    return undefined;
  }
  const sig = `${r.size}:${r.mtimeMs}:${r.ino}`;
  const value = extractNarrow(r.text, scope);
  cache.set(path, { sig, value });
  if (cache.size > 256) cache.delete(cache.keys().next().value!);
  return value;
}

/**
 * 폴더의 Claude 설정 세 겹(사용자 < 프로젝트 settings.json < settings.local.json — Claude Code와 같은 우선순위).
 * 없는 겹은 빠져요. 읽기는 fsGuard 'settings' 목적으로만.
 */
export async function readClaudeSettings(folder: string, claudeDir: string): Promise<NarrowSettings[]> {
  const layers: [string, SettingsScope][] = [
    [join(claudeDir, 'settings.json'), 'user'],
    [join(folder, '.claude', 'settings.json'), 'project'],
    [join(folder, '.claude', 'settings.local.json'), 'local'],
  ];
  const out: NarrowSettings[] = [];
  for (const [p, scope] of layers) {
    const v = await readScope(p, scope);
    if (v) out.push(v);
  }
  return out;
}

/** 겹친 env(뒤가 이겨요) */
export function mergedEnv(layers: readonly NarrowSettings[]): ProbeEnv {
  const env: ProbeEnv = {};
  for (const l of layers) Object.assign(env, l.env);
  return env;
}

/** 겹친 enabledPlugins(뒤가 이겨요) */
export function mergedEnabledPlugins(layers: readonly NarrowSettings[]): Map<string, boolean> {
  const m = new Map<string, boolean>();
  for (const l of layers) for (const [k, v] of l.enabledPlugins) m.set(k, v);
  return m;
}

/** 시험용 — 캐시 비우기 */
export function clearSettingsCache(): void {
  cache.clear();
}

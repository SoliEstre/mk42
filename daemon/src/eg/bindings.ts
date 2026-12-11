// probe 바인딩 — 이 폴더의 Claude 세션이 어떤 inbox·커서를 쓰는지. 우선순위:
//   1) EG 채널 선언(.constellation-channels.json · inbox-status 출력) — 아직 EG가 내지 않았어요. declared 훅으로 꽂을 자리만 있어요.
//   2) Claude 설정의 pre-send-probe Stop 훅 명령 + env 블록(claudeSettings.ts 좁은 추출, U1). 플러그인 Stop 훅(변수 없는 명령)은 env 블록에서.
//   3) 관례(보드 폴더의 inbox 모양 파일) — 커서를 고르지 않아요(cursor null → 배지 «?», U3).
// routing: stop-hook/pre-send-probe.cjs 사본만 레지스트리 라우팅(.agent-sessions.json)을 해요. 플러그인 사본은 라우팅이 없어요(같은 CLASSIFY).
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathKey } from '@mark42/protocol/paths';
import type { DetectedBoards } from './boardScan.ts';
import { mergedEnabledPlugins, mergedEnv, readClaudeSettings, type ProbeEnv, type ProbeEnvName } from './claudeSettings.ts';
import { listDir } from './fsGuard.ts';
import { DEFAULT_RUNAWAY_BYTES } from './lineIndex.ts';
import { safeToken } from './redact.ts';

export interface ProbeBinding {
  /** inbox 절대 경로 */
  inbox: string;
  /** probe 커서 파일 절대 경로 — 모르면 null */
  cursorFile: string | null;
  /** LAST_SURFACED_CURSOR(커서 값 자체를 덮어씀) */
  cursorValue: number | null;
  self: string | null;
  /** AGENT_SESSIONS_PATH(절대) */
  sessionsPath: string | null;
  runawayBytes: number;
  /**
   * probe 사본에 runaway 상한이 있는지 — stop-hook 사본만 있어요(상한 위면 아무것도 드러내지 않음).
   * 플러그인 사본은 상한 없이 통째로 읽어 드러내요. 없으면 routing === 'registry'로 봐요
   */
  runawayGuard?: boolean;
  routing: 'registry' | 'none' | 'unknown';
  source: 'channels-file' | 'hook' | 'plugin' | 'convention';
  /** --rearm(Stop 훅) — 커서가 턴 끝마다 끝으로 가요 */
  rearm: boolean;
  /** 선언·관례에서 안 agentId(표시용) */
  agentId?: string | null;
}

/** EG 채널 선언을 읽는 자리(EG가 내면 여기에) — null이면 다음 단계로 */
export type DeclaredChannels = (folder: string) => Promise<ProbeBinding[] | null>;
export const noDeclaredChannels: DeclaredChannels = async () => null;

/**
 * $CLAUDE_PROJECT_DIR·${CLAUDE_PROJECT_DIR}·%CLAUDE_PROJECT_DIR% → 폴더, 상대 경로는 폴더 기준.
 * 훅 명령은 Windows에서 Git Bash로 돌아요 — 셸·MSYS가 node에 넘기기 전에 바꾸는 꼴도 똑같이 풀어요:
 * 앞의 ~ · $HOME · ${HOME} · %USERPROFILE% → 홈, (win32) /c/Dev/… → C:/Dev/…
 */
export function expandPath(v: string, folder: string, platform: NodeJS.Platform = process.platform, home: string = homedir()): string {
  let s = v
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR\b|%CLAUDE_PROJECT_DIR%/g, folder);
  s = s.replace(/^(?:~|\$\{HOME\}|\$HOME\b|%USERPROFILE%)(?=$|[\\/])/i, () => home);
  if (platform === 'win32') s = s.replace(/^\/([a-zA-Z])(?:$|\/)/, (_m, d: string) => `${d.toUpperCase()}:/`);
  return isAbsolute(s) ? resolve(s) : resolve(folder, s);
}

/** 명령 안의 VAR=값 · set VAR=값 · set "VAR=값" · $env:VAR='값' */
export function commandAssignments(cmd: string, names: readonly ProbeEnvName[]): ProbeEnv {
  const out: ProbeEnv = {};
  for (const n of names) {
    const res = [
      new RegExp(`\\$env:${n}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s;]+))`, 'i'),
      new RegExp(`\\bset\\s+"${n}=([^"]*)"`, 'i'),
      new RegExp(`\\bset\\s+${n}=([^&|\\r\\n]*?)\\s*(?:&&|&|\\||$)`, 'i'),
      new RegExp(`(?:^|[\\s;&|(])(?:export\\s+)?${n}=(?:"([^"]*)"|'([^']*)'|([^\\s;&|]+))`),
    ];
    for (const re of res) {
      const m = re.exec(cmd);
      if (!m) continue;
      const v = m.slice(1).find((x) => x !== undefined);
      if (v !== undefined && v.length <= 1024) {
        out[n] = v;
        break;
      }
    }
  }
  return out;
}

const ALL_NAMES: readonly ProbeEnvName[] = [
  'INBOX_PATH',
  'CURSOR_FILE_PATH',
  'SELF_AGENT_ID',
  'CONSTELLATION_AGENT_ID',
  'AGENT_SESSIONS_PATH',
  'PROBE_RUNAWAY_BYTES',
  'LAST_SURFACED_CURSOR',
];

function runaway(env: ProbeEnv): number {
  const n = parseInt(env.PROBE_RUNAWAY_BYTES ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_RUNAWAY_BYTES;
}
function cursorValue(env: ProbeEnv): number | null {
  if (env.LAST_SURFACED_CURSOR === undefined || env.LAST_SURFACED_CURSOR === '') return null;
  const n = Number(env.LAST_SURFACED_CURSOR);
  return Number.isFinite(n) ? n : null;
}

/** Stop 훅 명령 하나 → 바인딩(inbox를 모르면 undefined) */
export function bindingFromHook(cmd: string, folder: string, envBlock: ProbeEnv): ProbeBinding | undefined {
  const local = commandAssignments(cmd, ALL_NAMES);
  const env: ProbeEnv = { ...envBlock, ...local };
  const expanded = cmd.replace(/\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR\b|%CLAUDE_PROJECT_DIR%/g, folder);
  const script = /(?:"([^"]*pre-send-probe\.cjs)"|'([^']*pre-send-probe\.cjs)'|([^\s"']*pre-send-probe\.cjs))/.exec(expanded);
  const scriptPath = script ? (script[1] ?? script[2] ?? script[3]) : undefined;
  // 풀 수 없는 변수(${CLAUDE_PLUGIN_ROOT} 등)가 남은 경로는 버려요 — ${HOME}만 풀어요
  const scriptAbs = scriptPath && !/\$\{(?!HOME\})/.test(scriptPath) ? expandPath(scriptPath, folder) : undefined;
  // 원본 기본값: <script>/../../collab/inbox.log · .last-surfaced-cursor (pre-send-probe.cjs:24-29)
  const collabDir = scriptAbs ? join(dirname(dirname(scriptAbs)), 'collab') : undefined;
  const inbox = env.INBOX_PATH ? expandPath(env.INBOX_PATH, folder) : collabDir ? join(collabDir, 'inbox.log') : undefined;
  if (!inbox) return undefined;
  const cursorFile = env.CURSOR_FILE_PATH ? expandPath(env.CURSOR_FILE_PATH, folder) : collabDir ? join(collabDir, '.last-surfaced-cursor') : null;
  return {
    inbox,
    cursorFile,
    cursorValue: cursorValue(env),
    self: env.SELF_AGENT_ID || env.CONSTELLATION_AGENT_ID || null,
    sessionsPath: env.AGENT_SESSIONS_PATH ? expandPath(env.AGENT_SESSIONS_PATH, folder) : null,
    runawayBytes: runaway(env),
    routing: /stop-hook[\\/]+pre-send-probe/.test(cmd) ? 'registry' : 'none',
    runawayGuard: /stop-hook[\\/]+pre-send-probe/.test(cmd),
    source: 'hook',
    rearm: /--rearm\b/.test(cmd),
  };
}

const INBOX_LIKE = /^(inbox\.log|inbox\.jsonl|.+-inbox\.log|local-.+\.log)$/;

/** 관례 바인딩 — 합류 브리지 폴더의 inbox(커서는 고르지 않아요) */
export async function conventionBindings(det: DetectedBoards | undefined): Promise<ProbeBinding[]> {
  if (!det) return [];
  const out: ProbeBinding[] = [];
  for (const j of det.joins) {
    if (out.length >= 4) break;
    const names = await listDir(j.dirAbs, 500);
    if (!names) continue;
    const files = names.filter((e) => e.file && INBOX_LIKE.test(e.name)).map((e) => e.name);
    const pick =
      (j.agentId && files.find((n) => n === `${j.agentId}-inbox.log` || n === `local-${j.agentId}.log`)) ||
      files.find((n) => n === 'inbox.log' || n === 'inbox.jsonl');
    if (!pick) continue;
    const inbox = join(j.dirAbs, pick);
    if (out.some((b) => pathKey(b.inbox) === pathKey(inbox))) continue;
    out.push({
      inbox,
      cursorFile: null,
      cursorValue: null,
      self: null,
      sessionsPath: null,
      runawayBytes: DEFAULT_RUNAWAY_BYTES,
      runawayGuard: false,
      routing: 'unknown',
      source: 'convention',
      rearm: false,
      agentId: j.agentId,
    });
  }
  return out;
}

export interface BindingOpts {
  claudeDir: string;
  declared?: DeclaredChannels;
  detected?: DetectedBoards;
}

/** 이 폴더의 probe 바인딩(선언 → 설정 → 관례) */
export async function probeBindings(folder: string, o: BindingOpts): Promise<ProbeBinding[]> {
  const declared = await (o.declared ?? noDeclaredChannels)(folder).catch(() => null);
  if (declared && declared.length > 0) return declared;
  const layers = await readClaudeSettings(folder, o.claudeDir).catch(() => []);
  const env = mergedEnv(layers);
  const out: ProbeBinding[] = [];
  const seen = new Set<string>();
  const add = (b: ProbeBinding | undefined) => {
    if (!b) return;
    const k = `${pathKey(b.inbox)}\n${b.cursorFile ? pathKey(b.cursorFile) : ''}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(b);
  };
  for (const l of layers) for (const cmd of l.probeHooks) add(bindingFromHook(cmd, folder, env));
  // 플러그인 Stop 훅: `node "${CLAUDE_PLUGIN_ROOT}/hooks/pre-send-probe.cjs" --rearm` — 명령에 변수가 없어 env 블록이 전부예요
  const plugins = mergedEnabledPlugins(layers);
  const constellationOn = [...plugins].some(([k, v]) => v && /^constellation@/.test(k));
  if (constellationOn && env.INBOX_PATH) {
    add({
      inbox: expandPath(env.INBOX_PATH, folder),
      cursorFile: env.CURSOR_FILE_PATH ? expandPath(env.CURSOR_FILE_PATH, folder) : null,
      cursorValue: cursorValue(env),
      self: env.SELF_AGENT_ID || env.CONSTELLATION_AGENT_ID || null,
      sessionsPath: null,
      runawayBytes: runaway(env),
      runawayGuard: false,
      routing: 'none',
      source: 'plugin',
      rearm: true,
    });
  }
  if (out.length > 0) return out;
  return conventionBindings(o.detected);
}

/** inbox 파일 이름 → 채널 종류·agentId(파일명)·outbox 짝 */
export interface ChannelFiles {
  kind: 'join-collab' | 'join-local' | 'local-bridge' | 'bridge-dir' | 'unknown';
  agentId: string | null;
  outbox: string | null;
  /** 발신 커서 후보(앞이 먼저) — 비면 커서 파일 없음 */
  outCursors: string[];
  undelivered: string | null;
}

export async function channelFiles(inbox: string): Promise<ChannelFiles> {
  const dir = dirname(inbox);
  const base = inbox.slice(dir.length + 1);
  let m = /^(.+)-inbox\.log$/.exec(base);
  if (m) {
    const id = m[1]!;
    const outbox = join(dir, `${id}-outbox.jsonl`);
    return {
      kind: 'join-collab',
      agentId: safeToken(id, 128),
      outbox,
      outCursors: [`${outbox}.cursor`, join(dir, `.${id}-outbox-cursor`)],
      undelivered: join(dir, `${id}-undelivered.jsonl`),
    };
  }
  m = /^local-(.+)\.log$/.exec(base);
  if (m) {
    const id = m[1]!;
    return {
      kind: 'join-local',
      agentId: safeToken(id, 128),
      outbox: join(dir, `local-${id}-outbox.jsonl`),
      outCursors: [join(dir, `.local-${id}-outbox-cursor`)],
      undelivered: null,
    };
  }
  if (base === 'inbox.log' || base === 'inbox.jsonl') {
    const names = new Set((await listDir(dir, 500))?.filter((e) => e.file).map((e) => e.name) ?? []);
    const outbox = names.has('outbox.jsonl') ? join(dir, 'outbox.jsonl') : null;
    const cursors = ['outbox.cursor', '.outbox-cursor', 'outbox.jsonl.cursor'].filter((n) => names.has(n)).map((n) => join(dir, n));
    // local-bridge(local-bridge.cjs): inbox.jsonl + outbox.jsonl, 발신 커서는 메모리(파일 없음)
    const kind = base === 'inbox.jsonl' && outbox && cursors.length === 0 ? 'local-bridge' : 'bridge-dir';
    return { kind, agentId: null, outbox, outCursors: cursors, undelivered: null };
  }
  return { kind: 'unknown', agentId: null, outbox: null, outCursors: [], undelivered: null };
}

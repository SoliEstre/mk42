// 보드 탐지(계약 board.json이 없을 때의 «지금 바로» 규칙, EG 메모 Q3) — 결과는 «추정»이에요.
// 후보 폴더: <f>/.constellation · <f>/dashboard/live · <f>/collab* 와 한 단계 아래 같은 이름(하위 폴더 200개까지). node_modules·.git·심볼릭 링크는 건너뛰어요.
// 자기 보드 = server.cjs + (state.json 또는 backends.json). 포트는 기동 스크립트의 PORT 대입, 이름은 backends.json boardTitle.
// 합류 = join-collab pid 이름 · collab.host · 기동 스크립트 COLLAB_HOST/CONSTELLATION_WS_URL(host:port만) · 브리지 폴더 규칙(server.cjs 없이 inbox 모양 파일 + *.pid).
// .claude/settings.local.json의 CONSTELLATION_WS_URL은 쓰지 않아요(그 세션 MCP가 보는 보드일 뿐, EG 메모 Q3).
// 키 파일·access.json·operators.json 등은 이름만 보고 열지 않아요(fsGuard 허용 목록).
import { createHash } from 'node:crypto';
import { join, relative, sep } from 'node:path';
import { isPidAlive } from '../indexers/claude.ts';
import { listDir, readGuarded } from './fsGuard.ts';
import { looksSecret, originOf, redact, safeText, safeToken } from './redact.ts';

export const SERVER_DEFAULT_PORT = 7878;
const MAX_SUBDIRS = 200;
const SKIP_DIRS = new Set(['node_modules', '.git', '.hg', '.svn']);
const SCRIPT_MAX = 64 * 1024;

export interface DetectedOwn {
  dirAbs: string;
  dirRel: string;
  port: number | null;
  title: string | null;
  boardId: string | null;
  seats: { agentId: string; bridge: 'running' | 'stopped' | 'unknown' }[];
}

export interface DetectedJoin {
  id: string;
  dirRel: string;
  dirAbs: string;
  origin: string | null;
  agentId: string | null;
  role: string | null;
  bridge: 'running' | 'stopped' | 'unknown';
  source: 'join-collab-pid' | 'collab-host' | 'start-script' | 'bridge-dir';
}

export interface DetectedBoards {
  own: DetectedOwn[];
  joins: DetectedJoin[];
  /** 훑기를 끝까지 했는지(폴더를 못 읽으면 false) */
  complete: boolean;
  /** 후보 폴더(절대 경로) — 채널 규칙·감시에 써요 */
  candidates: string[];
}

const INBOX_LIKE = /^(inbox\.log|inbox\.jsonl|.+-inbox\.log|local-.+\.log)$/;
const JOIN_COLLAB_PID = /^\.join-collab\.(.+?)\.(.+?)_(\d{2,5})(?:_.*)?\.pid$/;
const JOIN_LOCAL_PID = /^\.join-local\.(.+)\.pid$/;

/** 탐지한 합류 주소 — 키 모양이 든 host면 버려요(가린 주소로는 열 수 없어요). null이면 «주소 모름»(열 수 없음, no-url) */
export function safeOrigin(o: string | null): string | null {
  return o && redact(o) === o && !looksSecret(o) ? o : null;
}

/** pid 파일 → running/stopped(pid 재사용 가능 — 미검증) */
async function pidState(file: string, alive: (pid: number) => boolean): Promise<'running' | 'stopped' | 'unknown'> {
  const r = await readGuarded(file, 'board', { maxBytes: 256 });
  if (!r.ok) return 'unknown';
  const m = /(\d{1,10})/.exec(r.text);
  if (!m) return 'unknown';
  return alive(Number(m[1])) ? 'running' : 'stopped';
}

/** 기동 스크립트에서 PORT·합류 주소 — 줄마다 정규식만(실행하지 않아요). 값은 host:port로만 줄여요 */
export function scanScript(text: string): { port: number | null; joinOrigins: string[] } {
  let port: number | null = null;
  const joins: string[] = [];
  for (const line of text.split(/\r?\n/).slice(0, 2000)) {
    if (port === null) {
      const m =
        /^\s*\$env:PORT\s*=\s*['"]?(\d{2,5})/i.exec(line) ??
        /^\s*(?:export\s+)?PORT=["']?(\d{2,5})/.exec(line) ??
        /^\s*set\s+"?PORT=(\d{2,5})/i.exec(line) ??
        /\bPORT=(\d{2,5})\s+node\b/.exec(line);
      if (m) {
        const n = Number(m[1]);
        if (n >= 1 && n <= 65535) port = n;
      }
    }
    const j = /\b(?:COLLAB_HOST|CONSTELLATION_WS_URL)\s*=\s*['"]?([^\s'";]+)/.exec(line);
    if (j) {
      const o = safeOrigin(originOf(j[1]!));
      if (o && !joins.includes(o)) joins.push(o);
    }
  }
  return { port, joinOrigins: joins };
}

function detId(...parts: (string | null)[]): string {
  return `det-${createHash('sha256').update(parts.map((p) => p ?? '').join('\n')).digest('hex').slice(0, 8)}`;
}

function relOf(folder: string, abs: string): string {
  return relative(folder, abs).split(sep).join('/') || '.';
}

async function candidateDirs(folder: string): Promise<{ dirs: string[]; complete: boolean }> {
  const top = await listDir(folder, 500);
  if (!top) return { dirs: [], complete: false };
  const dirs: string[] = [];
  const pickFrom = async (base: string, entries: { name: string; dir: boolean; link: boolean }[]) => {
    for (const e of entries) {
      if (!e.dir || e.link) continue;
      if (e.name === '.constellation' || /^collab/i.test(e.name)) dirs.push(join(base, e.name));
      else if (e.name === 'dashboard') {
        const live = join(base, 'dashboard', 'live');
        const sub = await listDir(join(base, 'dashboard'), 500);
        if (sub?.some((x) => x.name === 'live' && x.dir && !x.link)) dirs.push(live);
      }
    }
  };
  await pickFrom(folder, top);
  let n = 0;
  for (const e of top) {
    if (!e.dir || e.link || SKIP_DIRS.has(e.name)) continue;
    if (e.name === '.constellation' || /^collab/i.test(e.name) || e.name === 'dashboard') continue;
    if (++n > MAX_SUBDIRS) break;
    const sub = await listDir(join(folder, e.name), 500);
    if (sub) await pickFrom(join(folder, e.name), sub);
  }
  return { dirs, complete: true };
}

export interface ScanOpts {
  pidAlive?: (pid: number) => boolean;
}

export async function scanBoards(folder: string, o: ScanOpts = {}): Promise<DetectedBoards> {
  const alive = o.pidAlive ?? isPidAlive;
  const { dirs, complete } = await candidateDirs(folder);
  const own: DetectedOwn[] = [];
  const joins: DetectedJoin[] = [];
  for (const dir of dirs) {
    const entries = await listDir(dir, 500);
    if (!entries) continue;
    const names = new Set(entries.filter((e) => e.file).map((e) => e.name));
    const dirRel = relOf(folder, dir);
    const isServer = names.has('server.cjs') && (names.has('state.json') || names.has('backends.json'));
    const scripts = [...names].filter((n) => /\.(ps1|sh|cmd|bat)$/i.test(n)).slice(0, 8);
    let scriptPort: number | null = null;
    const scriptJoins: string[] = [];
    for (const s of scripts) {
      const r = await readGuarded(join(dir, s), 'board', { maxBytes: SCRIPT_MAX });
      if (!r.ok) continue;
      const got = scanScript(r.text);
      if (scriptPort === null && got.port !== null) scriptPort = got.port;
      for (const j of got.joinOrigins) if (!scriptJoins.includes(j)) scriptJoins.push(j);
    }
    const before = joins.length;
    if (isServer) {
      let title: string | null = null;
      let boardId: string | null = null;
      if (names.has('backends.json')) {
        const r = await readGuarded(join(dir, 'backends.json'), 'board', { maxBytes: 256 * 1024 });
        if (r.ok) {
          try {
            const j = JSON.parse(r.text) as Record<string, unknown>;
            title = safeText(j?.boardTitle, 120);
            boardId = safeToken(j?.board, 64);
          } catch {
            // 깨진 backends.json — 이름 모름
          }
        }
      }
      const seats: DetectedOwn['seats'] = [];
      for (const n of names) {
        const m = JOIN_LOCAL_PID.exec(n);
        const id = m ? safeToken(m[1], 128) : null;
        if (id && seats.length < 32) seats.push({ agentId: id, bridge: await pidState(join(dir, n), alive) });
      }
      own.push({ dirAbs: dir, dirRel, port: scriptPort, title, boardId, seats });
    }
    // 합류: join-collab pid 이름(키는 이름에서 떼어 져 있어요 — join-collab.cjs boardTag)
    for (const n of names) {
      const m = JOIN_COLLAB_PID.exec(n);
      if (!m) continue;
      const agentId = safeToken(m[1], 128);
      const origin = safeOrigin(originOf(`${m[2]}:${m[3]}`));
      joins.push({ id: detId(dirRel, origin, agentId), dirRel, dirAbs: dir, origin, agentId, role: null, bridge: await pidState(join(dir, n), alive), source: 'join-collab-pid' });
    }
    if (names.has('collab.host')) {
      const r = await readGuarded(join(dir, 'collab.host'), 'board', { maxBytes: 256 });
      const hp = r.ok ? r.text.trim() : '';
      if (/^[\w.-]+:\d{2,5}$/.test(hp)) {
        const origin = safeOrigin(originOf(hp));
        if (origin && !joins.some((j) => j.dirRel === dirRel && j.origin === origin))
          joins.push({ id: detId(dirRel, origin, null), dirRel, dirAbs: dir, origin, agentId: null, role: null, bridge: 'unknown', source: 'collab-host' });
      }
    }
    for (const origin of scriptJoins) {
      if (joins.some((j) => j.origin === origin)) continue;
      joins.push({ id: detId(dirRel, origin, null), dirRel, dirAbs: dir, origin, agentId: null, role: null, bridge: 'unknown', source: 'start-script' });
    }
    // 브리지 폴더 규칙: 서버가 아니고, inbox 모양 파일 + *.pid 가 있으면 «어딘가에 합류(주소 모름)»
    if (!isServer && joins.length === before) {
      const inbox = [...names].find((n) => INBOX_LIKE.test(n));
      const pids = [...names].filter((n) => /\.pid$/i.test(n));
      if (inbox && pids.length > 0) {
        const local = [...names].map((n) => JOIN_LOCAL_PID.exec(n)).find(Boolean);
        const fromName = local ? local[1] : /^(.+)-inbox\.log$/.exec(inbox)?.[1] ?? /^local-(.+)\.log$/.exec(inbox)?.[1];
        const agentId = safeToken(fromName, 128);
        let bridge: DetectedJoin['bridge'] = 'unknown';
        for (const p of pids.slice(0, 4)) {
          const st = await pidState(join(dir, p), alive);
          if (st === 'running') {
            bridge = 'running';
            break;
          }
          if (st === 'stopped') bridge = 'stopped';
        }
        joins.push({ id: detId(dirRel, null, agentId), dirRel, dirAbs: dir, origin: null, agentId, role: local ? 'local' : null, bridge, source: 'bridge-dir' });
      }
    }
  }
  return { own, joins, complete, candidates: dirs };
}

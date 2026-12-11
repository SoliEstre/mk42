// 에이전트 창 EG 띠(mark42.eg.<agent>)의 글 — 알약·배지·보기 설명·툴팁(순수 함수, vscode 없이 시험해요).
// 데몬이 준 eg.status·eg.mailbox를 그대로 옮겨 적기만 해요. null = «모름»이고, 메시지 본문은 받지도 그리지도 않아요(이름·상대·시각만).
// 배지 규칙: 받은 것 = 에이전트가 아직 못 본 것(커서 뒤), 커서를 모르면 «?»(U3 — 운영자 표시 방식 없음), 999+, 회전 의심이면 ↻.
// 보낸 것 = outbox 대기 + 이 세션에 새로 생긴 미전달(미전달이 있으면 경고 색).
import type { AgentKind, EgBoardLive, EgBoardTarget, EgMailbox, EgMailItem, EgProjectStatus, EgSeatReason, EgSentItem, EgSentState, EgValue } from '@mark42/protocol';
import type { Translate } from './l10n.ts';

/** 툴팁·배지 한 줄 길이 상한(네이티브 title이라 너무 길면 화면을 넘어요) */
const LINE_MAX = 160;
/** 툴팁에 적는 채널·플러그인 수 상한 */
const LIST_MAX = 4;

export type EgDot = 'up' | 'down' | 'unknown';

export interface EgPill {
  key: 'ss' | 'spec' | 'sub';
  text: string;
  /** set = 마커·계약 값, default = 마커 없음(기본값, °), resolver = Corporate 기본값, unknown = 모름, invalid = 깨진 마커 */
  cls: 'set' | 'default' | 'resolver' | 'unknown' | 'invalid';
  stale: boolean;
  /** 툴팁 — 이름: 값(기본값·낡음 포함) */
  title: string;
}

export interface EgStripModel {
  /** EG 묶음 — 채택 안 함(none)이면 null */
  eg: { pill: string; presumed: boolean; version: string; tier: string; pills: EgPill[]; title: string } | null;
  /** 보드 묶음 — 보드를 안 쓰거나 모르면 null */
  board: { label: string; dot: EgDot; tag: string; openable: boolean; boardId: string | null; distrusted: boolean; title: string } | null;
  /** 받은 것 단추 — 좌석이 없으면 null */
  inbox: { badge: string; unknown: boolean; rotated: boolean; title: string; aria: string } | null;
  /** 보낸 것 단추 — 좌석이 없으면 null */
  sent: { badge: string; unknown: boolean; warn: boolean; title: string; aria: string } | null;
  /** 좌석 없음(seat: n/a·seat: –) — 버튼 대신 흐린 글 */
  seat: { text: string; title: string } | null;
  /** 보기 제목줄 설명(접어도 보여요) — 예: v2.7.0 · ✉3 · ↗1 */
  description: string;
}

export interface EgStripInput {
  status: EgProjectStatus;
  /** 아직 못 읽었거나 좌석을 묻지 않았으면 null */
  mailbox: EgMailbox | null;
  agent: AgentKind;
  /** 폴더 이름(툴팁 첫 줄) */
  folderName: string;
  /** 마지막 probe의 자기 보드 응답(상태에 없으면 이걸로) */
  live?: EgBoardLive | null;
  /** ISO → 짧은 시각(HH:MM) — 시험에서 바꿔 끼워요 */
  clock?: (iso: string) => string;
}

/** 이 폴더에 EG 띠를 보일지 — 채택(확정·추정)했거나 보드를 쓰면 */
export function egStripShown(status: EgProjectStatus | null | undefined): boolean {
  if (!status) return false;
  return status.adopted === 'confirmed' || status.adopted === 'presumed' || status.board?.used === true;
}

/** 줄 길이 상한 */
export function clip(s: string, max = LINE_MAX): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** 로컬 시각 HH:MM — 모르거나 깨졌으면 --:-- */
export function clockOf(iso: string | null | undefined): string {
  if (!iso) return '--:--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--:--';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** 수 배지 — 0은 숨김(''), 999 넘으면 999+, 하한이면 n+ */
export function countBadge(n: number, lowerBound = false): string {
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n > 999) return '999+';
  return lowerBound ? `${n}+` : String(n);
}

/** 시드 판 표기 — 숫자로 시작하면 v를 붙여요 */
export function versionText(v: string | null | undefined): string | null {
  if (!v) return null;
  return /^\d/.test(v) ? `v${v}` : v;
}

/** EgValue 한 칸을 사람 글로 — null은 «모름», 기본값·Corporate 기본값·낡음은 덧붙여 적어요 */
export function valueText(v: EgValue<string | boolean> | null | undefined, t: Translate): string {
  if (!v) return t('unknown');
  if (v.basis === 'invalid') return t('invalid marker');
  if (v.value === null || v.value === undefined) return v.raw ? t('unknown ({0})', v.raw) : t('unknown');
  let s = typeof v.value === 'boolean' ? (v.value ? 'on' : 'off') : v.value;
  if (v.basis === 'default') s = t('{0} (default)', s);
  else if (v.basis === 'resolver') s = t('{0} (Corporate default)', s);
  if (v.stale) s = t('{0} (stale)', s);
  return s;
}

function pillOf(key: EgPill['key'], label: string, name: string, v: EgValue<string | boolean> | null | undefined, t: Translate): EgPill {
  const stale = v?.stale === true;
  const title = clip(v?.source ? t('{0}: {1} (source: {2})', name, valueText(v, t), v.source) : `${name}: ${valueText(v, t)}`);
  if (!v || v.basis === 'invalid') return { key, text: `${label} !`, cls: 'invalid', stale, title };
  if (v.value === null || v.value === undefined) return { key, text: `${label} ?`, cls: 'unknown', stale, title };
  const val = typeof v.value === 'boolean' ? (v.value ? 'on' : 'off') : v.value;
  const cls: EgPill['cls'] = v.basis === 'default' ? 'default' : v.basis === 'resolver' ? 'resolver' : 'set';
  return { key, text: `${label} ${val}${cls === 'default' ? '°' : ''}`, cls, stale, title };
}

/** 토글 알약 셋 — SS(Superscalar)·Spec(Speculation)·Sub(Subscaler). ° = 마커 없는 기본값 */
export function togglePills(s: EgProjectStatus, t: Translate): EgPill[] {
  return [
    pillOf('ss', 'SS', 'Superscalar', s.toggles?.superscalar, t),
    pillOf('spec', 'Spec', 'Speculation', s.toggles?.speculation, t),
    pillOf('sub', 'Sub', 'Subscaler', s.toggles?.subscaler, t),
  ];
}

const AGENT_NAMES: Record<AgentKind, string> = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };

function contractLine(s: EgProjectStatus, t: Translate): string {
  const c = s.contract;
  switch (c?.egStatus) {
    case 'present':
      return t('Status file: .agent/eg-status.json written {0} by {1}', c.asOf ?? t('unknown'), c.writer ?? t('unknown'));
    case 'last-good':
      return t('Status file: .agent/eg-status.json is broken; showing the last good copy ({0})', c.asOf ?? t('unknown'));
    case 'invalid':
      return t('Status file: .agent/eg-status.json is broken; read directly from the markers instead');
    case 'newer-schema':
      return t('Status file: written by a newer EG version; read directly from the markers instead');
    default:
      return t('No EG status file; read directly from the markers');
  }
}

function pluginsLine(s: EgProjectStatus, agent: AgentKind, t: Translate): string {
  if (agent !== 'claude') return t('Plugins: not applicable in {0} windows', AGENT_NAMES[agent]);
  const list = s.claudePlugins;
  if (list === null || list === undefined) return t('Plugins (Claude Code): unknown');
  if (list.length === 0) return t('Plugins (Claude Code): none from the EG marketplaces');
  const items = list.slice(0, LIST_MAX + 2).map((p) => {
    const name = p.version ? `${p.name} ${p.version}` : p.name;
    return p.enabled === false ? t('{0} (off)', name) : name;
  });
  return t('Plugins (Claude Code): {0}', `${items.join(', ')}${list.length > items.length ? ', …' : ''}`);
}

function corporateLine(s: EgProjectStatus, t: Translate): string {
  const c = s.corporate;
  if (!c || !c.roster) return t('Corporate: unknown');
  if (c.roster === 'absent') return t('Corporate: not adopted');
  return t('Corporate: {0}', c.resolver ? `${c.roster} · ${c.resolver}` : c.roster);
}

/** EG 묶음 툴팁(본문 없음 — 판·값·출처만) */
export function egTooltip(s: EgProjectStatus, agent: AgentKind, folderName: string, t: Translate): string {
  const lines: string[] = [];
  lines.push(
    s.adopted === 'presumed'
      ? t('EstreGenesis (presumed: only the AGENTS.md + .agent/rules.md skeleton was found) — {0}', folderName)
      : t('EstreGenesis — {0}', folderName),
  );
  if (s.seed) {
    const parts = [versionText(s.seed.version), s.seed.tier, s.seed.language].filter((x): x is string => !!x);
    lines.push(t('Seed: {0} (source: {1})', parts.length ? parts.join(' · ') : t('unknown'), s.seed.source ?? t('unknown')));
  } else {
    lines.push(t('Seed: unknown'));
  }
  const edition = valueText(s.edition, t) + (s.edition?.hint === 'egos' ? ' (EG OS)' : '');
  lines.push(t('Harness tier: {0} · Pace: {1} · Edition: {2}', valueText(s.harnessTier, t), valueText(s.pace, t), edition));
  const ss = s.toggles?.superscalar;
  const ssText = ss?.demotedFrom ? t('{0} (lowered from {1})', valueText(ss, t), ss.demotedFrom) : valueText(ss, t);
  const sub = s.toggles?.subscaler;
  const subExtra = [sub?.family, sub?.effort].filter((x): x is string => !!x).join('/');
  lines.push(t('Superscalar: {0} · Speculation: {1} · Subscaler: {2}', ssText, valueText(s.toggles?.speculation, t), valueText(sub, t) + (subExtra ? ` ${subExtra}` : '')));
  lines.push(corporateLine(s, t));
  lines.push(pluginsLine(s, agent, t));
  lines.push(contractLine(s, t));
  if (s.contract?.staleSections?.length) lines.push(t('Changed since the status file was written: {0}', s.contract.staleSections.join(', ')));
  if (s.contract?.replaced?.length) lines.push(t('Re-read from the markers: {0}', s.contract.replaced.join(', ')));
  if (typeof s.openQuestions === 'number' && s.openQuestions > 0) lines.push(t('Open questions: {0}', s.openQuestions));
  lines.push(t('Click to open the EG status in the editor window.'));
  return lines.map((l) => clip(l)).join('\n');
}

function hostOf(origin: string | null | undefined): string | null {
  if (!origin) return null;
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(origin);
  return m ? m[1]! : null;
}

function reasonOfTarget(r: EgBoardTarget['reason'], t: Translate): string {
  switch (r) {
    case 'other-machine':
      return t('the address was written on another computer');
    case 'unverified-machine':
      return t('the board file does not say which computer wrote it');
    case 'no-url':
      return t('the address is not known');
    default:
      return t('unknown');
  }
}

/** 보드 라벨 — 자기 보드 제목, 아니면 :포트, 아니면 합류 보드 제목·주소 */
export function boardLabel(s: EgProjectStatus, t: Translate): string {
  const b = s.board;
  const own = b?.own;
  const first = b?.targets?.[0];
  const port = own?.port ?? null;
  return clip(own?.title || (port ? `:${port}` : '') || first?.title || hostOf(first?.origin) || b?.joins?.[0]?.title || t('board'), 40);
}

function boardModel(s: EgProjectStatus, live: EgBoardLive | null | undefined, t: Translate): EgStripModel['board'] {
  const b = s.board;
  if (!b) return null;
  if (b.declared === 'distrusted') {
    return {
      label: t('board'),
      dot: 'unknown',
      tag: '',
      openable: false,
      boardId: null,
      distrusted: true,
      title: t('.agent/board.json contains something that looks like a key, so Mk42 ignores the whole file. Fix the tool that wrote it.'),
    };
  }
  if (b.used !== true) return null;
  const own = b.own;
  const joined = (b.joins?.length ?? 0) > 0;
  const tag = own && joined ? t('own + joined') : own ? t('own') : joined ? t('joined') : '';
  const l = own?.live ?? live ?? null;
  const dot: EgDot = own ? (l?.reachable === true ? 'up' : l?.reachable === false ? 'down' : 'unknown') : 'unknown';
  const targets = b.targets ?? [];
  const openable = targets.filter((x) => x.openable);
  const label = boardLabel(s, t);
  const lines: string[] = [];
  if (own) {
    lines.push(t('Board: {0} (own)', own.title ?? label));
    const addr = targets.find((x) => x.kind === 'own')?.origin ?? (own.port ? `:${own.port}` : null);
    lines.push(t('Address: {0}', addr ?? t('unknown')));
    if (own.exposed === true) lines.push(t('Reachable from other computers (not loopback only)'));
    if (l) {
      const reach = l.reachable === true ? t('yes') : l.reachable === false ? t('no') : t('unknown');
      lines.push(t('Answering: {0} (checked {1})', reach, clockOf(l.checkedAt)));
      if (l.reachable === true && l.recognized === false) lines.push(t('Something answers on that port, but it does not look like a Constellation board.'));
      if (l.loginRequired === true) lines.push(t('Login required — Mk42 does not sign in for you.'));
    } else {
      lines.push(t('Answering: not checked yet'));
    }
    if (own.seats?.length) lines.push(t('Seats on this computer: {0}', own.seats.slice(0, LIST_MAX).map((x) => `${x.agentId} (${x.bridge})`).join(', ')));
  }
  for (const j of (b.joins ?? []).slice(0, LIST_MAX)) {
    lines.push(t('Joined: {0} · {1} · bridge {2}', j.title ?? hostOf(j.origin) ?? j.id, j.role ?? t('unknown'), j.bridge));
  }
  if (b.declared === 'detected') lines.push(t('Found by looking at the folder (no .agent/board.json), so this is a guess.'));
  if (b.machine === 'other') lines.push(t('.agent/board.json was written on another computer.'));
  if (openable.length > 1) lines.push(t('Click to choose a board and open it in the editor window.'));
  else if (openable.length === 1) lines.push(t('Click to open the board in the editor window.'));
  else if (targets.length > 0) lines.push(t('Cannot open it from here: {0}', reasonOfTarget(targets[0]!.reason, t)));
  return {
    label,
    dot,
    tag,
    openable: openable.length > 0,
    boardId: openable.length === 1 ? openable[0]!.id : null,
    distrusted: false,
    title: lines.map((x) => clip(x)).join('\n'),
  };
}

/** 좌석이 없는 이유 — 툴팁 글 */
export function seatReasonText(r: EgSeatReason | null, t: Translate): string {
  switch (r) {
    case 'agent-not-supported':
      return t('Board inbox and sent counts need a registered seat. Constellation registers seats by Claude Code session only (Codex and Antigravity sessions are not in .agent-sessions.json).');
    case 'no-folder':
      return t('This window has no folder, so its board seat is not known.');
    case 'no-session':
      return t('No session is open in this window yet.');
    case 'no-board':
      return t('No board traces were found in this folder.');
    case 'no-channel':
      return t('This folder uses a board, but no inbox for this window was found.');
    case 'not-registered':
      return t('Sessions are registered in .agent-sessions.json, but this session is not, so its hook skips every inbox.');
    case 'owned-elsewhere':
      return t('Another session owns this inbox, so this session does not read it.');
    case 'unowned':
      return t('No session owns this inbox, so the hook skips it.');
    default:
      return t('unknown');
  }
}

function itemLine(i: EgMailItem, clock: (iso: string) => string, t: Translate): string {
  const at = i.at ? clock(i.at) : '--:--';
  return i.from ? t('{0} {1} from {2}', at, i.name, i.from) : `${at} ${i.name}`;
}

export function sentStateText(s: EgSentState, t: Translate): string {
  switch (s) {
    case 'sent':
      return t('sent');
    case 'server-ack':
      return t('reached the server');
    case 'bridge-ack':
      return t('reached their bridge');
    case 'replied':
      return t('replied');
    case 'unreachable':
      return t('could not be delivered');
    default:
      return t('unknown (no message id)');
  }
}

function sentLine(i: EgSentItem, clock: (iso: string) => string, t: Translate): string {
  const at = i.at ? clock(i.at) : '--:--';
  const who = i.to ? `${i.name} → ${i.to}` : i.name;
  return `${at} ${who} — ${sentStateText(i.state, t)}`;
}

/** 받은 것 배지 — 모르면 «?»(U3), 회전 의심이면 ↻ */
export function inboxBadge(m: EgMailbox): { text: string; unknown: boolean; rotated: boolean } {
  const rotated = m.flags.includes('rotated');
  const n = m.totals.unread;
  if (n === null || n === undefined) return { text: rotated ? '↻' : '?', unknown: true, rotated };
  return { text: countBadge(n, m.totals.capped), unknown: false, rotated };
}

/** 보낸 것 배지 = outbox 대기 + 이 세션 새 미전달(데몬 sentBadge). 모르면 «?», 미전달이 있으면 경고 */
export function sentBadge(m: EgMailbox): { text: string; unknown: boolean; warn: boolean } {
  const warn = (m.totals.undeliveredNew ?? 0) > 0;
  const n = m.totals.sentBadge;
  if (n === null || n === undefined) return { text: '?', unknown: true, warn };
  return { text: countBadge(n), unknown: false, warn };
}

export function inboxTooltip(m: EgMailbox, board: string, t: Translate, clock: (iso: string) => string = clockOf): string {
  const counted = m.channels.filter((c) => c.counted);
  const ids = [...new Set(counted.map((c) => c.agentId).filter((x): x is string => !!x))];
  const lines: string[] = [t('Inbox — {0} on {1}', ids.length ? ids.join(', ') : t('unknown'), board)];
  const n = m.totals.unread;
  if (n === null || n === undefined) {
    // 모르는 까닭을 맞는 것마다 하나씩 — 커서 모름은 다른 까닭이 없거나 데몬이 그렇다고 할 때만(크기·레지스트리 탓을 커서 탓으로 돌리지 않아요)
    const why: string[] = [];
    if (m.flags.includes('rotated')) why.push(t('Count unknown — the inbox is shorter than the cursor of the agent (rotated?) until the agent catches up.'));
    if (m.flags.includes('runaway')) why.push(t('Not read — the inbox is over the size cap (the hook of the agent skips it too).'));
    if (m.flags.includes('too-large') || counted.some((c) => c.tooLarge === true))
      why.push(t('Not read by Mk42 — the inbox is over the size cap (the hook of the agent still shows it to the agent).'));
    if (m.flags.includes('registry-unreadable'))
      why.push(t('Count unknown — the session registry could not be read, so it is not known which session owns this inbox.'));
    if (why.length === 0 || m.flags.includes('cursor-unknown')) why.push(t('Count unknown — the cursor of this agent is not known.'));
    lines.push(...why);
  } else {
    const turnEnd = counted.some((c) => c.semantics === 'since-last-turn-end');
    lines.push(turnEnd ? t('{0} new for this agent since its last turn ended', n) : t('{0} new for this agent since its cursor', n));
    if (counted.length === 1 && counted[0]!.cursor !== null && counted[0]!.total !== null) lines.push(t('Cursor {0} of {1} lines', counted[0]!.cursor!, counted[0]!.total!));
  }
  if (m.recent.length) {
    lines.push(t('Last:'));
    for (const i of m.recent.slice(0, 3)) lines.push(`  ${itemLine(i, clock, t)}`);
  }
  lines.push(t('The cursor moves when the model of the agent is shown the inbox (normally at each turn end), not when you read it.'));
  if (m.flags.includes('capped')) lines.push(t('The count is a lower bound (too many new items to keep).'));
  if (m.flags.includes('self-unknown')) lines.push(t('The id of this agent is not known, so only listed message types are counted.'));
  if (m.flags.includes('unparsed-large')) lines.push(t('Some very large lines were counted but not read.'));
  if (m.flags.includes('plugin-shared')) lines.push(t('Shared through the plugin hook: every session in this folder reads the same inbox.'));
  if (m.flags.includes('convention-only')) lines.push(t('Found by file names only (no hook declares it), so the count may differ from what the agent sees.'));
  const failed = m.totals.failedSinceCursor;
  if (typeof failed === 'number' && failed > 0) lines.push(t('{0} relay failure(s) since the cursor (included above)', failed));
  for (const c of m.channels.filter((x) => x.owner && !x.counted).slice(0, LIST_MAX)) {
    lines.push(t('{0} belongs to another session ({1}) and is not counted here.', c.inbox, [c.owner!.role, c.owner!.sid8].filter(Boolean).join(' ')));
  }
  const files = m.channels.slice(0, LIST_MAX).map((c) => c.inbox);
  if (files.length) lines.push(t('Source: {0}', files.join(', ') + (m.channels.length > files.length ? ', …' : '')));
  return lines.map((l) => clip(l)).join('\n');
}

export function sentTooltip(m: EgMailbox, t: Translate, clock: (iso: string) => string = clockOf): string {
  const outs = m.channels.filter((c) => c.counted && c.out).map((c) => c.out!);
  const lines: string[] = [];
  const p = m.totals.pendingOut;
  if (p === null || p === undefined) {
    lines.push(outs.some((o) => o.cursorKind === 'memory') ? t('Sent — waiting in the outbox: unknown (local-bridge keeps its send cursor in memory)') : t('Sent — waiting in the outbox: unknown'));
  } else {
    lines.push(t('Sent — {0} waiting in the outbox', p));
  }
  // 상한을 넘어 읽지 않은 outbox·미전달 기록이 있으면 «?»·빠진 수의 까닭을 말해요(옛 데몬은 플래그 없이 칸만 실어요)
  if (m.flags.includes('out-too-large') || outs.some((o) => o.tooLarge === true)) lines.push(t('The outbox or undelivered log is over the size cap and was not read.'));
  const un = m.totals.undeliveredNew;
  if (typeof un === 'number') {
    const total = outs.reduce<number | null>((a, o) => (o.undeliveredTotal === null ? a : (a ?? 0) + o.undeliveredTotal), null);
    lines.push(t('Undelivered: {0} new this session ({1} in total)', un, total ?? '?'));
  }
  if (m.recentSent.length) {
    lines.push(t('Last:'));
    for (const i of m.recentSent.slice(0, 3)) lines.push(`  ${sentLine(i, clock, t)}`);
  }
  if (m.recentSent.some((i) => i.state === 'bridge-ack')) lines.push(t('«Reached their bridge» is sent automatically by the receiving bridge; it does not prove the agent handled it.'));
  return lines.map((l) => clip(l)).join('\n');
}

/** 띠 전체 모델 */
export function buildStripModel(input: EgStripInput, t: Translate): EgStripModel {
  const s = input.status;
  const clock = input.clock ?? clockOf;
  const adopted = s.adopted === 'confirmed' || s.adopted === 'presumed';
  const version = versionText(s.seed?.version) ?? '?';
  const tier = s.harnessTier?.value ?? null;
  const eg: EgStripModel['eg'] = adopted
    ? {
        pill: s.adopted === 'presumed' ? 'EG?' : 'EG',
        presumed: s.adopted === 'presumed',
        version,
        tier: tier ?? t('tier ?'),
        pills: togglePills(s, t),
        title: egTooltip(s, input.agent, input.folderName, t),
      }
    : null;
  const board = boardModel(s, input.live, t);
  const label = board?.label ?? boardLabel(s, t);
  let inbox: EgStripModel['inbox'] = null;
  let sent: EgStripModel['sent'] = null;
  let seat: EgStripModel['seat'] = null;
  const m = input.mailbox;
  if (m) {
    if (m.participation === 'unsupported') {
      seat = { text: t('seat: n/a'), title: seatReasonText(m.reason ?? 'agent-not-supported', t) };
    } else if (m.reason === null && m.channels.some((c) => c.counted)) {
      const ib = inboxBadge(m);
      const ibTitle = inboxTooltip(m, label, t, clock) + (board?.openable ? `\n${t('Click to open the board in the editor window.')}` : '');
      inbox = {
        badge: ib.text,
        unknown: ib.unknown,
        rotated: ib.rotated,
        title: ibTitle,
        aria: ib.unknown ? t('Inbox: count unknown') : t('Inbox: {0} new', m.totals.unread ?? 0),
      };
      const sb = sentBadge(m);
      sent = {
        badge: sb.text,
        unknown: sb.unknown,
        warn: sb.warn,
        title: sentTooltip(m, t, clock),
        aria: sb.unknown ? t('Sent: count unknown') : t('Sent: {0} waiting or undelivered', m.totals.sentBadge ?? 0),
      };
    } else if (m.reason !== 'no-board') {
      seat = { text: t('seat: –'), title: seatReasonText(m.reason, t) };
    }
  }
  const desc: string[] = [];
  if (eg) desc.push(eg.presumed ? 'EG?' : version);
  if (inbox && inbox.badge) desc.push(`✉${inbox.badge}`);
  if (sent && sent.badge && !(sent.unknown && !sent.warn)) desc.push(`↗${sent.badge}`);
  return { eg, board, inbox, sent, seat, description: desc.join(' · ') };
}

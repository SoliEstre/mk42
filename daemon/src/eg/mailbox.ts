// 에이전트 창 하나의 받은 것·보낸 것(eg.mailbox) — 창의 폴더·세션(WindowInfo)으로 probe 바인딩을 찾고, probe와 같은 규칙으로 세요.
// 레지스트리(.agent-sessions.json) 소유 판정은 stop-hook/pre-send-probe.cjs를 그대로 따라요: 등록 안 된 세션 = SKIP-ALL,
// 다른 세션 소유 = SKIP, 소유자 없음 = SKIP, 레지스트리 없음·깨짐·빈 workers = 라우팅 없는 옛 방식(모두 같은 inbox). 소유는 Object.entries 순서로 «마지막이 이겨요».
// 레지스트리가 있는데 못 읽으면(거부·너무 큼·오류) probe는 읽어서 건너뛸 수 있으니 옛 방식으로 세지 않아요 — routed 'unknown'·셈 «?»·'registry-unreadable'.
// 커서를 모르면 셈은 null(배지 «?», U3). 본문은 싣지 않아요.
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  agentOfRole,
  type EgChannel,
  type EgChannelOut,
  type EgMailbox,
  type EgMailboxFlag,
  type EgMailItem,
  type EgRouted,
  type EgSeatReason,
  type EgSentItem,
  type WindowRole,
} from '@mark42/protocol';
import { pathKey } from '@mark42/protocol/paths';
import { channelFiles, type ProbeBinding } from './bindings.ts';
import { readGuarded, statQuiet } from './fsGuard.ts';
import { CountIndex, InboxIndex, OUT_CAP_BYTES, UndeliveredIndex, type AckRung } from './lineIndex.ts';
import { safeText, safeToken } from './redact.ts';

const REGISTRY_MAX = 1024 * 1024;
const LRU_MS = 10 * 60_000;

/** 파일 색인 공유 저장소 — 같은 (파일 × self)는 창이 여럿이어도 한 번만 읽어요. 10분 안 쓰면 버려요 */
export class IndexStore {
  #inbox = new Map<string, InboxIndex>();
  #count = new Map<string, CountIndex>();
  #undelivered = new Map<string, UndeliveredIndex>();
  readonly now: () => number;
  constructor(now: () => number = Date.now) {
    this.now = now;
  }
  inbox(path: string, self: string | null): InboxIndex {
    const k = `${pathKey(path)}\n${self ?? ''}`;
    let x = this.#inbox.get(k);
    if (!x) this.#inbox.set(k, (x = new InboxIndex(path, self)));
    x.lastUsed = this.now();
    return x;
  }
  count(path: string): CountIndex {
    const k = pathKey(path);
    let x = this.#count.get(k);
    if (!x) this.#count.set(k, (x = new CountIndex(path)));
    x.lastUsed = this.now();
    return x;
  }
  undelivered(path: string): UndeliveredIndex {
    const k = pathKey(path);
    let x = this.#undelivered.get(k);
    if (!x) this.#undelivered.set(k, (x = new UndeliveredIndex(path)));
    x.lastUsed = this.now();
    return x;
  }
  sweep(): void {
    const cut = this.now() - LRU_MS;
    for (const m of [this.#inbox, this.#count, this.#undelivered] as Map<string, { lastUsed: number }>[])
      for (const [k, v] of m) if (v.lastUsed < cut) m.delete(k);
  }
  get size(): number {
    return this.#inbox.size + this.#count.size + this.#undelivered.size;
  }
}

export interface MailboxWindow {
  role: WindowRole;
  folderPath?: string;
  sessionId?: string;
}

export interface MailboxDeps {
  store: IndexStore;
  bindings: (folder: string) => Promise<ProbeBinding[]>;
  /** 보드 흔적이 있는지(eg.status board.used) — no-board·no-channel을 가르는 데만 */
  boardUsed: (folder: string) => Promise<boolean | null>;
  /** 살아 있는 Claude 세션(다른 세션 소유 inbox의 소유자 생존) — 없으면 null */
  liveSessions?: () => Promise<Set<string> | null>;
  /** 미전달 기준선(폴더 × 세션 × 파일) — 데몬이 처음 본 수 */
  baseline: Map<string, number>;
  /** 이미 아는 보드·브리지 폴더(절대 경로 — 탐지·계약) — 채널 dir은 이 안일 때만 보내요(설정 값을 그대로 내보내지 않아요, U1) */
  knownDirs?: (folder: string) => Promise<string[]>;
  now?: () => number;
  platform?: NodeJS.Platform;
}

export interface MailboxResult {
  mailbox: EgMailbox;
  /** 감시할 파일(절대 경로) */
  watch: string[];
}

interface Registry {
  path: string;
  /** null = 없음·깨짐(probe loadAgentRegistry와 같아요 — 옛 방식), 빈 Map = workers 비었음 */
  workers: Map<string, { role: string | null; ownInboxes: string[] }> | null;
  /** 있는데 못 읽음(거부·너무 큼·오류) — probe는 읽을 수 있어서 소유를 몰라요 */
  unreadable?: true;
}

/** probe 레지스트리 찾기: AGENT_SESSIONS_PATH → cwd(=폴더) → CLAUDE_PROJECT_DIR(=폴더) → inbox 위 4단(pre-send-probe.cjs resolveRegistryPath) */
export async function findRegistry(b: ProbeBinding, folder: string): Promise<string> {
  if (b.sessionsPath) return b.sessionsPath;
  const candidates = [join(folder, '.agent-sessions.json')];
  let dir = dirname(b.inbox);
  for (let i = 0; i < 4; i++) {
    candidates.push(join(dir, '.agent-sessions.json'));
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  for (const c of candidates) if ((await statQuiet(c))?.isFile()) return c;
  return candidates[0]!;
}

export async function loadRegistry(path: string): Promise<Registry> {
  const r = await readGuarded(path, 'registry', { maxBytes: REGISTRY_MAX });
  if (!r.ok) return r.why === 'missing' ? { path, workers: null } : { path, workers: null, unreadable: true };
  try {
    const j = JSON.parse(r.text) as Record<string, unknown>;
    const w = j && typeof j === 'object' ? j.workers : undefined;
    if (!w || typeof w !== 'object' || Array.isArray(w)) return { path, workers: null };
    const workers = new Map<string, { role: string | null; ownInboxes: string[] }>();
    for (const [sid, v] of Object.entries(w as Record<string, unknown>)) {
      const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
      const own = Array.isArray(o.ownInboxes) ? o.ownInboxes.filter((x): x is string => typeof x === 'string') : [];
      workers.set(sid, { role: safeToken(o.role, 40), ownInboxes: own });
    }
    return { path, workers };
  } catch {
    return { path, workers: null };
  }
}

/** probe와 같은 라우팅 판정 */
export function routeFor(
  reg: Registry,
  inbox: string,
  sessionId: string,
  folder: string,
  platform: NodeJS.Platform = process.platform,
): { routed: EgRouted; owner?: { sid: string; role: string | null } } {
  if (reg.unreadable) return { routed: 'unknown' };
  const workers = reg.workers;
  if (!workers || workers.size === 0) return { routed: 'legacy-shared' };
  const norm = (p: string) => {
    const r = resolve(folder, p);
    return platform === 'win32' ? r.toLowerCase() : r;
  };
  const ownerOf = new Map<string, string>();
  for (const [sid, w] of workers) for (const ib of w.ownInboxes) ownerOf.set(norm(ib), sid);
  if (!workers.has(sessionId)) return { routed: 'skip-unregistered' };
  const owner = ownerOf.get(norm(inbox)) ?? null;
  if (!owner) return { routed: 'skip-unowned' };
  if (owner !== sessionId) return { routed: 'skip-owned-elsewhere', owner: { sid: owner, role: workers.get(owner)?.role ?? null } };
  return { routed: 'own' };
}

async function readNumber(path: string): Promise<number | null> {
  const r = await readGuarded(path, 'channel', { maxBytes: 64 });
  if (!r.ok) return null;
  const n = Number(r.text.trim());
  return Number.isFinite(n) ? n : 0; // probe: Number(...) || 0
}

function relDir(folder: string, abs: string, known: ReadonlySet<string>): string | null {
  if (!known.has(pathKey(dirname(abs)))) return null;
  const rel = relative(folder, dirname(abs));
  if (rel.startsWith('..') || rel.includes(':') || rel.startsWith(sep)) return null;
  return rel.split(sep).join('/') || '.';
}

function base(p: string): string {
  return p.slice(dirname(p).length + 1);
}

const COUNTED: ReadonlySet<EgRouted> = new Set(['own', 'shared', 'legacy-shared', 'unknown']);

function sentItems(idx: InboxIndex): EgSentItem[] {
  const stateOf = (msgId: string | null): EgSentItem['state'] => {
    if (!msgId) return 'unknown';
    const r: AckRung | undefined = idx.acks.get(msgId);
    return r ?? 'sent';
  };
  return idx.sent
    .slice(-3)
    .reverse()
    .map((s) => ({ name: s.name, to: s.to, at: s.at, state: stateOf(s.msgId) }));
}

async function outSide(b: ProbeBinding, idx: InboxIndex, deps: MailboxDeps, baseKey: string, watch: string[]): Promise<{ out: EgChannelOut | null; kind: EgChannel['kind']; agentId: string | null }> {
  const files = await channelFiles(b.inbox);
  let pending: number | null = null;
  let cursorKind: EgChannelOut['cursorKind'] = 'unknown';
  let tooLarge = false;
  if (files.outbox) {
    watch.push(files.outbox, ...files.outCursors);
    const c = deps.store.count(files.outbox);
    const lines = await c.update(OUT_CAP_BYTES);
    if (c.tail.state === 'runaway') tooLarge = true; // 셈 모름(«?») — 상한 위는 읽지 않아요
    if (files.kind === 'local-bridge') cursorKind = 'memory';
    else if (tooLarge) {
      // 대기 수 모름
    } else {
      let cur: number | null = null;
      for (const c of files.outCursors) {
        cur = await readNumber(c);
        if (cur !== null) break;
      }
      if (cur !== null) {
        cursorKind = 'file';
        pending = Math.max(0, (lines ?? 0) - cur);
      } else if (files.kind === 'join-collab' || files.kind === 'join-local') {
        // 브리지는 커서 파일이 없으면 0부터 보내요 — outbox가 없으면 대기 0
        cursorKind = 'file';
        pending = lines ?? 0;
      }
    }
  }
  let undeliveredTotal: number | null = null;
  let undeliveredNew: number | null = null;
  if (files.undelivered) {
    watch.push(files.undelivered);
    const u = deps.store.undelivered(files.undelivered);
    const total = await u.update(OUT_CAP_BYTES);
    if (u.tail.state === 'runaway') tooLarge = true;
    undeliveredTotal = total ?? (u.tail.state === 'missing' ? 0 : null);
    if (undeliveredTotal !== null) {
      const k = `${baseKey}\n${pathKey(files.undelivered)}`;
      const b0 = deps.baseline.get(k);
      if (b0 === undefined || undeliveredTotal < b0) deps.baseline.set(k, undeliveredTotal);
      undeliveredNew = undeliveredTotal - (deps.baseline.get(k) ?? undeliveredTotal);
    }
  }
  const recentSent = sentItems(idx);
  const out: EgChannelOut | null =
    files.outbox || files.undelivered || recentSent.length > 0
      ? {
          outbox: files.outbox ? safeText(base(files.outbox), 128) : null,
          pending,
          cursorKind,
          undeliveredTotal,
          undeliveredNew,
          recentSent,
          ...(tooLarge ? { tooLarge: true } : {}),
        }
      : null;
  return { out, kind: files.kind, agentId: files.agentId };
}

function emptyMailbox(w: MailboxWindow, participation: EgMailbox['participation'], reason: EgSeatReason | null, now: number): EgMailbox {
  return {
    folderPath: w.folderPath ?? null,
    sessionId: w.sessionId ?? null,
    participation,
    reason,
    channels: [],
    totals: { unread: null, capped: false, failedSinceCursor: null, pendingOut: null, undeliveredNew: null, sentBadge: null },
    recent: [],
    recentSent: [],
    flags: [],
    computedAt: new Date(now).toISOString(),
  };
}

export async function computeMailbox(w: MailboxWindow, deps: MailboxDeps): Promise<MailboxResult> {
  const now = (deps.now ?? Date.now)();
  const agent = agentOfRole(w.role);
  // Constellation 좌석 등록은 CLAUDE_CODE_SESSION_ID 전용 — Codex·Antigravity는 체계 밖(보드 존재는 eg.status가 알려요)
  if (agent !== 'claude') return { mailbox: emptyMailbox(w, 'unsupported', 'agent-not-supported', now), watch: [] };
  const folder = w.folderPath;
  if (!folder) return { mailbox: emptyMailbox(w, 'unknown', 'no-folder', now), watch: [] };
  const sessionId = w.sessionId;
  if (!sessionId) return { mailbox: emptyMailbox(w, 'unknown', 'no-session', now), watch: [] };
  const bindings = await deps.bindings(folder);
  if (bindings.length === 0) {
    const used = await deps.boardUsed(folder).catch(() => null);
    return { mailbox: emptyMailbox(w, 'no', used ? 'no-channel' : 'no-board', now), watch: [] };
  }
  const watch: string[] = [];
  const channels: EgChannel[] = [];
  const recent: (EgMailItem & { sort: number })[] = [];
  const recentSent: EgSentItem[] = [];
  let live: Set<string> | null | undefined;
  const baseKey = `${pathKey(folder)}\n${sessionId}`;
  const known = new Set(((await deps.knownDirs?.(folder).catch(() => [])) ?? []).map((d) => pathKey(d)));
  let registryUnreadable = false;
  for (const b of bindings.slice(0, 8)) {
    watch.push(b.inbox);
    if (b.cursorFile) watch.push(b.cursorFile);
    let routed: EgRouted = b.routing === 'none' ? 'shared' : b.routing === 'unknown' ? 'unknown' : 'legacy-shared';
    let owner: EgChannel['owner'];
    let unknownOwner = false;
    if (b.routing === 'registry') {
      const regPath = await findRegistry(b, folder);
      watch.push(regPath);
      const reg = await loadRegistry(regPath);
      const r = routeFor(reg, b.inbox, sessionId, folder, deps.platform);
      routed = r.routed;
      if (reg.unreadable) {
        unknownOwner = true;
        registryUnreadable = true;
      }
      if (r.owner) {
        if (live === undefined) live = deps.liveSessions ? await deps.liveSessions().catch(() => null) : null;
        // 레지스트리 키는 무엇이든 될 수 있어요 — IPC로는 가린 앞 8자만
        owner = { sid8: safeToken(r.owner.sid.slice(0, 8), 8) ?? '?', role: r.owner.role, live: live ? live.has(r.owner.sid) : null };
      }
    }
    const counted = COUNTED.has(routed);
    const idx = deps.store.inbox(b.inbox, b.self);
    const state = await idx.update(b.runawayBytes);
    // stop-hook 사본만 runaway 상한이 있어요 — 상한 없는 사본(플러그인)·모르는 probe는 «Mk42만 안 읽음»(tooLarge)
    const guarded = b.runawayGuard ?? b.routing === 'registry';
    const overCap = state === 'runaway';
    const runaway = overCap && guarded;
    const tooLarge = overCap && !guarded;
    const total = state === 'missing' ? 0 : idx.tail.lines;
    let cursor: number | null = b.cursorValue;
    if (cursor === null && b.cursorFile) cursor = await readNumber(b.cursorFile);
    const rotated = total !== null && cursor !== null && total < cursor;
    let unread: number | null = null;
    let capped = false;
    let failed: number | null = null;
    if (total !== null && cursor !== null && !rotated && !overCap && !unknownOwner && (state === 'ok' || state === 'missing')) {
      const u = idx.unreadAfter(cursor);
      unread = u.count;
      capped = u.capped;
      failed = u.failed;
    }
    const items: EgMailItem[] = idx.hits
      .slice(-3)
      .reverse()
      .map((h) => ({ name: h.name, from: h.from, at: h.at, why: h.why, unread: cursor !== null && !rotated && h.idx > cursor }));
    const o = await outSide(b, idx, deps, baseKey, watch);
    const ch: EgChannel = {
      // 이름·폴더는 설정(INBOX_PATH)이 정해요 — IPC로는 safeText를 지나요
      inbox: safeText(base(b.inbox), 128) ?? '?',
      dir: safeText(relDir(folder, b.inbox, known), 256),
      kind: o.kind,
      agentId: b.agentId ?? o.agentId,
      agentIdSource: b.source === 'channels-file' && b.agentId ? 'declared' : o.agentId ? 'filename' : null,
      selfKnown: b.self !== null,
      source: b.source,
      routed,
      ...(owner ? { owner } : {}),
      counted,
      semantics: b.rearm ? 'since-last-turn-end' : 'since-cursor',
      cursor,
      total,
      unread,
      capped,
      rotated,
      runaway,
      ...(tooLarge ? { tooLarge: true } : {}),
      unparsedLarge: idx.unparsedLarge,
      failedSinceCursor: failed,
      recent: items,
      out: o.out,
    };
    channels.push(ch);
    if (counted) {
      for (const it of items) recent.push({ ...it, sort: it.at ? Date.parse(it.at) : 0 });
      if (o.out) recentSent.push(...o.out.recentSent);
    }
  }
  deps.store.sweep();
  const counted = channels.filter((c) => c.counted);
  const sumKnown = (vals: (number | null)[]) => (vals.some((v) => v !== null) ? vals.reduce<number>((a, v) => a + (v ?? 0), 0) : null);
  const unread = counted.length > 0 && counted.every((c) => c.unread !== null) ? counted.reduce((a, c) => a + c.unread!, 0) : null;
  const pendingOut = sumKnown(counted.map((c) => c.out?.pending ?? null));
  const undeliveredNew = sumKnown(counted.map((c) => c.out?.undeliveredNew ?? null));
  const sentBadge = pendingOut === null && undeliveredNew === null ? null : (pendingOut ?? 0) + (undeliveredNew ?? 0);
  let participation: EgMailbox['participation'];
  let reason: EgSeatReason | null = null;
  if (counted.some((c) => c.routed === 'own')) participation = 'yes';
  else if (counted.some((c) => c.routed === 'shared' || c.routed === 'legacy-shared')) participation = 'shared';
  else if (counted.length > 0) participation = 'unknown';
  else {
    participation = 'no';
    const first = channels[0]?.routed;
    reason = first === 'skip-unregistered' ? 'not-registered' : first === 'skip-owned-elsewhere' ? 'owned-elsewhere' : 'unowned';
  }
  const flags = new Set<EgMailboxFlag>();
  for (const c of counted) {
    if (c.cursor === null) flags.add('cursor-unknown');
    if (!c.selfKnown) flags.add('self-unknown');
    if (c.rotated) flags.add('rotated');
    if (c.runaway) flags.add('runaway');
    if (c.tooLarge) flags.add('too-large');
    if (c.out?.tooLarge) flags.add('out-too-large');
    if (c.capped) flags.add('capped');
    if (c.unparsedLarge > 0) flags.add('unparsed-large');
    if (c.routed === 'shared' && c.source === 'plugin') flags.add('plugin-shared');
  }
  if (registryUnreadable) flags.add('registry-unreadable');
  if (channels.length > 0 && channels.every((c) => c.source === 'convention')) flags.add('convention-only');
  recent.sort((a, b) => b.sort - a.sort);
  recentSent.sort((a, b) => (b.at ? Date.parse(b.at) : 0) - (a.at ? Date.parse(a.at) : 0));
  const mailbox: EgMailbox = {
    folderPath: folder,
    sessionId,
    participation,
    reason,
    channels,
    totals: {
      unread,
      capped: counted.some((c) => c.capped),
      failedSinceCursor: sumKnown(counted.map((c) => c.failedSinceCursor)),
      pendingOut,
      undeliveredNew,
      sentBadge,
    },
    recent: recent.slice(0, 3).map(({ sort: _s, ...it }) => it),
    recentSent: recentSent.slice(0, 3),
    flags: [...flags],
    computedAt: new Date(now).toISOString(),
  };
  return { mailbox, watch: [...new Set(watch)] };
}

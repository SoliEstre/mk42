// EG 서비스 — 폴더 현황(eg.status·eg.summary)과 에이전트 창 받은 것·보낸 것(eg.mailbox)을 묶어요.
// 폴더 현황: 요청 때 계산 + 15초 캐시(UNC 60초). 동시 상한은 두 줄 — eg.summary(통합 창 폴더 탭)와 창·eg.status가 따로 4개씩이라
//   오프라인 드라이브 몇 개가 summary 자리를 다 잡아도 창 쪽 계산은 막히지 않아요. 실시간 갱신은 «EG 창(CAPABILITY_EG)이 열린 폴더»만 — 폴더·.agent를 비재귀 감시(500ms 묶기),
//   감시가 안 되면 30초 서명 폴링. 모든 폴더를 주기적으로 훑지 않아요.
// 받은 것·보낸 것: eg.mailbox를 부른 창만 구독 — 채널 파일이 있는 폴더를 비재귀 감시(이름으로 거르고 250ms 묶기) + 5초 stat 폴링.
//   바뀌면 그 창에만(1초에 한 번까지). 창이 닫히거나 세션이 바뀌면 구독을 풀거나 다시 맞춰요. 감시 폴더 상한 64.
// 읽기는 모두 fsGuard 허용 목록을 지나요. 로그엔 파일 이름·수만 남겨요.
import { watch as fsWatch, type FSWatcher } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { CAPABILITY_EG, isAgentRole, type EgFolderBrief, type EgMailbox, type EgProjectStatus, type WindowRole } from '@mark42/protocol';
import { folderIdFor, normalizePath, pathKey } from '@mark42/protocol/paths';
import { coalesce, pollSignature, type Coalescer, type Poller } from '../indexers/watch.ts';
import { noDeclaredChannels, probeBindings, type DeclaredChannels } from './bindings.ts';
import type { DetectedBoards } from './boardScan.ts';
import { computeFolderStatus, EG_SIGNATURE_PATHS, type FolderMemo } from './folderStatus.ts';
import { addPrivateRoots, statQuiet } from './fsGuard.ts';
import { computeMailbox, IndexStore } from './mailbox.ts';
import { createWhoamiProber, type HttpGet, type WhoamiProber } from './whoami.ts';

export interface EgWindowRef {
  clientId: string;
  role: WindowRole;
  folderPath?: string;
  sessionId?: string;
  capabilities?: string[];
}

export interface EgServiceOptions {
  claudeDir: string;
  /** eg.summary 기본 대상 — 등록 폴더 + 고정 세션 폴더 */
  folders: () => string[];
  /** 살아 있는 Claude 세션 id(다른 세션이 가진 inbox의 소유자 생존 표시) */
  liveClaudeSessions?: () => Promise<string[]>;
  /** EG 채널 선언(나오면) — 기본은 없음 */
  declared?: DeclaredChannels;
  log?: (m: string) => void;
  now?: () => number;
  hostname?: () => string;
  pidAlive?: (pid: number) => boolean;
  httpGet?: HttpGet;
  /** 폴더 현황 캐시(기본 15초, UNC는 4배) */
  ttlMs?: number;
  /** eg.summary가 아직 못 잰 폴더를 기다리는 시간(기본 2초) — 넘으면 adopted null로 답하고 끝나면 알려요 */
  summaryWaitMs?: number;
  /** 감시를 켤지(기본 true — 시험에서 끌 수 있어요) */
  watch?: boolean;
  folderPollMs?: number;
  channelPollMs?: number;
  folderCoalesceMs?: number;
  channelCoalesceMs?: number;
  /** 같은 창에 eg.mailboxChanged를 보내는 최소 간격(기본 1초) */
  mailboxMinGapMs?: number;
  /** 감시 폴더 상한(기본 64) */
  maxWatchDirs?: number;
  /** eg.mailbox가 폴더 현황(탐지·보드 흔적)을 기다리는 최대 시간(기본 3초) — 넘으면 아는 것만으로 답해요 */
  mailboxStatusWaitMs?: number;
}

export interface EgServiceCallbacks {
  /** 폴더 현황이 바뀜 → state.changed {topics:['eg']} */
  onFolderChanged(folderPath: string): void;
  /** 그 창의 받은 것·보낸 것이 바뀜 → 그 창에만 eg.mailboxChanged */
  onMailboxChanged(clientId: string, mailbox: EgMailbox): void;
}

export interface EgService {
  status(folderPath: string, o?: { probe?: boolean }): Promise<EgProjectStatus>;
  summary(folderPaths?: string[]): Promise<EgFolderBrief[]>;
  /** 부른 창을 구독시켜요 */
  mailbox(w: EgWindowRef): Promise<EgMailbox>;
  setWindows(ws: EgWindowRef[]): void;
  start(cb: EgServiceCallbacks): void;
  stop(): void;
  /** 진단·시험용 */
  stats(): { folders: number; watchedFolders: number; folderDirs: number; folderPollers: number; subscriptions: number; channelDirs: number; indexes: number };
}

/** 폴더 하나의 감시 — 디렉터리별 fs.watch(붙일 때의 ino), 못 붙이면 서명 폴링 */
interface FolderWatch {
  folder: string;
  dirs: Map<string, { w: FSWatcher; ino: bigint }>;
  poller?: Poller | undefined;
  notify: Coalescer;
  chain: Promise<void>;
}

interface FolderEntry {
  folder: string;
  status?: EgProjectStatus;
  detected?: DetectedBoards;
  hash?: string;
  at: number;
  memo: FolderMemo;
  pending?: Promise<EgProjectStatus>;
  /** 끝나면 알려야 함(eg.summary가 기다리다 못 받은 폴더) */
  notifyWhenDone?: boolean;
}

interface Sub {
  clientId: string;
  win: EgWindowRef;
  key: string;
  hash?: string;
  lastSentAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

interface ChannelWatch {
  key: string;
  /** 감시하는 파일 이름(소문자) — 폴더별 */
  files: Map<string, Set<string>>;
  watchers: Map<string, FSWatcher>;
  poll?: ReturnType<typeof setInterval>;
  sig?: string;
  notify: Coalescer;
}

/** 해시 — 시각·live·digest는 빼요(probe 결과가 알림을 흔들지 않게) */
function statusHash(s: EgProjectStatus): string {
  const { computedAt: _c, board, ...rest } = s;
  const own = board.own ? { ...board.own, live: undefined, digest: undefined } : null;
  return JSON.stringify({ ...rest, board: { ...board, own } });
}
function mailboxHash(m: EgMailbox): string {
  const { computedAt: _c, ...rest } = m;
  return JSON.stringify(rest);
}

function isUnc(p: string): boolean {
  return /^\\\\/.test(p) || p.startsWith('//');
}

export function briefOf(s: EgProjectStatus | undefined, folder: string): EgFolderBrief {
  if (!s) {
    return {
      folderId: folderIdFor(folder),
      folderPath: folder,
      adopted: null,
      origin: null,
      seedVersion: null,
      stale: false,
      board: { used: null, own: null, joined: null, openable: 0, ownTitle: null, loginRequired: null },
    };
  }
  const b = s.board;
  return {
    folderId: s.folderId,
    folderPath: s.folderPath,
    adopted: s.adopted,
    origin: s.origin,
    seedVersion: s.seed?.version ?? null,
    // 직접 읽기로 바꾼(replaced) 섹션은 낡음에서 빼요 — 편집 창 isStale과 같은 규칙
    stale: s.contract.staleSections.some((x) => !s.contract.replaced.includes(x)),
    board: {
      used: b.used,
      own: b.used === null ? null : b.own !== null,
      joined: b.used === null ? null : b.joins.length > 0,
      // 불신 선언(distrusted)이면 탐지 보드가 있어도 0 — 편집 창 openableTargets와 같은 규칙
      openable: b.declared === 'distrusted' ? 0 : b.targets.filter((t) => t.openable).length,
      ownTitle: b.own?.title ?? null,
      loginRequired: b.own?.live?.loginRequired ?? null,
    },
  };
}

export function createEgService(o: EgServiceOptions): EgService {
  const now = o.now ?? Date.now;
  const log = o.log ?? (() => undefined);
  const ttl = o.ttlMs ?? 15_000;
  const useWatch = o.watch !== false;
  const maxDirs = o.maxWatchDirs ?? 64;
  const minGap = o.mailboxMinGapMs ?? 1000;
  const statusWait = o.mailboxStatusWaitMs ?? 3000;
  // Claude 대화 원문·세션 자리는 설정 값이 가리켜도 열지 않아요(fsGuard)
  addPrivateRoots([join(o.claudeDir, 'projects'), join(o.claudeDir, 'sessions')]);
  const whoami: WhoamiProber = createWhoamiProber({ ...(o.httpGet ? { get: o.httpGet } : {}), now });
  const store = new IndexStore(now);
  const baseline = new Map<string, number>();
  const folders = new Map<string, FolderEntry>();
  const subs = new Map<string, Sub>();
  const channelWatches = new Map<string, ChannelWatch>();
  const folderWatches = new Map<string, FolderWatch>();
  let cb: EgServiceCallbacks | undefined;
  let stopped = false;
  let liveCache: { at: number; set: Set<string> | null } | undefined;
  /** 마지막 setWindows의 창 id — 계산 중에 닫힌 창을 구독하지 않게(아직 안 불렸으면 undefined) */
  let liveWindowIds: Set<string> | undefined;
  // 색인(LineTail)을 둘이 동시에 읽지 않게 받은 것 계산은 한 줄로 세워요
  let mailChain: Promise<unknown> = Promise.resolve();
  // 폴더 계산 동시 상한 — 줄마다 4(summary 줄이 막혀도 창 줄은 돌아요)
  type Lane = 'window' | 'summary';
  const lanes: Record<Lane, { running: number; waiting: (() => void)[] }> = {
    window: { running: 0, waiting: [] },
    summary: { running: 0, waiting: [] },
  };
  const slot = async <T>(lane: Lane, fn: () => Promise<T>): Promise<T> => {
    const l = lanes[lane];
    if (l.running >= 4) await new Promise<void>((r) => l.waiting.push(r));
    l.running++;
    try {
      return await fn();
    } finally {
      l.running--;
      l.waiting.shift()?.();
    }
  };
  /** 늦으면 undefined(계산은 계속돼 캐시에 남아요) */
  const within = <T>(p: Promise<T>, ms: number): Promise<T | undefined> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      p.then(
        (v) => v,
        () => undefined,
      ),
      new Promise<undefined>((r) => {
        timer = setTimeout(() => r(undefined), ms);
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  };

  const entryOf = (folder: string): FolderEntry => {
    const k = pathKey(folder);
    let e = folders.get(k);
    if (!e) {
      e = { folder: normalizePath(folder), at: 0, memo: {} };
      folders.set(k, e);
      if (folders.size > 512) {
        for (const [key, v] of folders) {
          if (!folderWatches.has(key) && v.pending === undefined) {
            folders.delete(key);
            break;
          }
        }
      }
    }
    return e;
  };

  const compute = (e: FolderEntry, probe: boolean, lane: Lane = 'window'): Promise<EgProjectStatus> => {
    if (e.pending && !probe) return e.pending;
    const p = slot(lane, () =>
      computeFolderStatus(
        e.folder,
        { claudeDir: o.claudeDir, whoami, now, ...(o.hostname ? { hostname: o.hostname } : {}), ...(o.pidAlive ? { pidAlive: o.pidAlive } : {}) },
        e.memo,
        { probe },
      ),
    ).then(
      (r) => {
        const h = statusHash(r.status);
        const changed = e.hash !== undefined && e.hash !== h;
        const notify = changed || (e.notifyWhenDone === true && e.hash !== h);
        e.status = r.status;
        e.detected = r.detected;
        e.hash = h;
        e.at = now();
        e.notifyWhenDone = false;
        if (notify && !stopped) cb?.onFolderChanged(e.folder);
        return r.status;
      },
      (err) => {
        log(`eg status failed (${basename(e.folder)}): ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      },
    );
    if (!probe) {
      e.pending = p;
      const clear = () => {
        if (e.pending === p) e.pending = undefined;
      };
      p.then(clear, clear);
    }
    return p;
  };

  const fresh = (e: FolderEntry) => e.status !== undefined && now() - e.at < (isUnc(e.folder) ? ttl * 4 : ttl);

  const getStatus = async (folder: string, probe = false): Promise<EgProjectStatus> => {
    const e = entryOf(folder);
    if (!probe && fresh(e)) return e.status!;
    return compute(e, probe);
  };

  const liveSessions = async (): Promise<Set<string> | null> => {
    if (!o.liveClaudeSessions) return null;
    if (liveCache && now() - liveCache.at < 10_000) return liveCache.set;
    const set = await o.liveClaudeSessions().then(
      (ids) => new Set(ids),
      () => null,
    );
    liveCache = { at: now(), set };
    return set;
  };

  const mailboxFor = (w: EgWindowRef): Promise<{ mailbox: EgMailbox; watch: string[] }> => {
    const run = mailChain.then(() =>
      computeMailbox(w, {
        store,
        baseline,
        now,
        liveSessions,
        // 설정·선언으로 바인딩이 나오면 폴더 현황을 기다리지 않아요 — 관례(탐지 폴더)가 필요할 때만, 그것도 statusWait까지만
        bindings: async (folder) => {
          const opts = { claudeDir: o.claudeDir, declared: o.declared ?? noDeclaredChannels };
          const first = await probeBindings(folder, { ...opts, detected: entryOf(folder).detected });
          if (first.length > 0) return first;
          await within(getStatus(folder), statusWait);
          const det = entryOf(folder).detected;
          return det ? probeBindings(folder, { ...opts, detected: det }) : first;
        },
        boardUsed: async (folder) => (await within(getStatus(folder), statusWait))?.board.used ?? null,
        knownDirs: async (folder) => {
          // 이미 아는 것만(기다리지 않아요) — 탐지 후보 폴더 + 계약의 자기 보드 폴더
          const e = entryOf(folder);
          const out = [...(e.detected?.candidates ?? [])];
          const own = e.status?.board.own?.dir;
          if (own) out.push(join(folder, ...own.split('/')));
          for (const j of e.status?.board.joins ?? []) if (j.dir) out.push(join(folder, ...j.dir.split('/')));
          return out;
        },
      }),
    );
    mailChain = run.catch(() => undefined);
    return run;
  };

  // ---- 채널 감시

  const dirCount = () => [...channelWatches.values()].reduce((a, c) => a + c.watchers.size, 0);

  const channelSig = async (cw: ChannelWatch): Promise<string> => {
    const parts: string[] = [];
    for (const [dir, names] of cw.files)
      for (const n of names) {
        const st = await statQuiet(join(dir, n));
        parts.push(st ? `${n}:${st.size}:${st.mtimeMs}:${st.ino}` : `${n}:-`);
      }
    return parts.join('|');
  };

  const refreshKey = (key: string) => {
    for (const s of subs.values()) if (s.key === key) void pushMailbox(s);
  };

  const syncChannelWatch = (key: string, files: string[]) => {
    if (!useWatch || stopped) return;
    let cw = channelWatches.get(key);
    if (!cw) {
      const c: ChannelWatch = { key, files: new Map(), watchers: new Map(), notify: coalesce(() => refreshKey(key), o.channelCoalesceMs ?? 250) };
      channelWatches.set(key, c);
      cw = c;
      const pollMs = o.channelPollMs ?? 5000;
      c.poll = setInterval(() => {
        void channelSig(c).then((sig) => {
          if (c.sig !== undefined && sig !== c.sig) c.notify.trigger();
          c.sig = sig;
        });
      }, pollMs);
      c.poll.unref?.();
    }
    const want = new Map<string, Set<string>>();
    for (const f of files) {
      if (isUnc(f)) continue;
      const d = dirname(f);
      let set = want.get(d);
      if (!set) want.set(d, (set = new Set()));
      set.add(basename(f).toLowerCase());
    }
    cw.files = want;
    for (const [d, w] of cw.watchers)
      if (!want.has(d)) {
        w.close();
        cw.watchers.delete(d);
      }
    for (const d of want.keys()) {
      if (cw.watchers.has(d)) continue;
      if (dirCount() >= maxDirs) {
        log(`eg channel watch cap reached (${maxDirs}); polling only`);
        break;
      }
      try {
        const c = cw;
        const w = fsWatch(d, { persistent: false }, (_ev, name) => {
          const n = typeof name === 'string' ? name.toLowerCase() : null;
          if (n === null || c.files.get(d)?.has(n)) c.notify.trigger();
        });
        w.on('error', () => {
          w.close();
          c.watchers.delete(d);
        });
        cw.watchers.set(d, w);
      } catch {
        // 폴더가 없으면 폴링만
      }
    }
    void channelSig(cw).then((sig) => {
      if (cw) cw.sig = sig;
    });
  };

  const dropChannelWatch = (key: string) => {
    if ([...subs.values()].some((s) => s.key === key)) return;
    const cw = channelWatches.get(key);
    if (!cw) return;
    for (const w of cw.watchers.values()) w.close();
    if (cw.poll) clearInterval(cw.poll);
    cw.notify.cancel();
    channelWatches.delete(key);
  };

  const keyOf = (w: EgWindowRef) => (isAgentRole(w.role) && w.folderPath && w.sessionId ? `${pathKey(w.folderPath)}\n${w.sessionId}` : '');

  const pushMailbox = async (s: Sub): Promise<void> => {
    if (stopped || subs.get(s.clientId) !== s) return;
    let r: { mailbox: EgMailbox; watch: string[] };
    try {
      r = await mailboxFor(s.win);
    } catch (e) {
      log(`eg mailbox failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (stopped || subs.get(s.clientId) !== s) return;
    if (s.key) syncChannelWatch(s.key, r.watch);
    const h = mailboxHash(r.mailbox);
    if (h === s.hash) return;
    const wait = s.lastSentAt + minGap - now();
    if (wait > 0) {
      if (!s.timer) {
        s.timer = setTimeout(() => {
          s.timer = undefined;
          void pushMailbox(s);
        }, wait);
        s.timer.unref?.();
      }
      return;
    }
    s.hash = h;
    s.lastSentAt = now();
    cb?.onMailboxChanged(s.clientId, r.mailbox);
  };

  // ---- 폴더 감시(EG 창이 열린 폴더만)

  const folderSig = async (folder: string): Promise<string> => {
    const parts: string[] = [];
    for (const rel of EG_SIGNATURE_PATHS) {
      const st = await statQuiet(join(folder, ...rel.split('/')));
      parts.push(st ? `${st.size}:${st.mtimeMs}` : '-');
    }
    return parts.join('|');
  };

  const onFolderEvent = (folder: string) => {
    const e = entryOf(folder);
    e.at = 0; // 다음 요청은 다시 계산
    void compute(e, false).catch(() => undefined);
  };

  /**
   * 폴더 감시 — 루트·.agent·.agent/_questions/open을 봐요. 아직 없는 자리는 가장 가까운 있는 조상(.agent/_questions 포함)을 봐 두고,
   * 이벤트마다 다시 맞춰요(re-arm): 새로 생긴 폴더엔 붙이고, 지워졌거나 바뀐(ino) 폴더의 감시는 풀어요. 못 붙인 게 있으면 서명 폴링으로 메워요
   */
  const armFolder = async (k: string, entry: FolderWatch): Promise<void> => {
    const folder = entry.folder;
    const cand = [folder, join(folder, '.agent'), join(folder, '.agent', '_questions'), join(folder, '.agent', '_questions', 'open')];
    const sts = await Promise.all(cand.map((d) => statQuiet(d)));
    if (stopped || folderWatches.get(k) !== entry) return; // 기다리는 동안 감시가 풀렸어요
    const isDir = sts.map((st) => st?.isDirectory() === true);
    // _questions는 open이 아직 없을 때만(open이 생기는 걸 보려고) 봐요
    const desired = new Set(cand.filter((_d, i) => isDir[i] && !(i === 2 && isDir[3])));
    for (const [d, cur] of [...entry.dirs]) {
      const i = cand.indexOf(d);
      if (!desired.has(d) || (i >= 0 && sts[i]!.ino !== cur.ino)) {
        cur.w.close();
        entry.dirs.delete(d);
      }
    }
    let failed = !isDir[0];
    for (const d of desired) {
      if (entry.dirs.has(d)) continue;
      try {
        const w = fsWatch(d, { persistent: false }, () => entry.notify.trigger());
        w.on('error', () => {
          w.close();
          if (entry.dirs.get(d)?.w === w) entry.dirs.delete(d);
          ensurePoller(entry);
        });
        entry.dirs.set(d, { w, ino: sts[cand.indexOf(d)]!.ino });
      } catch {
        failed = true;
      }
    }
    if (failed) ensurePoller(entry);
    else if (entry.poller) {
      entry.poller.stop();
      entry.poller = undefined;
    }
  };

  const ensurePoller = (entry: FolderWatch) => {
    if (!entry.poller && folderWatches.get(pathKey(entry.folder)) === entry)
      entry.poller = pollSignature(() => folderSig(entry.folder), o.folderPollMs ?? 30_000, () => entry.notify.trigger());
  };

  /** 맞추기는 폴더마다 한 줄로 세워요(겹쳐 붙이지 않게) */
  const rearm = (k: string, entry: FolderWatch): Promise<void> => {
    entry.chain = entry.chain.then(() => armFolder(k, entry)).catch(() => {
      ensurePoller(entry);
    });
    return entry.chain;
  };

  const watchFolder = (folder: string) => {
    const k = pathKey(folder);
    if (folderWatches.has(k) || isUnc(folder) || stopped) return;
    const entry: FolderWatch = {
      folder,
      dirs: new Map(),
      chain: Promise.resolve(),
      notify: coalesce(() => {
        // 먼저 감시를 다시 맞추고 계산해요 — 붙이기 전에 생긴 바뀜도 이 계산이 잡아요
        void rearm(k, entry).finally(() => {
          if (folderWatches.get(k) === entry) onFolderEvent(folder);
        });
      }, o.folderCoalesceMs ?? 500),
    };
    folderWatches.set(k, entry);
    // 감시를 붙인 뒤 처음 한 번 재 둬야 바뀜을 알 수 있어요
    void rearm(k, entry).finally(() => {
      if (folderWatches.get(k) === entry) void getStatus(folder).catch(() => undefined);
    });
  };

  const unwatchFolder = (k: string) => {
    const f = folderWatches.get(k);
    if (!f) return;
    for (const { w } of f.dirs.values()) w.close();
    f.dirs.clear();
    f.poller?.stop();
    f.poller = undefined;
    f.notify.cancel();
    folderWatches.delete(k);
  };

  return {
    status(folderPath, opts) {
      return getStatus(normalizePath(folderPath), opts?.probe === true);
    },

    async summary(folderPaths) {
      const list = folderPaths ?? o.folders();
      const seen = new Set<string>();
      const uniq: string[] = [];
      for (const p of list) {
        const n = normalizePath(p);
        const k = pathKey(n);
        if (seen.has(k)) continue;
        seen.add(k);
        uniq.push(n);
      }
      const jobs = uniq.map((f) => {
        const e = entryOf(f);
        if (fresh(e)) return Promise.resolve();
        return compute(e, false, 'summary').then(
          () => undefined,
          () => undefined,
        );
      });
      const waitMs = o.summaryWaitMs ?? 2000;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(jobs), new Promise<void>((r) => (timer = setTimeout(r, waitMs)))]);
      if (timer) clearTimeout(timer);
      return uniq.map((f) => {
        const e = entryOf(f);
        if (!e.status && e.pending) e.notifyWhenDone = true;
        return briefOf(e.status, f);
      });
    },

    async mailbox(w) {
      const r = await mailboxFor(w);
      // 계산하는 동안 창이 닫혔으면(setWindows에서 빠짐) 구독·감시를 만들지 않아요 — 다음 setWindows까지 고아로 남아요
      if (stopped || (liveWindowIds && !liveWindowIds.has(w.clientId))) return r.mailbox;
      const key = keyOf(w);
      const prev = subs.get(w.clientId);
      if (prev?.timer) clearTimeout(prev.timer);
      const s: Sub = { clientId: w.clientId, win: { ...w }, key, hash: mailboxHash(r.mailbox), lastSentAt: now() };
      subs.set(w.clientId, s);
      if (prev && prev.key !== key && prev.key) dropChannelWatch(prev.key);
      if (key) syncChannelWatch(key, r.watch);
      return r.mailbox;
    },

    setWindows(ws) {
      const byId = new Map(ws.map((w) => [w.clientId, w]));
      liveWindowIds = new Set(byId.keys());
      for (const [id, s] of [...subs]) {
        const w = byId.get(id);
        if (!w) {
          if (s.timer) clearTimeout(s.timer);
          subs.delete(id);
          if (s.key) dropChannelWatch(s.key);
          continue;
        }
        const key = keyOf(w);
        if (key !== s.key || w.folderPath !== s.win.folderPath) {
          const old = s.key;
          s.win = { ...w };
          s.key = key;
          s.hash = undefined;
          if (old) dropChannelWatch(old);
          void pushMailbox(s);
        }
      }
      // EG를 아는 창(편집·에이전트)이 열린 폴더만 감시
      const want = new Map<string, string>();
      for (const w of ws) {
        if (!w.folderPath || !w.capabilities?.includes(CAPABILITY_EG)) continue;
        want.set(pathKey(w.folderPath), w.folderPath);
      }
      if (useWatch) {
        for (const k of [...folderWatches.keys()]) if (!want.has(k)) unwatchFolder(k);
        for (const f of want.values()) watchFolder(f);
      }
    },

    start(c) {
      cb = c;
    },

    stop() {
      stopped = true;
      for (const k of [...folderWatches.keys()]) unwatchFolder(k);
      for (const s of subs.values()) if (s.timer) clearTimeout(s.timer);
      subs.clear();
      for (const k of [...channelWatches.keys()]) {
        const cw = channelWatches.get(k)!;
        for (const w of cw.watchers.values()) w.close();
        if (cw.poll) clearInterval(cw.poll);
        cw.notify.cancel();
      }
      channelWatches.clear();
    },

    stats() {
      let folderDirs = 0;
      let folderPollers = 0;
      for (const f of folderWatches.values()) {
        folderDirs += f.dirs.size;
        if (f.poller) folderPollers++;
      }
      return { folders: folders.size, watchedFolders: folderWatches.size, folderDirs, folderPollers, subscriptions: subs.size, channelDirs: dirCount(), indexes: store.size };
    },
  };
}

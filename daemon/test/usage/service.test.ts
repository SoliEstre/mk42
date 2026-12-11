// 사용량 서비스(D57) — 가짜 스캐너·리더로 요약 조립(폴더 묶기·로컬 날짜·세션·워크플로우·모델·한도), stale, 새로고침 간격·single-flight·오류,
// 처음 훑기·폴링·알림, 저장소를 못 열 때 버티기, 실패한 스캐너 쉬기·삼킨 저장소 오류, 깨진 저장소 되살리기, 리셋권 이어 받기, 늦은 세션 제목.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AgentKind, AgentQuota, Folder, UsageTokens } from '@mark42/protocol';
import { folderIdFor } from '@mark42/protocol/paths';
import {
  createUsageService,
  errorLine,
  folderForCwd,
  isCorruptDbError,
  isSqliteError,
  localDay,
  quotaIsStale,
  REFRESH_FORCE_MIN_GAP_MS,
  REFRESH_MIN_GAP_MS,
  REFRESH_GAP_SLACK_MS,
  REFRESH_MIN_GAP_MS_BY_AGENT,
  SCAN_RETRY_BASE_MS,
  USAGE_INDEX_FILE,
  type UsageServiceOptions,
} from '../../src/usage/service.ts';
import { UsageStore } from '../../src/usage/store.ts';
import type { QuotaReader, UsageScanContext, UsageScanner } from '../../src/usage/types.ts';

const H = 3_600_000;
// 로컬 시각 기준(시간대와 무관하게 날짜 경계를 시험해요)
const NOW = new Date(2026, 11, 1, 12, 0, 0).getTime();

function tk(input: number, output = 0, extra: Partial<UsageTokens> = {}): UsageTokens {
  return { input, cacheRead: 0, cacheWrite: 0, output, reasoning: 0, requests: 1, ...extra };
}

function folder(path: string, label: string): Folder {
  return { id: folderIdFor(path), path, label, addedAt: '2026-11-01T00:00:00.000Z' };
}

interface FakeScanner extends UsageScanner {
  scans: number;
  fp: string;
}

function scanner(agent: AgentKind, body: (ctx: UsageScanContext, n: number) => void | Promise<void>): FakeScanner {
  const s: FakeScanner = {
    agent,
    scans: 0,
    fp: 'a',
    async scan(ctx) {
      s.scans++;
      await body(ctx, s.scans);
    },
    async fingerprint() {
      return s.fp;
    },
  };
  return s;
}

function q(agent: AgentKind, at: number, used: number, extra: Partial<AgentQuota> = {}): AgentQuota {
  return {
    agent,
    source: agent === 'claude' ? 'claudeCache' : agent === 'codex' ? 'codexRollout' : 'agyUsage',
    observedAt: new Date(at).toISOString(),
    windows: [{ kind: 'fiveHour', usedPercent: used, resetsAt: new Date(at + 4 * H).toISOString() }],
    stale: false,
    ...extra,
  };
}

function make(o: Partial<UsageServiceOptions> & { clock?: { t: number } }) {
  const clock = o.clock ?? { t: NOW };
  const logs: string[] = [];
  const svc = createUsageService({
    home: 'unused',
    dbFile: ':memory:',
    scanners: [],
    quotaReaders: [],
    folders: () => [],
    now: () => clock.t,
    log: (m) => logs.push(m),
    notifyGapMs: 1,
    pollMs: 20,
    sliceMs: 0,
    ...o,
  });
  return { svc, clock, logs };
}

test('helpers: localDay, folderForCwd (deepest folder, sub paths, not prefixes), quotaIsStale, errorLine', () => {
  assert.equal(localDay(new Date(2026, 0, 5, 23, 59).getTime()), '2026-01-05');
  const fs = [folder('C:\\work', 'work'), folder('C:\\work\\proj', 'proj')].map((f) => ({ folder: f, key: f.path.toLowerCase() }));
  fs.sort((a, b) => b.key.length - a.key.length);
  assert.equal(folderForCwd('C:\\work\\proj\\sub', fs)?.label, 'proj');
  assert.equal(folderForCwd('c:\\WORK\\proj', fs)?.label, 'proj');
  assert.equal(folderForCwd('C:\\work\\project2', fs)?.label, 'work');
  assert.equal(folderForCwd('C:\\workshop', fs), undefined);
  assert.equal(folderForCwd('', fs), undefined);

  assert.equal(quotaIsStale(q('codex', NOW - H, 10), NOW), false);
  assert.equal(quotaIsStale(q('codex', NOW - 7 * H, 10), NOW), true, 'observed more than 6h ago');
  assert.equal(quotaIsStale(q('codex', NOW - 5 * H, 10), NOW), true, 'resetsAt passed');
  assert.equal(quotaIsStale({ observedAt: undefined, windows: [] }, NOW), true);

  const line = errorLine(new Error('ENOENT: open C:\\Users\\me\\.codex\\x.db failed for a@b.com\nstack'));
  assert.equal(line.includes('Users'), false);
  assert.equal(line.includes('a@b.com'), false);
  assert.equal(line.includes('stack'), false);
  assert.match(line, /^ENOENT: open <path> failed for <email>$/);
  assert.match(errorLine(new Error('spawn /usr/local/bin/agy ENOENT')), /spawn <path> ENOENT/);
  assert.ok(errorLine('x'.repeat(500)).length <= 200);
});

test('summary assembles agents, local days, hours, projects (folder mapping), sessions, workflows, models and limit events', async () => {
  const lateNight = new Date(2026, 10, 30, 23, 30).getTime(); // 11-30 로컬 23시
  const earlyMorning = new Date(2026, 11, 1, 1, 15).getTime(); // 12-01 로컬 1시
  const claude = scanner('claude', (ctx) => {
    ctx.progress({ filesDone: 0, filesTotal: 3 });
    ctx.store.addUsage([
      { agent: 'claude', at: lateNight, sessionId: 's1', model: 'opus', cwd: 'C:\\work\\proj', tokens: tk(100, 10, { cacheRead: 900 }) },
      { agent: 'claude', at: earlyMorning, sessionId: 's1', model: 'opus', cwd: 'C:\\work\\proj\\sub', tokens: tk(50, 5) },
      { agent: 'claude', at: earlyMorning, sessionId: 's1', runId: 'wf_1', sub: true, model: 'haiku', cwd: 'C:\\work\\proj', tokens: tk(20, 2) },
      { agent: 'claude', at: earlyMorning, sessionId: 's2', model: 'opus', cwd: 'C:\\elsewhere', tokens: tk(5) },
      // 기간(7일) 밖
      { agent: 'claude', at: NOW - 10 * 24 * H, sessionId: 'old', model: 'opus', cwd: 'C:\\old', tokens: tk(1_000_000) },
    ]);
    ctx.store.upsertSession({ agent: 'claude', sessionId: 's1', title: 'Main session', costUsd: 2.5, cwd: 'C:\\work\\proj', firstAt: lateNight, lastAt: earlyMorning + 60_000 });
    ctx.store.upsertWorkflow({ agent: 'claude', runId: 'wf_1', sessionId: 's1', name: 'review', agentCount: 4, durationMs: 1234, status: 'completed', startedAt: earlyMorning });
    ctx.store.addLimitEvent({ agent: 'claude', kind: 'fiveHour', at: earlyMorning, resetsAt: earlyMorning + 3 * H });
    ctx.progress({ filesDone: 3, filesTotal: 3 });
  });
  const codex = scanner('codex', (ctx) => {
    ctx.progress({ filesDone: 1, filesTotal: 2 });
    ctx.store.addUsage([{ agent: 'codex', at: earlyMorning, sessionId: 't1', model: 'gpt-5', cwd: 'C:\\work\\other', tokens: tk(7, 3, { reasoning: 2 }) }]);
  });
  const titles: string[] = [];
  const { svc } = make({
    scanners: [claude, codex],
    folders: () => [folder('C:\\work\\proj', 'Proj'), folder('C:\\work', 'Work')],
    sessionTitle: async (agent, id) => {
      titles.push(`${agent}:${id}`);
      return id === 's2' ? 'From indexer' : undefined;
    },
  });
  const before = await svc.summary();
  assert.equal(before.indexing.done, false, 'not started yet');
  assert.equal(before.agents.length, 0);

  let changes = 0;
  svc.start(() => changes++);
  await svc.whenIdle();
  const s = await svc.summary({});
  assert.equal(s.indexing.done, true);
  assert.equal(s.indexing.filesDone, 5);
  assert.equal(s.indexing.filesTotal, 5);
  assert.equal(s.indexing.errors, undefined);
  assert.equal(s.sinceMs, 7 * 24 * H);

  // 에이전트별
  const ca = s.agents.find((a) => a.agent === 'claude')!;
  assert.deepEqual(ca.tokens, { input: 175, cacheRead: 900, cacheWrite: 0, output: 17, reasoning: 0, requests: 4 });
  assert.equal(s.agents.find((a) => a.agent === 'codex')!.tokens.reasoning, 2);
  // 서브에이전트·워크플로우 몫(목록 상한과 상관없이 기간 전체)
  assert.equal(ca.subagentTokens?.input, 20);
  assert.equal(ca.workflowTokens?.input, 20);
  assert.equal(s.agents.find((a) => a.agent === 'codex')!.subagentTokens?.input, 0);

  // 로컬 날짜
  const days = s.daily.filter((d) => d.agent === 'claude').map((d) => [d.day, d.tokens.input]);
  assert.deepEqual(days, [
    ['2026-11-30', 100],
    ['2026-12-01', 75],
  ]);
  // 로컬 시각
  const hod = s.hourOfDay.find((h) => h.agent === 'claude')!.processed;
  assert.equal(hod.length, 24);
  assert.equal(hod[23], 1010);
  assert.equal(hod[1], 55 + 22 + 5);

  // 프로젝트: 폴더 아래 경로는 그 폴더로, 가장 안쪽 폴더가 이겨요, 등록 안 된 cwd는 그대로
  const proj = s.projects.find((p) => p.label === 'Proj')!;
  assert.equal(proj.cwd, 'C:\\work\\proj');
  assert.equal(proj.folderId, folderIdFor('C:\\work\\proj'));
  assert.equal(proj.tokens.input, 170);
  assert.equal(proj.agent, 'claude');
  const work = s.projects.find((p) => p.label === 'Work')!;
  assert.equal(work.tokens.input, 7);
  assert.equal(work.agent, 'codex');
  const other = s.projects.find((p) => p.cwd === 'C:\\elsewhere')!;
  assert.equal(other.folderId, undefined);
  assert.equal(s.projects.some((p) => p.cwd === 'C:\\old'), false);

  // 세션: 서브에이전트 몫, 메타, 색인기 제목
  const s1 = s.sessions.find((x) => x.sessionId === 's1')!;
  assert.equal(s1.key, 'claude:s1');
  assert.equal(s1.tokens.input, 170);
  assert.equal(s1.subagentTokens?.input, 20);
  assert.equal(s1.label, 'Main session');
  assert.equal(s1.estimatedCostUsd, 2.5);
  assert.equal(s1.lastAt, new Date(earlyMorning + 60_000).toISOString());
  assert.equal(s.sessions.find((x) => x.sessionId === 's2')!.label, 'From indexer');
  assert.ok(!titles.includes('claude:s1'), 'stored titles are not asked again');
  assert.equal(s.sessions[0]!.sessionId, 's1', 'sorted by processed tokens');

  // 워크플로우
  assert.equal(s.workflows.length, 1);
  assert.deepEqual(
    { ...s.workflows[0]!, tokens: undefined },
    {
      key: 'wf_1',
      agent: 'claude',
      runId: 'wf_1',
      sessionId: 's1',
      tokens: undefined,
      firstAt: new Date(earlyMorning).toISOString(),
      lastAt: new Date(Math.floor(earlyMorning / H) * H).toISOString(),
      label: 'review',
      cwd: 'C:\\work\\proj',
      agentCount: 4,
      durationMs: 1234,
      status: 'completed',
    },
  );

  // 모델
  assert.deepEqual(
    s.models.map((m) => m.key),
    ['claude:opus', 'claude:haiku', 'codex:gpt-5'],
  );
  // 한도 기록
  assert.equal(s.limitEvents.length, 1);
  assert.equal(s.limitEvents[0]!.kind, 'fiveHour');
  assert.equal(s.limitEvents[0]!.resetsAt, new Date(earlyMorning + 3 * H).toISOString());

  // 에이전트 필터와 limit
  const onlyCodex = await svc.summary({ agent: 'codex', limit: 1 });
  assert.deepEqual(
    onlyCodex.agents.map((a) => a.agent),
    ['codex'],
  );
  assert.equal(onlyCodex.sessions.length, 1);
  const limited = await svc.summary({ limit: 1 });
  assert.equal(limited.sessions.length, 1);
  assert.equal(limited.projects.length, 1);
  // 긴 기간이면 오래된 것도
  const long = await svc.summary({ sinceMs: 90 * 24 * H });
  assert.ok(long.projects.some((p) => p.cwd === 'C:\\old'));
  // 최대 90일로 잘라요
  assert.equal((await svc.summary({ sinceMs: 1e15 })).sinceMs, 90 * 24 * H);
  assert.ok(changes >= 0);
  svc.stop();
});

test('summary is cached for 2s per params and invalidated by store writes', async () => {
  let n = 0;
  const sc = scanner('claude', (ctx, k) => {
    ctx.store.addUsage([{ agent: 'claude', at: NOW - H, sessionId: `s${k}`, tokens: tk(10) }]);
  });
  const { svc, clock } = make({
    scanners: [sc],
    quotaReaders: [
      {
        agent: 'claude',
        async passive() {
          n++;
          return undefined;
        },
      },
    ],
  });
  svc.start(() => undefined);
  await svc.whenIdle();
  const a = await svc.summary();
  const b = await svc.summary();
  assert.equal(a.generatedAt, b.generatedAt);
  assert.equal(n, 1, 'passive read once');
  clock.t += 2_500;
  const c = await svc.summary();
  assert.notEqual(c.generatedAt, a.generatedAt);
  // 폴링으로 새 줄이 생기면 캐시가 풀려요
  sc.fp = 'b';
  await new Promise((r) => setTimeout(r, 80));
  await svc.whenIdle();
  const d = await svc.summary();
  assert.equal(d.sessions.length, 2);
  svc.stop();
});

test('after the first pass, only scanners whose fingerprint changed are scanned again, and onChange is coalesced', async () => {
  const a = scanner('claude', (ctx, k) => ctx.store.addUsage([{ agent: 'claude', at: NOW, sessionId: `a${k}`, tokens: tk(1) }]));
  const b = scanner('codex', () => undefined); // 커서만 옮기는 스캐너 — 쓴 게 없으면 알리지 않아요
  const { svc } = make({ scanners: [a, b] });
  let changes = 0;
  svc.start(() => changes++);
  await svc.whenIdle();
  assert.equal(a.scans, 1);
  assert.equal(b.scans, 1);
  await new Promise((r) => setTimeout(r, 30));
  const afterFirst = changes;
  assert.ok(afterFirst >= 1);
  a.fp = 'changed';
  await new Promise((r) => setTimeout(r, 100));
  await svc.whenIdle();
  assert.equal(a.scans, 2);
  assert.equal(b.scans, 1);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(changes > afterFirst);
  const before = changes;
  b.fp = 'changed';
  await new Promise((r) => setTimeout(r, 100));
  await svc.whenIdle();
  assert.equal(b.scans, 2);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(changes, before, 'no store writes → no notification');
  svc.stop();
  const scansAtStop = a.scans;
  a.fp = 'again';
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(a.scans, scansAtStop, 'stopped');
});

test('a failing scanner reports one line in indexing.errors; the others still run; success clears it', async () => {
  let fail = true;
  const bad = scanner('codex', () => {
    if (fail) throw new Error('state_5.sqlite at C:\\Users\\me\\.codex is locked\nmore');
  });
  const good = scanner('claude', (ctx) => ctx.store.addUsage([{ agent: 'claude', at: NOW, sessionId: 's', tokens: tk(3) }]));
  const { svc, logs, clock } = make({ scanners: [bad, good] });
  svc.start(() => undefined);
  await svc.whenIdle();
  const s = await svc.summary();
  assert.equal(s.agents.length, 1);
  assert.match(s.indexing.errors?.codex ?? '', /locked/);
  assert.equal(s.indexing.errors?.codex?.includes('Users'), false);
  assert.equal(s.indexing.errors?.claude, undefined);
  assert.equal(s.indexing.done, true, 'the first pass finished even with an error');
  assert.ok(logs.some((l) => l.includes('codex usage scan failed')));
  // 실패한 스캐너는 폴링마다 되풀이하지 않고 쉬었다가(1분부터) 다시 — 서명이 같아도 다시 훑어요
  fail = false;
  await new Promise((r) => setTimeout(r, 80));
  await svc.whenIdle();
  assert.equal(bad.scans, 1, 'backing off');
  assert.match((await svc.summary({ limit: 7 })).indexing.errors?.codex ?? '', /locked/);
  clock.t += SCAN_RETRY_BASE_MS;
  await new Promise((r) => setTimeout(r, 80));
  await svc.whenIdle();
  assert.equal(bad.scans, 2);
  const s2 = await svc.summary({ limit: 5 });
  assert.equal(s2.indexing.errors, undefined);
  svc.stop();
});

test('a failing scanner backs off twice as long after each failure', async () => {
  const bad = scanner('codex', () => {
    throw new Error('boom');
  });
  const { svc, clock, logs } = make({ scanners: [bad] });
  svc.start(() => undefined);
  await svc.whenIdle();
  assert.equal(bad.scans, 1);
  const tick = async () => {
    await new Promise((r) => setTimeout(r, 60));
    await svc.whenIdle();
  };
  clock.t += SCAN_RETRY_BASE_MS;
  await tick();
  assert.equal(bad.scans, 2);
  clock.t += SCAN_RETRY_BASE_MS; // 두 번째 실패 뒤에는 2분
  await tick();
  assert.equal(bad.scans, 2);
  clock.t += SCAN_RETRY_BASE_MS;
  await tick();
  assert.equal(bad.scans, 3);
  assert.equal(logs.filter((l) => l.includes('codex usage scan failed')).length, 1, 'the same line is logged once');
  svc.stop();
});

function sqliteErr(message: string, errcode: number): Error {
  return Object.assign(new Error(message), { code: 'ERR_SQLITE_ERROR', errcode, errstr: message });
}

/** 저장소 메서드 하나가 bad()일 때 던지게 감싼 저장소 */
function failingStore(real: UsageStore, method: keyof UsageStore, bad: () => Error | undefined): UsageStore {
  return new Proxy(real, {
    get(t, prop) {
      const v: unknown = Reflect.get(t, prop, t);
      if (typeof v !== 'function') return v;
      const fn = v as (...a: unknown[]) => unknown;
      return (...a: unknown[]) => {
        const e = prop === method ? bad() : undefined;
        if (e) throw e;
        return fn.apply(t, a);
      };
    },
  });
}

test('isSqliteError / isCorruptDbError tell store corruption from other errors', () => {
  assert.equal(isCorruptDbError(sqliteErr('file is not a database', 26)), true);
  assert.equal(isCorruptDbError(sqliteErr('database disk image is malformed', 11)), true);
  assert.equal(isCorruptDbError(sqliteErr('database disk image is malformed', 11 | (1 << 8))), true, 'extended code');
  assert.equal(isCorruptDbError(sqliteErr('database or disk is full', 13)), false);
  assert.equal(isCorruptDbError(new Error('file is not a database')), false, 'not a node:sqlite error');
  assert.equal(isSqliteError(sqliteErr('x', 1)), true);
  assert.equal(isSqliteError(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })), false);
});

test('store errors a scanner swallows per file still fail the pass: error shown, no firstPass mark, retried after back-off', async () => {
  let full = true;
  const real = UsageStore.open(':memory:');
  const st = failingStore(real, 'addUsage', () => (full ? sqliteErr('database or disk is full', 13) : undefined));
  const sc = scanner('codex', (ctx) => {
    for (const id of ['a', 'b', 'c']) {
      try {
        ctx.store.transaction(() => ctx.store.addUsage([{ agent: 'codex', at: NOW, sessionId: id, tokens: tk(1) }]));
      } catch {
        // 스캐너가 파일마다 삼켜요
      }
    }
  });
  const { svc, clock } = make({ scanners: [sc], openStore: () => st });
  svc.start(() => undefined);
  await svc.whenIdle();
  const s = await svc.summary();
  assert.match(s.indexing.errors?.codex ?? '', /disk is full/);
  assert.equal(real.getMeta('firstPass:codex'), undefined, 'the scanner pass is not marked done');
  assert.equal(sc.scans, 1);
  // 서명이 같아도(성공한 서명을 남기지 않았어요) 쉬는 시간이 지나면 다시
  full = false;
  clock.t += SCAN_RETRY_BASE_MS;
  await new Promise((r) => setTimeout(r, 80));
  await svc.whenIdle();
  assert.equal(sc.scans, 2);
  const s2 = await svc.summary({ limit: 9 });
  assert.equal(s2.indexing.errors, undefined);
  assert.equal(s2.sessions.length, 3);
  assert.ok(real.getMeta('firstPass:codex'));
  svc.stop();
});

test('an error from another database (not the usage index) fails the scan but never moves the index aside', async () => {
  let opens = 0;
  const dir = mkdtempSync(join(tmpdir(), 'mk42-usage-'));
  try {
    const sc = scanner('codex', () => {
      throw sqliteErr('database disk image is malformed', 11); // Codex state_5.sqlite 같은 남의 DB
    });
    const { svc, logs } = make({
      scanners: [sc],
      dbFile: join(dir, 'usage-index.db'),
      openStore: () => {
        opens++;
        return UsageStore.open(':memory:');
      },
    });
    writeFileSync(join(dir, 'usage-index.db'), 'x');
    svc.start(() => undefined);
    await svc.whenIdle();
    assert.equal(opens, 1);
    assert.deepEqual(readdirSync(dir), ['usage-index.db']);
    assert.match((await svc.summary()).indexing.errors?.codex ?? '', /malformed/);
    assert.equal(logs.some((l) => l.includes('damaged')), false);
    svc.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a corrupt usage-index.db on disk is moved aside (with -wal/-shm) and rebuilt from a full rescan', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mk42-usage-'));
  try {
    const file = join(home, USAGE_INDEX_FILE);
    mkdirSync(join(home, 'usage'), { recursive: true });
    writeFileSync(file, randomBytes(20_000));
    writeFileSync(`${file}-wal`, randomBytes(100));
    writeFileSync(`${file}-shm`, randomBytes(100));
    const sc = scanner('claude', (ctx) => ctx.store.addUsage([{ agent: 'claude', at: NOW - H, sessionId: 's', tokens: tk(5) }]));
    const { svc, logs } = make({ home, dbFile: undefined, scanners: [sc] });
    svc.start(() => undefined);
    await svc.whenIdle();
    const names = readdirSync(join(home, 'usage')).sort();
    const s = await svc.summary();
    svc.stop();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(s.indexing.errors, undefined);
    assert.equal(s.agents.length, 1);
    assert.equal(names.filter((n) => /^usage-index\.db(-wal|-shm)?\.corrupt-/.test(n)).length, 3, names.join(','));
    assert.ok(existsSync(file), 'a fresh index');
    assert.equal(logs.filter((l) => l.includes('damaged')).length, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('SQLITE_CORRUPT during use: close, move aside, open a fresh store and rescan — only once per process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mk42-usage-'));
  try {
    const dbFile = join(dir, 'usage-index.db');
    writeFileSync(dbFile, 'old');
    const corrupt = () => sqliteErr('database disk image is malformed', 11);
    const stores: UsageStore[] = [];
    let secondBad = false;
    const openStore = () => {
      const real = UsageStore.open(':memory:');
      const n = stores.length;
      const st = failingStore(real, 'addUsage', () => (n === 0 || secondBad ? corrupt() : undefined));
      stores.push(real);
      return st;
    };
    const sc = scanner('claude', (ctx, k) => {
      try {
        ctx.store.addUsage([{ agent: 'claude', at: NOW - H, sessionId: `s${k}`, tokens: tk(5) }]);
      } catch {
        // 삼켜도 서비스가 알아채요
      }
    });
    let resets = 0;
    sc.reset = () => {
      resets++;
    };
    const { svc, clock, logs } = make({ scanners: [sc], dbFile, openStore });
    svc.start(() => undefined);
    await svc.whenIdle();
    assert.equal(stores.length, 2, 'reopened once');
    assert.equal(resets, 1, 'scanner memory state is dropped with the old store');
    assert.ok(readdirSync(dir).some((n) => n.startsWith('usage-index.db.corrupt-')));
    assert.equal(sc.scans, 2, 'full rescan into the fresh store');
    const s = await svc.summary();
    assert.equal(s.indexing.errors, undefined);
    assert.equal(s.indexing.done, true);
    assert.equal(s.sessions.length, 1);
    assert.equal(logs.filter((l) => l.includes('damaged')).length, 1);
    assert.throws(() => stores[0]!.getMeta('x'), 'the damaged store was closed');

    // 또 깨지면 다시 치우지 않아요(되풀이 고리 막기) — 오류만 보여요
    secondBad = true;
    sc.fp = 'changed';
    clock.t += 1;
    await new Promise((r) => setTimeout(r, 80));
    await svc.whenIdle();
    assert.equal(stores.length, 2);
    assert.match((await svc.summary({ limit: 3 })).indexing.errors?.claude ?? '', /malformed/);
    assert.equal(logs.filter((l) => l.includes('damaged')).length, 1);
    svc.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex reset credits, extra and plan from the server query survive newer log snapshots and a restart (up to 6h)', async () => {
  const clock = { t: NOW };
  const shared = UsageStore.open(':memory:');
  const rollout = (t: number, used: number): AgentQuota => ({
    agent: 'codex',
    source: 'codexRollout',
    observedAt: new Date(t).toISOString(),
    windows: [{ kind: 'weekly', usedPercent: used, resetsAt: new Date(NOW + 48 * H).toISOString() }],
    stale: false,
  });
  let passive: AgentQuota | undefined;
  const reader: QuotaReader = {
    agent: 'codex',
    passive: async () => passive,
    refresh: async () => ({
      agent: 'codex',
      source: 'codexAccount',
      observedAt: new Date(clock.t).toISOString(),
      plan: 'pro',
      windows: [{ kind: 'weekly', usedPercent: 30, resetsAt: new Date(NOW + 48 * H).toISOString() }],
      resetCredits: { available: 2, nextExpiresAt: '2026-12-10T00:00:00.000Z' },
      extra: { kind: 'credits', balance: '5' },
      stale: false,
    }),
  };
  // 같은 저장소를 두 서비스가 차례로 써요 — 앞 서비스의 stop()이 닫지 않게
  const keep = () => new Proxy(shared, { get: (t, p) => (p === 'close' ? () => undefined : (Reflect.get(t, p, t) as (...a: unknown[]) => unknown).bind(t)) });
  const a = make({ clock, quotaReaders: [reader], openStore: keep });
  await a.svc.refreshQuota({ agent: 'codex', force: true });
  // 기록 파일에 더 새 스냅숏(리셋권 없음)
  clock.t += 5 * 60_000;
  passive = rollout(clock.t, 33);
  const s = await a.svc.summary();
  const cq = s.quotas.find((x) => x.agent === 'codex')!;
  assert.equal(cq.source, 'codexRollout');
  assert.equal(cq.windows[0]!.usedPercent, 33, 'the newer log snapshot wins for windows');
  assert.deepEqual(cq.resetCredits, { available: 2, nextExpiresAt: '2026-12-10T00:00:00.000Z' });
  assert.deepEqual(cq.extra, { kind: 'credits', balance: '5' });
  assert.equal(cq.plan, 'pro');
  a.svc.stop();

  // 데몬이 다시 떠도(메모리 값 없음) 저장소의 마지막 서버 값에서
  clock.t += 60_000;
  passive = rollout(clock.t, 34);
  const b = make({ clock, quotaReaders: [{ agent: 'codex', passive: async () => passive }], openStore: keep });
  const cq2 = (await b.svc.summary()).quotas.find((x) => x.agent === 'codex')!;
  assert.equal(cq2.windows[0]!.usedPercent, 34);
  assert.equal(cq2.resetCredits?.available, 2);
  // 서버 값이 6시간 넘게 지났으면 이어 받지 않아요(«확인 안 됨»)
  clock.t = NOW + 7 * H;
  passive = rollout(clock.t, 40);
  const cq3 = (await b.svc.summary({ limit: 2 })).quotas.find((x) => x.agent === 'codex')!;
  assert.equal(cq3.windows[0]!.usedPercent, 40);
  assert.equal(cq3.resetCredits, undefined);
  assert.equal(cq3.plan, undefined);
  b.svc.stop();
});

test('a session title lookup that times out is retried soon, and a late answer is kept', async () => {
  const sc = scanner('claude', (ctx) => ctx.store.addUsage([{ agent: 'claude', at: NOW - H, sessionId: 'slow', tokens: tk(5) }]));
  let calls = 0;
  let answer!: (t: string | undefined) => void;
  let changes = 0;
  const { svc, clock } = make({
    scanners: [sc],
    sessionTitle: (_agent, _id) => {
      calls++;
      return new Promise<string | undefined>((r) => (answer = r));
    },
  });
  svc.start(() => changes++);
  await svc.whenIdle();
  const s1 = await svc.summary();
  assert.equal(s1.sessions[0]!.label, undefined, 'timed out');
  assert.equal(calls, 1);
  // 늦게 온 제목은 받아 둬요 — 다시 묻지 않고 다음 요약에
  const before = changes;
  answer('  Late title  ');
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(changes > before, 'a late title notifies');
  clock.t += 3_000;
  const s2 = await svc.summary();
  assert.equal(s2.sessions[0]!.label, 'Late title');
  assert.equal(calls, 1);
  svc.stop();
});

test('a session title lookup that never answers is asked again after 15 s, not 10 min', async () => {
  const sc = scanner('claude', (ctx) => ctx.store.addUsage([{ agent: 'claude', at: NOW - H, sessionId: 'slow', tokens: tk(5) }]));
  let calls = 0;
  const { svc, clock } = make({
    scanners: [sc],
    sessionTitle: () => {
      calls++;
      return calls === 1 ? new Promise<string | undefined>(() => undefined) : Promise.resolve('Found');
    },
  });
  svc.start(() => undefined);
  await svc.whenIdle();
  assert.equal((await svc.summary()).sessions[0]!.label, undefined);
  clock.t += 3_000;
  assert.equal((await svc.summary()).sessions[0]!.label, undefined, 'still within the short retry');
  assert.equal(calls, 1);
  clock.t += 15_000;
  assert.equal((await svc.summary()).sessions[0]!.label, 'Found');
  assert.equal(calls, 2);
  svc.stop();
});

test('indexing.done is true right away when a previous run finished the first pass', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const sc = scanner('claude', async (ctx) => {
    ctx.progress({ filesDone: 0, filesTotal: 10 });
    await gate;
  });
  // 같은 저장소를 두 번 쓰려고 파일 대신 열기를 바꿔 끼워요
  const { UsageStore } = await import('../../src/usage/store.ts');
  const shared = UsageStore.open(':memory:');
  shared.setMeta('firstPass:claude', '2026-11-30T00:00:00.000Z');
  const { svc } = make({ scanners: [sc], openStore: () => shared });
  svc.start(() => undefined);
  await new Promise((r) => setTimeout(r, 10));
  const s = await svc.summary();
  assert.equal(s.indexing.done, true);
  assert.equal(s.indexing.filesTotal, 10);
  release();
  await svc.whenIdle();
  svc.stop();
});

test('when the store cannot be opened, summary is empty with an error and the daemon keeps going', async () => {
  const sc = scanner('claude', () => undefined);
  const { svc, logs } = make({
    scanners: [sc],
    openStore: () => {
      throw new Error('SQLITE_CANTOPEN: C:\\Users\\me\\AppData\\Local\\Mark42\\usage\\usage-index.db');
    },
    quotaReaders: [{ agent: 'claude', passive: async () => q('claude', NOW - 60_000, 42) }],
  });
  svc.start(() => undefined);
  await svc.whenIdle();
  assert.equal(sc.scans, 0);
  const s = await svc.summary();
  assert.equal(s.agents.length, 0);
  assert.equal(s.indexing.done, true);
  assert.match(s.indexing.errors?.claude ?? '', /usage index could not be opened: SQLITE_CANTOPEN: <path>/);
  assert.equal(s.quotas.length, 1, 'passive quota still answers');
  assert.equal(s.quotas[0]!.windows[0]!.usedPercent, 42);
  assert.ok(logs.some((l) => l.includes('could not be opened')));
  svc.stop();
});

test('quotas: the newer of stored snapshot and passive wins; stale flags; passive is kept as history; series and plan history', async () => {
  const clock = { t: NOW };
  let passive: AgentQuota | undefined = q('claude', NOW - 30 * 60_000, 40);
  const reset = new Date(NOW + 2 * H).toISOString();
  const codexAt = (t: number, used: number, plan: string): AgentQuota => ({
    agent: 'codex',
    source: 'codexRollout',
    observedAt: new Date(t).toISOString(),
    plan,
    windows: [{ kind: 'fiveHour', usedPercent: used, resetsAt: reset, windowMinutes: 300 }],
    stale: false,
  });
  const codexScanner = scanner('codex', (ctx) => {
    ctx.store.addQuotaSnapshot(codexAt(NOW - 3 * H, 10, 'plus'));
    ctx.store.addQuotaSnapshot(codexAt(NOW - 2 * H, 20, 'plus'));
    ctx.store.addQuotaSnapshot(codexAt(NOW - H, 35, 'pro'));
  });
  const { svc } = make({
    clock,
    scanners: [codexScanner],
    quotaReaders: [
      { agent: 'claude', passive: async () => passive },
      { agent: 'codex', passive: async () => codexAt(NOW - 5 * H, 1, 'plus') }, // 저장소 것이 더 새로워요
    ],
  });
  svc.start(() => undefined);
  await svc.whenIdle();
  const s = await svc.summary();
  const cq = s.quotas.find((x) => x.agent === 'codex')!;
  assert.equal(cq.windows[0]!.usedPercent, 35);
  assert.equal(cq.plan, 'pro');
  assert.equal(cq.stale, false);
  const cl = s.quotas.find((x) => x.agent === 'claude')!;
  assert.equal(cl.windows[0]!.usedPercent, 40);
  assert.equal(cl.stale, false);
  assert.equal(s.quotas.some((x) => x.agent === 'antigravity'), false, 'no reader, no snapshot → no entry');

  // 시계열: 같은 창(kind·scope·resetsAt)의 점들, 시간순
  const series = s.quotaSeries.find((x) => x.agent === 'codex')!;
  assert.deepEqual(
    series.points.map((p) => p[1]),
    [10, 20, 35],
  );
  assert.equal(series.resetsAt, reset);
  // 플랜 이력(기간 안)
  assert.deepEqual(
    s.planHistory.filter((p) => p.agent === 'codex').map((p) => [p.plan, p.from, p.to]),
    [
      ['plus', new Date(NOW - 3 * H).toISOString(), new Date(NOW - 2 * H).toISOString()], // 저장소의 마지막보다 오래된 passive는 남지 않아요
      ['pro', new Date(NOW - H).toISOString(), new Date(NOW - H).toISOString()],
    ],
  );

  // 리셋 시각이 지나면 값은 그대로 두고 stale
  clock.t = NOW + 3 * H;
  passive = q('claude', NOW - 30 * 60_000, 40);
  const later = await svc.summary();
  const cq2 = later.quotas.find((x) => x.agent === 'codex')!;
  assert.equal(cq2.stale, true);
  assert.equal(cq2.windows[0]!.usedPercent, 35);
  // 오래된 확인(6시간 넘음)
  clock.t = NOW + 7 * H;
  passive = { ...q('claude', NOW, 40), windows: [{ kind: 'weekly', usedPercent: 40, resetsAt: new Date(NOW + 100 * H).toISOString() }] };
  const old = await svc.summary();
  assert.equal(old.quotas.find((x) => x.agent === 'claude')!.stale, true);
  svc.stop();
});

test('refreshQuota: min interval (10 min, force 30 s), single-flight, errors kept with the last value, readers without refresh skipped', async () => {
  const clock = { t: NOW };
  let calls = 0;
  let fail: Error | undefined;
  let release: (() => void) | undefined;
  const codex: QuotaReader = {
    agent: 'codex',
    async passive() {
      return undefined;
    },
    async refresh() {
      calls++;
      if (release === undefined) {
        // 첫 호출만 잠깐 붙잡아 single-flight를 봐요
        await new Promise<void>((r) => (release = r));
      }
      if (fail) throw fail;
      return {
        agent: 'codex',
        source: 'codexAccount',
        observedAt: new Date(clock.t).toISOString(),
        windows: [{ kind: 'weekly', usedPercent: 10 + calls, resetsAt: new Date(clock.t + 48 * H).toISOString() }],
        resetCredits: { available: 2, nextExpiresAt: '2026-12-10T00:00:00.000Z' },
        stale: false,
      };
    },
  };
  const claude: QuotaReader = { agent: 'claude', passive: async () => q('claude', clock.t - 60_000, 5) };
  let changes = 0;
  const { svc } = make({ clock, quotaReaders: [claude, codex] });
  svc.start(() => changes++);

  const p1 = svc.refreshQuota({ force: true });
  const p2 = svc.refreshQuota({ agent: 'codex', force: true });
  await new Promise((r) => setTimeout(r, 10));
  release!();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(calls, 1, 'single-flight');
  assert.deepEqual(r1.refreshed, ['codex']);
  assert.deepEqual(r2.refreshed, ['codex']);
  assert.deepEqual(
    r1.quotas.map((x) => x.agent),
    ['claude', 'codex'],
  );
  assert.deepEqual(
    r2.quotas.map((x) => x.agent),
    ['codex'],
  );
  const cq = r1.quotas.find((x) => x.agent === 'codex')!;
  assert.equal(cq.source, 'codexAccount');
  assert.equal(cq.resetCredits?.available, 2);
  assert.equal(cq.windows[0]!.usedPercent, 11);

  // 간격 안이면 건너뛰어요
  clock.t += 10_000;
  assert.deepEqual((await svc.refreshQuota({ force: true })).refreshed, []);
  clock.t += REFRESH_FORCE_MIN_GAP_MS;
  assert.deepEqual((await svc.refreshQuota({ force: false })).refreshed, [], 'non-force needs 10 minutes');
  assert.deepEqual((await svc.refreshQuota({ force: true })).refreshed, ['codex']);
  assert.equal(calls, 2);
  clock.t += REFRESH_MIN_GAP_MS;
  // refresh가 없는 리더(여기 Claude)는 서버 조회 없이 마지막 값만
  const rc = await svc.refreshQuota({ agent: 'claude', force: true });
  assert.deepEqual(rc.refreshed, []);
  assert.equal(rc.quotas[0]!.agent, 'claude');

  // 실패: 오류 한 줄 + 마지막 값 유지, 경로·계정 값 없이
  fail = new Error('codex app-server exited (C:\\Users\\me\\codex.exe) for me@example.com');
  const rf = await svc.refreshQuota({ force: false });
  assert.deepEqual(rf.refreshed, ['codex']);
  const fq = rf.quotas.find((x) => x.agent === 'codex')!;
  assert.match(fq.error ?? '', /codex app-server exited/);
  assert.equal(fq.error?.includes('example.com'), false);
  assert.equal(fq.error?.includes('Users'), false);
  assert.equal(fq.windows[0]!.usedPercent, 12, 'last value kept');
  // 실패 뒤 force 아닌 재시도는 잠깐 쉬어요, force는 바로
  assert.deepEqual((await svc.refreshQuota({})).refreshed, []);
  fail = undefined;
  const ok = await svc.refreshQuota({ force: true });
  assert.deepEqual(ok.refreshed, ['codex']);
  assert.equal(ok.quotas.find((x) => x.agent === 'codex')!.error, undefined);
  // summary에도 같은 값
  const s = await svc.summary();
  assert.equal(s.quotas.find((x) => x.agent === 'codex')!.windows[0]!.usedPercent, 14);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(changes >= 1, 'refresh notifies');
  svc.stop();
});

test('Claude refresh (claudeAccount): 5-min non-force gap (less slack) vs 10 min for Codex, force 30 s; reset credits kept; one plan period and one series across sources', async () => {
  const clock = { t: NOW };
  const reset = new Date(NOW + 48 * H).toISOString();
  const win = (used: number) => [{ kind: 'weekly' as const, usedPercent: used, windowMinutes: 10080, resetsAt: reset }];
  let claudeCalls = 0;
  let codexCalls = 0;
  // passive(~/.claude.json): 22시간 지난 캐시 — 리셋권·결제·플랜은 여기에만 있어요
  let passive: AgentQuota = {
    agent: 'claude',
    source: 'claudeCache',
    observedAt: new Date(NOW - 22 * H).toISOString(),
    plan: 'default_claude_max_5x',
    windows: win(40),
    resetCredits: { available: 1 },
    extra: { kind: 'extraUsage', enabled: false },
    stale: true,
  };
  const claude: QuotaReader = {
    agent: 'claude',
    passive: async () => passive,
    async refresh() {
      claudeCalls++;
      // 실제 리더처럼 리셋권·결제·플랜을 passive에서 이어 받은 값
      return {
        agent: 'claude',
        source: 'claudeAccount',
        observedAt: new Date(clock.t).toISOString(),
        plan: passive.plan,
        windows: win(50 + claudeCalls),
        resetCredits: { available: 1 },
        extra: { kind: 'extraUsage', enabled: false },
        stale: false,
      };
    },
  };
  const codex: QuotaReader = {
    agent: 'codex',
    passive: async () => undefined,
    async refresh() {
      codexCalls++;
      return { agent: 'codex', source: 'codexAccount', observedAt: new Date(clock.t).toISOString(), windows: win(10), stale: false };
    },
  };
  assert.equal(REFRESH_MIN_GAP_MS_BY_AGENT.claude, 5 * 60_000);
  const { svc } = make({ clock, quotaReaders: [claude, codex] });

  const r1 = await svc.refreshQuota({ force: false });
  assert.deepEqual(r1.refreshed, ['claude', 'codex']);
  const c1 = r1.quotas.find((x) => x.agent === 'claude')!;
  assert.equal(c1.source, 'claudeAccount');
  assert.equal(c1.stale, false);
  assert.equal(c1.windows[0]!.usedPercent, 51);
  assert.deepEqual(c1.resetCredits, { available: 1 }, 'the picked claudeAccount value keeps its reset credits');
  assert.deepEqual(c1.extra, { kind: 'extraUsage', enabled: false });
  assert.equal(c1.plan, 'default_claude_max_5x');

  // force가 아니면 Claude 5분, Codex 10분(통합 창이 5분마다 물어도 몇 초 차이로 건너뛰지 않게 15초 여유)
  clock.t += 5 * 60_000 - REFRESH_GAP_SLACK_MS - 1_000;
  assert.deepEqual((await svc.refreshQuota({ force: false })).refreshed, []);
  clock.t += 1_000;
  assert.deepEqual((await svc.refreshQuota({ force: false })).refreshed, ['claude']);
  clock.t += 5 * 60_000;
  assert.deepEqual((await svc.refreshQuota({ force: false })).refreshed, ['claude', 'codex']);
  // force는 30초
  clock.t += REFRESH_FORCE_MIN_GAP_MS - 1_000;
  assert.deepEqual((await svc.refreshQuota({ agent: 'claude', force: true })).refreshed, []);
  clock.t += 1_000;
  assert.deepEqual((await svc.refreshQuota({ agent: 'claude', force: true })).refreshed, ['claude']);
  assert.equal(claudeCalls, 4);
  assert.equal(codexCalls, 2);

  // Claude Code가 그 사이 ~/.claude.json에 더 새 캐시를 남김(같은 플랜) — claudeAccount·claudeCache가 번갈아 와도 플랜 기간·시계열은 하나
  clock.t += 60_000;
  passive = { ...passive, observedAt: new Date(clock.t).toISOString(), windows: win(56), stale: false };
  clock.t += 5 * 60_000;
  await svc.refreshQuota({ agent: 'claude', force: false });
  const s = await svc.summary();
  const plans = s.planHistory.filter((p) => p.agent === 'claude');
  assert.equal(plans.length, 1);
  assert.equal(plans[0]!.plan, 'default_claude_max_5x');
  const series = s.quotaSeries.filter((x) => x.agent === 'claude' && x.kind === 'weekly');
  assert.equal(series.length, 1);
  assert.ok(series[0]!.points.length >= 5);
  svc.stop();
});

test('a failing Claude refresh keeps the old passive value, stale, with the error line', async () => {
  const passive: AgentQuota = {
    agent: 'claude',
    source: 'claudeCache',
    observedAt: new Date(NOW - 22 * H).toISOString(),
    windows: [{ kind: 'weekly', usedPercent: 40, resetsAt: new Date(NOW + 48 * H).toISOString() }],
    resetCredits: { available: 1 },
    stale: true,
  };
  const { svc } = make({
    quotaReaders: [
      {
        agent: 'claude',
        passive: async () => passive,
        refresh: async () => {
          throw new Error('claude get_usage timed out after 30s');
        },
      },
    ],
  });
  const r = await svc.refreshQuota({ agent: 'claude', force: true });
  assert.deepEqual(r.refreshed, ['claude']);
  const c = r.quotas[0]!;
  assert.equal(c.source, 'claudeCache');
  assert.equal(c.stale, true);
  assert.equal(c.windows[0]!.usedPercent, 40);
  assert.deepEqual(c.resetCredits, { available: 1 });
  assert.match(c.error ?? '', /timed out/);
  svc.stop();
});

test('refreshQuota with no previous value and a failure still returns an entry carrying the error', async () => {
  const { svc } = make({
    quotaReaders: [
      {
        agent: 'antigravity',
        passive: async () => undefined,
        refresh: async () => {
          throw new Error('agy usage failed: status ERROR');
        },
      },
    ],
  });
  const r = await svc.refreshQuota({ agent: 'antigravity', force: true });
  assert.deepEqual(r.refreshed, ['antigravity']);
  assert.equal(r.quotas.length, 1);
  assert.equal(r.quotas[0]!.source, 'agyUsage');
  assert.deepEqual(r.quotas[0]!.windows, []);
  assert.equal(r.quotas[0]!.stale, true);
  assert.match(r.quotas[0]!.error ?? '', /status ERROR/);
  svc.stop();
});

// ---- 이벤트 루프를 오래 붙잡지 않기

test('summary cache keys sinceMs by the minute (the hub sends a slightly different local-midnight span each time)', async () => {
  const { svc, clock } = make({});
  const D7 = 7 * 24 * H;
  const a = await svc.summary({ sinceMs: D7 });
  clock.t += 1;
  const b = await svc.summary({ sinceMs: D7 + 20_000 });
  assert.equal(b.generatedAt, a.generatedAt, 'same minute: served from the cache');
  clock.t += 1;
  const c = await svc.summary({ sinceMs: D7 + 61_000 });
  assert.notEqual(c.generatedAt, a.generatedAt, 'another minute: built again');
  svc.stop();
});

test('summary lets the event loop run between its store queries', async () => {
  const st = UsageStore.open(':memory:');
  st.addUsage([{ agent: 'claude', at: NOW - H, sessionId: 's1', tokens: tk(10) }]);
  const query = st.query.bind(st);
  let queries = 0;
  // 질의 하나가 25ms 걸리는 큰 색인 흉내(동기)
  st.query = (p) => {
    queries++;
    const until = performance.now() + 25;
    while (performance.now() < until) {
      // 바쁜 대기
    }
    return query(p);
  };
  const { svc } = make({ openStore: () => st });
  let last = performance.now();
  let maxGap = 0;
  const iv = setInterval(() => {
    const t = performance.now();
    maxGap = Math.max(maxGap, t - last);
    last = t;
  }, 1);
  const t0 = performance.now();
  const s = await svc.summary({ sinceMs: 7 * 24 * H });
  const took = performance.now() - t0;
  clearInterval(iv);
  svc.stop();
  assert.equal(s.agents.length, 1);
  assert.ok(queries >= 7, `${queries} queries`);
  assert.ok(took >= queries * 25, `took ${took.toFixed(0)}ms`);
  assert.ok(maxGap < 25 * 2 + 20, `longest stretch without a turn of the loop: ${maxGap.toFixed(0)}ms (${queries} queries, ${took.toFixed(0)}ms)`);
});

test('a scan waits at yieldNow while the store asks writers to pause for a WAL checkpoint', async () => {
  const st = UsageStore.open(':memory:');
  let release!: () => void;
  let asked = 0;
  st.walBackpressure = () => {
    asked++;
    if (asked > 1) return undefined;
    return new Promise<void>((r) => {
      release = r;
    });
  };
  const steps: string[] = [];
  const sc = scanner('claude', async (ctx) => {
    steps.push('before');
    await ctx.yieldNow();
    steps.push('after');
    ctx.store.addUsage([{ agent: 'claude', at: NOW - H, sessionId: 's1', tokens: tk(1) }]);
  });
  const { svc } = make({ scanners: [sc], openStore: () => st });
  svc.start(() => undefined);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(steps, ['before'], 'held at yieldNow while the checkpoint runs');
  release();
  await svc.whenIdle();
  assert.deepEqual(steps, ['before', 'after']);
  assert.equal((await svc.summary()).agents[0]!.tokens.requests, 1);
  svc.stop();
});

test('a summary built across a scan write is not cached — the next call sees the new rows', async () => {
  let amount = 5;
  const sc = scanner('claude', (ctx) => {
    ctx.store.addUsage([{ agent: 'claude', at: NOW - H, sessionId: 's1', tokens: tk(amount) }]);
  });
  let gate: Promise<void> | undefined;
  let entered: () => void = () => undefined;
  const { svc } = make({
    scanners: [sc],
    sessionTitle: async () => {
      if (gate) {
        entered();
        await gate;
      }
      return undefined;
    },
  });
  svc.start(() => undefined);
  await svc.whenIdle();
  const input = (s: Awaited<ReturnType<typeof svc.summary>>) => s.agents.find((a) => a.agent === 'claude')?.tokens.input;

  // 요약 A가 제목을 기다리는 사이 훑기가 새 행을 써요(시계는 그대로 — 캐시 시간 안). 제목은 처음 한 번만 물어요(없음은 10분 기억)
  let release: () => void = () => undefined;
  gate = new Promise<void>((r) => (release = r));
  const inA = new Promise<void>((r) => (entered = r));
  const a = svc.summary({ limit: 7 });
  await inA;
  amount = 1;
  sc.fp = 'changed';
  await new Promise((r) => setTimeout(r, 80));
  await svc.whenIdle();
  gate = undefined;
  release();
  assert.equal(input(await a), 5);
  assert.equal(input(await svc.summary({ limit: 7 })), 6);
  svc.stop();
});

import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { AppServerClient, isDeniedMethod } from '../../src/indexers/codex-app-server.ts';
import { UsageStore } from '../../src/usage/store.ts';
import {
  CODEX_USAGE_METHODS,
  CODEX_USAGE_TUNING,
  codexDelta,
  codexTokens,
  createCodexQuotaReader,
  createCodexUsageScanner,
  parseAccountRateLimits,
  parseCodexRateLimits,
  readCodexTotals,
  readCodexUsageThreads,
  type CodexTotals,
} from '../../src/usage/codexUsage.ts';
import type { UsageScanContext } from '../../src/usage/types.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-codex-usage-server.ts', import.meta.url));
const ROOT = '01a20000-0000-7000-8000-000000000001';
const CHILD = '01a20000-0000-7000-8000-000000000002';
const GRAND = '01a20000-0000-7000-8000-000000000003';
const OTHER = '01a20000-0000-7000-8000-000000000004';
const GUARD = '01a20000-0000-7000-8000-000000000005';
const H = 3_600_000;
/** 2026-12-01T00:00:00Z */
const T0 = Date.UTC(2026, 11, 1);
const RESET_S = Math.floor((T0 + 3 * 24 * H) / 1000);

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'm42-codex-usage-'));
}

function ctxFor(store: UsageStore, logs: string[] = []): Omit<UsageScanContext, 'aborted'> & { aborted: boolean; progressCalls: number } {
  const c = {
    store,
    now: T0 + 10 * 24 * H,
    progressCalls: 0,
    progress() {
      c.progressCalls++;
    },
    yieldNow: () => new Promise<void>((r) => setImmediate(r)),
    aborted: false,
    log: (m: string) => logs.push(m),
  };
  return c;
}

const iso = (ms: number) => new Date(ms).toISOString();

function tokenCount(at: number, total: Partial<Record<string, number>>, last?: Partial<Record<string, number>>, rl?: unknown): string {
  const full = (t: Partial<Record<string, number>>) => ({
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
    ...t,
  });
  return (
    JSON.stringify({
      timestamp: iso(at),
      type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: full(total), last_token_usage: full(last ?? total), model_context_window: 258400 }, rate_limits: rl ?? null },
    }) + '\n'
  );
}

function turnContext(at: number, model: string, cwd: string): string {
  return JSON.stringify({ timestamp: iso(at), type: 'turn_context', payload: { turn_id: 't', cwd, model, effort: 'high' } }) + '\n';
}

function message(at: number, text: string): string {
  return JSON.stringify({ timestamp: iso(at), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } }) + '\n';
}

function rateLimits(used: number, weeklyUsed: number): unknown {
  return {
    limit_id: 'codex',
    limit_name: null,
    primary: { used_percent: used, window_minutes: 300, resets_at: RESET_S - 2 * 24 * 3600 },
    secondary: { used_percent: weeklyUsed, window_minutes: 10080, resets_at: RESET_S },
    credits: { has_credits: false, unlimited: false, balance: '0' },
    plan_type: 'prolite',
    rate_limit_reached_type: null,
  };
}

interface ThreadSeed {
  id: string;
  rollout: string;
  cwd: string;
  title?: string;
  source?: string;
  model?: string;
  createdS: number;
  updatedMs: number;
}

function makeStateDb(home: string, threads: ThreadSeed[], edges: [string, string][]): void {
  const db = new DatabaseSync(join(home, 'state_5.sqlite'));
  db.exec(`CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, created_at INTEGER, updated_at INTEGER, source TEXT, cwd TEXT, title TEXT,
    model TEXT, archived INTEGER DEFAULT 0, created_at_ms INTEGER, updated_at_ms INTEGER, name TEXT)`);
  db.exec('CREATE TABLE thread_spawn_edges(parent_thread_id TEXT, child_thread_id TEXT, status TEXT)');
  const ins = db.prepare('INSERT INTO threads(id, rollout_path, created_at, updated_at, source, cwd, title, model, created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?)');
  for (const t of threads) ins.run(t.id, t.rollout, t.createdS, Math.floor(t.updatedMs / 1000), t.source ?? 'vscode', t.cwd, t.title ?? null, t.model ?? null, t.createdS * 1000, t.updatedMs);
  for (const [p, c] of edges) db.prepare('INSERT INTO thread_spawn_edges VALUES (?, ?, ?)').run(p, c, 'open');
  db.close();
}

function addThread(home: string, t: ThreadSeed): void {
  const db = new DatabaseSync(join(home, 'state_5.sqlite'));
  db.prepare('INSERT INTO threads(id, rollout_path, created_at, updated_at, source, cwd, title, model, created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?)').run(
    t.id,
    t.rollout,
    t.createdS,
    Math.floor(t.updatedMs / 1000),
    t.source ?? 'vscode',
    t.cwd,
    t.title ?? null,
    t.model ?? null,
    t.createdS * 1000,
    t.updatedMs,
  );
  db.close();
}

function setRollout(home: string, id: string, rollout: string): void {
  const db = new DatabaseSync(join(home, 'state_5.sqlite'));
  db.prepare('UPDATE threads SET rollout_path = ?, archived = 1 WHERE id = ?').run(rollout, id);
  db.close();
}

function setUpdated(home: string, id: string, ms: number): void {
  const db = new DatabaseSync(join(home, 'state_5.sqlite'));
  db.prepare('UPDATE threads SET updated_at_ms = ?, updated_at = ? WHERE id = ?').run(ms, Math.floor(ms / 1000), id);
  db.close();
}

function makeHistoryDb(home: string, turns: { status: string; error?: unknown; startedS: number; completedS?: number }[]): void {
  const db = new DatabaseSync(join(home, 'thread_history_1.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS thread_turns(thread_id TEXT, turn_id TEXT, status TEXT, error_json TEXT, started_at INTEGER, completed_at INTEGER)');
  const ins = db.prepare('INSERT INTO thread_turns VALUES (?, ?, ?, ?, ?, ?)');
  for (const [i, t] of turns.entries()) ins.run(ROOT, `turn-${i}`, t.status, t.error === undefined ? null : JSON.stringify(t.error), t.startedS, t.completedS ?? null);
  db.close();
}

function totalsOf(store: UsageStore, groupBy: ('session_id' | 'sub' | 'model' | 'cwd' | 'hour')[] = []) {
  return store.query({ sinceMs: 0, agent: 'codex', groupBy });
}

describe('codex token math', () => {
  it('reads snake_case and camelCase totals', () => {
    assert.deepEqual(readCodexTotals({ input_tokens: 10, cached_input_tokens: 4, output_tokens: 3, reasoning_output_tokens: 1 }), [10, 4, 0, 3, 1]);
    assert.deepEqual(readCodexTotals({ inputTokens: 10, cachedInputTokens: 4, cacheWriteInputTokens: 2, outputTokens: 3, reasoningOutputTokens: 1 }), [10, 4, 2, 3, 1]);
    assert.equal(readCodexTotals({ total_tokens: 5 }), undefined);
    assert.equal(readCodexTotals(null), undefined);
  });

  it('diffs the running total; a restart (any value went down) falls back to last, then total', () => {
    const prev: CodexTotals = [100, 40, 0, 20, 5];
    assert.deepEqual(codexDelta(prev, [150, 70, 0, 30, 5], [50, 30, 0, 10, 0]), [50, 30, 0, 10, 0]);
    // 새로 시작(누계가 줄었음) — last가 total 안이면 last
    assert.deepEqual(codexDelta(prev, [30, 10, 0, 5, 0], [20, 10, 0, 5, 0]), [20, 10, 0, 5, 0]);
    // last가 없으면 total 전체
    assert.deepEqual(codexDelta(prev, [30, 10, 0, 5, 0], undefined), [30, 10, 0, 5, 0]);
    // 처음 보는 파일인데 누계가 이미 큼(포크·이어 하기) — last만
    assert.deepEqual(codexDelta(undefined, [500, 300, 0, 50, 10], [60, 30, 0, 5, 1]), [60, 30, 0, 5, 1]);
    assert.deepEqual(codexTokens([50, 30, 2, 10, 4]), { input: 20, cacheRead: 30, cacheWrite: 2, output: 10, reasoning: 4, requests: 1 });
    assert.equal(codexTokens([0, 0, 0, 0, 0]).requests, 0);
    // cached가 input보다 커도 음수가 되지 않아요
    assert.equal(codexTokens([5, 9, 0, 1, 0]).input, 0);
  });
});

describe('codex rate limit parsing', () => {
  const now = T0;
  it('parses rollout rate_limits (snake_case)', () => {
    const q = parseCodexRateLimits(rateLimits(12.5, 97), 'codexRollout', iso(T0 - 60_000), now)!;
    assert.equal(q.plan, 'prolite');
    assert.deepEqual(
      q.windows.map((w) => [w.kind, w.usedPercent, w.windowMinutes, w.resetsAt]),
      [
        ['fiveHour', 12.5, 300, iso((RESET_S - 2 * 24 * 3600) * 1000)],
        ['weekly', 97, 10080, iso(RESET_S * 1000)],
      ],
    );
    assert.deepEqual(q.extra, { kind: 'credits', enabled: false, balance: '0' });
    assert.equal(q.stale, false);
    assert.equal(q.resetCredits, undefined);
  });

  it('parses camelCase, null secondary, other window lengths; skips non-codex limit ids', () => {
    const q = parseCodexRateLimits(
      { limitId: 'codex', primary: { usedPercent: 3, windowDurationMins: 60, resetsAt: RESET_S }, secondary: null, planType: 'pro', credits: { hasCredits: true, unlimited: true } },
      'codexAccount',
      iso(T0),
      now,
    )!;
    assert.deepEqual(q.windows, [{ kind: 'other', usedPercent: 3, windowMinutes: 60, resetsAt: iso(RESET_S * 1000) }]);
    assert.deepEqual(q.extra, { kind: 'credits', enabled: true, balance: 'unlimited' });
    assert.equal(parseCodexRateLimits({ limit_id: 'premium', primary: { used_percent: 1, window_minutes: 300 } }, 'codexRollout', iso(T0), now), undefined);
    assert.equal(parseCodexRateLimits({ limit_id: 'codex', primary: null, secondary: null }, 'codexRollout', iso(T0), now), undefined);
    // limit_id가 없으면 codex로 봐요
    assert.ok(parseCodexRateLimits({ primary: { used_percent: 1, window_minutes: 300 } }, 'codexRollout', iso(T0), now));
  });

  it('marks stale when a window already reset or the value is old', () => {
    const past = parseCodexRateLimits({ primary: { used_percent: 50, window_minutes: 300, resets_at: Math.floor((T0 - H) / 1000) } }, 'codexRollout', iso(T0 - 2 * H), T0)!;
    assert.equal(past.stale, true);
    const old = parseCodexRateLimits({ primary: { used_percent: 50, window_minutes: 300 } }, 'codexRollout', iso(T0 - 7 * H), T0)!;
    assert.equal(old.stale, true);
  });

  it('parses account/rateLimits/read: codex by limit id, reset credits, drops account ids', () => {
    const res = {
      accountId: 'acct-secret-123',
      ordinaryUsageAllowed: true,
      rateLimits: { limitId: 'premium', primary: { usedPercent: 99, windowDurationMins: 300 } },
      rateLimitsByLimitId: {
        codex: { limitId: 'codex', planType: 'prolite', primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: RESET_S - 3600 }, secondary: { usedPercent: 97, windowDurationMins: 10080, resetsAt: RESET_S } },
      },
      rateLimitResetCredits: {
        availableCount: 2,
        credits: [
          { id: 'c1', resetType: 'weekly', status: 'available', grantedAt: 1, expiresAt: RESET_S + 7200, title: 'Thanks credit' },
          { id: 'c2', resetType: 'weekly', status: 'available', grantedAt: 1, expiresAt: RESET_S + 3600, title: 'Thanks credit' },
          { id: 'c3', resetType: 'weekly', status: 'redeemed', grantedAt: 1, expiresAt: RESET_S - 99999, title: 'Old' },
        ],
      },
    };
    const q = parseAccountRateLimits(res, T0);
    assert.equal(q.source, 'codexAccount');
    assert.equal(q.observedAt, iso(T0));
    assert.equal(q.plan, 'prolite');
    assert.deepEqual(q.windows.map((w) => [w.kind, w.usedPercent]), [
      ['fiveHour', 40],
      ['weekly', 97],
    ]);
    assert.deepEqual(q.resetCredits, { available: 2, nextExpiresAt: iso((RESET_S + 3600) * 1000), titles: ['Thanks credit'] });
    const text = JSON.stringify(q);
    assert.ok(!text.includes('acct-secret-123'));
    assert.ok(!text.includes('accountId'));
    // byId가 없으면 rateLimits(limitId가 무엇이든)
    const q2 = parseAccountRateLimits({ rateLimits: { limitId: 'x', primary: { usedPercent: 5, windowDurationMins: 300 } } }, T0);
    assert.equal(q2.windows[0]!.usedPercent, 5);
    assert.equal(q2.resetCredits, undefined);
    assert.throws(() => parseAccountRateLimits('nope', T0));
  });
});

describe('codex usage scanner', () => {
  let home: string;
  let store: UsageStore;
  const saved = { ...CODEX_USAGE_TUNING };
  const day = join('sessions', '2026', '12', '01');
  let rootFile: string;
  let childFile: string;
  let grandFile: string;

  beforeEach(() => {
    home = tmp();
    store = UsageStore.open(':memory:');
    mkdirSync(join(home, day), { recursive: true });
    rootFile = join(home, day, `rollout-a-${ROOT}.jsonl`);
    childFile = join(home, day, `rollout-b-${CHILD}.jsonl`);
    grandFile = join(home, day, `rollout-c-${GRAND}.jsonl`);
    // 뿌리: 진행 중 .jsonl. 첫 token_count 앞에 turn_context. 큰 본문 줄(표지 없는)은 파싱하지 않아요
    writeFileSync(
      rootFile,
      JSON.stringify({ timestamp: iso(T0), type: 'session_meta', payload: { id: ROOT, cwd: 'C:\\work\\proj' } }) +
        '\n' +
        turnContext(T0 + 1000, 'gpt-5.6-sol[1m]', 'C:/work/proj') +
        message(T0 + 1500, 'secret prompt text "token_count" quoted inside') +
        tokenCount(T0 + 2000, { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10, reasoning_output_tokens: 2 }, undefined, rateLimits(10, 50)) +
        // 같은 누계 반복(한도만 갱신) — 0이라 요청으로 안 세요
        tokenCount(T0 + 3000, { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10, reasoning_output_tokens: 2 }, { input_tokens: 0 }, rateLimits(10, 50)) +
        tokenCount(T0 + H + 5000, { input_tokens: 250, cached_input_tokens: 140, output_tokens: 30, reasoning_output_tokens: 7 }, { input_tokens: 150, cached_input_tokens: 100, output_tokens: 20, reasoning_output_tokens: 5 }, rateLimits(30, 100)),
    );
    // 하위 스레드: 끝난 .zst(threads에는 .jsonl로 적혀 있어요), 간선으로 부모
    const child =
      turnContext(T0 + 10_000, 'gpt-5.5-mini', 'C:\\work\\proj\\sub') +
      tokenCount(T0 + 11_000, { input_tokens: 20, cached_input_tokens: 0, output_tokens: 5 }) +
      JSON.stringify({ timestamp: iso(T0 + 11_500), type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: null } }) +
      '\n' +
      tokenCount(T0 + 12_000, { input_tokens: 50, cached_input_tokens: 10, output_tokens: 9 }).trimEnd(); // 마지막 줄 개행 없음(끝난 파일)
    writeFileSync(`${childFile}.zst`, zstdCompressSync(Buffer.from(child)));
    // 손주: source JSON으로 부모(CHILD) → 뿌리는 ROOT
    writeFileSync(grandFile, tokenCount(T0 + 20_000, { input_tokens: 7, output_tokens: 1 }));
    makeStateDb(
      home,
      [
        { id: ROOT, rollout: `\\\\?\\${rootFile}`, cwd: '\\\\?\\C:\\work\\proj', title: '  Fix   the build\n' + 'x'.repeat(300), model: 'gpt-5.6-sol', createdS: T0 / 1000, updatedMs: T0 + H + 5000 },
        { id: CHILD, rollout: childFile, cwd: 'C:\\work\\proj', title: 'child', createdS: T0 / 1000 + 9, updatedMs: T0 + 12_000 },
        {
          id: GRAND,
          rollout: grandFile,
          cwd: 'C:\\work\\proj',
          source: JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: CHILD, depth: 2 } } }),
          model: 'gpt-5.5-mini',
          createdS: T0 / 1000 + 19,
          updatedMs: T0 + 20_000,
        },
        // 파일이 없는 스레드는 건너뛰어요
        { id: OTHER, rollout: join(home, day, 'missing.jsonl'), cwd: 'C:\\x', createdS: T0 / 1000, updatedMs: T0 },
      ],
      [[ROOT, CHILD]],
    );
  });

  afterEach(() => {
    Object.assign(CODEX_USAGE_TUNING, saved);
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  it('sums token_count deltas per root session, sub threads (zst, edges, source JSON) included', async () => {
    const scanner = createCodexUsageScanner({ codexHome: home });
    const ctx = ctxFor(store);
    await scanner.scan(ctx);
    const bySession = totalsOf(store, ['session_id', 'sub']);
    assert.ok(bySession.every((r) => r.sessionId === ROOT), 'all usage lands on the root thread');
    const main = bySession.find((r) => !r.sub)!;
    const sub = bySession.find((r) => r.sub)!;
    // 뿌리: 100/40/10/2 + 150/100/20/5 = input(250-140)=110, cacheRead 140, output 30, reasoning 7, 요청 2
    assert.deepEqual(main.tokens, { input: 110, cacheRead: 140, cacheWrite: 0, output: 30, reasoning: 7, requests: 2 });
    // 하위: 20/0/5 + 30/10/4(차이) + 손주 7/0/1 → input 20+20+7=47, cacheRead 10, output 10, 요청 3
    assert.deepEqual(sub.tokens, { input: 47, cacheRead: 10, cacheWrite: 0, output: 10, reasoning: 0, requests: 3 });
    // 모델은 가장 가까운 turn_context(없으면 threads.model), [1m] 꼬리는 빼요
    const byModel = totalsOf(store, ['model']);
    assert.deepEqual(
      byModel.map((r) => [r.model, r.tokens.requests]).sort(),
      [
        ['gpt-5.5-mini', 3],
        ['gpt-5.6-sol', 2],
      ],
    );
    // cwd는 turn_context 것(정규화) — 저장소는 같은 시간·모델 묶음에서 마지막 cwd를 남겨요
    assert.ok(totalsOf(store, ['cwd']).every((r) => r.cwd === 'C:\\work\\proj' || r.cwd === 'C:\\work\\proj\\sub'));
    const byHour = totalsOf(store, ['hour']);
    assert.deepEqual(byHour.map((r) => r.hour).sort(), [T0 / H, T0 / H + 1]);
    const meta = store.sessionsMeta('codex', [ROOT]).get(ROOT)!;
    assert.equal(meta.cwd, 'C:\\work\\proj');
    assert.ok(meta.title!.startsWith('Fix the build x'));
    assert.ok(meta.title!.length <= 120);
    assert.equal(meta.firstAt, T0);
    assert.equal(meta.lastAt, T0 + H + 5000);
    assert.equal(store.sessionsMeta('codex', [CHILD]).size, 0, 'no separate session for sub threads');
    // 한도 스냅숏(저장소에) — 가장 최근은 weekly 100%
    const latest = store.latestQuota('codex')!;
    assert.equal(latest.quota.source, 'codexRollout');
    assert.equal(latest.quota.windows.find((w) => w.kind === 'weekly')!.usedPercent, 100);
    assert.ok(ctx.progressCalls > 0);
    // 다시 훑어도 두 번 세지 않아요
    await scanner.scan(ctxFor(store));
    assert.deepEqual(totalsOf(store, ['sub']).find((r) => !r.sub)!.tokens.requests, 2);
    assert.deepEqual(totalsOf(store, ['sub']).find((r) => r.sub)!.tokens.requests, 3);
  });

  it('reads only appended lines of a live .jsonl (partial line waits), then continues into its .zst', async () => {
    CODEX_USAGE_TUNING.chunkBytes = 37; // 덩어리 경계에 줄이 걸리게
    const scanner = createCodexUsageScanner({ codexHome: home });
    await scanner.scan(ctxFor(store));
    const fp1 = await scanner.fingerprint();
    const before = totalsOf(store, ['sub']).find((r) => !r.sub)!.tokens;
    // 반쯤 쓴 줄 — 개행 전에는 세지 않아요
    const next = tokenCount(T0 + 2 * H, { input_tokens: 400, cached_input_tokens: 200, output_tokens: 50, reasoning_output_tokens: 7 }, undefined, rateLimits(35, 100));
    appendFileSync(rootFile, next.slice(0, 40));
    setUpdated(home, ROOT, T0 + 2 * H);
    await scanner.scan(ctxFor(store));
    assert.deepEqual(totalsOf(store, ['sub']).find((r) => !r.sub)!.tokens, before);
    appendFileSync(rootFile, next.slice(40));
    assert.notEqual(await scanner.fingerprint(), fp1, 'fingerprint sees the live .jsonl grow');
    await scanner.scan(ctxFor(store));
    const after1 = totalsOf(store, ['sub']).find((r) => !r.sub)!.tokens;
    assert.equal(after1.requests, before.requests + 1);
    assert.equal(after1.input - before.input, 150 - 60);
    assert.equal(after1.output - before.output, 20);
    // Codex가 끝난 파일을 .zst로 바꿈(그 사이 한 줄 더) — 이미 읽은 부분은 건너뛰고 새 줄만
    const more = tokenCount(T0 + 3 * H, { input_tokens: 410, cached_input_tokens: 200, output_tokens: 51, reasoning_output_tokens: 7 });
    const content = readFileSync(rootFile, 'utf8') + more;
    writeFileSync(`${rootFile}.zst`, zstdCompressSync(Buffer.from(content)));
    unlinkSync(rootFile);
    setUpdated(home, ROOT, T0 + 3 * H);
    await scanner.scan(ctxFor(store));
    const after2 = totalsOf(store, ['sub']).find((r) => !r.sub)!.tokens;
    assert.equal(after2.requests, after1.requests + 1);
    assert.equal(after2.input - after1.input, 10);
    assert.equal(after2.output - after1.output, 1);
    // 끝난 .zst는 다시 읽지 않아요(커서 그대로)
    await scanner.scan(ctxFor(store));
    assert.deepEqual(totalsOf(store, ['sub']).find((r) => !r.sub)!.tokens, after2);
  });

  it('starts over when a live .jsonl shrinks', async () => {
    const scanner = createCodexUsageScanner({ codexHome: home });
    await scanner.scan(ctxFor(store));
    const before = totalsOf(store, ['sub']).find((r) => !r.sub)!.tokens.requests;
    writeFileSync(rootFile, tokenCount(T0 + 5 * H, { input_tokens: 5, output_tokens: 1 }));
    await scanner.scan(ctxFor(store));
    assert.equal(totalsOf(store, ['sub']).find((r) => !r.sub)!.tokens.requests, before + 1);
  });

  it('skips oversized lines without parsing them', async () => {
    CODEX_USAGE_TUNING.maxLineBytes = 1000; // token_count 줄(약 400바이트)은 넘지 않게
    CODEX_USAGE_TUNING.chunkBytes = 64;
    writeFileSync(rootFile, message(T0, '"token_count" '.repeat(500)) + tokenCount(T0 + 1000, { input_tokens: 3, output_tokens: 1 }));
    const scanner = createCodexUsageScanner({ codexHome: home });
    await scanner.scan(ctxFor(store));
    assert.equal(totalsOf(store, ['sub']).find((r) => !r.sub)!.tokens.requests, 1);
  });

  it('records usage-limit failures from thread_history with the window kind of the nearest snapshot', async () => {
    makeHistoryDb(home, [
      { status: 'completed', startedS: T0 / 1000 },
      { status: 'failed', error: { message: 'other', codexErrorInfo: 'serverOverloaded' }, startedS: T0 / 1000 + 7000 },
      { status: 'failed', error: { message: 'You hit the limit', codexErrorInfo: 'usageLimitExceeded', additionalDetails: null }, startedS: (T0 + H + 6000) / 1000, completedS: (T0 + H + 9000) / 1000 },
      // 같은 한도·같은 리셋 시각 — 한 번으로
      { status: 'failed', error: { message: 'again', codexErrorInfo: 'usageLimitExceeded' }, startedS: (T0 + H + 60_000) / 1000 },
    ]);
    const scanner = createCodexUsageScanner({ codexHome: home });
    await scanner.scan(ctxFor(store));
    const ev = store.limitEvents(0, 'codex');
    assert.equal(ev.length, 1);
    assert.equal(ev[0]!.kind, 'weekly');
    assert.equal(ev[0]!.at, T0 + H + 9000);
    assert.equal(ev[0]!.resetsAt, RESET_S * 1000);
    // 바뀐 게 없으면 다시 읽지 않아요(커서) — 그대로
    await scanner.scan(ctxFor(store));
    assert.equal(store.limitEvents(0, 'codex').length, 1);
  });

  it('stops without writing a half-read file when aborted', async () => {
    const scanner = createCodexUsageScanner({ codexHome: home });
    const ctx = ctxFor(store);
    ctx.aborted = true;
    await scanner.scan(ctx);
    assert.equal(totalsOf(store).length, 0);
  });

  it('counts a subagent thread without a parent link (guardian) as subagent usage under its own id', async () => {
    const guardFile = join(home, day, `rollout-g-${GUARD}.jsonl`);
    writeFileSync(guardFile, tokenCount(T0 + 30_000, { input_tokens: 9, output_tokens: 2 }));
    addThread(home, {
      id: GUARD,
      rollout: guardFile,
      cwd: 'C:\\work\\proj',
      title: 'Guardian review',
      source: JSON.stringify({ subagent: { other: 'guardian' } }),
      createdS: T0 / 1000 + 29,
      updatedMs: T0 + 30_000,
    });
    // 부모 링크도 subagent 표지도 없는 스레드는 그대로 본 세션
    const plainId = '01a20000-0000-7000-8000-000000000006';
    const plainFile = join(home, day, `rollout-p-${plainId}.jsonl`);
    writeFileSync(plainFile, tokenCount(T0 + 31_000, { input_tokens: 4, output_tokens: 1 }));
    addThread(home, { id: plainId, rollout: plainFile, cwd: 'C:\\work\\proj', source: 'exec', createdS: T0 / 1000 + 30, updatedMs: T0 + 31_000 });
    await createCodexUsageScanner({ codexHome: home }).scan(ctxFor(store));
    const rows = totalsOf(store, ['session_id', 'sub']);
    const guard = rows.filter((r) => r.sessionId === GUARD);
    assert.equal(guard.length, 1);
    assert.equal(guard[0]!.sub, true, 'guardian usage is subagent usage');
    assert.equal(guard[0]!.tokens.requests, 1);
    const plain = rows.filter((r) => r.sessionId === plainId);
    assert.equal(plain.length, 1);
    assert.ok(!plain[0]!.sub);
    // 뿌리 쪽 몫은 그대로
    assert.equal(rows.find((r) => r.sessionId === ROOT && !r.sub)!.tokens.requests, 2);
  });

  it('lets store write errors out of the scan instead of logging them per thread', async () => {
    const logs: string[] = [];
    const sqliteError = () => Object.assign(new Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR' });
    const realAdd = store.addUsage.bind(store);
    store.addUsage = () => {
      throw sqliteError();
    };
    const scanner = createCodexUsageScanner({ codexHome: home, log: (m) => logs.push(m) });
    await assert.rejects(scanner.scan(ctxFor(store)), /disk is full/);
    assert.equal(logs.length, 0, 'not swallowed per thread');
    assert.equal(store.cursorKeys('codex:').length, 0, 'no cursor written for the failed thread');
    // 한도 기록 쓰기 오류도 밖으로
    store.addUsage = realAdd;
    makeHistoryDb(home, [{ status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' }, startedS: (T0 + H + 6000) / 1000 }]);
    store.addLimitEvent = () => {
      throw sqliteError();
    };
    await assert.rejects(scanner.scan(ctxFor(store)), /disk is full/);
    assert.equal(logs.length, 0);
  });

  it('logs a Codex DB read error once and keeps the pass going', async () => {
    writeFileSync(join(home, 'thread_history_1.sqlite'), 'not a database '.repeat(100));
    const logs: string[] = [];
    const scanner = createCodexUsageScanner({ codexHome: home, log: (m) => logs.push(m) });
    await scanner.scan(ctxFor(store));
    await scanner.scan(ctxFor(store));
    assert.equal(logs.filter((m) => m.includes('limit events')).length, 1, logs.join('\n'));
    assert.ok(totalsOf(store).length > 0, 'rollouts still counted');
  });

  it('keys cursors by thread id: an archived (moved) rollout is not counted again', async () => {
    const scanner = createCodexUsageScanner({ codexHome: home });
    await scanner.scan(ctxFor(store));
    const before = totalsOf(store, ['sub']);
    assert.deepEqual(store.cursorKeys('codex:rollout:'), []);
    assert.ok(store.getCursor(`codex:thread:${ROOT}`));
    // Codex 보관: archived_sessions로 옮기고(.zst로 압축) rollout_path를 바꿔요
    const arch = join(home, 'archived_sessions');
    mkdirSync(arch, { recursive: true });
    const moved = join(arch, `rollout-a-${ROOT}.jsonl`);
    writeFileSync(`${moved}.zst`, zstdCompressSync(readFileSync(rootFile)));
    unlinkSync(rootFile);
    const childMoved = join(arch, `rollout-b-${CHILD}.jsonl`);
    writeFileSync(`${childMoved}.zst`, readFileSync(`${childFile}.zst`));
    unlinkSync(`${childFile}.zst`);
    setRollout(home, ROOT, moved);
    setRollout(home, CHILD, childMoved);
    setUpdated(home, ROOT, T0 + 4 * H);
    await scanner.scan(ctxFor(store));
    assert.deepEqual(totalsOf(store, ['sub']), before, 'moved rollouts are not counted twice');
    assert.ok(String((store.getCursor(`codex:thread:${ROOT}`)!.state as { p?: string }).p).includes('archived_sessions'));
    assert.ok(String((store.getCursor(`codex:thread:${CHILD}`)!.state as { p?: string }).p).includes('archived_sessions'), 'last path kept even for an unchanged .zst');
  });

  it('migrates old path-keyed cursors to thread-id keys', async () => {
    await createCodexUsageScanner({ codexHome: home }).scan(ctxFor(store));
    const before = totalsOf(store, ['sub']);
    // 옛 모양으로 되돌려요: codex:rollout:<경로>
    const keys = store.cursorKeys('codex:thread:');
    assert.equal(keys.length, 3);
    for (const k of keys) {
      const c = store.getCursor(k)!;
      const { p, ...rest } = c.state as { p: string };
      store.setCursor(`codex:rollout:${p}`, { ...c, state: rest });
      store.deleteCursor(k);
    }
    await createCodexUsageScanner({ codexHome: home }).scan(ctxFor(store));
    assert.deepEqual(totalsOf(store, ['sub']), before, 'nothing counted again after migration');
    assert.deepEqual(store.cursorKeys('codex:rollout:'), []);
    assert.deepEqual(store.cursorKeys('codex:thread:').sort(), keys.sort());
  });

  it('prunes cursors of threads that are gone (but keeps them while the rollout file exists)', async () => {
    CODEX_USAGE_TUNING.pruneEveryMs = 0;
    const scanner = createCodexUsageScanner({ codexHome: home });
    await scanner.scan(ctxFor(store));
    assert.ok(store.getCursor(`codex:thread:${GRAND}`));
    // 손주: 스레드도 파일도 없어짐 → 지워요. 하위: 스레드만 목록에서 빠짐(파일 남음) → 그대로
    const db = new DatabaseSync(join(home, 'state_5.sqlite'));
    db.prepare('DELETE FROM threads WHERE id IN (?, ?)').run(GRAND, CHILD);
    db.close();
    unlinkSync(grandFile);
    // 옛 경로 키 — 파일이 없으면 지우고, 있으면 둬요
    store.setCursor(`codex:rollout:${join(home, day, 'gone.jsonl')}`, { size: 1, mtimeMs: 1, offset: 1 });
    const keptOld = `codex:rollout:${join(home, day, 'kept.jsonl')}`;
    writeFileSync(join(home, day, 'kept.jsonl.zst'), zstdCompressSync(Buffer.from('{}\n')));
    store.setCursor(keptOld, { size: 1, mtimeMs: 1, offset: 1 });
    await scanner.scan(ctxFor(store));
    assert.equal(store.getCursor(`codex:thread:${GRAND}`), undefined);
    assert.ok(store.getCursor(`codex:thread:${CHILD}`), 'file still there — kept');
    assert.ok(store.getCursor(`codex:thread:${ROOT}`));
    assert.deepEqual(store.cursorKeys('codex:rollout:'), [keptOld]);
  });

  it('skips a truncated .zst until it changes, logging once', async () => {
    const good = readFileSync(`${childFile}.zst`);
    writeFileSync(`${childFile}.zst`, good.subarray(0, Math.floor(good.length / 2)));
    const logs: string[] = [];
    await createCodexUsageScanner({ codexHome: home, log: (m) => logs.push(m) }).scan(ctxFor(store));
    assert.equal(logs.length, 1, logs.join('\n'));
    assert.match(logs[0]!, /cannot be decompressed/);
    const bad = store.getCursor(`codex:thread:${CHILD}`)!;
    assert.ok((bad.state as { bad?: unknown }).bad, 'bad marker kept with size and mtime');
    // 손주만 하위 몫으로 들어가요
    assert.equal(totalsOf(store, ['sub']).find((r) => r.sub)!.tokens.requests, 1);
    // 새 스캐너(메모리 기억 없음)로 다시 — 다시 풀지 않으니 로그도 없어요
    setUpdated(home, CHILD, T0 + 13_000);
    await createCodexUsageScanner({ codexHome: home, log: (m) => logs.push(m) }).scan(ctxFor(store));
    assert.equal(logs.length, 1, logs.join('\n'));
    // 파일이 바뀌면(다시 쓴 온전한 .zst) 읽어요
    writeFileSync(`${childFile}.zst`, good);
    await createCodexUsageScanner({ codexHome: home, log: (m) => logs.push(m) }).scan(ctxFor(store));
    assert.equal(logs.length, 1);
    assert.equal(totalsOf(store, ['sub']).find((r) => r.sub)!.tokens.requests, 3);
    assert.equal((store.getCursor(`codex:thread:${CHILD}`)!.state as { bad?: unknown }).bad, undefined);
  });

  it('reads the threads table in pages, yielding between them, with the same result', async () => {
    const db = join(home, 'state_5.sqlite');
    const whole = await readCodexUsageThreads(db);
    CODEX_USAGE_TUNING.threadPageRows = 1;
    let yields = 0;
    const paged = await readCodexUsageThreads(db, async () => {
      yields++;
    });
    assert.deepEqual(paged, whole);
    assert.equal(paged.threads.length, 4);
    assert.ok(yields >= 3, `yielded ${yields} times`);
    // 간선(ROOT→CHILD)·source JSON(GRAND→CHILD)
    assert.equal(paged.parentOf.get(CHILD), ROOT);
    assert.equal(paged.parentOf.get(GRAND), CHILD);
    assert.equal(paged.threads.find((t) => t.id === GRAND)!.sub, true);
    assert.equal(paged.threads.find((t) => t.id === ROOT)!.sub, undefined);
  });

  it('leaves no -wal/-shm behind in the Codex home when reading WAL-mode DBs Codex does not hold open', async () => {
    makeHistoryDb(home, [{ status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' }, startedS: (T0 + H + 6000) / 1000 }]);
    const dbs = ['state_5.sqlite', 'thread_history_1.sqlite'].map((n) => join(home, n));
    for (const f of dbs) {
      const db = new DatabaseSync(f);
      db.exec('PRAGMA journal_mode=WAL');
      db.close();
      assert.ok(!existsSync(`${f}-wal`) && !existsSync(`${f}-shm`), 'the writer cleaned up on close');
    }
    await createCodexUsageScanner({ codexHome: home }).scan(ctxFor(store));
    assert.ok(totalsOf(store).length > 0);
    assert.equal(store.limitEvents(0, 'codex').length, 1);
    await createCodexQuotaReader({ codexHome: home, now: () => T0 + 2 * H }).passive();
    for (const f of dbs) assert.ok(!existsSync(`${f}-wal`) && !existsSync(`${f}-shm`), `no side files for ${f}`);
  });

  it('writes a long thread\'s rate-limit snapshots in small transactions before the usage + cursor transaction', async () => {
    CODEX_USAGE_TUNING.snapshotBatch = 10;
    const longFile = join(home, day, `rollout-l-${GUARD}.jsonl`);
    let body = '';
    // 한도가 줄마다 1%p씩 올라요 — 스냅숏 45개
    for (let i = 0; i < 45; i++) body += tokenCount(T0 + 40_000 + i * 1000, { input_tokens: 10 * (i + 1), output_tokens: i + 1 }, { input_tokens: 10, output_tokens: 1 }, rateLimits(i + 1, 50));
    writeFileSync(longFile, body);
    addThread(home, { id: GUARD, rollout: longFile, cwd: 'C:\\work\\long', createdS: T0 / 1000 + 39, updatedMs: T0 + 40_000 + 44_000 });
    // 바깥 transaction마다 그 안의 스냅숏 수를 세요
    const perTx: number[] = [];
    let depth = 0;
    const realTx = store.transaction.bind(store);
    store.transaction = <T>(fn: () => T): T => {
      if (depth === 0) perTx.push(0);
      depth++;
      try {
        return realTx(fn);
      } finally {
        depth--;
      }
    };
    const realSnap = store.addQuotaSnapshot.bind(store);
    store.addQuotaSnapshot = (q) => {
      if (depth > 0) perTx[perTx.length - 1]!++;
      return realSnap(q);
    };
    let yields = 0;
    const ctx = ctxFor(store);
    ctx.yieldNow = async () => {
      yields++;
    };
    await createCodexUsageScanner({ codexHome: home }).scan(ctx);
    assert.ok(Math.max(...perTx) <= 10, `largest snapshot transaction: ${Math.max(...perTx)}`);
    assert.ok(perTx.filter((n) => n > 0).length >= 5, 'split into several transactions');
    assert.ok(yields >= 5);
    const long = store.quotaSnapshots(T0 + 40_000, 'codex').filter((x) => x.observedAt >= T0 + 40_000 && x.observedAt < T0 + 90_000);
    assert.equal(long.length, 45, 'every snapshot kept');
    const mine = totalsOf(store, ['session_id']).find((r) => r.sessionId === GUARD)!;
    assert.equal(mine.tokens.requests, 45);
    // 다시 훑어도(커서) 스냅숏·합계가 늘지 않아요
    await createCodexUsageScanner({ codexHome: home }).scan(ctxFor(store));
    assert.equal(totalsOf(store, ['session_id']).find((r) => r.sessionId === GUARD)!.tokens.requests, 45);
  });

  it('never keeps message text in the store', async () => {
    const scanner = createCodexUsageScanner({ codexHome: home });
    await scanner.scan(ctxFor(store));
    const dump = JSON.stringify([totalsOf(store, ['session_id', 'model', 'cwd']), store.sessionsMeta('codex', [ROOT]), store.quotaSnapshots(0)]);
    assert.ok(!dump.includes('secret prompt'));
  });
});

describe('codex quota reader', () => {
  let home: string;
  const envKeys = ['FAKE_RATE_LIMITS', 'FAKE_LOG', 'FAKE_MODE'] as const;
  const savedEnv: Record<string, string | undefined> = {};

  before(() => {
    for (const k of envKeys) savedEnv[k] = process.env[k];
  });
  after(() => {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });
  beforeEach(() => {
    home = tmp();
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('passive() reads the last rate_limits from the tail of the most recent rollouts (.jsonl and .zst)', async () => {
    const dir = join(home, 'sessions');
    mkdirSync(dir, { recursive: true });
    const a = join(dir, 'a.jsonl');
    const b = join(dir, 'b.jsonl');
    // a: 오래된 큰 머리 + 꼬리에 한도(가장 늦은 시각)
    writeFileSync(a, message(T0, 'z'.repeat(400_000)) + tokenCount(T0 + 5 * H, { input_tokens: 1 }, undefined, rateLimits(20, 60)) + tokenCount(T0 + 5 * H + 1, { input_tokens: 2 }));
    // b: .zst, 더 이른 한도
    writeFileSync(`${b}.zst`, zstdCompressSync(Buffer.from(tokenCount(T0 + 4 * H, { input_tokens: 1 }, undefined, rateLimits(90, 99)))));
    makeStateDb(
      home,
      [
        { id: ROOT, rollout: a, cwd: 'C:\\w', createdS: T0 / 1000, updatedMs: T0 + 5 * H },
        { id: CHILD, rollout: b, cwd: 'C:\\w', createdS: T0 / 1000, updatedMs: T0 + 6 * H },
      ],
      [],
    );
    const reader = createCodexQuotaReader({ codexHome: home, now: () => T0 + 6 * H });
    const q = (await reader.passive())!;
    assert.equal(q.source, 'codexRollout');
    assert.equal(q.observedAt, iso(T0 + 5 * H));
    assert.deepEqual(q.windows.map((w) => w.usedPercent), [20, 60]);
    assert.equal(q.stale, false);
    // 6시간 넘게 지나면 stale
    const later = createCodexQuotaReader({ codexHome: home, now: () => T0 + 12 * H });
    assert.equal((await later.passive())!.stale, true);
  });

  it('passive() is undefined without a state DB', async () => {
    assert.equal(await createCodexQuotaReader({ codexHome: home }).passive(), undefined);
  });

  function fake(mode: string, result: unknown = {}): string {
    const log = join(home, 'fake.log');
    const file = join(home, 'rl.json');
    writeFileSync(file, JSON.stringify(result));
    process.env.FAKE_RATE_LIMITS = file;
    process.env.FAKE_LOG = log;
    process.env.FAKE_MODE = mode;
    return log;
  }

  it('refresh() asks the app-server account/rateLimits/read only and parses the answer', async () => {
    const log = fake('normal', {
      accountId: 'acct-xyz',
      rateLimits: { limitId: 'codex', planType: 'prolite', primary: { usedPercent: 33, windowDurationMins: 10080, resetsAt: RESET_S } },
      rateLimitResetCredits: { availableCount: 0, credits: [] },
    });
    const reader = createCodexQuotaReader({ codexHome: home, codexBin: FAKE, now: () => T0 });
    const q = await reader.refresh!();
    assert.equal(q.source, 'codexAccount');
    assert.deepEqual(q.windows, [{ kind: 'weekly', usedPercent: 33, windowMinutes: 10080, resetsAt: iso(RESET_S * 1000) }]);
    assert.deepEqual(q.resetCredits, { available: 0 });
    assert.ok(!JSON.stringify(q).includes('acct-xyz'));
    const text = readFileSync(log, 'utf8');
    const methods = [...text.matchAll(/^([a-z][\w/]*) /gm)].map((m) => m[1]);
    for (const m of methods) assert.ok(['argv', 'initialize', 'initialized', 'account/rateLimits/read', 'response', 'stdin'].includes(m!), `unexpected ${m}`);
    assert.ok(text.includes('account/rateLimits/read {}'));
    assert.ok(text.includes('stdin closed'), 'the app-server is closed after one read');
  });

  it('refresh() retries with null params on invalid params, and scrubs errors', async () => {
    fake('needNull', { rateLimits: { primary: { usedPercent: 1, windowDurationMins: 300 } } });
    const q = await createCodexQuotaReader({ codexHome: home, codexBin: FAKE, now: () => T0 }).refresh!();
    assert.equal(q.windows[0]!.kind, 'fiveHour');
    fake('error');
    await assert.rejects(createCodexQuotaReader({ codexHome: home, codexBin: FAKE }).refresh!(), (e: Error) => {
      assert.ok(!e.message.includes('someone@example.com'), e.message);
      assert.ok(!e.message.includes('C:\\Users'), e.message);
      return true;
    });
  });

  it('refresh() gives up after its time limit', async () => {
    fake('hang');
    CODEX_USAGE_TUNING.refreshTimeoutMs = 1500;
    try {
      await assert.rejects(createCodexQuotaReader({ codexHome: home, codexBin: FAKE }).refresh!(), /timed out|timeout/);
    } finally {
      CODEX_USAGE_TUNING.refreshTimeoutMs = 25_000;
    }
  });

  it('refresh() fails clearly without a codex executable', async () => {
    const saved = process.env.MARK42_CODEX_BIN;
    delete process.env.MARK42_CODEX_BIN;
    try {
      const reader = createCodexQuotaReader({ codexHome: home, extensionsDirs: [join(home, 'none')] });
      // Codex Desktop 설치본이 있는 PC면 찾아질 수 있어요 — 그때는 이 시험을 건너뛰어요(실제 app-server를 띄우지 않게)
      const { findCodexBinary } = await import('../../src/indexers/codex-bin.ts');
      if (findCodexBinary({ extensionsDirs: [join(home, 'none')] })) return;
      await assert.rejects(reader.refresh!(), /codex executable not found/);
    } finally {
      if (saved !== undefined) process.env.MARK42_CODEX_BIN = saved;
    }
  });
});

describe('reset credits are never consumed', () => {
  let home: string;
  beforeEach(() => {
    home = tmp();
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('denies consume and account writes even when put in the allow list', async () => {
    assert.ok(isDeniedMethod('account/rateLimitResetCredit/consume'));
    assert.ok(isDeniedMethod('account/logout'));
    assert.ok(isDeniedMethod('account/login/start'));
    assert.ok(isDeniedMethod('account/somethingNew/redeem'));
    assert.ok(!isDeniedMethod('account/rateLimits/read'));
    assert.ok(!isDeniedMethod('thread/list'));
    assert.deepEqual([...CODEX_USAGE_METHODS], ['initialize', 'account/rateLimits/read']);

    const log = join(home, 'fake.log');
    writeFileSync(join(home, 'rl.json'), '{}');
    process.env.FAKE_LOG = log;
    process.env.FAKE_MODE = 'normal';
    process.env.FAKE_RATE_LIMITS = join(home, 'rl.json');
    const client = new AppServerClient({ bin: FAKE, codexHome: home, allowMethods: ['initialize', 'account/rateLimits/read', 'account/rateLimitResetCredit/consume', 'account/logout'] });
    try {
      await assert.rejects(client.request('account/rateLimitResetCredit/consume', { id: 'c1' }), /method not allowed/);
      await assert.rejects(client.request('account/logout', {}), /method not allowed/);
      await client.request('account/rateLimits/read', {});
    } finally {
      await client.close();
    }
    const text = readFileSync(log, 'utf8');
    assert.ok(!text.includes('consume'), 'consume never reached the server');
    assert.ok(!text.includes('CONSUME'));
    assert.ok(!text.includes('logout'));
    delete process.env.FAKE_LOG;
    delete process.env.FAKE_MODE;
    delete process.env.FAKE_RATE_LIMITS;
  });

  it('the default (indexer) client still refuses account methods', async () => {
    const client = new AppServerClient({ bin: FAKE, codexHome: home });
    try {
      await assert.rejects(client.request('account/rateLimits/read', {}), /method not allowed/);
      await assert.rejects(client.request('account/rateLimitResetCredit/consume', {}), /method not allowed/);
    } finally {
      await client.close();
    }
    assert.ok(!existsSync(join(home, 'never')));
  });
});

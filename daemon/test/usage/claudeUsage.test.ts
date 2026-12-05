// Claude 사용량 스캐너·잔여량 리더(D57) — 임시 폴더에 ~/.claude/projects·.claude.json 픽스처를 만들어요(실제 홈은 건드리지 않아요).
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, statSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { normalizePath } from '@mark42/protocol/paths';
import { CLAUDE_USAGE_TUNING, claudeIdHash, claudeLimitKind, createClaudeQuotaReader, createClaudeUsageScanner, extractClaudeQuota } from '../../src/usage/claudeUsage.ts';
import { UsageStore } from '../../src/usage/store.ts';
import type { UsageScanContext } from '../../src/usage/types.ts';
import { tempDir } from '../helpers.ts';

const SID = '11111111-2222-4333-8444-555555555555';
const SLUG = 'C--work-proj';
const CWD = 'C:\\work\\proj';
const RUN = 'wf_abc12345-001';
const T0 = Date.parse('2026-12-01T10:15:00.000Z');

function line(o: unknown): string {
  return `${JSON.stringify(o)}\n`;
}

interface U {
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
  output?: number;
  thinking?: number;
}

function assistant(id: string | undefined, u: U, opts: { at?: number; model?: string; cwd?: string; text?: string } = {}): string {
  return line({
    parentUuid: null,
    isSidechain: false,
    type: 'assistant',
    timestamp: new Date(opts.at ?? T0).toISOString(),
    cwd: opts.cwd ?? CWD,
    sessionId: SID,
    message: {
      id,
      model: opts.model ?? 'claude-opus-5-5',
      role: 'assistant',
      content: [{ type: 'text', text: opts.text ?? 'hello' }],
      usage: {
        input_tokens: u.input ?? 0,
        cache_read_input_tokens: u.cacheRead ?? 0,
        cache_creation_input_tokens: u.cacheWrite ?? 0,
        output_tokens: u.output ?? 0,
        output_tokens_details: { thinking_tokens: u.thinking ?? 0 },
      },
    },
  });
}

function userLine(text: string): string {
  return line({ type: 'user', timestamp: new Date(T0).toISOString(), cwd: CWD, message: { role: 'user', content: text } });
}

function ctxOf(store: UsageStore): UsageScanContext & { progressCalls: number; logs: string[] } {
  const c = {
    store,
    now: Date.now(),
    progressCalls: 0,
    logs: [] as string[],
    progress() {
      c.progressCalls++;
    },
    yieldNow: () => new Promise<void>((r) => setImmediate(r)),
    aborted: false,
    log(m: string) {
      c.logs.push(m);
    },
  };
  return c;
}

/** 메서드 하나를 바꿔 끼운 저장소(나머지는 원래 저장소로 — private 필드 때문에 bind) */
function storeWith(target: UsageStore, over: Record<string, (...a: never[]) => unknown>): UsageStore {
  return new Proxy(target, {
    get(t, prop) {
      const o = typeof prop === 'string' ? over[prop] : undefined;
      if (o !== undefined) return o;
      const v: unknown = Reflect.get(t, prop, t);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
}

/** 옛 판 커서 state의 seen(6바이트 해시를 이어 붙인 base64) */
function legacySeen(ids: string[]): string {
  const buf = Buffer.alloc(ids.length * 6);
  ids.forEach((id, i) => buf.writeUIntBE(claudeIdHash(id), i * 6, 6));
  return buf.toString('base64');
}

function totals(store: UsageStore, groupBy: ('session_id' | 'run_id' | 'sub' | 'model')[] = []) {
  return store.query({ sinceMs: 0, groupBy });
}

describe('Claude 사용량 스캐너', () => {
  let tmp: ReturnType<typeof tempDir>;
  let claudeDir: string;
  let slugDir: string;
  let store: UsageStore;
  const saved = { ...CLAUDE_USAGE_TUNING };

  beforeEach(() => {
    tmp = tempDir('m42-claude-usage-');
    claudeDir = join(tmp.dir, '.claude');
    slugDir = join(claudeDir, 'projects', SLUG);
    mkdirSync(slugDir, { recursive: true });
    store = UsageStore.open(':memory:');
  });
  afterEach(() => {
    Object.assign(CLAUDE_USAGE_TUNING, saved);
    store.close();
    tmp.cleanup();
  });

  it('같은 message id가 content block마다 3줄이어도 한 번만 세요', async () => {
    const f = join(slugDir, `${SID}.jsonl`);
    const u = { input: 10, cacheRead: 1000, cacheWrite: 50, output: 7, thinking: 3 };
    writeFileSync(f, userLine('질문') + assistant('msg_1', u) + assistant('msg_1', u) + userLine('도구 결과') + assistant('msg_1', u));
    await createClaudeUsageScanner({ claudeDir }).scan(ctxOf(store));
    const rows = totals(store);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0]!.tokens, { input: 10, cacheRead: 1000, cacheWrite: 50, output: 7, reasoning: 3, requests: 1 });
  });

  it('reset() 뒤에는 새 저장소에서 안 바뀐 파일도 처음부터 다시 읽어요(깨진 색인 복구)', async () => {
    const f = join(slugDir, `${SID}.jsonl`);
    writeFileSync(f, assistant('msg_1', { input: 10, output: 7 }));
    const scanner = createClaudeUsageScanner({ claudeDir });
    await scanner.scan(ctxOf(store));
    assert.equal(totals(store)[0]!.tokens.input, 10);
    // 같은 30분 칸 안에서 저장소만 바뀐 상황 — reset 없이는 메모리 stamp가 «안 바뀜»이라 건너뛰어요
    const fresh = UsageStore.open(':memory:');
    try {
      scanner.reset!();
      await scanner.scan(ctxOf(fresh));
      assert.equal(totals(fresh)[0]?.tokens.input, 10);
    } finally {
      fresh.close();
    }
  });

  it('수천 줄 뒤에 다시 적힌 같은 응답(이어 붙인 대화)도 한 번만 세요 — 다시 훑어도', async () => {
    const f = join(slugDir, `${SID}.jsonl`);
    let first = '';
    for (let i = 0; i < 200; i++) first += assistant(`msg_${i}`, { input: 1, output: 2 });
    writeFileSync(f, first + first);
    const scanner = createClaudeUsageScanner({ claudeDir });
    await scanner.scan(ctxOf(store));
    assert.deepEqual(totals(store)[0]!.tokens, { input: 200, cacheRead: 0, cacheWrite: 0, output: 400, reasoning: 0, requests: 200 });
    // 커서 state에 남은 id로, 덧붙은 사본도 세지 않아요(새 스캐너 = 데몬 재시작)
    appendFileSync(f, first + assistant('msg_new', { input: 5 }));
    utimesSync(f, new Date(), new Date(Date.now() + 1000));
    await createClaudeUsageScanner({ claudeDir }).scan(ctxOf(store));
    assert.equal(totals(store)[0]!.tokens.requests, 201);
    assert.equal(totals(store)[0]!.tokens.input, 205);
  });

  it('센 id 전부는 커서 state가 아니라 저장소 표에 두고, 덧붙을 때는 새 id만 물어봐요', async () => {
    const f = join(slugDir, `${SID}.jsonl`);
    let body = '';
    for (let i = 0; i < 500; i++) body += assistant(`msg_${i}`, { input: 1 });
    writeFileSync(f, body);
    await createClaudeUsageScanner({ claudeDir }).scan(ctxOf(store));
    const key = `claude:jsonl:${f}`;
    assert.equal(store.seenIdCount(key), 500);
    const cur = store.getCursor(key)!;
    assert.equal((cur.state as { seen?: unknown }).seen, undefined);
    assert.ok(JSON.stringify(cur.state).length < 8 * 1024, 'state stays a few KB (ring only)');
    // 덧붙은 사본(링 밖의 오래된 id) + 새 id — 새 스캐너(데몬 재시작)
    appendFileSync(f, assistant('msg_3', { input: 1 }) + assistant('msg_new', { input: 7 }));
    utimesSync(f, new Date(), new Date(Date.now() + 1000));
    let lookups = 0;
    const counting = storeWith(store, {
      hasSeenId: (k: string, h: number) => {
        lookups++;
        return store.hasSeenId(k, h);
      },
    });
    await createClaudeUsageScanner({ claudeDir }).scan(ctxOf(counting));
    assert.equal(totals(store)[0]!.tokens.input, 507);
    assert.equal(totals(store)[0]!.tokens.requests, 501);
    assert.equal(lookups, 2, 'only the appended ids are looked up');
    assert.equal(store.seenIdCount(key), 501);
  });

  it('새 파일은 저장소에 묻지 않아요(같은 읽기 안의 사본은 메모리로 걸러요)', async () => {
    CLAUDE_USAGE_TUNING.idRing = 1; // 링 밖으로 밀린 id의 사본
    const f = join(slugDir, `${SID}.jsonl`);
    writeFileSync(f, assistant('a', { input: 1 }) + assistant('b', { input: 1 }) + userLine('x') + assistant('a', { input: 1 }));
    let lookups = 0;
    const counting = storeWith(store, {
      hasSeenId: () => {
        lookups++;
        return false;
      },
    });
    await createClaudeUsageScanner({ claudeDir }).scan(ctxOf(counting));
    assert.equal(lookups, 0);
    assert.equal(totals(store)[0]!.tokens.requests, 2);
  });

  it('옛 판 커서(state.seen)는 다음 읽기에서 표로 옮기고 state에서 빼요', async () => {
    const f = join(slugDir, `${SID}.jsonl`);
    let first = '';
    const ids: string[] = [];
    for (let i = 0; i < 100; i++) {
      ids.push(`old_${i}`);
      first += assistant(`old_${i}`, { input: 1 });
    }
    writeFileSync(f, first);
    const st0 = statSync(f);
    const key = `claude:jsonl:${f}`;
    // 옛 판이 이미 다 읽은 상태: 링은 마지막 2개, seen은 100개 전부
    store.setCursor(key, {
      size: st0.size,
      mtimeMs: st0.mtimeMs,
      offset: st0.size,
      state: {
        ids: [
          ['old_98', 1, 0, 0, 0, 0],
          ['old_99', 1, 0, 0, 0, 0],
        ],
        seen: legacySeen(ids),
      },
    });
    appendFileSync(f, assistant('old_5', { input: 1 }) + assistant('old_99', { input: 1 }) + assistant('fresh', { input: 9 }));
    utimesSync(f, new Date(), new Date(Date.now() + 1000));
    await createClaudeUsageScanner({ claudeDir }).scan(ctxOf(store));
    const t = totals(store)[0]!.tokens;
    assert.equal(t.input, 9, 'copies of counted ids are not added again');
    assert.equal(t.requests, 1);
    assert.equal(store.seenIdCount(key), 101);
    assert.equal((store.getCursor(key)!.state as { seen?: unknown }).seen, undefined);
    // 옮긴 뒤에도 사본은 걸러요(새 스캐너)
    appendFileSync(f, assistant('old_42', { input: 1 }));
    utimesSync(f, new Date(), new Date(Date.now() + 2000));
    await createClaudeUsageScanner({ claudeDir }).scan(ctxOf(store));
    assert.equal(totals(store)[0]!.tokens.requests, 1);
  });

  it('바뀌지 않은 파일은 전체 훑기에서도 커서 state를 읽지 않아요', async () => {
    const f = join(slugDir, `${SID}.jsonl`);
    writeFileSync(f, assistant('m1', { input: 1 }));
    await createClaudeUsageScanner({ claudeDir }).scan(ctxOf(store));
    let full = 0;
    const counting = storeWith(store, {
      getCursor: (k: string) => {
        full++;
        return store.getCursor(k);
      },
    });
    await createClaudeUsageScanner({ claudeDir }).scan(ctxOf(counting)); // 새 스캐너 = 전체 훑기
    assert.equal(full, 0);
    assert.equal(totals(store)[0]!.tokens.requests, 1);
  });

  it('저장소 오류는 파일 하나로 삼키지 않고 던져요(커서도 그대로)', async () => {
    const f = join(slugDir, `${SID}.jsonl`);
    writeFileSync(f, assistant('m1', { input: 1 }));
    const SID2 = '99999999-2222-4333-8444-555555555555';
    writeFileSync(join(slugDir, `${SID2}.jsonl`), assistant('m2', { input: 1 }));
    let calls = 0;
    const failing = storeWith(store, {
      addSeenIds: () => {
        calls++;
        throw Object.assign(new Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 });
      },
    });
    const c = ctxOf(failing);
    await assert.rejects(createClaudeUsageScanner({ claudeDir }).scan(c), /disk is full/);
    assert.equal(calls, 1, 'stops at the first file');
    assert.equal(totals(store).length, 0, 'the file transaction rolled back');
    assert.equal(store.getCursor(`claude:jsonl:${f}`), undefined);
    assert.equal(c.logs.length, 0);
  });

  it('파일 읽기 오류(읽기 전에 사라짐)는 그 파일만 넘기고 나머지를 읽어요', async () => {
    const f = join(slugDir, `${SID}.jsonl`);
    writeFileSync(f, assistant('m1', { input: 1 }));
    const SID2 = '99999999-2222-4333-8444-555555555555';
    const f2 = join(slugDir, `${SID2}.jsonl`);
    writeFileSync(f2, assistant('m2', { input: 2 }));
    let removed = false;
    const racing = storeWith(store, {
      getCursor: (k: string) => {
        if (k.endsWith(`${SID2}.jsonl`) && !removed) {
          removed = true;
          unlinkSync(f2);
        }
        return store.getCursor(k);
      },
    });
    await createClaudeUsageScanner({ claudeDir }).scan(ctxOf(racing));
    assert.ok(removed);
    assert.equal(totals(store)[0]!.tokens.input, 1);
  });

  it('리셋 시각을 모르는 한도 기록은 시간 칸마다 따로 남아요', async () => {
    const f = join(slugDir, `${SID}.jsonl`);
    const hit = (at: number) =>
      line({
        type: 'assistant',
        timestamp: new Date(at).toISOString(),
        message: { id: `err_${at}`, model: '<synthetic>', usage: { input_tokens: 0 } },
        apiErrorParams: { rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' } },
      });
    const DAY = 24 * 3_600_000;
    writeFileSync(f, hit(T0 - 60 * DAY) + hit(T0) + hit(T0 + 60_000));
    await createClaudeUsageScanner({ claudeDir }).scan(ctxOf(store));
    const ev = store.limitEvents(0, 'claude');
    assert.deepEqual(
      ev.map((e) => [e.kind, e.at, e.resetsAt]),
      [
        ['fiveHour', T0, undefined],
        ['fiveHour', T0 - 60 * DAY, undefined],
      ],
    );
    assert.equal(store.limitEvents(T0 - 7 * DAY, 'claude').length, 1);
  });

  it('같은 id의 값이 커지면 늘어난 만큼만 더하고, id 없는 usage는 그대로 더해요', async () => {
    const f = join(slugDir, `${SID}.jsonl`);
    writeFileSync(f, assistant('msg_1', { input: 5, output: 2 }) + assistant('msg_1', { input: 5, output: 9 }) + assistant(undefined, { input: 1, output: 1 }) + assistant(undefined, { input: 1, output: 1 }));
    await createClaudeUsageScanner({ claudeDir }).scan(ctxOf(store));
    const t = totals(store)[0]!.tokens;
    assert.equal(t.input, 7);
    assert.equal(t.output, 11);
    assert.equal(t.requests, 3);
  });

  it('덩어리 경계에 줄이 걸려도(작은 chunk) 결과가 같아요', async () => {
    CLAUDE_USAGE_TUNING.chunkBytes = 37;
    const f = join(slugDir, `${SID}.jsonl`);
    let body = '';
    for (let i = 0; i < 20; i++) {
      const u = { input: i, cacheRead: 100, output: 2 };
      body += assistant(`msg_${i}`, u, { text: 'x'.repeat(i * 13) }) + userLine('y'.repeat(i * 7)) + assistant(`msg_${i}`, u);
    }
    writeFileSync(f, body);
    await createClaudeUsageScanner({ claudeDir }).scan(ctxOf(store));
    const t = totals(store)[0]!.tokens;
    assert.equal(t.requests, 20);
    assert.equal(t.input, (19 * 20) / 2);
    assert.equal(t.cacheRead, 2000);
    assert.equal(t.output, 40);
  });

  it('서브에이전트·워크플로우 agent는 부모 세션 id·sub·runId로 묶어요', async () => {
    writeFileSync(join(slugDir, `${SID}.jsonl`), assistant('m_main', { input: 1, output: 1 }));
    const subDir = join(slugDir, SID, 'subagents');
    mkdirSync(join(subDir, 'workflows', RUN), { recursive: true });
    writeFileSync(join(subDir, 'agent-a111.jsonl'), assistant('m_sub', { input: 2, output: 2 }, { model: 'claude-haiku-5-5' }));
    writeFileSync(join(subDir, 'agent-a111.meta.json'), '{}');
    writeFileSync(join(subDir, 'workflows', RUN, 'agent-b222.jsonl'), assistant('m_wf', { input: 4, output: 4 }, { cwd: 'C:\\work\\proj\\wt' }));
    writeFileSync(join(subDir, 'workflows', RUN, 'journal.jsonl'), assistant('m_journal', { input: 999 }));
    mkdirSync(join(slugDir, SID, 'workflows'), { recursive: true });
    writeFileSync(
      join(slugDir, SID, 'workflows', `${RUN}.json`),
      JSON.stringify({ status: 'completed', workflowName: 'review', agentCount: 3, durationMs: 1234, startTime: T0, script: 'secret body', result: 'secret' }),
    );
    await createClaudeUsageScanner({ claudeDir }).scan(ctxOf(store));
    const rows = totals(store, ['session_id', 'run_id', 'sub', 'model']);
    assert.ok(rows.every((r) => r.sessionId === SID));
    const main = rows.find((r) => !r.sub)!;
    const sub = rows.find((r) => r.sub && !r.runId)!;
    const wf = rows.find((r) => r.runId === RUN)!;
    assert.equal(main.tokens.input, 1);
    assert.equal(sub.tokens.input, 2);
    assert.equal(sub.model, 'claude-haiku-5-5');
    assert.equal(wf.tokens.input, 4);
    assert.equal(wf.sub, true);
    assert.equal(rows.reduce((a, r) => a + r.tokens.input, 0), 7); // journal.jsonl은 세지 않아요
    const meta = store.workflowsMeta('claude', [RUN]).get(RUN)!;
    assert.equal(meta.name, 'review');
    assert.equal(meta.agentCount, 3);
    assert.equal(meta.durationMs, 1234);
    assert.equal(meta.startedAt, T0);
    assert.equal(meta.status, 'completed');
    assert.equal(meta.sessionId, SID);
    assert.equal(meta.cwd, normalizePath('C:\\work\\proj\\wt'));
    const s = store.sessionsMeta('claude', [SID]).get(SID)!;
    assert.equal(s.cwd, normalizePath(CWD));
  });

  it('결과 json이 없고 최근에 움직인 워크플로우는 실행 중이에요', async () => {
    const runDir = join(slugDir, SID, 'subagents', 'workflows', RUN);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, 'agent-c333.jsonl'), assistant('m_wf', { input: 4 }, { at: Date.now() }));
    await createClaudeUsageScanner({ claudeDir }).scan(ctxOf(store));
    assert.equal(store.workflowsMeta('claude', [RUN]).get(RUN)?.status, 'running');
  });

  it('덧붙은 부분만 이어 읽어 두 번 세지 않아요(덧붙인 줄이 같은 id여도)', async () => {
    const f = join(slugDir, `${SID}.jsonl`);
    const scanner = createClaudeUsageScanner({ claudeDir });
    writeFileSync(f, assistant('msg_1', { input: 10, output: 1 }));
    await scanner.scan(ctxOf(store));
    // 같은 응답의 다음 block 줄 + 새 응답 + 아직 개행이 없는 줄
    appendFileSync(f, assistant('msg_1', { input: 10, output: 1 }) + assistant('msg_2', { input: 20, output: 2 }) + assistant('msg_3', { input: 30 }).trimEnd());
    utimesSync(f, new Date(), new Date(Date.now() + 1000));
    await scanner.scan(ctxOf(store));
    assert.equal(totals(store)[0]!.tokens.input, 30);
    assert.equal(totals(store)[0]!.tokens.requests, 2);
    // 같은 내용으로 다시 훑어도 그대로
    await scanner.scan(ctxOf(store));
    // 새 스캐너(데몬 재시작)도 커서로 이어 읽어요
    appendFileSync(f, '\n');
    utimesSync(f, new Date(), new Date(Date.now() + 2000));
    await createClaudeUsageScanner({ claudeDir }).scan(ctxOf(store));
    assert.equal(totals(store)[0]!.tokens.input, 60);
    assert.equal(totals(store)[0]!.tokens.requests, 3);
  });

  it('파일이 줄면 처음부터 다시 읽어요', async () => {
    const f = join(slugDir, `${SID}.jsonl`);
    const scanner = createClaudeUsageScanner({ claudeDir });
    writeFileSync(f, assistant('msg_1', { input: 10 }) + assistant('msg_2', { input: 20 }));
    await scanner.scan(ctxOf(store));
    assert.equal(totals(store)[0]!.tokens.input, 30);
    truncateSync(f, 0);
    // 다시 쓴 파일 — 이미 센 응답(msg_1)은 다시 세지 않고 새 응답만
    writeFileSync(f, assistant('msg_1', { input: 10 }) + assistant('msg_9', { input: 5 }));
    await scanner.scan(ctxOf(store));
    assert.equal(totals(store)[0]!.tokens.input, 35);
  });

  it('<synthetic> 오류 줄은 세지 않고 한도 기록만 남겨요(같은 한도·리셋 시각은 한 번)', async () => {
    const f = join(slugDir, `${SID}.jsonl`);
    const resetsAt = Math.floor(T0 / 1000) + 3600;
    const limitLine = (type: string, at: number) =>
      line({
        type: 'assistant',
        timestamp: new Date(at).toISOString(),
        cwd: CWD,
        message: { id: `err_${at}`, model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 }, content: [{ type: 'text', text: 'limit' }] },
        apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt, rateLimitType: type } },
        quotaLimits: { status: 'rejected', resetsAt, rateLimitType: type },
        error: 'rate_limit',
        isApiErrorMessage: true,
      });
    const onlyQuota = line({
      type: 'assistant',
      timestamp: new Date(T0 + 5000).toISOString(),
      message: { model: '<synthetic>', usage: { input_tokens: 0 } },
      quotaLimits: { status: 'rejected', resetsAt: resetsAt + 86400, rateLimitType: 'seven_day_opus' },
    });
    const allowed = line({ type: 'assistant', timestamp: new Date(T0).toISOString(), message: { model: '<synthetic>' }, quotaLimits: { status: 'allowed', rateLimitType: 'seven_day' } });
    writeFileSync(f, limitLine('five_hour', T0 + 2000) + limitLine('five_hour', T0 + 1000) + onlyQuota + allowed + assistant('m1', { input: 3 }));
    await createClaudeUsageScanner({ claudeDir }).scan(ctxOf(store));
    const t = totals(store, ['model']);
    assert.equal(t.length, 1);
    assert.equal(t[0]!.model, 'claude-opus-5-5');
    assert.equal(t[0]!.tokens.requests, 1);
    const ev = store.limitEvents(0, 'claude');
    assert.equal(ev.length, 2);
    const five = ev.find((e) => e.kind === 'fiveHour')!;
    assert.equal(five.at, T0 + 1000);
    assert.equal(five.resetsAt, resetsAt * 1000);
    assert.ok(ev.some((e) => e.kind === 'weeklyScoped' && e.resetsAt === (resetsAt + 86400) * 1000));
  });

  it('한도 종류를 창 종류로 바꿔요', () => {
    assert.equal(claudeLimitKind('five_hour'), 'fiveHour');
    assert.equal(claudeLimitKind('seven_day'), 'weekly');
    assert.equal(claudeLimitKind('seven_day_sonnet'), 'weeklyScoped');
    assert.equal(claudeLimitKind('seven_day_overage_included'), 'weeklyScoped');
    assert.equal(claudeLimitKind('overage'), 'other');
    assert.equal(claudeLimitKind(undefined), 'other');
  });

  it('cost-state 마지막 값과 제목(사용자 제목이 AI 제목보다 먼저)을 세션 메타에 남겨요', async () => {
    const f = join(slugDir, `${SID}.jsonl`);
    const scanner = createClaudeUsageScanner({ claudeDir });
    writeFileSync(
      f,
      line({ type: 'ai-title', aiTitle: 'AI가 지은 제목', sessionId: SID }) +
        assistant('m1', { input: 1 }, { at: T0 }) +
        line({ type: 'cost-state', sessionId: SID, totalCostUSD: 0.5 }) +
        line({ type: 'custom-title', customTitle: `사용자 제목 ${'가'.repeat(200)}`, sessionId: SID }) +
        assistant('m2', { input: 1 }, { at: T0 + 3_600_000 }) +
        line({ type: 'cost-state', sessionId: SID, totalCostUSD: 1.25 }),
    );
    await scanner.scan(ctxOf(store));
    let m = store.sessionsMeta('claude', [SID]).get(SID)!;
    assert.equal(m.costUsd, 1.25);
    assert.ok(m.title!.startsWith('사용자 제목'));
    assert.ok(m.title!.length <= 120);
    assert.equal(m.firstAt, T0);
    assert.equal(m.lastAt, T0 + 3_600_000);
    // 나중에 덧붙은 AI 제목은 사용자 제목을 덮지 않아요
    appendFileSync(f, line({ type: 'ai-title', aiTitle: '새 AI 제목', sessionId: SID }));
    utimesSync(f, new Date(), new Date(Date.now() + 1000));
    await scanner.scan(ctxOf(store));
    m = store.sessionsMeta('claude', [SID]).get(SID)!;
    assert.ok(m.title!.startsWith('사용자 제목'));
    // 시간 단위 두 줄
    assert.equal(store.query({ sinceMs: 0, groupBy: ['hour'] }).length, 2);
  });

  it('아주 긴 줄은 건너뛰고 그 뒤 줄은 읽어요', async () => {
    CLAUDE_USAGE_TUNING.chunkBytes = 64;
    CLAUDE_USAGE_TUNING.maxLineBytes = 800;
    const f = join(slugDir, `${SID}.jsonl`);
    writeFileSync(f, assistant('big', { input: 1000 }, { text: 'z'.repeat(3000) }) + assistant('small', { input: 2 }));
    await createClaudeUsageScanner({ claudeDir }).scan(ctxOf(store));
    assert.equal(totals(store)[0]!.tokens.input, 2);
  });

  it('도구 결과처럼 표지가 없는 줄은 파싱하지 않아요(깨진 줄도 무시)', async () => {
    const f = join(slugDir, `${SID}.jsonl`);
    writeFileSync(f, '{not json "usage": 1}\n' + userLine('{"type":"assistant","message":{"usage":{"input_tokens":5}}}') + assistant('m1', { input: 1 }));
    await createClaudeUsageScanner({ claudeDir }).scan(ctxOf(store));
    assert.equal(totals(store)[0]!.tokens.input, 1);
  });

  it('지문은 파일이 덧붙으면 바뀌고 그대로면 같아요', async () => {
    const f = join(slugDir, `${SID}.jsonl`);
    writeFileSync(f, assistant('m1', { input: 1 }, { at: Date.now() }));
    const scanner = createClaudeUsageScanner({ claudeDir });
    await scanner.scan(ctxOf(store));
    const a = await scanner.fingerprint();
    assert.equal(await scanner.fingerprint(), a);
    appendFileSync(f, assistant('m2', { input: 1 }, { at: Date.now() }));
    assert.notEqual(await scanner.fingerprint(), a);
    // 최근 훑기(전체 목록 아님)로 덧붙은 줄을 읽어요
    await scanner.scan(ctxOf(store));
    assert.equal(totals(store)[0]!.tokens.requests, 2);
    // 새 서브에이전트 파일도 최근 훑기가 찾아요
    const subDir = join(slugDir, SID, 'subagents');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, 'agent-new.jsonl'), assistant('m3', { input: 1 }, { at: Date.now() }));
    await scanner.scan(ctxOf(store));
    assert.equal(totals(store)[0]!.tokens.requests, 3);
    // 같은 프로젝트의 새 세션(폴더 먼저, 파일 나중)·새 프로젝트도 최근 훑기가 찾아요
    const SID2 = '99999999-2222-4333-8444-555555555555';
    mkdirSync(join(slugDir, SID2, 'subagents'), { recursive: true });
    writeFileSync(join(slugDir, SID2, 'subagents', 'agent-x.jsonl'), assistant('m4', { input: 1 }, { at: Date.now() }));
    writeFileSync(join(slugDir, `${SID2}.jsonl`), assistant('m5', { input: 1 }, { at: Date.now() }));
    const slug2 = join(claudeDir, 'projects', 'C--other');
    mkdirSync(slug2, { recursive: true });
    writeFileSync(join(slug2, `${SID}.jsonl`), assistant('m6', { input: 1 }, { at: Date.now() }));
    await scanner.scan(ctxOf(store));
    assert.equal(totals(store)[0]!.tokens.requests, 6);
  });

  it('멈추라는 신호(aborted)면 중간에 멈추고 다음 번에 이어 읽어요', async () => {
    CLAUDE_USAGE_TUNING.chunkBytes = 64;
    const f = join(slugDir, `${SID}.jsonl`);
    let body = '';
    for (let i = 0; i < 10; i++) body += assistant(`m${i}`, { input: 1 });
    writeFileSync(f, body);
    const c = ctxOf(store);
    let n = 0;
    c.yieldNow = async () => {
      if (++n === 3) (c as { aborted: boolean }).aborted = true;
    };
    const scanner = createClaudeUsageScanner({ claudeDir });
    await scanner.scan(c);
    const partial = totals(store)[0]?.tokens.requests ?? 0;
    assert.ok(partial < 10);
    await scanner.scan(ctxOf(store));
    assert.equal(totals(store)[0]!.tokens.requests, 10);
  });

  it('없는 폴더는 조용히 넘어가요', async () => {
    const scanner = createClaudeUsageScanner({ claudeDir: join(tmp.dir, 'none') });
    await scanner.scan(ctxOf(store));
    assert.equal(totals(store).length, 0);
    assert.equal(typeof (await scanner.fingerprint()), 'string');
  });
});

describe('Claude 잔여량 리더', () => {
  let tmp: ReturnType<typeof tempDir>;
  beforeEach(() => {
    tmp = tempDir('m42-claude-quota-');
  });
  afterEach(() => tmp.cleanup());

  const NOW = Date.parse('2026-12-04T13:00:00.000Z');
  const FAKE_EMAIL = 'someone.fake@example.invalid';
  const FAKE_NAME = 'Fake Person Name';
  const FAKE_UUID = '0f0f0f0f-1111-4222-8333-444444444444';
  const ORG_UUID = 'abababab-5555-4666-8777-888888888888';

  function fixture(extra: Record<string, unknown> = {}) {
    return {
      numStartups: 3,
      userID: 'deadbeef'.repeat(8),
      oauthAccount: {
        accountUuid: FAKE_UUID,
        emailAddress: FAKE_EMAIL,
        organizationUuid: ORG_UUID,
        displayName: FAKE_NAME,
        organizationName: `${FAKE_NAME}'s Organization`,
        organizationRateLimitTier: 'default_claude_max_5x',
      },
      cachedUsageUtilization: {
        fetchedAtMs: NOW - 20 * 60_000,
        accountUuid: FAKE_UUID,
        utilization: {
          five_hour: { utilization: 10, utilization_precise: 9.4, resets_at: '2026-12-04T17:20:00.728427+00:00' },
          seven_day: { utilization: 47, utilization_precise: 46.4, resets_at: '2026-12-07T11:00:00.728465+00:00' },
          seven_day_opus: null,
          extra_usage: { is_enabled: false, monthly_limit: 0, utilization: null, disabled_reason: 'org_level_disabled_until' },
          limits: [
            { kind: 'session', percent: 10, percent_precise: 9.4, resets_at: '2026-12-04T17:20:00Z', scope: null },
            { kind: 'weekly_all', percent: 47, percent_precise: 46.4, resets_at: '2026-12-07T11:00:00Z', scope: null },
            { kind: 'weekly_scoped', percent: 19, percent_precise: 18.6, resets_at: '2026-12-07T10:59:59.728748+00:00', scope: { model: { id: null, display_name: 'Fable' } } },
          ],
          seven_day_breakdown: { rows: [{ key: 'claude_code', display_name: FAKE_NAME, percent: 100 }] },
        },
      },
      projects: { 'C:/secret/path': { history: [{ display: 'secret prompt text' }] } },
      ...extra,
    };
  }

  it('정해진 키만 뽑고 이메일·이름·uuid는 결과에 없어요', async () => {
    const file = join(tmp.dir, '.claude.json');
    writeFileSync(file, JSON.stringify(fixture()));
    const reader = createClaudeQuotaReader({ claudeJson: file, now: () => NOW });
    assert.equal(reader.refresh, undefined); // Claude는 서버 조회(리셋권 쓰기 포함) 경로가 없어요
    const q = (await reader.passive())!;
    const json = JSON.stringify(q);
    for (const secret of [FAKE_EMAIL, FAKE_NAME, FAKE_UUID, ORG_UUID, 'deadbeef', 'secret', 'Organization']) assert.ok(!json.includes(secret), secret);
    assert.equal(q.agent, 'claude');
    assert.equal(q.source, 'claudeCache');
    assert.equal(q.plan, 'default_claude_max_5x');
    assert.equal(q.observedAt, new Date(NOW - 20 * 60_000).toISOString());
    assert.equal(q.stale, false);
    assert.deepEqual(q.windows, [
      { kind: 'fiveHour', usedPercent: 9.4, windowMinutes: 300, resetsAt: '2026-12-04T17:20:00.728Z' },
      { kind: 'weekly', usedPercent: 46.4, windowMinutes: 10080, resetsAt: '2026-12-07T11:00:00.728Z' },
      { kind: 'weeklyScoped', usedPercent: 18.6, windowMinutes: 10080, scope: 'Fable', resetsAt: '2026-12-07T10:59:59.728Z' },
    ]);
    assert.deepEqual(q.extra, { kind: 'extraUsage', enabled: false });
    assert.equal(q.resetCredits, undefined); // 캐시가 없으면 «확인 안 됨»
  });

  it('리셋권 캐시가 있으면 남은 수·가장 이른 만료·이름을 보여 줘요', () => {
    const q = extractClaudeQuota(
      fixture({
        unusedLimitResetStatusCache: {
          grants: [
            { resets_left: 1, ends_at: '2026-12-20T00:00:00Z', label: 'Holiday reset' },
            { resets_left: 2, ends_at: '2026-12-10T00:00:00Z', label: 'Bonus' },
            { resets_left: 0, ends_at: '2026-12-05T00:00:00Z', label: 'Used up' },
          ],
        },
      }),
      NOW,
    )!;
    assert.deepEqual(q.resetCredits, { available: 3, nextExpiresAt: '2026-12-10T00:00:00.000Z', titles: ['Holiday reset', 'Bonus'] });
    const none = extractClaudeQuota(fixture({ unusedLimitResetStatusCache: { grants: [] } }), NOW)!;
    assert.deepEqual(none.resetCredits, { available: 0 });
  });

  it('리셋 시각이 지났거나 6시간 넘게 지난 값은 stale이에요', async () => {
    const file = join(tmp.dir, '.claude.json');
    writeFileSync(file, JSON.stringify(fixture()));
    let now = NOW;
    const reader = createClaudeQuotaReader({ claudeJson: file, now: () => now });
    assert.equal((await reader.passive())!.stale, false);
    now = Date.parse('2026-12-04T17:30:00Z'); // 5시간 창 리셋 지남
    assert.equal((await reader.passive())!.stale, true);
    const old = extractClaudeQuota(fixture(), NOW + 7 * 3_600_000)!;
    assert.equal(old.stale, true);
  });

  it('mtime이 바뀔 때만 다시 읽고, 깨진 파일이면 지난 값을 써요', async () => {
    const file = join(tmp.dir, '.claude.json');
    writeFileSync(file, JSON.stringify(fixture()));
    const reader = createClaudeQuotaReader({ claudeJson: file, now: () => NOW });
    const a = (await reader.passive())!;
    a.windows[0]!.usedPercent = 99; // 돌려받은 값을 고쳐도 캐시는 그대로
    assert.equal((await reader.passive())!.windows[0]!.usedPercent, 9.4);
    writeFileSync(file, '{"cachedUsageUtilization": ');
    utimesSync(file, new Date(), new Date(Date.now() + 5000));
    assert.equal((await reader.passive())!.windows[0]!.usedPercent, 9.4);
  });

  it('파일이 없거나 사용량 조회 결과가 없으면 undefined', async () => {
    assert.equal(await createClaudeQuotaReader({ claudeJson: join(tmp.dir, 'none.json') }).passive(), undefined);
    const file = join(tmp.dir, '.claude.json');
    writeFileSync(file, JSON.stringify({ oauthAccount: { emailAddress: FAKE_EMAIL } }));
    assert.equal(await createClaudeQuotaReader({ claudeJson: file }).passive(), undefined);
  });

  it('CLAUDE_CONFIG_DIR가 있으면 그 안의 .claude.json을 읽어요', async () => {
    const dir = join(tmp.dir, 'cfg');
    mkdirSync(dir);
    writeFileSync(join(dir, '.claude.json'), JSON.stringify(fixture()));
    const q = await createClaudeQuotaReader({ env: { CLAUDE_CONFIG_DIR: dir }, now: () => NOW }).passive();
    assert.equal(q?.plan, 'default_claude_max_5x');
  });

  it('limits[]가 없는 옛 응답은 모델별 주간 창을 써요', () => {
    const q = extractClaudeQuota(
      {
        cachedUsageUtilization: {
          fetchedAtMs: NOW,
          utilization: { five_hour: { utilization: 3, resets_at: null }, seven_day_opus: { utilization: 12, resets_at: '2026-12-07T11:00:00Z' } },
        },
      },
      NOW,
    )!;
    assert.deepEqual(
      q.windows.map((w) => [w.kind, w.scope, w.usedPercent]),
      [
        ['fiveHour', undefined, 3],
        ['weeklyScoped', 'Opus', 12],
      ],
    );
    assert.equal(q.plan, undefined);
  });
});

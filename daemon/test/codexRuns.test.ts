// Codex «실행» 보기(터미널 명령) — rollout 해석(지금 모양·옛 모양)과 수집기 연결. 합성 줄·임시 DB만 써요.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { BG_STALE_MS } from '../src/tasks/claudeRuns.ts';
import { RUNS_TAIL_BYTES } from '../src/tasks/claudeTasks.ts';
import { applyCodexRunRecord, codexRunningCount, codexRunsOf, execLiterals, newCodexRunsState, scriptOf } from '../src/tasks/codexRuns.ts';
import { createCodexTaskCollector } from '../src/tasks/codexTasks.ts';
import { tempDir } from './helpers.ts';

const T0 = Date.parse('2026-12-06T00:00:00.000Z');
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const PS = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';

const rec = (type: string, payload: Record<string, unknown>, s: number) => ({ timestamp: at(s), type, payload });
/** exec 도구 호출 — 스크립트 안에서 exec_command를 cmd마다 한 번씩 */
const jsInput = (...cmds: string[]) => cmds.map((c) => `const r = await tools.exec_command(${JSON.stringify({ cmd: c, shell: 'powershell', yield_time_ms: 10000 })}); text(r.output);`).join('\n');
const execCall = (callId: string, s: number, input: string) => rec('response_item', { type: 'custom_tool_call', name: 'exec', call_id: callId, status: 'completed', input }, s);
const execOut = (callId: string, s: number) => rec('response_item', { type: 'custom_tool_call_output', call_id: callId, output: [{ type: 'input_text', text: 'SECRET-OUTPUT' }] }, s);
function cmdItem(id: string, s: number, script: string, o: { status?: string; exit?: number; dur?: number; parsed?: unknown[] } = {}) {
  const dur = o.dur ?? 2;
  return rec(
    'event_msg',
    {
      type: 'item_completed',
      thread_id: 'th',
      turn_id: 'tu',
      item: {
        type: 'CommandExecution',
        id,
        process_id: '7',
        command: [PS, '-Command', script],
        cwd: 'file:///C:/w',
        parsed_cmd: o.parsed ?? [{ type: 'unknown', cmd: script }],
        source: 'unified_exec_startup',
        status: o.status ?? 'completed',
        aggregated_output: 'SECRET-OUTPUT',
        exit_code: o.exit ?? 0,
        duration: { secs: dur, nanos: 0 },
      },
      started_at_ms: T0 + (s - dur) * 1000,
      completed_at_ms: T0 + s * 1000,
    },
    s,
  );
}
const ev = (type: string, s: number) => rec('event_msg', { type, turn_id: 'tu' }, s);
const jl = (...recs: unknown[]) => recs.map((r) => `${JSON.stringify(r)}\n`).join('');

test('scriptOf: shell-wrapped argv gives the script, plain argv is joined, strings pass through', () => {
  assert.equal(scriptOf([PS, '-NoProfile', '-Command', 'Get-Date']), 'Get-Date');
  assert.equal(scriptOf(['bash', '-lc', 'ls -la']), 'ls -la');
  assert.equal(scriptOf(['cmd.exe', '/c', 'dir']), 'dir');
  assert.equal(scriptOf(['git', 'commit', '-m', 'two words']), 'git commit -m "two words"');
  assert.equal(scriptOf('echo hi'), 'echo hi');
  assert.equal(scriptOf([1, 2]), undefined);
  assert.equal(scriptOf(''), undefined);
});

test('execLiterals: cmd strings in several quoting styles; masked first line only', () => {
  const input = [
    `await tools.exec_command({"cmd":"Get-Date\\nsecond line"});`,
    `await tools.exec_command({cmd: 'git status', workdir: 'C:/w'});`,
    'await tools.exec_command({ cmd: `npm test -- --token abcdefghijklmnop` });',
    `const c = 'x'; await tools.exec_command({cmd: c});`,
  ].join('\n');
  const lits = execLiterals(input);
  assert.deepEqual(
    lits.map((l) => l.label),
    ['Get-Date', 'git status', 'npm test -- --token •••'],
  );
});

test('current format: CommandExecution items become runs titled by the command first line, never output or secrets', () => {
  const st = newCodexRunsState();
  // 가짜 토큰 — 공개판 비밀 검사에 걸리지 않게 조각을 이어 만들어요
  const secret = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_');
  for (const r of [
    ev('task_started', 0),
    execCall('call-1', 1, jsInput('Get-Date -Format "yyyy-MM-dd"', `git push https://user:${secret}@host/repo`)),
    cmdItem('exec-a', 3, 'Get-Date -Format "yyyy-MM-dd"'),
    cmdItem('exec-b', 6, `git push https://user:${secret}@host/repo\nmore`, { status: 'failed', exit: 1 }),
    execOut('call-1', 7),
    // parsed_cmd가 둘이면 command 배열의 스크립트로
    execCall('call-2', 8, jsInput('a; b')),
    cmdItem('exec-c', 10, 'Write-Output a; Write-Output b', { parsed: [{ type: 'unknown', cmd: 'x' }, { type: 'unknown', cmd: 'y' }], exit: 3, status: 'completed' }),
    execOut('call-2', 11),
    ev('task_complete', 12),
  ]) {
    applyCodexRunRecord(st, r);
  }
  const runs = codexRunsOf(st, T0 + 60_000, T0 - 3600_000);
  const by = Object.fromEntries(runs.map((r) => [r.id, r]));
  assert.deepEqual(Object.keys(by).sort(), ['exec-a', 'exec-b', 'exec-c']);
  assert.equal(by['exec-a']!.label, 'Get-Date -Format "yyyy-MM-dd"');
  assert.equal(by['exec-a']!.status, 'done');
  assert.equal(by['exec-a']!.tool, 'exec');
  assert.equal(by['exec-a']!.background, false);
  assert.equal(by['exec-a']!.command, undefined, 'command omitted when it equals the label');
  assert.equal(by['exec-a']!.startedAt, at(1));
  assert.equal(by['exec-a']!.endedAt, at(3));
  assert.equal(by['exec-b']!.status, 'failed');
  assert.equal(by['exec-b']!.label, 'git push https://•••@host/repo');
  assert.equal(by['exec-c']!.status, 'failed', 'non-zero exit is failed');
  assert.equal(by['exec-c']!.label, 'Write-Output a; Write-Output b');
  const json = JSON.stringify(runs);
  assert.ok(!json.includes('SECRET-OUTPUT') && !json.includes(secret) && !json.includes('more'));
  assert.equal(codexRunningCount(st, T0 + 60_000), 0);
});

test('a pending exec call shows one running run that follows the script, disappears on output, goes stale at turn end', () => {
  const st = newCodexRunsState();
  applyCodexRunRecord(st, ev('task_started', 0));
  applyCodexRunRecord(st, execCall('call-1', 1, jsInput('npm run build', 'npm test')));
  // apply_patch만 부르는 exec는 명령이 아니에요
  applyCodexRunRecord(st, execCall('call-p', 1, 'await tools.apply_patch("*** Begin Patch secret");'));
  let runs = codexRunsOf(st, T0 + 5_000, 0);
  assert.equal(runs.length, 1);
  assert.deepEqual([runs[0]!.id, runs[0]!.label, runs[0]!.status, runs[0]!.startedAt], ['call-1', 'npm run build', 'running', at(1)]);
  assert.equal(codexRunningCount(st, T0 + 5_000), 1);
  // 첫 명령이 끝나면 자리 표시 줄은 다음 명령으로
  applyCodexRunRecord(st, cmdItem('exec-1', 4, 'npm run build'));
  runs = codexRunsOf(st, T0 + 5_000, 0);
  assert.deepEqual(runs.map((r) => [r.id, r.label, r.status]), [['call-1', 'npm test', 'running'], ['exec-1', 'npm run build', 'done']]);
  applyCodexRunRecord(st, cmdItem('exec-2', 6, 'npm test'));
  applyCodexRunRecord(st, execOut('call-1', 7));
  applyCodexRunRecord(st, execOut('call-p', 7));
  runs = codexRunsOf(st, T0 + 8_000, 0);
  assert.deepEqual(runs.map((r) => r.id).sort(), ['exec-1', 'exec-2']);

  // 출력 없이 턴이 끝나면 stale(task_complete · turn_aborted · 다음 task_started)
  for (const end of ['task_complete', 'turn_aborted', 'task_started']) {
    const s2 = newCodexRunsState();
    applyCodexRunRecord(s2, execCall('call-x', 1, jsInput('long job')));
    applyCodexRunRecord(s2, ev(end, 5));
    const [r] = codexRunsOf(s2, T0 + 6_000, 0);
    assert.deepEqual([r!.label, r!.status, r!.endedAt], ['long job', 'stale', undefined], end);
    // 늦게 온 출력이면 그 줄은 없애요
    applyCodexRunRecord(s2, execOut('call-x', 9));
    assert.equal(codexRunsOf(s2, T0 + 10_000, 0).length, 0);
  }

  // 12시간 상한
  const s3 = newCodexRunsState();
  applyCodexRunRecord(s3, execCall('call-y', 0, `await tools.exec_command({cmd: c});`));
  assert.equal(codexRunsOf(s3, T0 + 1000, 0)[0]!.label, 'exec', 'no literal → tool name');
  assert.equal(codexRunsOf(s3, T0 + BG_STALE_MS + 1000, 0)[0]!.status, 'stale');
});

test('item_started (if a Codex build writes it) is a running run of its own and hides the placeholder', () => {
  const st = newCodexRunsState();
  applyCodexRunRecord(st, execCall('call-1', 1, jsInput('sleep 100')));
  const started = cmdItem('exec-1', 2, 'sleep 100');
  (started.payload as Record<string, unknown>).type = 'item_started';
  applyCodexRunRecord(st, started);
  let runs = codexRunsOf(st, T0 + 3_000, 0);
  assert.deepEqual(runs.map((r) => [r.id, r.status]), [['exec-1', 'running']]);
  applyCodexRunRecord(st, cmdItem('exec-1', 9, 'sleep 100', { dur: 7 }));
  applyCodexRunRecord(st, execOut('call-1', 10));
  runs = codexRunsOf(st, T0 + 11_000, 0);
  assert.deepEqual(runs.map((r) => [r.id, r.status]), [['exec-1', 'done']]);
});

test('older Codex formats: function_call shell* / local_shell_call / exec_command_begin·end, justification as label', () => {
  const st = newCodexRunsState();
  const fc = (callId: string, name: string, args: unknown, s: number) =>
    rec('response_item', { type: 'function_call', name, call_id: callId, arguments: JSON.stringify(args) }, s);
  const fo = (callId: string, output: unknown, s: number) => rec('response_item', { type: 'function_call_output', call_id: callId, output }, s);
  for (const r of [
    fc('c1', 'shell', { command: ['bash', '-lc', 'cargo test --all'], workdir: '/w', justification: 'Run the test suite' }, 1),
    fo('c1', 'Exit code: 1\nWall time: 3s\nOutput:\nSECRET-OUTPUT', 4),
    fc('c2', 'shell_command', { command: 'Get-ChildItem -Force', workdir: 'C:/w' }, 5),
    fo('c2', JSON.stringify({ output: 'SECRET-OUTPUT', metadata: { exit_code: 0, duration_seconds: 0.2 } }), 6),
    rec('response_item', { type: 'local_shell_call', call_id: 'c3', status: 'completed', action: { type: 'exec', command: ['ls', '-la'] } }, 7),
    fo('c3', { output: 'SECRET-OUTPUT', metadata: { exit_code: 2 } }, 8),
    // 같은 call_id의 function_call + exec_command_begin은 한 줄
    fc('c4', 'exec_command', { cmd: 'python -m pytest' }, 9),
    rec('event_msg', { type: 'exec_command_begin', call_id: 'c4', command: ['bash', '-lc', 'python -m pytest'], cwd: '/w' }, 9),
    rec('event_msg', { type: 'exec_command_end', call_id: 'c4', exit_code: 0, stdout: 'SECRET-OUTPUT' }, 12),
    fo('c4', 'Process exited with code 0', 12),
    // 끝 없이 턴이 끝난 것
    rec('event_msg', { type: 'exec_command_begin', call_id: 'c5', command: ['bash', '-lc', 'make'], cwd: '/w' }, 13),
    ev('turn_aborted', 14),
  ]) {
    applyCodexRunRecord(st, r);
  }
  const runs = codexRunsOf(st, T0 + 60_000, 0);
  const by = Object.fromEntries(runs.map((r) => [r.id, r]));
  assert.deepEqual(Object.keys(by).sort(), ['c1', 'c2', 'c3', 'c4', 'c5']);
  assert.deepEqual([by.c1!.label, by.c1!.command, by.c1!.status, by.c1!.endedAt], ['Run the test suite', 'cargo test --all', 'failed', at(4)]);
  assert.deepEqual([by.c2!.label, by.c2!.command, by.c2!.status], ['Get-ChildItem -Force', undefined, 'done']);
  assert.deepEqual([by.c3!.label, by.c3!.status], ['ls -la', 'failed']);
  assert.deepEqual([by.c4!.label, by.c4!.status, by.c4!.endedAt], ['python -m pytest', 'done', at(12)]);
  assert.deepEqual([by.c5!.label, by.c5!.status], ['make', 'stale']);
  assert.ok(!JSON.stringify(runs).includes('SECRET-OUTPUT'));
});

test('agent CLI commands become «작업» blocks (calls only), split from plain runs; onlyCli keeps blocks only', () => {
  const st = newCodexRunsState();
  const prompt = 'secret prompt text';
  applyCodexRunRecord(st, execCall('call-1', 1, jsInput(`codex exec -m gpt-6-astra -c model_reasoning_effort=xhigh "${prompt}"`, 'git status')));
  let cli = codexRunsOf(st, T0 + 2_000, 0, 'cli');
  assert.deepEqual(cli.map((r) => [r.id, r.status, r.calls]), [['call-1', 'running', [{ cli: 'codex', model: 'gpt-6-astra', effort: 'xhigh' }]]]);
  assert.equal(codexRunsOf(st, T0 + 2_000, 0, 'plain').length, 0);
  applyCodexRunRecord(st, cmdItem('exec-1', 5, `codex exec -m gpt-6-astra -c model_reasoning_effort=xhigh "${prompt}"`));
  // 다음 명령(보통 명령)으로 넘어가요
  assert.deepEqual(codexRunsOf(st, T0 + 6_000, 0, 'plain').map((r) => [r.id, r.label]), [['call-1', 'git status']]);
  cli = codexRunsOf(st, T0 + 6_000, 0, 'cli');
  assert.deepEqual(cli.map((r) => [r.id, r.status]), [['exec-1', 'done']]);
  assert.equal(codexRunningCount(st, T0 + 6_000, 'cli'), 0);
  assert.equal(codexRunningCount(st, T0 + 6_000, 'plain'), 1);

  const only = newCodexRunsState(true);
  applyCodexRunRecord(only, cmdItem('exec-p', 2, 'npm test'));
  applyCodexRunRecord(only, cmdItem('exec-c', 3, 'claude -p --model haiku "x"'));
  applyCodexRunRecord(only, execCall('call-2', 4, jsInput('npm run lint')));
  assert.deepEqual(codexRunsOf(only, T0 + 5_000, 0, 'all').map((r) => r.id), ['exec-c']);
});

// ---- 수집기

const ROOT = '01a30000-0000-7000-8000-000000000001';
const LONE = '01a30000-0000-7000-8000-000000000002';
const CHILD = '01a30000-0000-7000-8000-000000000003';
const QUIET = '01a30000-0000-7000-8000-000000000004';
const NOW = T0 + 3600_000;
const atNow = (s: number) => NOW - 600_000 + s * 1000;

function buildHome(dir: string) {
  const home = join(dir, 'codex');
  const sessions = join(home, 'sessions');
  mkdirSync(sessions, { recursive: true });
  const rollout = (id: string) => join(sessions, `rollout-${id}.jsonl`);
  const d = new DatabaseSync(join(home, 'state_5.sqlite'));
  d.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, source TEXT NOT NULL, cwd TEXT NOT NULL, title TEXT NOT NULL,
    tokens_used INTEGER NOT NULL DEFAULT 0, agent_nickname TEXT, created_at_ms INTEGER, updated_at_ms INTEGER, archived INTEGER NOT NULL DEFAULT 0)`);
  d.exec('CREATE TABLE thread_spawn_edges (parent_thread_id TEXT NOT NULL, child_thread_id TEXT NOT NULL PRIMARY KEY, status TEXT NOT NULL)');
  const ins = d.prepare('INSERT INTO threads (id, rollout_path, source, cwd, title, agent_nickname, created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?,?)');
  ins.run(ROOT, rollout(ROOT), 'vscode', 'C:\\w', 'Root thread', null, atNow(0), atNow(100));
  ins.run(LONE, rollout(LONE), 'exec', 'C:\\w2', 'x'.repeat(5000), null, atNow(0), atNow(200));
  ins.run(CHILD, rollout(CHILD), 'vscode', 'C:\\w', 'child', 'Kepler', atNow(0), atNow(300));
  ins.run(QUIET, rollout(QUIET), 'cli', 'C:\\w3', 'Quiet', null, atNow(0), atNow(100));
  d.prepare("INSERT INTO thread_spawn_edges VALUES (?, ?, 'open')").run(ROOT, CHILD);
  d.close();
  // ROOT: 하위 스레드 + 보통 명령 + 실행 중인 exec 호출
  writeFileSync(rollout(ROOT), jl(ev('task_started', 0), execCall('r-1', 1, jsInput('npm ci')), cmdItem('exec-r1', 3, 'npm ci'), execOut('r-1', 3)));
  // LONE: 하위 스레드 없이 명령만 — 에이전트 CLI 블록 하나와 보통 명령 하나
  writeFileSync(rollout(LONE), jl(ev('task_started', 0), cmdItem('exec-l1', 2, 'claude -p --model haiku "do it"'), cmdItem('exec-l2', 3, 'git log -1')));
  // CHILD: 하위 스레드가 띄운 에이전트 CLI(아직 출력 없음) + 보통 명령
  writeFileSync(rollout(CHILD), jl(ev('task_started', 0), cmdItem('exec-c1', 2, 'dir'), execCall('c-1', 4, jsInput('agy -p "review"'))));
  // QUIET: 명령이 하나도 없어요
  writeFileSync(rollout(QUIET), jl(ev('task_started', 0)));
  return { home, rollout };
}

test('collector: session-scoped request carries the root thread runs (also for a thread with no sub-threads); hub list only CLI blocks', async () => {
  const { dir, cleanup } = tempDir('m42d-cxruns-');
  try {
    const { home, rollout } = buildHome(dir);
    const c = createCodexTaskCollector({ codexHome: home, now: () => NOW });

    // 세션 하나(+cliRuns, 에이전트 창과 같은 요청): 본 스레드 명령 모두 + 하위 스레드 블록
    let [s] = await c.collect({ sessionId: ROOT, cliRuns: true });
    assert.equal(s!.sessionId, ROOT);
    assert.equal(s!.title, 'Root thread');
    assert.equal(s!.running, 1, 'agents only (the child)');
    assert.equal(s!.cliRunning, 1, 'the child agy block');
    const runs = s!.runs!;
    assert.deepEqual(runs.filter((r) => !r.calls).map((r) => [r.id, r.label, r.status]), [['exec-r1', 'npm ci', 'done']]);
    const block = runs.find((r) => r.calls)!;
    assert.deepEqual([block.id, block.status, block.calls![0]!.cli, block.origin], ['c-1', 'running', 'agy', { agentId: CHILD, label: 'Kepler · child' }]);
    assert.ok(!runs.some((r) => r.id === 'exec-c1'), 'plain commands of a sub-thread are not listed');

    // 옛 확장(include 없음): 본 스레드 명령만
    [s] = await c.collect({ sessionId: ROOT });
    assert.deepEqual(s!.runs!.map((r) => r.id), ['exec-r1']);
    assert.equal(s!.cliRunning, undefined);

    // 하위 스레드가 없는 스레드도 세션 하나 요청이면 나와요
    [s] = await c.collect({ sessionId: LONE, cliRuns: true });
    assert.equal(s!.sessionId, LONE);
    assert.deepEqual(s!.subagents, []);
    assert.equal(s!.running, 0);
    assert.equal(s!.title!.length <= 200, true, 'title read as a prefix');
    assert.deepEqual(s!.runs!.map((r) => [r.id, r.calls ? 'cli' : 'plain']).sort(), [['exec-l1', 'cli'], ['exec-l2', 'plain']]);
    // 명령이 없는 스레드, 하위 스레드 id, 모르는 id는 없음
    assert.deepEqual(await c.collect({ sessionId: QUIET, cliRuns: true }), []);
    assert.deepEqual(await c.collect({ sessionId: CHILD, cliRuns: true }), []);
    assert.deepEqual(await c.collect({ sessionId: 'nope', cliRuns: true }), []);

    // 전체 목록(include 없음): 예전 모양 그대로 — 하위 스레드가 있는 세션만, 명령 없음
    let all = await c.collect({});
    assert.deepEqual(all.map((x) => x.sessionId), [ROOT]);
    assert.equal(all[0]!.runs, undefined);
    // 전체 목록 + cliRuns: 블록만, 블록만 있는 스레드(LONE)도
    all = await c.collect({ cliRuns: true });
    const by = Object.fromEntries(all.map((x) => [x.sessionId, x]));
    assert.deepEqual(Object.keys(by).sort(), [ROOT, LONE].sort());
    assert.deepEqual(by[ROOT]!.runs!.map((r) => r.id), ['c-1']);
    assert.deepEqual(by[LONE]!.runs!.map((r) => r.id), ['exec-l1']);
    assert.equal(by[LONE]!.cliRunning, 0);
    assert.ok(!JSON.stringify(all).includes('SECRET-OUTPUT'));

    // 하위 스레드가 끝나면(task_complete) 끝 기록 없는 블록은 stale
    appendFileSync(rollout(CHILD), jl(ev('task_complete', 9)));
    [s] = await c.collect({ sessionId: ROOT, cliRuns: true });
    const b2 = s!.runs!.find((r) => r.id === 'c-1')!;
    assert.equal(b2.status, 'stale');
    assert.equal(s!.cliRunning, 0);
  } finally {
    cleanup();
  }
});

test('collector: fingerprint follows new commands and the running→stale edge; first read only the last RUNS_TAIL_BYTES', async () => {
  const { dir, cleanup } = tempDir('m42d-cxruns2-');
  try {
    const { home, rollout } = buildHome(dir);
    let now = NOW;
    const c = createCodexTaskCollector({ codexHome: home, now: () => now });
    await c.collect({ sessionId: LONE, cliRuns: true });
    const a = await c.fingerprint();
    assert.equal(await c.fingerprint(), a, 'stable');
    appendFileSync(rollout(LONE), jl(execCall('l-9', 300, jsInput('npm run long'))));
    const b = await c.fingerprint();
    assert.notEqual(b, a, 'a new command is a change');
    let [s] = await c.collect({ sessionId: LONE, cliRuns: true });
    assert.equal(s!.runs!.find((r) => r.id === 'l-9')!.status, 'running');
    const b2 = await c.fingerprint();
    now = NOW + BG_STALE_MS + 1000;
    assert.notEqual(await c.fingerprint(), b2, 'running → stale by time alone');

    // 큰 rollout: 끝 RUNS_TAIL_BYTES보다 앞의 명령은 처음 읽기에 없어요
    const big = rollout(QUIET);
    const filler = `${JSON.stringify({ timestamp: at(0), type: 'response_item', payload: { type: 'reasoning', text: 'y'.repeat(64 * 1024) } })}\n`;
    writeFileSync(big, jl(cmdItem('exec-early', 1, 'early')) + filler.repeat(Math.ceil(RUNS_TAIL_BYTES / filler.length) + 1) + jl(cmdItem('exec-late', 2, 'late')));
    const c2 = createCodexTaskCollector({ codexHome: home, now: () => NOW });
    [s] = await c2.collect({ sessionId: QUIET });
    assert.deepEqual(s!.runs!.map((r) => r.id), ['exec-late']);
    assert.equal(c2.cachedRunFiles, 1);
  } finally {
    cleanup();
  }
});

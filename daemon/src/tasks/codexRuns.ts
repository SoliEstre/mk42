// Codex 스레드의 터미널 명령(«실행» 보기) — rollout(~/.codex/sessions/…/rollout-*.jsonl)에서 명령과 그 끝을 모아요(읽기 전용).
// Codex는 명령에 설명을 붙이지 않아요 — 제목은 명령 첫 줄(commandHeadline: 비밀처럼 보이는 값은 가리고 잘라요). 명령 전문·출력은 싣지 않아요.
//
// 지금 모양(2026-12 실측): 모델이 exec 도구(custom_tool_call name 'exec')로 JS 스크립트를 보내고 그 안에서 tools.exec_command({cmd}) 를 불러요.
//   - 끝난 명령마다 event_msg item_completed {item:{type:'CommandExecution', id, command, parsed_cmd, status, exit_code, …}, started_at_ms, completed_at_ms}.
//     이게 «실행»의 한 줄이에요. aggregated_output(출력)은 보지도 남기지도 않아요.
//   - 명령 시작 기록(item_started)은 없어요 — 그래서 출력(custom_tool_call_output)이 아직 없는 exec 호출 하나를 «실행 중» 한 줄로 보여 줘요.
//     제목은 스크립트 속 cmd 문자열(몇 번째 명령이 끝났는지 세어 다음 것). 출력이 오면 그 줄은 없애요(끝난 명령은 CommandExecution으로 이미 있어요).
//   - 출력 없이 턴이 끝나면(task_complete·turn_aborted, 다음 task_started) stale. 그 밖에는 12시간 지나면 stale(claudeRuns BG_STALE_MS).
// 옛 모양(다른 PC — 합성 줄로 시험): function_call shell·shell_command·exec_command·container.exec(+ function_call_output),
//   local_shell_call, event_msg exec_command_begin/exec_command_end. justification이 있으면 그게 제목이고 명령 첫 줄은 command로.
// background는 늘 false예요 — yield로 돌려받은 뒤에도 도는 프로세스인지 rollout만으로는 믿을 만하게 가를 수 없어요(출력이 오면 끝으로 봐요).
// 에이전트 CLI(claude·codex·grok·agy)를 띄운 명령은 명령어 자리만 판별해(agentCli.ts) 호출 목록만 남겨요 — «작업»의 블록이 되고 «실행»에서 빠져요.
import type { AgentCliCall, BackgroundRun, BackgroundTaskStatus } from '@mark42/protocol';
import { detectAgentCliCalls } from './agentCli.ts';
import { BG_STALE_MS, RUNS_PER_SESSION, sortRuns, type RunKind } from './claudeRuns.ts';
import { clipText, commandHeadline, iso, isoOf, isRec, num, str } from './common.ts';

/** 지금 모양의 도구 이름(제목이 없을 때도 이걸로) */
export const CODEX_RUN_TOOL = 'exec';
/** 옛 모양의 명령 도구(function_call name) */
const LEGACY_FNS = new Set(['shell', 'shell_command', 'exec_command', 'container.exec', 'local_shell']);
/** 턴 경계 — 출력 없이 남은 호출은 여기서 stale */
const TURN_EVENTS = new Set(['task_started', 'task_complete', 'turn_aborted']);
/** 셸 실행 파일(명령 배열의 맨 앞) — 그다음 스크립트 플래그 뒤가 스크립트 본문 */
const SHELL_EXE = /^(?:bash|sh|zsh|dash|ksh|fish|pwsh|powershell|cmd)(?:\.exe)?$/i;
const SCRIPT_FLAGS = new Set(['-c', '-lc', '-ic', '-lic', '-command', '/c', '/k']);
/** exec 스크립트 속 cmd 문자열(cmd: "…", "cmd": "…", cmd: '…', cmd: `…`) */
const CMD_LITERAL = /\bcmd["']?\s*:\s*("(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|`(?:[^`\\]|\\[\s\S])*`)/g;
/** exec 스크립트에서 cmd를 찾는 범위·개수 상한 */
const SCRIPT_SCAN_MAX = 256 * 1024;
const LITERALS_MAX = 16;
/** 들고 있는 명령 수 상한 — 넘으면 오래전에 끝난 것부터 버려요 */
const RUNS_KEEP = 200;

interface CodexRunRec {
  id: string;
  label: string;
  tool: string;
  command?: string;
  startedAt: string;
  endedAt?: string;
  outcome?: 'done' | 'failed';
  /** 끝 기록 없이 턴이 끝났어요 */
  stale?: boolean;
  /** 시작 기록으로 만든 줄이라 끝 기록을 기다려요(옛 모양의 호출 id, item_started) — 지금 모양의 CommandExecution은 끝난 채로 와요 */
  awaitsEnd?: boolean;
  calls?: AgentCliCall[];
}

/** exec 스크립트 속 명령 하나 — 화면용 첫 줄과 에이전트 CLI 호출만(명령 전문은 버려요) */
interface Literal {
  label: string;
  calls?: AgentCliCall[];
}

/** 출력이 아직 없는 exec 호출 */
interface OpenCall {
  id: string;
  startedAt: string;
  literals: Literal[];
  /** 이 호출 안에서 끝난 명령 수(다음 명령의 제목을 고르려고) */
  completed: number;
  /** item_started로 따로 보이는 실행 중 명령 수(있으면 자리 표시 줄은 숨겨요 — 그 명령이 직접 보여요) */
  live: number;
}

export interface CodexRunsState {
  runs: Map<string, CodexRunRec>;
  /** 출력이 아직 없는 exec 호출(call_id → 호출) — 넣은 순서 */
  open: Map<string, OpenCall>;
  /** item_started로 시작한 명령 id → 그때 열려 있던 exec 호출 id */
  liveOf: Map<string, string>;
  /** 에이전트 CLI 블록만 들고 있어요(하위 스레드 — 그 밖의 명령은 «실행»에 싣지 않아요) */
  onlyCli: boolean;
}

export function newCodexRunsState(onlyCli = false): CodexRunsState {
  return { runs: new Map(), open: new Map(), liveOf: new Map(), onlyCli };
}

/** 명령의 에이전트 CLI 호출 — 판별기는 던지지 않지만 여기서도 감싸요(명령 글이 로그로 새지 않게 오류는 버려요) */
function callsOf(command: string | undefined): AgentCliCall[] | undefined {
  if (!command) return undefined;
  try {
    const calls = detectAgentCliCalls(command);
    return calls.length ? calls : undefined;
  } catch {
    return undefined;
  }
}

function quoteArg(a: string): string {
  return a === '' || /[\s"'`]/.test(a) ? JSON.stringify(a) : a;
}

/**
 * 명령(문자열 또는 [실행 파일, …인자])의 스크립트 본문 — 셸로 감싼 것(powershell -Command <스크립트>, bash -lc <스크립트>)은 스크립트만,
 * 아니면 인자를 이어 붙여요. 모르는 모양이면 undefined
 */
export function scriptOf(command: unknown): string | undefined {
  if (typeof command === 'string') return command.length > 0 ? command : undefined;
  if (!Array.isArray(command) || command.length === 0 || !command.every((x) => typeof x === 'string')) return undefined;
  const argv = command as string[];
  const exe = (argv[0]!.replace(/^["']|["']$/g, '').split(/[\\/]/).pop() ?? '').trim();
  if (SHELL_EXE.test(exe)) {
    const i = argv.findIndex((a, k) => k > 0 && SCRIPT_FLAGS.has(a.toLowerCase()));
    if (i > 0 && i + 1 < argv.length) return argv.slice(i + 1).join(' ');
  }
  return argv.map(quoteArg).join(' ');
}

function unquote(lit: string): string {
  if (lit.startsWith('"')) {
    try {
      const v: unknown = JSON.parse(lit);
      if (typeof v === 'string') return v;
    } catch {
      // 아래로
    }
  }
  return lit.slice(1, -1).replace(/\\([\s\S])/g, (_m, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c === 'r' ? '\r' : c));
}

/** exec 스크립트 속 exec_command의 cmd 문자열들 — 첫 줄(가린 것)과 에이전트 CLI 호출만 남겨요 */
export function execLiterals(input: string): Literal[] {
  const src = input.length > SCRIPT_SCAN_MAX ? input.slice(0, SCRIPT_SCAN_MAX) : input;
  const out: Literal[] = [];
  for (const m of src.matchAll(CMD_LITERAL)) {
    const cmd = unquote(m[1]!);
    const label = commandHeadline(cmd);
    if (!label) continue;
    const lit: Literal = { label };
    const calls = callsOf(cmd);
    if (calls) lit.calls = calls;
    out.push(lit);
    if (out.length >= LITERALS_MAX) break;
  }
  return out;
}

/** 이 exec 스크립트가 명령을 돌리는지(apply_patch·web 같은 다른 도구만 부르면 «실행»이 아니에요) */
function runsCommands(input: string): boolean {
  return input.includes('exec_command');
}

/** 열린 exec 호출의 지금 명령(끝난 수만큼 넘긴 다음 것, 넘치면 마지막 것 — 반복문 안의 명령) */
function currentLiteral(c: OpenCall): Literal | undefined {
  return c.literals[c.completed] ?? c.literals[c.literals.length - 1];
}

function lastOpen(st: CodexRunsState): OpenCall | undefined {
  let last: OpenCall | undefined;
  for (const c of st.open.values()) last = c;
  return last;
}

/** 출력 없이 턴이 끝났어요 — 열린 호출은 stale 한 줄로, 옛 모양의 끝나지 않은 명령은 stale로 */
function closeTurn(st: CodexRunsState): void {
  for (const c of st.open.values()) {
    if (c.live > 0) continue; // 따로 보이는 명령이 stale로 넘어가요
    const lit = currentLiteral(c);
    if (st.onlyCli && !lit?.calls) continue;
    const rec: CodexRunRec = { id: c.id, label: lit?.label ?? CODEX_RUN_TOOL, tool: CODEX_RUN_TOOL, startedAt: c.startedAt, stale: true };
    if (lit?.calls) rec.calls = lit.calls;
    st.runs.set(c.id, rec);
  }
  st.open.clear();
  st.liveOf.clear();
  for (const r of st.runs.values()) if (r.endedAt === undefined && !r.stale) r.stale = true;
}

function outcomeOfItem(item: Record<string, unknown>): 'done' | 'failed' {
  const status = str(item.status);
  const code = num(item.exit_code);
  if (status === 'failed' || status === 'declined') return 'failed';
  if (code !== undefined && code !== 0) return 'failed';
  return status === 'completed' || status === undefined || code === 0 ? 'done' : 'failed';
}

/** CommandExecution → 제목 스크립트(parsed_cmd가 하나면 그 cmd)와 판별용 전문 */
function itemScripts(item: Record<string, unknown>): { title?: string; full?: string } {
  const full = scriptOf(item.command);
  const parsed = Array.isArray(item.parsed_cmd) ? item.parsed_cmd : [];
  const one = parsed.length === 1 && isRec(parsed[0]) ? str(parsed[0].cmd) : undefined;
  return { title: one ?? full, full: full ?? one };
}

/** CommandExecution 시작·끝(item_started·item_completed) */
function applyItem(st: CodexRunsState, p: Record<string, unknown>, ts: string | undefined, completed: boolean): void {
  const item = p.item as Record<string, unknown>;
  const rawId = str(item.id);
  if (!rawId) return;
  const id = clipText(rawId, 128);
  const startedMs = num(p.started_at_ms);
  const endedMs = num(p.completed_at_ms);
  const startedAt = startedMs !== undefined ? iso(startedMs) : ts;
  const owner = st.liveOf.get(rawId);
  if (!completed) {
    if (!startedAt || st.runs.has(id)) return;
    const { title, full } = itemScripts(item);
    const calls = callsOf(full);
    // 열린 exec 호출 안에서 따로 보이는 명령이에요 — 자리 표시 줄은 숨겨요
    const c = lastOpen(st);
    if (c) {
      c.live++;
      st.liveOf.set(rawId, c.id);
    }
    if (st.onlyCli && !calls) return;
    const rec: CodexRunRec = { id, label: (title && commandHeadline(title)) || CODEX_RUN_TOOL, tool: CODEX_RUN_TOOL, startedAt, awaitsEnd: true };
    if (calls) rec.calls = calls;
    st.runs.set(id, rec);
    return;
  }
  // 끝난 명령 — 열린 exec 호출의 «끝난 수»를 늘려 다음 명령으로 넘겨요
  if (owner !== undefined) {
    st.liveOf.delete(rawId);
    const c = st.open.get(owner);
    if (c) {
      c.live = Math.max(0, c.live - 1);
      c.completed++;
    }
  } else {
    const c = lastOpen(st);
    if (c) c.completed++;
  }
  const endedAt = endedMs !== undefined ? iso(endedMs) : ts;
  const prev = st.runs.get(id);
  const { title, full } = itemScripts(item);
  const calls = callsOf(full);
  const label = (title && commandHeadline(title)) || CODEX_RUN_TOOL;
  if (!prev) {
    // 같은 명령을 옛 모양(function_call)으로도 들고 있으면 그걸 이것으로 바꿔요(두 번 보이지 않게)
    for (const [k, r] of st.runs) {
      if (r.awaitsEnd && r.endedAt === undefined && (r.command ?? r.label) === label) {
        st.runs.delete(k);
        break;
      }
    }
  }
  const start = startedAt ?? prev?.startedAt ?? endedAt;
  if (!start || !endedAt) return;
  if (st.onlyCli && !calls) {
    st.runs.delete(id);
    return;
  }
  const rec: CodexRunRec = { id, label, tool: CODEX_RUN_TOOL, startedAt: start, endedAt, outcome: outcomeOfItem(item) };
  if (calls) rec.calls = calls;
  st.runs.set(id, rec);
}

function argsOf(v: unknown): Record<string, unknown> | undefined {
  if (isRec(v)) return v;
  if (typeof v !== 'string' || !v.startsWith('{')) return undefined;
  try {
    const o: unknown = JSON.parse(v);
    return isRec(o) ? o : undefined;
  } catch {
    return undefined;
  }
}

/** 옛 모양의 명령 시작(function_call·local_shell_call·exec_command_begin) */
function startLegacy(st: CodexRunsState, callId: string | undefined, command: unknown, justification: string | undefined, ts: string | undefined): void {
  if (!callId || !ts) return;
  const id = clipText(callId, 128);
  if (st.runs.has(id)) return;
  const script = scriptOf(command);
  const calls = callsOf(script);
  if (st.onlyCli && !calls) return;
  const head = script ? commandHeadline(script) : undefined;
  const desc = justification ? clipText(justification, 120) : '';
  const rec: CodexRunRec = { id, label: desc || head || CODEX_RUN_TOOL, tool: CODEX_RUN_TOOL, startedAt: ts, awaitsEnd: true };
  if (desc && head && head !== desc) rec.command = head;
  if (calls) rec.calls = calls;
  st.runs.set(id, rec);
}

function endLegacy(st: CodexRunsState, callId: string | undefined, ts: string | undefined, outcome: 'done' | 'failed'): void {
  if (!callId || !ts) return;
  const r = st.runs.get(clipText(callId, 128));
  if (!r || !r.awaitsEnd || r.endedAt !== undefined) return;
  r.endedAt = ts;
  r.outcome = outcome;
  delete r.stale;
}

/** 옛 모양 출력 → 끝(종료 코드만 봐요 — 출력 글은 남기지 않아요) */
function outcomeOfOutput(output: unknown): 'done' | 'failed' {
  if (isRec(output)) {
    if (output.success === false) return 'failed';
    const meta = isRec(output.metadata) ? output.metadata : undefined;
    const code = num(meta?.exit_code);
    return code !== undefined && code !== 0 ? 'failed' : 'done';
  }
  if (typeof output !== 'string') return 'done';
  const head = output.slice(0, 512);
  const m = /(?:^|\n)\s*(?:Exit code:|Process exited with code)\s*(-?\d+)/.exec(head);
  if (m) return Number(m[1]) === 0 ? 'done' : 'failed';
  if (output.startsWith('{')) {
    const o = argsOf(output);
    if (o) return outcomeOfOutput(o);
  }
  return 'done';
}

/** rollout 한 줄을 반영해요 */
export function applyCodexRunRecord(st: CodexRunsState, r: unknown): void {
  if (!isRec(r) || !isRec(r.payload)) return;
  const p = r.payload;
  const t = str(p.type);
  if (!t) return;
  const ts = isoOf(r.timestamp);
  if (r.type === 'event_msg') {
    if (TURN_EVENTS.has(t)) closeTurn(st);
    else if ((t === 'item_completed' || t === 'item_started') && isRec(p.item) && p.item.type === 'CommandExecution') applyItem(st, p, ts, t === 'item_completed');
    else if (t === 'exec_command_begin') startLegacy(st, str(p.call_id), p.command, undefined, ts);
    else if (t === 'exec_command_end') {
      const code = num(p.exit_code);
      endLegacy(st, str(p.call_id), ts, code !== undefined && code !== 0 ? 'failed' : 'done');
    }
  } else if (r.type === 'response_item') {
    if (t === 'custom_tool_call' && p.name === CODEX_RUN_TOOL) {
      const callId = str(p.call_id);
      const input = typeof p.input === 'string' ? p.input : '';
      if (callId && ts && !st.open.has(callId) && runsCommands(input)) {
        st.open.set(callId, { id: clipText(callId, 128), startedAt: ts, literals: execLiterals(input), completed: 0, live: 0 });
      }
    } else if (t === 'custom_tool_call_output') {
      const callId = str(p.call_id);
      if (callId && st.open.delete(callId)) {
        for (const [k, v] of st.liveOf) if (v === callId) st.liveOf.delete(k);
      } else if (callId) {
        // 턴이 끝나 stale로 남겼던 호출의 출력이 늦게 왔어요 — 끝난 명령은 CommandExecution으로 보여요
        const rec = st.runs.get(clipText(callId, 128));
        if (rec && !rec.awaitsEnd && rec.stale) st.runs.delete(rec.id);
      }
    } else if (t === 'function_call' && typeof p.name === 'string' && LEGACY_FNS.has(p.name)) {
      const a = argsOf(p.arguments) ?? {};
      startLegacy(st, str(p.call_id), a.command ?? a.cmd, str(a.justification), ts);
    } else if (t === 'local_shell_call') {
      const action = isRec(p.action) ? p.action : {};
      startLegacy(st, str(p.call_id) ?? str(p.id), action.command, undefined, ts);
    } else if (t === 'function_call_output') {
      endLegacy(st, str(p.call_id), ts, outcomeOfOutput(p.output));
    }
  }
  if (st.runs.size > RUNS_KEEP) prune(st);
}

function prune(st: CodexRunsState): void {
  const key = (r: CodexRunRec) => r.endedAt ?? r.startedAt;
  const done = [...st.runs.values()].filter((r) => r.endedAt !== undefined || r.stale).sort((a, b) => (key(a) < key(b) ? -1 : 1));
  for (const r of done.slice(0, st.runs.size - RUNS_KEEP)) st.runs.delete(r.id);
}

function statusOf(r: { outcome?: 'done' | 'failed'; stale?: boolean; startedAt: string }, t: number): BackgroundTaskStatus {
  if (r.outcome) return r.outcome;
  if (r.stale) return 'stale';
  return t - Date.parse(r.startedAt) > BG_STALE_MS ? 'stale' : 'running';
}

function isKind(calls: AgentCliCall[] | undefined, kind: RunKind): boolean {
  return kind === 'all' || (kind === 'cli') === (calls !== undefined);
}

/** 화면에 실을 모든 줄(자리 표시 줄 포함) — 상태와 함께 */
function* entries(st: CodexRunsState): Generator<CodexRunRec> {
  yield* st.runs.values();
  for (const c of st.open.values()) {
    if (c.live > 0) continue;
    const lit = currentLiteral(c);
    if (st.onlyCli && !lit?.calls) continue;
    const rec: CodexRunRec = { id: c.id, label: lit?.label ?? CODEX_RUN_TOOL, tool: CODEX_RUN_TOOL, startedAt: c.startedAt };
    if (lit?.calls) rec.calls = lit.calls;
    yield rec;
  }
}

/** 지금 실행 중인 명령 수 — 서명에 넣어 시간이 지나 stale로 넘어가는 순간도 알아채요 */
export function codexRunningCount(st: CodexRunsState, t: number, kind: RunKind = 'all'): number {
  let n = 0;
  for (const r of entries(st)) if (isKind(r.calls, kind) && statusOf(r, t) === 'running') n++;
  return n;
}

/**
 * 화면에 실을 명령 — 실행 중(·stale)은 모두, 끝난 것은 창(cutoff) 안에 끝난 것만. 실행 중 먼저, 그다음 최근 순.
 * 에이전트 CLI 블록은 창보다 먼저 시작해 끝 기록 없이 남은 stale도 버려요(claudeRuns runsOf와 같아요)
 */
export function codexRunsOf(st: CodexRunsState, t: number, cutoffMs: number, kind: RunKind = 'plain'): BackgroundRun[] {
  const out: BackgroundRun[] = [];
  for (const r of entries(st)) {
    if (!isKind(r.calls, kind)) continue;
    const status = statusOf(r, t);
    const updatedAt = r.endedAt ?? r.startedAt;
    if ((status === 'done' || status === 'failed') && Date.parse(updatedAt) < cutoffMs) continue;
    if (r.calls && status === 'stale' && Date.parse(updatedAt) < cutoffMs) continue;
    const run: BackgroundRun = { id: r.id, label: r.label, tool: r.tool, background: false, status, startedAt: r.startedAt, updatedAt };
    if (r.command && r.command !== r.label) run.command = r.command;
    if (r.endedAt) run.endedAt = r.endedAt;
    if (r.calls) run.calls = r.calls.map((c) => ({ ...c }));
    out.push(run);
  }
  sortRuns(out);
  return out.slice(0, RUNS_PER_SESSION);
}

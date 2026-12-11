// OS 키 입력(D11 «osKeys» 전송) — PowerShell + System.Windows.Forms.SendKeys.
//
// 전경 창 확인은 «이 창»까지 봐야 해요. 같은 Code.exe의 창은 메인 프로세스 하나를 같이 써서 pid만으로는
// 다른 Mark42 창·사용자 창과 구별이 안 돼요. 그래서 이렇게 해요(PowerShell 프로세스 하나 — Add-Type 컴파일은 한 번만).
//   1) 스크립트가 준비(Add-Type 컴파일)를 마치면 그 순간의 전경 창을 알려요:
//      `M42READY <hwnd> <pid> <idleMs> <프로세스 이름> <창 클래스>`(옛 판은 앞의 둘만 — 둘 다 읽어요).
//   2) 확장이 stdin으로 물어요:
//      - `FIND <비트>`: 이 창 제목에 넣은 보이지 않는 표식(U+200B/U+200C)으로 이 창 HWND를 찾아요(1.5초까지) → `M42HWND <hwnd|0>`
//      - `RAISE <hwnd> <앞 창 hwnd>`: 그 창을 앞으로(AttachThreadInput + BringWindowToTop + SetForegroundWindow — 통합 창 HubForm과 같은 방법) → 새 M42READY.
//        지금 전경이 아직 <앞 창 hwnd>이고 사용자가 RAISE_MIN_IDLE_MS 넘게 손을 떼고 있을 때만 올려요(확장이 본 READY 뒤 사용자가
//        다른 앱으로 옮겼거나 입력을 시작했으면 올리지 않고 새 M42READY만 — 확장이 그 줄로 다시 따져요)
//      - `PROBE`: 지금 전경 창을 다시 알려요 → 새 M42READY
//   3) 확장이 «지금도 이 창이 포커스인지»와 이 창의 HWND를 확인하고 GO <hwnd>를 보내요.
//   4) 스크립트는 전경 HWND가 그대로인지 다시 보고 바로 SendWait — 확인과 키 입력 사이가 수 ms예요.
// 맞지 않으면 보내지 않아요(exit 3). 확장이 ABORT를 보내면 exit 4.

export const FOREGROUND_MISMATCH_EXIT = 3;
export const ABORTED_EXIT = 4;
export const READY_PREFIX = 'M42READY ';

/** SendKeys 특수 문자를 글자 그대로 보내게 감싸요. */
export function escapeSendKeys(text: string): string {
  return text.replace(/[+^%~(){}[\]]/g, (c) => `{${c}}`).replace(/\r?\n/g, '+{ENTER}');
}

function psSingleQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** 확인 없이 바로 보내는 스크립트 (전경 확인 없음 — 테스트·진단용) */
export function sendKeysScript(keys: string, expectedForegroundPid?: number): string {
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Windows.Forms',
  ];
  if (expectedForegroundPid !== undefined) {
    if (!Number.isInteger(expectedForegroundPid) || expectedForegroundPid <= 0) throw new Error('invalid pid');
    lines.push(
      FG_TYPE,
      '$fgPid = [uint32]0',
      '[void][M42.Fg]::GetWindowThreadProcessId([M42.Fg]::GetForegroundWindow(), [ref]$fgPid)',
      `if ($fgPid -ne ${expectedForegroundPid}) { [Console]::Out.Write("foreground=$fgPid"); exit ${FOREGROUND_MISMATCH_EXIT} }`,
    );
  }
  lines.push(`[System.Windows.Forms.SendKeys]::SendWait(${psSingleQuote(keys)})`);
  return lines.join('\n');
}

const FG_TYPE =
  "Add-Type -Namespace M42 -Name Fg -MemberDefinition '[DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);'";

/**
 * 핸드셰이크 스크립트가 쓰는 Win32 함수(Add-Type -TypeDefinition, C#). PowerShell 작은따옴표 문자열 안에 들어가서 작은따옴표를 쓰지 않아요.
 * - IdleMs: 마지막 사용자 입력 뒤 지난 시간(GetLastInputInfo) — 사용자가 다른 데서 입력하는 중이면 창을 올리지 않아요
 * - Find: 그 pid의 보이는 최상위 창 중 제목에 표식이 든 창
 * - Raise: 최소화면 되살리고 전경 스레드에 잠깐 붙어서(AttachThreadInput) BringWindowToTop + SetForegroundWindow
 */
const WIN_TYPE_SOURCE = [
  'using System; using System.Text; using System.Runtime.InteropServices;',
  'namespace M42 { public static class Win {',
  '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
  '[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);',
  '[StructLayout(LayoutKind.Sequential)] struct LII { public uint cbSize; public uint dwTime; }',
  '[DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LII i);',
  '[DllImport("kernel32.dll")] static extern uint GetTickCount();',
  '[DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();',
  '[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);',
  '[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);',
  '[DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);',
  'delegate bool EnumProc(IntPtr h, IntPtr l);',
  '[DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);',
  '[DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);',
  '[DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);',
  '[DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool f);',
  '[DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);',
  '[DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);',
  'public static long IdleMs() { LII i = new LII(); i.cbSize = (uint)Marshal.SizeOf(i); if (!GetLastInputInfo(ref i)) return -1; return (long)unchecked(GetTickCount() - i.dwTime); }',
  'public static string ClassOf(IntPtr h) { if (h == IntPtr.Zero) return ""; StringBuilder b = new StringBuilder(256); GetClassName(h, b, 256); return b.ToString(); }',
  'public static long Find(uint pid, string marker) { long found = 0; EnumWindows(delegate (IntPtr h, IntPtr l) { if (!IsWindowVisible(h)) return true; uint p; GetWindowThreadProcessId(h, out p); if (p != pid) return true; StringBuilder b = new StringBuilder(2048); GetWindowText(h, b, 2048); if (b.ToString().Contains(marker)) { found = h.ToInt64(); return false; } return true; }, IntPtr.Zero); return found; }',
  'public static void Raise(IntPtr h) { if (IsIconic(h)) ShowWindow(h, 9); IntPtr fg = GetForegroundWindow(); uint x; uint fgT = fg == IntPtr.Zero ? 0 : GetWindowThreadProcessId(fg, out x); uint me = GetCurrentThreadId(); bool att = fgT != 0 && fgT != me && AttachThreadInput(me, fgT, true); try { BringWindowToTop(h); SetForegroundWindow(h); } finally { if (att) AttachThreadInput(me, fgT, false); } }',
  '} }',
].join('\n');

/**
 * 준비 → (찾기·올리기·다시 보기) → 확인 → 전송 스크립트. stdout `M42READY <hwnd> <pid> <idleMs> <이름> <클래스>`, stdin으로
 * `FIND <비트>`·`RAISE <hwnd> <앞 창 hwnd>`·`PROBE`(몇 번이든), 끝으로 `GO <hwnd>` 또는 `ABORT`.
 * GO를 받으면 전경 HWND가 <hwnd>이고 (expectedPid가 있으면) 그 창의 pid가 expectedPid일 때만 보내요.
 * keys가 ''면 키는 치지 않고 전경 확인(필요하면 올리기)만 해요(ensureForeground).
 */
export function sendKeysHandshakeScript(keys: string, expectedForegroundPid?: number): string {
  if (expectedForegroundPid !== undefined && (!Number.isInteger(expectedForegroundPid) || expectedForegroundPid <= 0)) {
    throw new Error('invalid pid');
  }
  const pidCheck = expectedForegroundPid !== undefined ? ` -or $p -ne ${expectedForegroundPid}` : '';
  return [
    "$ErrorActionPreference = 'Stop'",
    // Add-Type 진행 표시가 stderr에 CLIXML로 섞이지 않게
    "$ProgressPreference = 'SilentlyContinue'",
    'Add-Type -AssemblyName System.Windows.Forms',
    `Add-Type -TypeDefinition ${psSingleQuote(WIN_TYPE_SOURCE)}`,
    // 이름·클래스는 한 낱말로(빈 값은 «-») — READY 줄을 띄어쓰기로 나눠요
    "function Get-M42Fg { $h = [M42.Win]::GetForegroundWindow(); $q = [uint32]0; [void][M42.Win]::GetWindowThreadProcessId($h, [ref]$q); $n = '-'; if ($q -ne 0) { try { $n = (Get-Process -Id $q -ErrorAction Stop).ProcessName } catch { $n = '-' } }; $c = [M42.Win]::ClassOf($h); if (-not $c) { $c = '-' }; return @($h.ToInt64(), $q, [M42.Win]::IdleMs(), ($n -replace '\\s', '_'), ($c -replace '\\s', '_')) }",
    `function Write-M42Ready { $r = Get-M42Fg; [Console]::Out.WriteLine('${READY_PREFIX}' + ($r -join ' ')); [Console]::Out.Flush() }`,
    'Write-M42Ready',
    '$want = $null',
    'while ($true) {',
    '  $line = [Console]::In.ReadLine()',
    `  if ($null -eq $line) { exit ${ABORTED_EXIT} }`,
    "  if ($line -match '^GO (\\d+)$') { $want = [int64]$Matches[1]; break }",
    "  if ($line -eq 'PROBE') { Write-M42Ready; continue }",
    // 조건부 올리기: 확장이 안전하다고 본 그 앞 창이 그대로이고 사용자가 손을 떼고 있을 때만(READY와 RAISE 사이에 바뀌었으면 건너뛰어요)
    "  if ($line -match '^RAISE (\\d+) (-?\\d+)$') {",
    '    $own = [int64]$Matches[1]; $exp = [int64]$Matches[2]',
    `    if ([M42.Win]::GetForegroundWindow().ToInt64() -eq $exp -and [M42.Win]::IdleMs() -ge ${RAISE_MIN_IDLE_MS}) { [M42.Win]::Raise([IntPtr]$own); Start-Sleep -Milliseconds 150 }`,
    '    Write-M42Ready; continue',
    '  }',
    "  if ($line -match '^FIND ([01]{8,64})$') {",
    "    $mk = -join ($Matches[1].ToCharArray() | ForEach-Object { if ($_ -eq '1') { [char]0x200C } else { [char]0x200B } })",
    '    $r = 0; $until = [DateTime]::UtcNow.AddMilliseconds(1500)',
    `    if (${expectedForegroundPid ?? 0} -ne 0) { do { $r = [M42.Win]::Find([uint32]${expectedForegroundPid ?? 0}, $mk); if ($r -ne 0) { break }; Start-Sleep -Milliseconds 100 } while ([DateTime]::UtcNow -lt $until) }`,
    "    [Console]::Out.WriteLine('M42HWND ' + $r); [Console]::Out.Flush(); continue",
    '  }',
    `  exit ${ABORTED_EXIT}`,
    '}',
    '$f = Get-M42Fg',
    '$h = $f[0]; $p = $f[1]',
    `if ($h -ne $want${pidCheck}) { [Console]::Out.Write('foreground=' + $h + ':' + $p); exit ${FOREGROUND_MISMATCH_EXIT} }`,
    ...(keys === '' ? [] : [`[System.Windows.Forms.SendKeys]::SendWait(${psSingleQuote(keys)})`]),
    'exit 0',
  ].join('\n');
}

export interface ReadyLine {
  hwnd: number;
  pid: number;
  /** 마지막 사용자 입력 뒤 지난 ms(모르면 없음 — 옛 READY 줄·GetLastInputInfo 실패) */
  idleMs?: number;
  /** 전경 창 프로세스 이름(확장자 없이, 모르면 없음) */
  procName?: string;
  /** 전경 창 클래스(모르면 없음) */
  className?: string;
}

export function parseReadyLine(line: string): ReadyLine | undefined {
  const m = /^M42READY (-?\d+) (\d+)(?: (-?\d+) (\S+) (\S+))?\s*$/.exec(line.trim());
  if (!m) return undefined;
  const hwnd = Number(m[1]);
  const pid = Number(m[2]);
  if (!Number.isSafeInteger(hwnd) || !Number.isSafeInteger(pid)) return undefined;
  const r: ReadyLine = { hwnd, pid };
  if (m[3] !== undefined) {
    const idle = Number(m[3]);
    if (Number.isSafeInteger(idle) && idle >= 0) r.idleMs = idle;
    if (m[4] !== '-') r.procName = m[4];
    if (m[5] !== '-') r.className = m[5];
  }
  return r;
}

/** `M42HWND <hwnd>` — FIND 답(0 = 못 찾음) */
export function parseHwndLine(line: string): number | undefined {
  const m = /^M42HWND (-?\d+)\s*$/.exec(line.trim());
  if (!m) return undefined;
  const h = Number(m[1]);
  return Number.isSafeInteger(h) ? h : undefined;
}

// ---- 창 올리기 규칙(ITEM 1)

/** 사용자가 이만큼 손을 떼고 있어야 창을 올려요(다른 데서 입력하는 중에 빼앗지 않게) */
export const RAISE_MIN_IDLE_MS = 1_500;
/** 한 번 보낼 때 창 올리기 시도 한도 */
export const MAX_RAISES = 2;
/** 위에 있어도 올려도 되는 프로세스(소문자) — 통합 창(mk42-hub.exe)·Mk42 앱(Mk42.exe, product applicationName mk42) */
export const RAISE_FROM_PROCS: ReadonlySet<string> = new Set(['mk42-hub', 'mk42']);
/** 바탕 화면·작업 표시줄 창 클래스(RemoteApp 부팅 재개 직후 흔해요). 탐색기 창(CabinetWClass)은 아니에요 */
export const RAISE_FROM_CLASSES: ReadonlySet<string> = new Set(['Progman', 'WorkerW', 'Shell_TrayWnd']);

/** 보고·로그에 쓰는 전경 창 이름 */
export function foregroundName(fg: ReadyLine): string {
  return fg.procName ?? `pid ${fg.pid}`;
}

/**
 * 지금 전경 창 위로 이 창을 올려도 되는지. 막히면 그 까닭(busy = 사용자가 입력 중 — 잠깐 기다려 볼 만해요, unsafe = 다른 앱).
 * 올려도 되는 전경: 없음(hwnd 0), Mk42 메인 프로세스(다른 Mk42 창), mk42-hub·Mk42 프로세스, 바탕 화면·작업 표시줄.
 */
export function raiseBlocker(fg: ReadyLine, expectedPid: number | undefined): { reason: 'busy' | 'unsafe'; detail: string } | undefined {
  const safe =
    fg.hwnd === 0 ||
    (expectedPid !== undefined && fg.pid === expectedPid) ||
    (fg.procName !== undefined && RAISE_FROM_PROCS.has(fg.procName.toLowerCase())) ||
    (fg.className !== undefined && RAISE_FROM_CLASSES.has(fg.className));
  if (!safe) return { reason: 'unsafe', detail: `foreground is ${foregroundName(fg)}` };
  if (fg.idleMs === undefined || fg.idleMs < RAISE_MIN_IDLE_MS) return { reason: 'busy', detail: `foreground is ${foregroundName(fg)} (user active)` };
  return undefined;
}

// ---- 이 창 알아보기: 창 제목의 보이지 않는 표식

/** 표식 비트 수(우연히 겹치지 않게) */
export const MARKER_BITS = 24;

/** 비트 문자열('0'/'1') → 폭 없는 글자(0 = U+200B, 1 = U+200C) */
export function encodeTitleMarker(bits: string): string {
  if (!/^[01]+$/.test(bits)) throw new Error('invalid marker bits');
  return [...bits].map((b) => (b === '1' ? '\u200C' : '\u200B')).join('');
}

/** 글 안의 표식을 비트로 되돌려요(없으면 undefined) */
export function decodeTitleMarker(text: string): string | undefined {
  const m = /[\u200B\u200C]+/.exec(text);
  return m ? [...m[0]].map((c) => (c === '\u200C' ? '1' : '0')).join('') : undefined;
}

/** 새 표식 비트 — 맨 앞은 늘 1(앞쪽 0이 다른 폭 없는 글자와 붙어도 구별되게) */
export function randomMarkerBits(n = MARKER_BITS, rnd: () => number = Math.random): string {
  let s = '1';
  for (let i = 1; i < n; i++) s += rnd() < 0.5 ? '0' : '1';
  return s;
}

/** -EncodedCommand(UTF-16LE base64)라 따옴표·한글이 깨지지 않아요. */
export function powershellArgs(script: string): string[] {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded];
}

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** 테스트에서 주입할 수 있는 명령 실행기 */
export type CommandRunner = (file: string, args: readonly string[], timeoutMs: number) => Promise<CommandResult>;

/** stdin/stdout으로 주고받는 프로세스 (핸드셰이크 전송용) */
export interface InteractiveProcess {
  onLine(cb: (line: string) => void): void;
  write(line: string): void;
  readonly done: Promise<CommandResult>;
  kill(): void;
}
export type InteractiveSpawner = (file: string, args: readonly string[], timeoutMs: number) => InteractiveProcess;

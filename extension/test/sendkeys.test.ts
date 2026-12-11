import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ABORTED_EXIT,
  decodeTitleMarker,
  encodeTitleMarker,
  escapeSendKeys,
  FOREGROUND_MISMATCH_EXIT,
  parseHwndLine,
  parseReadyLine,
  powershellArgs,
  RAISE_MIN_IDLE_MS,
  raiseBlocker,
  randomMarkerBits,
  sendKeysHandshakeScript,
  sendKeysScript,
  type CommandResult,
  type InteractiveProcess,
} from '../src/lib/sendkeys.ts';
import { OsKeySender } from '../src/sender.ts';

test('escapeSendKeys wraps special characters', () => {
  assert.equal(escapeSendKeys('a+b^c%d~(e){f}[g]'), 'a{+}b{^}c{%}d{~}{(}e{)}{{}f{}}{[}g{]}');
  assert.equal(escapeSendKeys('한글 /effort high'), '한글 /effort high');
});

test('script guards foreground pid and quotes keys', () => {
  const s = sendKeysScript("{ENTER}'", 1234);
  assert.match(s, /if \(\$fgPid -ne 1234\)/);
  assert.match(s, /SendWait\('\{ENTER\}'''\)/);
  assert.doesNotMatch(sendKeysScript('{ENTER}'), /GetForegroundWindow/);
  assert.throws(() => sendKeysScript('{ENTER}', -1));
});

test('handshake script: READY line, waits for GO <hwnd>, re-checks hwnd and pid right before SendWait', () => {
  const s = sendKeysHandshakeScript('{ENTER}', 4321);
  assert.match(s, /M42READY /);
  assert.match(s, /\[Console\]::In\.ReadLine\(\)/);
  assert.match(s, /\^GO \(\\d\+\)\$/);
  assert.match(s, /if \(\$h -ne \$want -or \$p -ne 4321\)/);
  assert.ok(s.indexOf('$want') < s.indexOf('SendWait'), 'hwnd check comes before the keystroke');
  assert.ok(s.includes(`exit ${ABORTED_EXIT}`) && s.includes(`exit ${FOREGROUND_MISMATCH_EXIT}`));
  assert.doesNotMatch(sendKeysHandshakeScript('{ENTER}'), /-or \$p -ne/);
  assert.deepEqual(parseReadyLine('M42READY 66350 478452\r'), { hwnd: 66350, pid: 478452 });
  assert.equal(parseReadyLine('garbage'), undefined);
});

test('powershell args use UTF-16LE encoded command', () => {
  const args = powershellArgs('Write-Output 한');
  assert.equal(args[args.length - 2], '-EncodedCommand');
  assert.equal(Buffer.from(args[args.length - 1]!, 'base64').toString('utf16le'), 'Write-Output 한');
  assert.ok(args.includes('-NoProfile'));
});

// ---- OsKeySender (가짜 PowerShell)

const silent = { info() {}, warn() {}, error() {}, debug() {}, show() {} };

function fakeShell(fg: () => { hwnd: number; pid: number }) {
  const writes: string[] = [];
  let runs = 0;
  const spawner = (): InteractiveProcess => {
    runs++;
    const listeners: ((l: string) => void)[] = [];
    let resolve: (r: CommandResult) => void = () => undefined;
    const done = new Promise<CommandResult>((r) => {
      resolve = r;
    });
    setImmediate(() => {
      const f = fg();
      for (const cb of listeners) cb(`M42READY ${f.hwnd} ${f.pid}`);
    });
    return {
      onLine: (cb) => void listeners.push(cb),
      write: (line) => {
        writes.push(line);
        const m = /^GO (\d+)$/.exec(line);
        if (!m) return resolve({ code: ABORTED_EXIT, stdout: '', stderr: '' });
        const now = fg();
        if (now.hwnd !== Number(m[1]) || now.pid !== 500) resolve({ code: FOREGROUND_MISMATCH_EXIT, stdout: `foreground=${now.hwnd}:${now.pid}`, stderr: '' });
        else resolve({ code: 0, stdout: '', stderr: '' });
      },
      done,
      kill: () => resolve({ code: null, stdout: '', stderr: '' }),
    };
  };
  return { spawner, writes, runs: () => runs };
}

test('sender: learns this window’s HWND while focused, then refuses another VS Code window with the same main pid', async () => {
  let fg = { hwnd: 11, pid: 500 };
  let focused = true;
  const sh = fakeShell(() => fg);
  const sender = new OsKeySender(silent, { spawner: sh.spawner, expectedPid: 500, isFocused: () => focused, platform: 'win32', sleep: async () => {} });
  assert.deepEqual(await sender.enter(), { ok: true, detail: 'sent' });
  assert.equal(sender.ownHwnd, 11);
  assert.deepEqual(sh.writes, ['GO 11']);

  // 다른 Mark42 창(같은 Code.exe → 같은 pid)이 앞에 왔는데 이 창의 포커스 이벤트가 아직 안 온 경우
  fg = { hwnd: 22, pid: 500 };
  const r = await sender.enter();
  assert.equal(r.ok, false);
  assert.match(r.detail, /another window/);
  assert.equal(sh.writes.at(-1), 'ABORT');

  // 포커스가 없으면 보내지 않아요
  focused = false;
  fg = { hwnd: 11, pid: 500 };
  assert.match((await sender.enter()).detail, /lost focus/);
  // 다른 앱
  focused = true;
  fg = { hwnd: 33, pid: 9 };
  assert.match((await sender.enter()).detail, /not this app/);
  assert.ok(sh.writes.slice(1).every((w) => w === 'ABORT'));
});

test('sender: focus moving between the check and the keystroke is caught by the script', async () => {
  let n = 0;
  const sh = fakeShell(() => (n++ === 0 ? { hwnd: 11, pid: 500 } : { hwnd: 44, pid: 500 }));
  const sender = new OsKeySender(silent, { spawner: sh.spawner, expectedPid: 500, isFocused: () => true, platform: 'win32', sleep: async () => {} });
  const r = await sender.enter();
  assert.equal(r.ok, false);
  assert.match(r.detail, /foreground changed before send/);
});

test('sender: non-Windows is unavailable', async () => {
  const sender = new OsKeySender(silent, { platform: 'linux' });
  assert.equal(sender.available, false);
  assert.equal((await sender.enter()).ok, false);
});

// ---- ITEM 1: 이 창 찾기(FIND)·올리기(RAISE)·사용자 입력 중 확인

test('handshake script: FIND/RAISE/PROBE verbs, idle time, AttachThreadInput raise; hwnd+pid re-check still right before SendWait', () => {
  const s = sendKeysHandshakeScript('{ENTER}', 4321);
  for (const needle of ['^FIND ([01]{8,64})$', '^RAISE (\\d+) (-?\\d+)$', "'PROBE'", 'GetLastInputInfo', 'AttachThreadInput', 'BringWindowToTop', 'SetForegroundWindow', 'EnumWindows', 'M42HWND ']) {
    assert.ok(s.includes(needle), needle);
  }
  assert.match(s, /\[M42\.Win\]::Find\(\[uint32\]4321, \$mk\)/, 'only windows of the Mk42 main process');
  // RAISE는 확장이 본 앞 창이 그대로이고 사용자가 손을 떼고 있을 때만 올려요(아니면 새 READY만)
  assert.ok(s.includes('if ([M42.Win]::GetForegroundWindow().ToInt64() -eq $exp -and [M42.Win]::IdleMs() -ge 1500) { [M42.Win]::Raise([IntPtr]$own)'), 'conditional raise');
  const recheck = s.indexOf('if ($h -ne $want -or $p -ne 4321)');
  assert.ok(recheck > s.indexOf('while ($true)') && recheck < s.indexOf('SendWait'), 're-check after the verb loop, right before the keystroke');
  // 키 없이 전경만(ensureForeground) — SendWait가 아예 없어요
  const probe = sendKeysHandshakeScript('', 4321);
  assert.doesNotMatch(probe, /SendWait/);
  assert.ok(probe.includes('if ($h -ne $want -or $p -ne 4321)'));
  // 스크립트 안에 작은따옴표로 넣는 C#에 작은따옴표가 섞이면 안 돼요
  const from = s.indexOf("Add-Type -TypeDefinition '") + "Add-Type -TypeDefinition '".length;
  const to = s.indexOf("'\nfunction Get-M42Fg");
  assert.ok(from > 30 && to > from);
  assert.doesNotMatch(s.slice(from, to), /'/);
});

test('parseReadyLine reads the old 2-field and the new 5-field line; parseHwndLine', () => {
  assert.deepEqual(parseReadyLine('M42READY 66350 478452'), { hwnd: 66350, pid: 478452 });
  assert.deepEqual(parseReadyLine('M42READY 66350 6304 5200 mk42-hub WindowsForms10.Window.8.app.0.1'), {
    hwnd: 66350,
    pid: 6304,
    idleMs: 5200,
    procName: 'mk42-hub',
    className: 'WindowsForms10.Window.8.app.0.1',
  });
  assert.deepEqual(parseReadyLine('M42READY 0 0 -1 - -'), { hwnd: 0, pid: 0 }, 'unknown idle/name/class are left out');
  assert.equal(parseReadyLine('M42READY 1 2 3 x'), undefined);
  assert.equal(parseHwndLine('M42HWND 1234\r'), 1234);
  assert.equal(parseHwndLine('M42HWND 0'), 0);
  assert.equal(parseHwndLine('M42READY 1 2'), undefined);
});

test('raiseBlocker: Mk42 family, empty foreground and the desktop/taskbar are safe — only while the user is idle', () => {
  const base = { hwnd: 9, pid: 6304, idleMs: 5000 };
  assert.equal(raiseBlocker({ ...base, procName: 'mk42-hub' }, 500), undefined);
  assert.equal(raiseBlocker({ ...base, procName: 'Mk42' }, 500), undefined, 'case-insensitive app exe name');
  assert.equal(raiseBlocker({ ...base, pid: 500, procName: 'Code' }, 500), undefined, 'another window of the same main process');
  assert.equal(raiseBlocker({ hwnd: 0, pid: 0, idleMs: 5000 }, 500), undefined, 'no foreground window');
  for (const className of ['Progman', 'WorkerW', 'Shell_TrayWnd']) assert.equal(raiseBlocker({ ...base, procName: 'explorer', className }, 500), undefined, className);
  assert.deepEqual(raiseBlocker({ ...base, procName: 'explorer', className: 'CabinetWClass' }, 500), { reason: 'unsafe', detail: 'foreground is explorer' });
  assert.deepEqual(raiseBlocker({ ...base, procName: 'notepad' }, 500), { reason: 'unsafe', detail: 'foreground is notepad' });
  assert.deepEqual(raiseBlocker({ ...base, procName: 'mk42-hub', idleMs: 200 }, 500), { reason: 'busy', detail: 'foreground is mk42-hub (user active)' });
  assert.equal(raiseBlocker({ hwnd: 9, pid: 6304, procName: 'mk42-hub' }, 500)?.reason, 'busy', 'unknown idle time never raises');
});

test('title marker: zero-width encoding round-trips; random bits start with 1', () => {
  const bits = randomMarkerBits();
  assert.equal(bits.length, 24);
  assert.equal(bits[0], '1');
  const m = encodeTitleMarker(bits);
  assert.match(m, /^[\u200B\u200C]{24}$/);
  assert.equal(decodeTitleMarker(`[Mk42 Claude: 이름${m}] proj`), bits);
  assert.equal(decodeTitleMarker('[Mk42 Claude] proj'), undefined);
  assert.throws(() => encodeTitleMarker('012'));
});

interface Fg {
  hwnd: number;
  pid: number;
  idle?: number;
  proc?: string;
  cls?: string;
}

const readyOf = (f: Fg) => `M42READY ${f.hwnd} ${f.pid} ${f.idle ?? 5000} ${f.proc ?? '-'} ${f.cls ?? '-'}`;
const scriptOf = (args: readonly string[]) => Buffer.from(args[args.length - 1]!, 'base64').toString('utf16le');

/**
 * FIND·RAISE·PROBE까지 흉내 내는 가짜 PowerShell — fg는 지금 전경, find는 표식으로 찾은 HWND, onRaise는 올리기 결과.
 * RAISE <hwnd> <앞 창>은 진짜 스크립트처럼 전경이 아직 그 앞 창이고 손을 떼고 있을 때(1.5초)만 올려요. beforeRaise = RAISE를 받은 순간(그 직전 바뀐 전경 흉내)
 */
function fakeShell2(env: { fg: Fg; find?: (bits: string) => number; onRaise?: (hwnd: number) => void; onProbe?: () => void; beforeRaise?: () => void }) {
  const writes: string[] = [];
  const typed: string[] = [];
  const scripts: string[] = [];
  const spawner = (_file: string, args: readonly string[]): InteractiveProcess => {
    const script = scriptOf(args);
    scripts.push(script);
    const listeners: ((l: string) => void)[] = [];
    const emit = (l: string) => setImmediate(() => listeners.forEach((cb) => cb(l)));
    let resolve: (r: CommandResult) => void = () => undefined;
    const done = new Promise<CommandResult>((r) => {
      resolve = r;
    });
    emit(readyOf(env.fg));
    return {
      onLine: (cb) => void listeners.push(cb),
      write: (line) => {
        writes.push(line);
        let m: RegExpExecArray | null;
        if ((m = /^FIND ([01]+)$/.exec(line))) return emit(`M42HWND ${env.find ? env.find(m[1]!) : 0}`);
        if ((m = /^RAISE (\d+) (-?\d+)$/.exec(line))) {
          env.beforeRaise?.();
          if (env.fg.hwnd === Number(m[2]) && (env.fg.idle ?? 5000) >= RAISE_MIN_IDLE_MS) env.onRaise?.(Number(m[1]));
          return emit(readyOf(env.fg));
        }
        if (line === 'PROBE') {
          env.onProbe?.();
          return emit(readyOf(env.fg));
        }
        if ((m = /^GO (\d+)$/.exec(line))) {
          if (env.fg.hwnd !== Number(m[1]) || env.fg.pid !== 500) return resolve({ code: FOREGROUND_MISMATCH_EXIT, stdout: `foreground=${env.fg.hwnd}:${env.fg.pid}`, stderr: '' });
          const k = /SendWait\('((?:[^']|'')*)'\)/.exec(script);
          if (k) typed.push(k[1]!.replace(/''/g, "'"));
          return resolve({ code: 0, stdout: '', stderr: '' });
        }
        resolve({ code: ABORTED_EXIT, stdout: '', stderr: '' });
      },
      done,
      kill: () => resolve({ code: null, stdout: '', stderr: '' }),
    };
  };
  return { spawner, writes, typed, scripts };
}

const OWN: Fg = { hwnd: 11, pid: 500, idle: 5000, proc: 'Mk42', cls: 'Chrome_WidgetWin_1' };
const HUB: Fg = { hwnd: 77, pid: 6304, idle: 5000, proc: 'mk42-hub', cls: 'WindowsForms10.Window.8.app.0.1' };

function markerSpy() {
  const marks: string[] = [];
  let restores = 0;
  return {
    marks,
    restores: () => restores,
    ownWindow: {
      mark: async (bits: string) => {
        marks.push(bits);
        return async () => void restores++;
      },
    },
  };
}

function senderWith(env: Parameters<typeof fakeShell2>[0], o: { focused?: () => boolean; marker?: ReturnType<typeof markerSpy> | null } = {}) {
  const sh = fakeShell2(env);
  const marker = o.marker === null ? undefined : (o.marker ?? markerSpy());
  const sender = new OsKeySender(silent, {
    spawner: sh.spawner,
    expectedPid: 500,
    isFocused: o.focused ?? (() => true),
    platform: 'win32',
    sleep: async () => {},
    ...(marker ? { ownWindow: marker.ownWindow } : {}),
    markerBits: () => '101100111000111100001111',
  });
  return { sh, sender, marker };
}

test('sender (1): the hub holds the foreground, user idle → FIND this window, RAISE it, then GO — no keys typed by ensureForeground', async () => {
  const env = { fg: { ...HUB }, find: () => 11, onRaise: (h: number) => void (h === 11 && (env.fg = { ...OWN })) };
  const { sh, sender, marker } = senderWith(env);
  assert.deepEqual(await sender.ensureForeground(), { ok: true, detail: 'foreground' });
  assert.deepEqual(sh.writes, ['FIND 101100111000111100001111', 'PROBE', 'RAISE 11 77', 'GO 11']);
  assert.deepEqual(marker!.marks, ['101100111000111100001111']);
  assert.equal(marker!.restores(), 1, 'title marker removed again');
  assert.equal(sender.ownHwnd, 11);
  assert.deepEqual(sh.typed, [], '(7) ensureForeground never types');
  assert.doesNotMatch(sh.scripts[0]!, /SendWait/);
  // 다음 Enter는 표식 없이 바로(이미 알아요) — 올리기 없이
  assert.deepEqual(await sender.enter(), { ok: true, detail: 'sent' });
  assert.deepEqual(sh.writes.slice(4), ['GO 11']);
  assert.deepEqual(sh.typed, ['{ENTER}']);
  assert.equal(marker!.marks.length, 1);
});

test('sender (2): another app in front → never raised over, detail names the process', async () => {
  const env = { fg: { hwnd: 90, pid: 9, idle: 9000, proc: 'notepad', cls: 'Notepad' }, find: () => 11, onRaise: () => assert.fail('must not raise') };
  const { sh, sender } = senderWith(env);
  const r = await sender.ensureForeground();
  assert.equal(r.ok, false);
  assert.equal(r.detail, 'foreground is notepad');
  assert.deepEqual(sh.writes, ['FIND 101100111000111100001111', 'PROBE', 'ABORT']);
});

test('sender (3): the hub is in front but the user is typing → waits a little, then gives up without raising', async () => {
  const env = { fg: { ...HUB, idle: 200 }, find: () => 11, onRaise: () => assert.fail('must not raise') };
  const { sh, sender } = senderWith(env);
  const r = await sender.ensureForeground();
  assert.equal(r.ok, false);
  assert.equal(r.detail, 'foreground is mk42-hub (user active)');
  assert.ok(sh.writes.includes('PROBE'));
  assert.equal(sh.writes.at(-1), 'ABORT');
  assert.equal(sh.writes.filter((w) => w.startsWith('RAISE')).length, 0);

  // 손을 떼면(다시 본 READY의 idle이 길어지면) 올려요 — 앞 창이 방금 보낸 키도 «입력»으로 잡혀서 잠깐 기다려 봐요
  // (첫 PROBE = 찾기 뒤 다시 보기 — 아직 입력 중, 둘째 PROBE = 기다려 다시 보기 — 손 뗌)
  let probes = 0;
  const env2: { fg: Fg; find: () => number; onRaise: () => void; onProbe: () => void } = {
    fg: { ...HUB, idle: 100 },
    find: () => 11,
    onRaise: () => void (env2.fg = { ...OWN }),
    onProbe: () => void (env2.fg = { ...HUB, idle: ++probes >= 2 ? 2000 : 100 }),
  };
  const s2 = senderWith(env2);
  const ok = await s2.sender.ensureForeground();
  assert.equal(ok.ok, true, ok.detail);
  assert.deepEqual(s2.sh.writes, ['FIND 101100111000111100001111', 'PROBE', 'PROBE', 'RAISE 11 77', 'GO 11']);
});

test('sender (4): a raise that does not take → two tries, then not sent', async () => {
  const env = { fg: { ...HUB }, find: () => 11, onRaise: () => {} };
  const { sh, sender } = senderWith(env);
  const r = await sender.ensureForeground();
  assert.equal(r.ok, false);
  assert.equal(r.detail, 'foreground is mk42-hub (raise failed)');
  assert.deepEqual(sh.writes, ['FIND 101100111000111100001111', 'PROBE', 'RAISE 11 77', 'RAISE 11 77', 'ABORT']);
});

test('sender (5): same main pid but another Mk42 window in front while this HWND is not learned yet → no GO to that window', async () => {
  const env: { fg: Fg; find: () => number; onRaise: (h: number) => void } = {
    fg: { hwnd: 22, pid: 500, idle: 5000, proc: 'Mk42' },
    find: () => 11,
    onRaise: (h) => void (env.fg = { ...OWN, hwnd: h }),
  };
  const { sh, sender } = senderWith(env, { focused: () => true });
  const r = await sender.enter();
  assert.equal(r.ok, false);
  assert.match(r.detail, /another window \(hwnd 22\)/);
  assert.ok(!sh.writes.includes('GO 22'));
  assert.deepEqual(sh.typed, []);
  // 올려도 되는 경우(ensureForeground)는 이 창을 올리고 이 창에만 보내요
  assert.equal((await sender.ensureForeground()).ok, true);
  assert.deepEqual(sh.writes.slice(-2), ['RAISE 11 22', 'GO 11']);
});

test('sender (6): without the title marker it is exactly the old sequence (pid, focus, learned HWND)', async () => {
  const env = { fg: { ...OWN } };
  const { sh, sender } = senderWith(env, { marker: null });
  assert.deepEqual(await sender.enter(), { ok: true, detail: 'sent' });
  assert.deepEqual(sh.writes, ['GO 11']);
  env.fg = { ...HUB };
  const r = await sender.ensureForeground();
  assert.equal(r.detail, 'foreground window is not this app (pid 6304, mk42-hub)');
  assert.deepEqual(sh.writes.slice(1), ['ABORT'], 'no FIND, no RAISE');
});

test('sender: the marker is not found (old role workspace title) → falls back to the old focused-window check', async () => {
  const env = { fg: { ...OWN }, find: () => 0 };
  const { sh, sender } = senderWith(env);
  assert.deepEqual(await sender.enter(), { ok: true, detail: 'sent' });
  assert.deepEqual(sh.writes, ['FIND 101100111000111100001111', 'PROBE', 'GO 11']);
  assert.equal(sender.ownHwnd, 11);
});

test('sender: requireIdle (a retry Enter) is not sent while the user is typing in this window', async () => {
  const env = { fg: { ...OWN, idle: 300 }, find: () => 11 };
  const { sh, sender } = senderWith(env);
  const r = await sender.enter({ requireIdle: true });
  assert.deepEqual(r, { ok: false, detail: 'user active' });
  assert.deepEqual(sh.typed, []);
  env.fg = { ...OWN, idle: 4000 };
  assert.equal((await sender.enter({ requireIdle: true })).ok, true);
});

test('sender: raised but VS Code never reports focus → not sent', async () => {
  const env = { fg: { ...HUB }, find: () => 11, onRaise: () => void (env.fg = { ...OWN }) };
  const { sh, sender } = senderWith(env, { focused: () => false });
  const r = await sender.ensureForeground();
  assert.deepEqual(r, { ok: false, detail: 'window lost focus' });
  assert.equal(sh.writes.at(-1), 'ABORT');
});

test('sender: an HWND learned on the old path (marker not found) is never raised, is forgotten on mismatch, and FIND is retried later', async () => {
  let t = 1_000_000;
  let findAnswer = 0;
  const env: { fg: Fg; find: () => number; onRaise: () => void } = { fg: { ...OWN }, find: () => findAnswer, onRaise: () => assert.fail('must not raise a legacy-learned window') };
  const sh = fakeShell2(env);
  const marker = markerSpy();
  const sender = new OsKeySender(silent, {
    spawner: sh.spawner,
    expectedPid: 500,
    isFocused: () => true,
    platform: 'win32',
    sleep: async () => {},
    ownWindow: marker.ownWindow,
    markerBits: () => '101100111000111100001111',
    now: () => t,
  });
  assert.deepEqual(await sender.enter(), { ok: true, detail: 'sent' });
  assert.deepEqual(sh.writes, ['FIND 101100111000111100001111', 'PROBE', 'GO 11']);
  // 통합 창이 앞 — 예전 길처럼 그대로 멈춰요(RAISE 없음, 곧바로 다시 찾지도 않음)
  env.fg = { ...HUB };
  const r = await sender.ensureForeground();
  assert.equal(r.ok, false);
  assert.equal(r.detail, 'foreground window is not this app (pid 6304, mk42-hub)');
  assert.deepEqual(sh.writes.slice(3), ['ABORT']);
  // 같은 pid의 다른 창이 앞이면 배운 HWND를 잊어요(예전 규칙)
  env.fg = { hwnd: 22, pid: 500, idle: 5000, proc: 'Mk42' };
  assert.match((await sender.enter()).detail, /another window \(hwnd 22\)/);
  assert.equal(sender.ownHwnd, undefined);
  // 예전 길에서도 requireIdle을 지켜요
  env.fg = { ...OWN, idle: 300 };
  assert.deepEqual(await sender.enter({ requireIdle: true }), { ok: false, detail: 'user active' });
  assert.deepEqual(sh.typed, ['{ENTER}']);
  // 간격이 지나면 표식으로 다시 찾고, 찾으면 그때부터 올리기 길
  t += 30_000;
  findAnswer = 11;
  env.fg = { ...HUB };
  env.onRaise = () => void (env.fg = { ...OWN });
  assert.deepEqual(await sender.ensureForeground(), { ok: true, detail: 'foreground' });
  assert.deepEqual(sh.writes.slice(-4), ['FIND 101100111000111100001111', 'PROBE', 'RAISE 11 77', 'GO 11']);
  assert.equal(marker.marks.length, 2);
});

test('sender: probe never raises and honours requireIdle', async () => {
  const env = { fg: { ...HUB }, find: () => 11, onRaise: () => assert.fail('probe must not raise') };
  const { sh, sender } = senderWith(env);
  assert.equal((await sender.probe({ requireIdle: true })).ok, false);
  env.fg = { ...OWN, idle: 300 };
  assert.deepEqual(await sender.probe({ requireIdle: true }), { ok: false, detail: 'user active' });
  env.fg = { ...OWN, idle: 4000 };
  assert.deepEqual(await sender.probe({ requireIdle: true }), { ok: true, detail: 'foreground' });
  assert.deepEqual(sh.typed, []);
});

test('sender: FIND takes time — the foreground is looked at again (PROBE) before deciding; a switch to another app meanwhile is never raised over', async () => {
  // 처음 READY = 통합 창·손 뗌, 찾는 동안 사용자가 메모장을 눌러 입력을 시작했어요
  const env: { fg: Fg; find: () => number; onRaise: () => void } = {
    fg: { ...HUB },
    find: () => {
      env.fg = { hwnd: 90, pid: 9, idle: 100, proc: 'notepad', cls: 'Notepad' };
      return 11;
    },
    onRaise: () => assert.fail('must not raise over notepad'),
  };
  const { sh, sender } = senderWith(env);
  const r = await sender.ensureForeground();
  assert.deepEqual(r, { ok: false, detail: 'foreground is notepad' });
  assert.deepEqual(sh.writes, ['FIND 101100111000111100001111', 'PROBE', 'ABORT']);

  // requireIdle도 찾기 뒤의 새 READY로 봐요(이 창이 앞이지만 찾는 동안 입력을 시작했어요)
  const env2: { fg: Fg; find: () => number } = {
    fg: { ...OWN, idle: 9000 },
    find: () => {
      env2.fg = { ...OWN, idle: 200 };
      return 11;
    },
  };
  const s2 = senderWith(env2);
  assert.deepEqual(await s2.sender.enter({ requireIdle: true }), { ok: false, detail: 'user active' });
  assert.deepEqual(s2.sh.typed, []);
});

test('sender: RAISE carries the foreground it was judged against — the script skips the raise when it changed in between, and the sender re-judges', async () => {
  // READY(PROBE)와 RAISE 사이에 사용자가 메모장으로 옮겼어요 — 스크립트는 올리지 않고 새 READY만, 확장은 그걸로 멈춰요
  const env: { fg: Fg; find: () => number; onRaise: () => void; beforeRaise: () => void } = {
    fg: { ...HUB },
    find: () => 11,
    onRaise: () => assert.fail('must not raise — the foreground changed'),
    beforeRaise: () => void (env.fg = { hwnd: 90, pid: 9, idle: 5000, proc: 'notepad', cls: 'Notepad' }),
  };
  const { sh, sender } = senderWith(env);
  const r = await sender.ensureForeground();
  assert.deepEqual(r, { ok: false, detail: 'foreground is notepad' });
  assert.deepEqual(sh.writes, ['FIND 101100111000111100001111', 'PROBE', 'RAISE 11 77', 'ABORT']);
});

test('sender: quietSince — any input after that moment stops the key (idle shorter than the time since)', async () => {
  const t = 1_000_000;
  const env = { fg: { ...OWN, idle: 2_500 }, find: () => 11 };
  const sh = fakeShell2(env);
  const sender = new OsKeySender(silent, {
    spawner: sh.spawner,
    expectedPid: 500,
    isFocused: () => true,
    platform: 'win32',
    sleep: async () => {},
    ownWindow: markerSpy().ownWindow,
    markerBits: () => '101100111000111100001111',
    now: () => t,
  });
  // 채운 지 3초, 마지막 입력은 2.5초 전 — 채운 뒤에 입력이 있었어요(1.5초 손 뗌은 넘었어도)
  assert.deepEqual(await sender.enter({ requireIdle: true, quietSince: t - 3_000 }), { ok: false, detail: 'user active' });
  assert.deepEqual(sh.typed, []);
  // 채운 지 2초, 마지막 입력 2.5초 전 — 채운 뒤로 입력 없음
  assert.deepEqual(await sender.enter({ requireIdle: true, quietSince: t - 2_000 }), { ok: true, detail: 'sent' });
  // 예전 길(표식 없음)에서도 지켜요
  const legacy = senderWith({ fg: { ...OWN, idle: 500 } }, { marker: null });
  assert.deepEqual(await legacy.sender.enter({ quietSince: Date.now() - 1_000 }), { ok: false, detail: 'user active' });
  assert.deepEqual(sh.typed, ['{ENTER}']);
});

test('sender: quietSince is judged at the moment the READY line came in — the wait after it (legacy focus re-check) does not raise the bar', async () => {
  // 우리 ^v가 끝나고 30ms 뒤 quietSince를 잡았어요(PowerShell 끝 → Node close). READY의 idle도 30ms — 그 뒤 입력 없음.
  // 예전 길은 READY 뒤 포커스를 다시 보려고 120ms 쉬어요(이 가짜 sleep은 시계를 그만큼 밀어요) — 그래도 보내야 해요
  let t = 1_000_000;
  const env = { fg: { ...OWN, idle: 30 } };
  const sh = fakeShell2(env);
  const sender = new OsKeySender(silent, {
    spawner: sh.spawner,
    expectedPid: 500,
    isFocused: () => true,
    platform: 'win32',
    sleep: async (ms: number) => void (t += ms),
    now: () => t,
  });
  assert.deepEqual(await sender.enter({ quietSince: t - 30 }), { ok: true, detail: 'sent' });
  assert.deepEqual(sh.typed, ['{ENTER}']);
  // 틱 단위(약 15.6ms) 만큼 READY의 idle이 짧게 나와도 보내요
  assert.deepEqual(await sender.enter({ quietSince: t - 40 }), { ok: true, detail: 'sent' });
  // quietSince 뒤에 진짜 입력이 있었으면(여유 50ms를 넘어) 여전히 멈춰요
  assert.deepEqual(await sender.enter({ quietSince: t - 200 }), { ok: false, detail: 'user active' });
  assert.deepEqual(sh.typed, ['{ENTER}', '{ENTER}']);
});

test('sender: keys delivered but VS Code focus moved right after → ok false with sent: true (an Enter that went out is not «not sent»)', async () => {
  let focused = true;
  const env: { fg: Fg; find: () => number } = { fg: { ...OWN }, find: () => 11 };
  const sh = fakeShell2(env);
  const sender = new OsKeySender(silent, {
    spawner: sh.spawner,
    expectedPid: 500,
    isFocused: () => focused,
    platform: 'win32',
    sleep: async () => {},
    ownWindow: markerSpy().ownWindow,
    markerBits: () => '101100111000111100001111',
  });
  assert.deepEqual(await sender.enter(), { ok: true, detail: 'sent' });
  // GO 뒤(키를 친 뒤) 포커스가 바뀌어요
  const sender2 = new OsKeySender(silent, {
    spawner: (f, a) => {
      const p = sh.spawner(f, a);
      return {
        ...p,
        write: (line: string) => {
          p.write(line);
          if (line.startsWith('GO ')) focused = false;
        },
      };
    },
    expectedPid: 500,
    isFocused: () => focused,
    platform: 'win32',
    sleep: async () => {},
    ownWindow: markerSpy().ownWindow,
    markerBits: () => '101100111000111100001111',
  });
  assert.deepEqual(await sender2.enter(), { ok: false, detail: 'sent, but focus changed during send', sent: true });
  assert.deepEqual(sh.typed, ['{ENTER}', '{ENTER}']);
  // 키 없이 전경만 맞출 때는 sent가 없어요
  focused = true;
  assert.deepEqual(await sender2.ensureForeground(), { ok: false, detail: 'focus changed' });
});

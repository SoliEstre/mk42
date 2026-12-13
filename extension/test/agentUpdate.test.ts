import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const stubUrl = pathToFileURL(join(here, 'helpers', 'vscode-stub.ts')).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'vscode') return { url: stubUrl, shortCircuit: true, format: 'module' };
    return next(specifier, context);
  },
});
const vs = (await import(stubUrl)) as typeof import('./helpers/vscode-stub.ts');
const {
  AgentUpdateButton,
  UPDATE_READY_CONTEXT,
  UPDATE_UNVERIFIED_CONTEXT,
  AGENT_WINDOW_CONTEXT,
  RESTART_UPDATED_COMMAND,
  SET_TITLE_LABEL_COMMAND,
  AGENT_RELOAD_COMMAND,
  AGENT_UPDATE_FROM_VSIX_COMMAND,
} = (await import('../src/agentUpdate.ts')) as typeof import('../src/agentUpdate.ts');
const { ErrorCode, RpcError } = await import('@mark42/protocol');

const silent = { info() {}, warn() {}, error() {}, debug() {}, show() {} };
const ID = 'anthropic.claude-code';

function setup(): { dir: string; done: () => void } {
  vs.reset();
  const dir = mkdtempSync(join(tmpdir(), 'mk42-upd-'));
  const running = join(dir, `${ID}-2.1.312-win32-x64`);
  mkdirSync(running);
  vs.state.extensions.set(ID, { id: ID, extensionPath: running, packageJSON: { version: '2.1.312' }, isActive: true, activate: async () => {} } as never);
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}
function install(dir: string, version: string, complete = true): void {
  const folder = join(dir, `${ID}-${version}-win32-x64`);
  mkdirSync(folder, { recursive: true });
  if (complete) writeFileSync(join(folder, 'package.json'), '{}');
}
const flags = (key: string) => vs.state.executed.filter((e) => e.id === 'setContext' && e.args[0] === key).map((e) => e.args[1]);
const ran = (id: string) => vs.state.executed.some((e) => e.id === id);

test('agent update: a newer, fully installed folder turns the button into «apply»; older, half-written or obsolete ones do not', async () => {
  const { dir, done } = setup();
  const b = new AgentUpdateButton(() => 'agent-claude', () => undefined, silent);
  try {
    assert.equal(await b.refresh(), undefined);
    assert.equal(flags(AGENT_WINDOW_CONTEXT).at(-1), true);
    install(dir, '2.1.9');
    assert.equal(await b.refresh(), undefined, 'older is not an update');
    install(dir, '2.1.314', false);
    assert.equal(await b.refresh(), undefined, 'still being written');
    install(dir, '2.1.314');
    assert.equal(await b.refresh(), '2.1.314');
    writeFileSync(join(dir, '.obsolete'), JSON.stringify({ [`${ID}-2.1.314-win32-x64`]: true }));
    assert.equal(await b.refresh(), undefined, 'one being removed is not an update');
    assert.deepEqual(flags(UPDATE_READY_CONTEXT).slice(-2), [true, false]);
  } finally {
    b.dispose();
    done();
  }
});

test('agent update: non-agent windows hide the button', async () => {
  const { done } = setup();
  const b = new AgentUpdateButton(() => 'editor', () => undefined, silent);
  try {
    await b.refresh();
    assert.equal(flags(AGENT_WINDOW_CONTEXT).at(-1), false);
  } finally {
    b.dispose();
    done();
  }
});

test('agent update: check asks the daemon for this agent only, then applies with consent via the Mk42 restart command', async () => {
  const { dir, done } = setup();
  const requests: unknown[] = [];
  const api = {
    request: async (method: string, params: unknown) => {
      requests.push([method, params]);
      if (method === 'extensions.status') return { updates: [] };
      install(dir, '2.1.314'); // the daemon installed it
      return { updates: [{ id: ID, installed: '2.1.314', latest: '2.1.314', status: 'updated', verification: 'verified' }] };
    },
  };
  const b = new AgentUpdateButton(() => 'agent-claude', () => api as never, silent);
  try {
    await b.check(); // declined
    assert.deepEqual(
      requests.filter((r) => (r as unknown[])[0] !== 'extensions.status'),
      [['extensions.checkUpdates', { ids: [ID] }]],
    );
    assert.ok(vs.state.messages.some((m) => m.text === '업데이트를 적용할까요?'));
    assert.ok(!ran(RESTART_UPDATED_COMMAND) && !ran('workbench.action.reloadWindow'), 'declined: nothing restarts');

    vs.state.commandImpl.set(RESTART_UPDATED_COMMAND, () => 1);
    vs.state.answers.push('업데이트 적용');
    await b.apply();
    assert.ok(ran(RESTART_UPDATED_COMMAND));
    assert.ok(!ran('workbench.action.reloadWindow'), 'restarted with the new version: no reload');
    assert.ok(!ran('workbench.action.restartExtensionHost'), 'plain restart would keep the old version');
  } finally {
    b.dispose();
    done();
  }
});

test('agent update: without the Mk42 restart command (older build) or when it changes nothing, apply reloads the window', async () => {
  const { dir, done } = setup();
  install(dir, '2.1.314');
  const b = new AgentUpdateButton(() => 'agent-claude', () => undefined, silent);
  try {
    vs.state.answers.push('업데이트 적용');
    await b.apply();
    assert.ok(ran('workbench.action.reloadWindow'));
    vs.state.executed = [];
    vs.state.commandImpl.set(RESTART_UPDATED_COMMAND, () => 0);
    vs.state.answers.push('업데이트 적용');
    await b.apply();
    assert.ok(ran(RESTART_UPDATED_COMMAND) && ran('workbench.action.reloadWindow'));
  } finally {
    b.dispose();
    done();
  }
});

test('agent update: up to date says so; a failed or skipped check shows why; no daemon still offers a reload', async () => {
  const { done } = setup();
  const reply = (updates: unknown[]) => () => ({ request: async () => ({ updates }) }) as never;
  try {
    const cases: [unknown[], string, string][] = [
      [[{ id: ID, status: 'current', installed: '2.1.312', latest: '2.1.312' }], 'info', '최신'],
      [[{ id: ID, status: 'failed', error: 'HTTP 503' }], 'warn', 'HTTP 503'],
      [[], 'warn', '확인하지 않았어요'],
      [[{ id: ID, status: 'updated', installed: '2.1.314' }], 'warn', '보이지 않아요'],
    ];
    for (const [updates, level, text] of cases) {
      vs.state.messages = [];
      const b = new AgentUpdateButton(() => 'agent-claude', reply(updates), silent);
      await b.check();
      assert.ok(vs.state.messages.some((m) => m.level === level && m.text.includes(text)), `${text}: ${JSON.stringify(vs.state.messages)}`);
      b.dispose();
    }
    vs.state.messages = [];
    const off = new AgentUpdateButton(() => 'agent-claude', () => undefined, silent);
    await off.check();
    assert.ok(vs.state.messages.some((m) => m.level === 'warn' && m.text.includes('데몬')));
    off.dispose();
  } finally {
    done();
  }
});

test('agent update: an unverified new version shows the warning button and asks with the disclaimer before anything is installed', async () => {
  const { dir, done } = setup();
  const calls: unknown[] = [];
  const pending = { id: ID, installed: '2.1.312', latest: '2.1.315', status: 'pending', verification: 'unverified', pending: '2.1.315', reason: 'no Marketplace build to compare with' };
  const api = {
    request: async (method: string, params: unknown) => {
      calls.push([method, params]);
      if (method === 'extensions.status') return { updates: [pending] };
      if (method === 'extensions.installUnverified') {
        install(dir, '2.1.315');
        return { ...pending, status: 'updated', installed: '2.1.315', installedVerification: 'unverified' };
      }
      return { updates: [pending] };
    },
  };
  const b = new AgentUpdateButton(() => 'agent-claude', () => api as never, silent);
  try {
    await b.refresh();
    assert.equal(flags(UPDATE_UNVERIFIED_CONTEXT).at(-1), true, 'warning button');
    // 나중에(취소): 아무것도 깔지 않아요
    await b.check();
    const ask = vs.state.messages.find((m) => m.text.includes('검증되지 않은 새 버전'));
    assert.ok(ask, 'asks');
    assert.ok(!calls.some((c) => (c as unknown[])[0] === 'extensions.installUnverified'), 'declined: nothing installed');
    // 위험을 감수하고 설치 → 그 버전만 → 적용할지 물음
    vs.state.answers.push('위험을 감수하고 설치', undefined);
    await b.check();
    assert.deepEqual(calls.find((c) => (c as unknown[])[0] === 'extensions.installUnverified'), ['extensions.installUnverified', { id: ID, version: '2.1.315' }]);
    assert.ok(vs.state.messages.some((m) => m.text === '업데이트를 적용할까요?'));
  } finally {
    b.dispose();
    done();
  }
});

test('agent update: a build that differs from the official build is explained as blocked; the VSIX path stays open', async () => {
  const { done } = setup();
  const blocked = { id: ID, installed: '2.1.312', latest: '2.1.313', status: 'blocked', verification: 'mismatch', reason: '3 differ, 0 missing, 1 extra files' };
  const api = { request: async (method: string) => (method === 'extensions.status' ? { updates: [] } : { updates: [blocked] }) };
  const b = new AgentUpdateButton(() => 'agent-claude', () => api as never, silent);
  try {
    vs.state.answers.push('VSIX에서 직접 설치…');
    await b.check();
    assert.ok(vs.state.messages.some((m) => m.level === 'error' && m.text.includes('공식 판과 달라서 설치하지 않았어요')));
    assert.ok(vs.state.messages.some((m) => m.text === '공식 Claude Code 빌드 설치'), 'the VSIX path is the verified official-VSIX flow');
    assert.ok(!ran('workbench.extensions.action.installVSIX'), 'no unverified VSIX install any more');
  } finally {
    b.dispose();
    done();
  }
});

test('agent update: a revoked build says «withdrawn from the official hash list» and a conflict says «references disagree» — neither calls it a different build', async () => {
  const cases: [string, string, RegExp][] = [
    ['revoked', 'anthropic.claude-code 2.1.313 (win32-x64) was revoked from the official hash list: bad build', /공식 해시 목록에서 회수된 판이라 설치하지 않았어요/],
    ['conflict', 'official references disagree for anthropic.claude-code 2.1.313 (local vs hashList): 1 differ', /공식 기준끼리 서로 달라서/],
  ];
  for (const [blockKind, reason, re] of cases) {
    const { done } = setup();
    const blocked = { id: ID, installed: '2.1.312', latest: '2.1.313', status: 'blocked', verification: 'mismatch', blockKind, reason };
    const api = { request: async (method: string) => (method === 'extensions.status' ? { updates: [] } : { updates: [blocked] }) };
    const b = new AgentUpdateButton(() => 'agent-claude', () => api as never, silent);
    try {
      vs.state.answers.push('VSIX에서 직접 설치…');
      await b.check();
      const m = vs.state.messages.find((x) => x.level === 'error');
      assert.ok(m && re.test(m.text), `${blockKind}: ${m?.text}`);
      assert.ok(!m!.text.includes('공식 판과 달라서'), `${blockKind}: not «differs»`);
      const detail = vs.state.messageDetails.find((x) => x.text === m!.text)?.detail ?? '';
      assert.ok(!detail.includes('변조'), `${blockKind}: not «tampered» (${detail})`);
      assert.ok(detail.includes('이유: '), `${blockKind}: reason line (${detail})`);
      assert.ok(vs.state.messages.some((x) => x.text === '공식 Claude Code 빌드 설치'), 'the verified official-VSIX flow is offered');
    } finally {
      b.dispose();
      done();
    }
  }
});

test('official VSIX: after a revoked block the copied prompt never names the revoked version (latest stable release instead)', async () => {
  const { done } = setup();
  const blocked = {
    id: ID,
    installed: '2.1.312',
    latest: '2.1.340',
    status: 'blocked',
    verification: 'mismatch',
    blockKind: 'revoked',
    reason: 'anthropic.claude-code 2.1.340 (win32-x64) was revoked from the official hash list: bad build',
  };
  const api = { request: async () => ({ updates: [blocked] }) };
  const b = new AgentUpdateButton(() => 'agent-claude', () => api as never, silent);
  try {
    vs.state.answers.push('VSIX에서 직접 설치…', '내 에이전트에게 줄 프롬프트 복사', undefined);
    await b.check();
    const prompt = vs.state.clipboard.at(-1) ?? '';
    assert.ok(prompt.includes(ID), prompt);
    assert.ok(!prompt.includes('2.1.340'), `the revoked version is not suggested: ${prompt}`);
    assert.ok(prompt.includes(`${ID}-<`), 'the file name uses the version placeholder');
  } finally {
    b.dispose();
    done();
  }
});

test('agent update: the running version (with its verification) is shown left of the buttons on both agent views; clicking it checks', async () => {
  const { done } = setup();
  const labels: unknown[][] = [];
  vs.state.commandImpl.set(SET_TITLE_LABEL_COMMAND, (...a: unknown[]) => void labels.push(a));
  const api = { request: async () => ({ updates: [{ id: ID, installed: '2.1.312', installedVerification: 'verified', status: 'current' }] }) };
  const b = new AgentUpdateButton(() => 'agent-claude', () => api as never, silent);
  try {
    await b.refresh();
    assert.deepEqual(
      labels.map((l) => [l[0], l[1], l[3]]),
      [
        ['claudeVSCodeSidebarSecondary', '2.1.312 ✓', 'mark42.agentUpdate.check'],
        ['claudeVSCodeSidebar', '2.1.312 ✓', 'mark42.agentUpdate.check'],
      ],
    );
    assert.match(String(labels[0]![2]), /대조 검증됨/);
    await b.refresh();
    assert.equal(labels.length, 2, 'unchanged: not re-registered');
  } finally {
    b.dispose();
    done();
  }
});

test('agent update: the version tooltip names where the verification came from (official build, hash list, both); the ✓ stays the same', async () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [{}, /^공식 판과 대조 검증됨$/m],
    [{ installedVerifiedBy: 'local' }, /^공식 판과 대조 검증됨$/m],
    [{ installedVerifiedBy: 'hashList' }, /^공식 해시 목록과 대조 검증됨$/m],
    [{ installedVerifiedBy: 'both' }, /^공식 판·공식 해시 목록과 모두 대조 검증됨$/m],
  ];
  for (const [extra, re] of cases) {
    const { done } = setup();
    const labels: unknown[][] = [];
    vs.state.commandImpl.set(SET_TITLE_LABEL_COMMAND, (...a: unknown[]) => void labels.push(a));
    const api = { request: async () => ({ updates: [{ id: ID, installed: '2.1.312', installedVerification: 'verified', status: 'current', ...extra }] }) };
    const b = new AgentUpdateButton(() => 'agent-claude', () => api as never, silent);
    try {
      await b.refresh();
      assert.equal(labels[0]![1], '2.1.312 ✓');
      assert.match(String(labels[0]![2]), re);
    } finally {
      b.dispose();
      done();
    }
  }
});

test('agent update: the reload button is separate — it restarts after confirmation, and uses the new version when one is installed; check never reloads', async () => {
  const { dir, done } = setup();
  const b = new AgentUpdateButton(() => 'agent-claude', () => ({ request: async (m: string) => (m === 'extensions.status' ? { updates: [] } : { updates: [{ id: ID, status: 'current', installed: '2.1.312', latest: '2.1.312' }] }) }) as never, silent);
  try {
    await b.check();
    assert.ok(!ran('workbench.action.restartExtensionHost') && !ran('workbench.action.reloadWindow'), 'check alone never reloads');
    assert.ok(vs.state.messages.some((m) => m.text.includes('최신')));
    vs.state.answers.push('다시 로드');
    await vs.commands.executeCommand(AGENT_RELOAD_COMMAND);
    assert.ok(ran('workbench.action.restartExtensionHost'));
    vs.state.executed = [];
    install(dir, '2.1.314');
    vs.state.commandImpl.set(RESTART_UPDATED_COMMAND, () => 1);
    vs.state.answers.push('업데이트 적용');
    await vs.commands.executeCommand(AGENT_RELOAD_COMMAND);
    assert.ok(ran(RESTART_UPDATED_COMMAND) && !ran('workbench.action.restartExtensionHost'), 'a plain restart would bring the old version back');
  } finally {
    b.dispose();
    done();
  }
});

test('agent update: first run — the agent extension is missing and waits for approval: asked once, installed, then reload offered', async () => {
  vs.reset();
  const dir = mkdtempSync(join(tmpdir(), 'mk42-upd-'));
  const calls: string[] = [];
  const pending = { id: ID, latest: '2.1.315', status: 'pending', verification: 'unverified', pending: '2.1.315', reason: 'no official build hashes to compare with' };
  const api = {
    request: async (method: string) => {
      calls.push(method);
      if (method === 'extensions.installUnverified') return { ...pending, status: 'updated', installed: '2.1.315', installedVerification: 'unverified' };
      return { updates: [pending] };
    },
  };
  const b = new AgentUpdateButton(() => 'agent-claude', () => api as never, silent);
  try {
    vs.state.answers.push('위험을 감수하고 설치', '다시 불러오기');
    await b.refresh();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(vs.state.messages.some((m) => m.text.includes('검증되지 않은 새 버전')), 'asks without any button of the missing extension');
    assert.ok(calls.includes('extensions.installUnverified'));
    assert.ok(vs.state.messages.some((m) => m.text.includes('창을 다시 불러와 시작할까요')), 'offers a reload');
    const asked = vs.state.messages.filter((m) => m.text.includes('검증되지 않은 새 버전')).length;
    await b.refresh();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(vs.state.messages.filter((m) => m.text.includes('검증되지 않은 새 버전')).length, asked, 'once per version');
  } finally {
    b.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 공식 VSIX 길: 프롬프트 복사 → 파일 고르기 → 데몬 검증 설치(extensions.installVsix), 옛 데몬 대비, 데몬이 권할 때 ----

const CODEX = 'openai.chatgpt';
function codexSetup(running = '26.1101.1'): { dir: string; done: () => void } {
  vs.reset();
  const dir = mkdtempSync(join(tmpdir(), 'mk42-upd-'));
  const folder = join(dir, `${CODEX}-${running}-win32-x64`);
  mkdirSync(folder);
  vs.state.extensions.set(CODEX, { id: CODEX, extensionPath: folder, packageJSON: { version: running }, isActive: true, activate: async () => {} } as never);
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const OFFER = { reason: 'gallery-behind', targetPlatform: 'win32-x64', version: '26.1201.1' } as const;
const settle = () => new Promise((r) => setTimeout(r, 20));

test('official VSIX: «install from VSIX» copies a prompt naming the id, platform, version and the official listing, then the chosen file goes to the daemon and is applied', async () => {
  const { dir, done } = codexSetup();
  const calls: unknown[][] = [];
  const state = { id: CODEX, status: 'current', installed: '26.1101.1', latest: '26.1101.1', userVsix: OFFER };
  const api = {
    request: async (method: string, params: unknown) => {
      calls.push([method, params]);
      if (method === 'extensions.status') return { updates: [state] };
      if (method === 'extensions.installVsix') {
        mkdirSync(join(dir, `${CODEX}-26.1201.1-win32-x64`));
        writeFileSync(join(dir, `${CODEX}-26.1201.1-win32-x64`, 'package.json'), '{}');
        return { id: CODEX, status: 'updated', installed: '26.1201.1', latest: '26.1201.1', verification: 'verified', source: 'user-vsix' };
      }
      throw new Error(method);
    },
  };
  vs.state.answers.push('나중에'); // the gallery-behind toast on the first refresh
  const b = new AgentUpdateButton(() => 'agent-codex', () => api as never, silent);
  try {
    await settle();
    vs.state.messages = [];
    vs.state.openDialogResult = [vs.Uri.file('C:\\Users\\me\\Downloads\\openai.chatgpt-26.1201.1-win32-x64.vsix')];
    vs.state.answers.push('내 에이전트에게 줄 프롬프트 복사', 'VSIX 파일 고르기…', undefined /* apply? → later */);
    await vs.commands.executeCommand(AGENT_UPDATE_FROM_VSIX_COMMAND);
    assert.equal(vs.state.messages[0]!.text, '공식 Codex 빌드 설치');
    const prompt = vs.state.clipboard.at(-1) ?? '';
    for (const part of [CODEX, 'win32-x64', '26.1201.1', 'https://marketplace.visualstudio.com/items?itemName=openai.chatgpt', 'Downloads', 'OpenAI']) assert.ok(prompt.includes(part), `${part} in ${prompt}`);
    assert.ok(!/VS ?Code/i.test(prompt), 'never names the editor');
    assert.ok(prompt.includes('설치는 하지 말아 주세요'), 'Korean UI → Korean prompt');
    const opened = vs.state.openDialogCalls[0] as { filters: Record<string, string[]>; canSelectMany: boolean; defaultUri: { fsPath: string } };
    assert.deepEqual(opened.filters, { VSIX: ['vsix'] });
    assert.equal(opened.canSelectMany, false);
    assert.match(opened.defaultUri.fsPath, /Downloads$/);
    assert.deepEqual(calls.find((c) => c[0] === 'extensions.installVsix'), ['extensions.installVsix', { id: CODEX, path: 'C:\\Users\\me\\Downloads\\openai.chatgpt-26.1201.1-win32-x64.vsix' }]);
    assert.ok(vs.state.messages.some((m) => m.text === '업데이트를 적용할까요?'), 'the installed version is offered for apply');
    assert.ok(!ran('workbench.extensions.action.installVSIX') && !ran('workbench.extensions.command.installFromVSIX'));
  } finally {
    b.dispose();
    done();
  }
});

test('official VSIX: a chosen file without a reference asks with the disclaimer (no VSIX button, no loop) and installs via installUnverified; a differing file is explained', async () => {
  const { done } = codexSetup();
  const calls: unknown[][] = [];
  let reply: Record<string, unknown> = { id: CODEX, status: 'pending', pending: '26.1201.1', latest: '26.1201.1', verification: 'unverified', source: 'user-vsix', reason: 'no official build hashes to compare with' };
  const api = {
    request: async (method: string, params: unknown) => {
      calls.push([method, params]);
      if (method === 'extensions.status') return { updates: [] };
      if (method === 'extensions.installVsix') return reply;
      if (method === 'extensions.installUnverified') return { id: CODEX, status: 'updated', installed: '26.1201.1', latest: '26.1201.1', installedVerification: 'unverified' };
      throw new Error(method);
    },
  };
  const b = new AgentUpdateButton(() => 'agent-codex', () => api as never, silent);
  try {
    await settle();
    vs.state.openDialogResult = [vs.Uri.file('C:\\d\\c.vsix')];
    vs.state.answers.push('VSIX 파일 고르기…', '위험을 감수하고 설치');
    await b.officialVsix();
    const ask = vs.state.messages.find((m) => m.text.includes('고른 파일(Codex 26.1201.1)을 공식 판과 대조 검증하지 못했어요'));
    assert.ok(ask, JSON.stringify(vs.state.messages));
    assert.deepEqual(vs.state.messageItems.find((m) => m.text === ask!.text)?.items, ['위험을 감수하고 설치'], 'no VSIX button on the disclaimer (no loop)');
    assert.deepEqual(calls.find((c) => c[0] === 'extensions.installUnverified'), ['extensions.installUnverified', { id: CODEX, version: '26.1201.1' }]);

    vs.state.messages = [];
    reply = { id: CODEX, status: 'blocked', latest: '26.1201.1', verification: 'mismatch', blockKind: 'mismatch', source: 'user-vsix', reason: '1 differ, 0 missing, 0 extra files (a.js)' };
    vs.state.answers.push('VSIX 파일 고르기…', undefined);
    await b.officialVsix();
    const err = vs.state.messages.find((m) => m.level === 'error');
    assert.equal(err?.text, '고른 Codex 파일이 공식 판과 달라서 설치하지 않았어요.');
  } finally {
    b.dispose();
    done();
  }
});

test('official VSIX: an old daemon (no extensions.installVsix) falls back to the app install of the chosen file only after the unverified disclaimer; other errors are shown', async () => {
  const { done } = codexSetup();
  let err: Error = new RpcError(ErrorCode.MethodNotFound, 'extensions.installVsix');
  const api = {
    request: async (method: string) => {
      if (method === 'extensions.status') return { updates: [] };
      throw err;
    },
  };
  const b = new AgentUpdateButton(() => 'agent-codex', () => api as never, silent);
  try {
    await settle();
    const uri = vs.Uri.file('C:\\d\\c.vsix');
    vs.state.openDialogResult = [uri];
    // 옛 데몬은 대조할 수 없어요 — 검증 없이 깐다는 면책 확인을 먼저 보이고, 취소하면 깔지 않아요
    vs.state.answers.push('VSIX 파일 고르기…', undefined);
    await b.officialVsix();
    const warned = vs.state.messages.find((m) => m.text === '지금 돌고 있는 Mark42 데몬은 이 파일을 공식 판과 대조할 수 없어요.');
    assert.ok(warned, JSON.stringify(vs.state.messages));
    assert.deepEqual(vs.state.messageItems.find((m) => m.text === warned!.text)?.items, ['위험을 감수하고 설치']);
    assert.ok(!ran('workbench.extensions.command.installFromVSIX'), 'cancelled → nothing installed');
    vs.state.answers.push('VSIX 파일 고르기…', '위험을 감수하고 설치');
    await b.officialVsix();
    const fallback = vs.state.executed.find((e) => e.id === 'workbench.extensions.command.installFromVSIX');
    assert.deepEqual(fallback?.args, [[uri]], 'the same chosen file, only after the disclaimer');
    vs.state.executed = [];
    err = new Error('the chosen file is built for linux-x64; this PC needs win32-x64');
    vs.state.answers.push('VSIX 파일 고르기…');
    await b.officialVsix();
    assert.ok(!ran('workbench.extensions.command.installFromVSIX'));
    assert.ok(vs.state.messages.some((m) => m.level === 'warn' && m.text.includes('linux-x64')));
  } finally {
    b.dispose();
    done();
  }
});

test('official VSIX: a missing agent with no build for this PC offers the official build and retry; a gallery-behind offer toasts once per version', async () => {
  vs.reset();
  let st: Record<string, unknown> = { id: CODEX, status: 'failed', error: 'no release for win32-x64', userVsix: { reason: 'no-gallery-build', targetPlatform: 'win32-x64' } };
  const api = { request: async (method: string) => (method === 'extensions.status' ? { updates: [st] } : { updates: [st] }) };
  const b = new AgentUpdateButton(() => 'agent-codex', () => api as never, silent);
  try {
    await settle();
    const warn = vs.state.messages.find((m) => m.level === 'warn');
    assert.equal(warn?.text, 'Codex은(는) 아직 Open VSX에 이 PC용 판이 없어요. 대신 공식 빌드를 설치할 수 있어요.');
    assert.deepEqual(vs.state.messageItems.find((m) => m.text === warn!.text)?.items, ['공식 빌드 받기…', '다시 시도']);
  } finally {
    b.dispose();
  }
  const { done } = codexSetup();
  st = { id: CODEX, status: 'current', installed: '26.1101.1', latest: '26.1101.1', userVsix: OFFER };
  const c = new AgentUpdateButton(() => 'agent-codex', () => api as never, silent);
  try {
    await settle();
    await c.refresh();
    await c.refresh();
    const toasts = vs.state.messages.filter((m) => m.text.includes('더 새 공식 Codex 26.1201.1'));
    assert.equal(toasts.length, 1, 'once per version');
    assert.match(toasts[0]!.text, /Open VSX에는 26\.1101\.1/);
    st = { ...st, userVsix: { ...OFFER, version: '26.1202.1' } };
    await c.refresh();
    assert.equal(vs.state.messages.filter((m) => m.text.includes('더 새 공식 Codex')).length, 2, 'a newer listed version toasts again');
    // 갤러리 판을 모르면(Open VSX에 이 PC용 정식판 없음) 깔린 판을 «Open VSX 판» 으로 쓰지 않아요
    st = { id: CODEX, status: 'current', installed: '26.1101.1', userVsix: { ...OFFER, version: '26.1203.1' } };
    await c.refresh();
    const noGallery = vs.state.messages.filter((m) => m.text.includes('더 새 공식 Codex 26.1203.1')).at(-1);
    assert.ok(noGallery && /이 PC용 정식판이 없어요/.test(noGallery.text) && !noGallery.text.includes('26.1101.1'), noGallery?.text);
  } finally {
    c.dispose();
    done();
  }
});

test('official VSIX: from a non-agent window the agent is picked first; the prompt falls back to the latest stable release without a version', async () => {
  vs.reset();
  vs.state.l10nBundle = undefined; // English UI
  const api = { request: async () => ({ updates: [] }) };
  const b = new AgentUpdateButton(() => undefined, () => api as never, silent);
  try {
    vs.state.quickPickChoice = (items) => (items as { description: string }[]).find((i) => i.description === CODEX);
    vs.state.answers.push('Copy a prompt for my agent', undefined);
    await vs.commands.executeCommand(AGENT_UPDATE_FROM_VSIX_COMMAND);
    const prompt = vs.state.clipboard.at(-1) ?? '';
    assert.match(prompt, /^Please download the official VSIX package of the Codex extension for me\. Do not install it\./);
    assert.ok(prompt.includes('- Version: the latest stable release (never a pre-release)'));
    assert.ok(prompt.includes(`${CODEX}-<version>-`));
    assert.ok(!/VS ?Code/i.test(prompt));
  } finally {
    b.dispose();
  }
});

test('official VSIX: when the daemon announces the new state before answering installVsix, the unverified disclaimer is still asked only once', async () => {
  vs.reset();
  let st: Record<string, unknown> = { id: CODEX, status: 'failed', error: 'no release that runs on this app yet', userVsix: { reason: 'no-gallery-build', targetPlatform: 'win32-x64' } };
  const pendingState = { id: CODEX, status: 'pending', pending: '26.1209.1', latest: '26.1209.1', verification: 'unverified', source: 'user-vsix', reason: 'no official build hashes to compare with' };
  let b!: InstanceType<typeof AgentUpdateButton>;
  const api = {
    request: async (method: string) => {
      if (method === 'extensions.status') return { updates: [st] };
      if (method === 'extensions.installVsix') {
        // 데몬은 응답 전에 extensions.updated를 보내요 → 창이 refresh
        st = pendingState;
        await b.refresh();
        return pendingState;
      }
      return { updates: [st] };
    },
  };
  b = new AgentUpdateButton(() => 'agent-codex', () => api as never, silent);
  try {
    await settle();
    vs.state.messages = [];
    vs.state.openDialogResult = [vs.Uri.file('C:\\d\\c.vsix')];
    vs.state.answers.push('VSIX 파일 고르기…', undefined, undefined, undefined);
    await b.officialVsix();
    await settle();
    const asks = vs.state.messages.filter((m) => m.text.includes('공식 판과 대조 검증하지 못했어요') || m.text.includes('검증되지 않은 새 버전'));
    assert.equal(asks.length, 1, JSON.stringify(vs.state.messages));
  } finally {
    b.dispose();
  }
});

test('codex supply: Open VSX has no release — «check for updates» offers the official build instead of «up to date» (installed) or the raw error (missing), once', async () => {
  const { done } = codexSetup('26.1209.1');
  const calls: string[] = [];
  let st: Record<string, unknown> = { id: CODEX, status: 'current', installed: '26.1209.1', installedVerification: 'verified', userVsix: { reason: 'no-gallery-build', targetPlatform: 'win32-x64' } };
  const api = {
    request: async (method: string) => {
      calls.push(method);
      return { updates: [st] };
    },
  };
  const labels: unknown[][] = [];
  vs.state.commandImpl.set(SET_TITLE_LABEL_COMMAND, (...a: unknown[]) => void labels.push(a));
  const b = new AgentUpdateButton(() => 'agent-codex', () => api as never, silent);
  try {
    await settle();
    vs.state.messages = [];
    vs.state.answers.push('공식 빌드 받기…', undefined);
    await b.check();
    assert.ok(calls.includes('extensions.checkUpdates'));
    const info = vs.state.messages.filter((m) => m.level === 'info');
    assert.equal(info[0]?.text, 'Codex 26.1209.1이(가) 깔려 있지만 Open VSX에 이 PC용 Codex 정식판이 없어서 거기서는 올릴 수 없어요. 대신 더 새 공식 빌드를 설치하세요.');
    assert.ok(!vs.state.messages.some((m) => /최신이에요|up to date/.test(m.text)), 'not «up to date»');
    assert.ok(vs.state.messages.some((m) => m.text === '공식 Codex 빌드 설치'), 'GET_OFFICIAL opens the official VSIX flow');
    // 버전 글자의 풍선 도움말에도
    assert.match(String(labels.at(-1)?.[2]), /Open VSX에 이 PC용 판이 없어요/);
  } finally {
    b.dispose();
    done();
  }
  vs.reset();
  st = { id: CODEX, status: 'failed', error: 'no release that runs on this app yet', userVsix: { reason: 'no-gallery-build', targetPlatform: 'win32-x64' } };
  const c = new AgentUpdateButton(() => 'agent-codex', () => api as never, silent);
  try {
    await settle();
    vs.state.messages = [];
    vs.state.answers.push(undefined, undefined);
    await c.check();
    await settle();
    const offers = vs.state.messages.filter((m) => m.text.includes('아직 Open VSX에 이 PC용 판이 없어요'));
    assert.equal(offers.length, 1, JSON.stringify(vs.state.messages));
    assert.ok(!vs.state.messages.some((m) => m.text.includes('업데이트를 확인·설치하지 못했어요')), 'not the raw failure');
  } finally {
    c.dispose();
  }
});

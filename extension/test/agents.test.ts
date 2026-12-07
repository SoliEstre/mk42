import { test } from 'node:test';
import assert from 'node:assert/strict';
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
const { ClaudeAdapter, CodexAdapter } = (await import('../src/agents.ts')) as typeof import('../src/agents.ts');

const silent = { info() {}, warn() {}, error() {}, debug() {}, show() {} };
const SID = '0b6c4f7e-1111-2222-3333-444455556666';

function withClaude(): void {
  vs.reset();
  vs.state.extensions.set('anthropic.claude-code', { id: 'anthropic.claude-code', packageJSON: { version: '2.1.301' }, isActive: true, activate: async () => {} });
}

test('claude: editor.open (sidebar) is sendable', async () => {
  withClaude();
  const r = await new ClaudeAdapter(silent).open(SID, 'go');
  assert.deepEqual(r, { filled: true });
});

test('claude: URI fallback fills an editor tab — not sendable, routed back to this window', async () => {
  withClaude();
  vs.state.commandImpl.set('claude-vscode.editor.open', () => {
    throw new Error('contract changed');
  });
  const r = await new ClaudeAdapter(silent).open(SID, 'go');
  assert.equal(r.sendable, false);
  assert.match(r.detail ?? '', /uri-fallback/);
  assert.equal(vs.state.openedExternal[0], `vscode://anthropic.claude-code/open?session=${SID}&prompt=go&windowId=1`);
});

test('codex: thread URI goes through asExternalUri (windowId) before openExternal', async () => {
  vs.reset();
  vs.state.extensions.set('openai.chatgpt', { id: 'openai.chatgpt', packageJSON: { version: '26.1007.21434' }, isActive: true, activate: async () => {} });
  await new CodexAdapter(silent).open('019a0000-0000-7000-8000-000000000001', undefined);
  assert.deepEqual(vs.state.openedExternal, ['vscode://openai.chatgpt/local/019a0000-0000-7000-8000-000000000001?windowId=1']);
});

test('codex: applySetting picks from the composer slash menu — paste « /<menu>», Enter, paste the item id, Enter; clipboard restored', async () => {
  vs.reset();
  vs.state.extensions.set('openai.chatgpt', { id: 'openai.chatgpt', packageJSON: { version: '26.1201.41126' }, isActive: true, activate: async () => {} });
  let clip = 'user clipboard';
  const log: string[] = [];
  const orig = { ...vs.env.clipboard };
  // 가짜 클립보드(스텁의 writeText는 인자를 안 받는 꼴이라 넓혀서 바꿔 끼워요)
  const cb = vs.env.clipboard as { readText: () => Promise<string>; writeText: (t: string) => Promise<void> };
  cb.readText = async () => clip;
  cb.writeText = async (t: string) => {
    clip = t;
  };
  // 가짜 Codex 입력창: « /메뉴»+Enter = 하위 메뉴(«/»만 남아요), 검색어+Enter = 맞는 항목이 있으면 «/검색어»를 지워요(없으면 메뉴만 닫혀 글이 남아요)
  let composer = 'draft';
  let keysOk = true;
  const items = new Set(['xhigh', 'high']);
  const sender = {
    paste: async (withEnter: boolean) => {
      log.push(`paste:${clip}${withEnter ? '+enter' : ''}`);
      composer += clip;
      return { ok: true, detail: 'sent' };
    },
    enter: async () => {
      log.push('enter');
      const m = / \/(model|reasoning)$/.exec(composer);
      if (m) composer = composer.slice(0, -m[1]!.length);
      else {
        const q = /\/(\S+)$/.exec(composer);
        if (q && items.has(q[1]!)) composer = composer.slice(0, -q[0].length);
      }
      return { ok: true, detail: 'sent' };
    },
    keys: async (k: string) => {
      log.push(`keys:${k}`);
      if (!keysOk) return { ok: false, detail: 'window lost focus' };
      if (k === '^a^c^{END}' && composer) clip = composer;
      else if (k === '^a^v') composer = clip;
      else if (k === '^a{DEL}') composer = '';
      return { ok: true, detail: 'sent' };
    },
  };
  try {
    const a = new CodexAdapter(silent);
    const r = await a.applySetting(sender as never, '/reasoning xhigh');
    assert.deepEqual(r, { ok: true, detail: 'reasoning xhigh' });
    assert.deepEqual(log, ['keys:^a^c^{END}', 'paste: /reasoning', 'enter', 'paste:xhigh', 'enter', 'keys:^a^c^{END}']);
    assert.equal(composer, 'draft ');
    assert.equal(clip, 'user clipboard');
    // 메뉴에 맞는 항목이 없으면(모델이 안 받는 강도) Enter는 메뉴만 닫아요 — 처음 글로 되돌리고 실패로 알려요(뒤에 프롬프트를 보내지 않게)
    log.length = 0;
    composer = 'draft';
    const miss = await a.applySetting(sender as never, '/reasoning low');
    assert.deepEqual(miss, { ok: false, detail: 'reasoning low: no matching item in the Codex menu' });
    assert.equal(composer, 'draft');
    assert.equal(log.at(-1), 'keys:^a^v');
    assert.equal(clip, 'user clipboard');
    // 빈 입력창이었으면 지우기만
    composer = '';
    log.length = 0;
    assert.equal((await a.applySetting(sender as never, '/reasoning low')).ok, false);
    assert.equal(composer, '');
    assert.equal(log.at(-1), 'keys:^a{DEL}');
    assert.ok(vs.state.executed.some((e) => e.id === 'chatgpt.openSidebar'), 'focuses the Codex input first');
    // 모르는 꼴은 키를 하나도 치지 않아요
    log.length = 0;
    const bad = await a.applySetting(sender as never, '/reasoning ultra');
    assert.equal(bad.ok, false);
    assert.deepEqual(log, []);
    // 붙여 넣기가 막히면(전경 창이 아님) 거기서 멈춰요 — Enter를 치지 않아요
    sender.paste = async () => ({ ok: false, detail: 'foreground window is not this app' });
    const stopped = await a.applySetting(sender as never, '/model gpt-5.5');
    assert.deepEqual(stopped, { ok: false, detail: 'model: foreground window is not this app' });
    assert.deepEqual(log, ['keys:^a^c^{END}']);
    // 입력창을 읽지 못하면(포커스를 잃음) 아무것도 치지 않아요
    log.length = 0;
    keysOk = false;
    assert.deepEqual(await a.applySetting(sender as never, '/model gpt-5.5'), { ok: false, detail: 'model: window lost focus' });
    assert.deepEqual(log, ['keys:^a^c^{END}']);
    assert.equal(clip, 'user clipboard');
  } finally {
    vs.env.clipboard.readText = orig.readText;
    vs.env.clipboard.writeText = orig.writeText;
  }
});

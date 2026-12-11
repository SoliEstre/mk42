// EG 현황 표시 규칙(lib/egFormat.ts) — vscode 없이: 라벨·«모름»·낡음·보드 상태·주소 다듬기·자동 열기·허용 목록·HTML 이스케이프·CSP
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import type { EgProjectStatus } from '@mark42/protocol';
import {
  adoptedLabel,
  allowedDocRel,
  boardOrigin,
  boardStateLabel,
  browserOpenArgs,
  digestLine,
  egContextValues,
  egCsp,
  egHtml,
  egValueLabel,
  hasEgStatusTab,
  isEgProjectStatus,
  isStale,
  liveLabel,
  openableTargets,
  originLine,
  overviewDescription,
  parseEgMessage,
  parseShowEg,
  plainLabel,
  renderOverviewBody,
  renderStatusBody,
  shouldAutoOpen,
  subscalerLabel,
  superscalarLabel,
  targetPickItem,
  type AutoOpenInput,
  type EgRenderContext,
} from '../src/lib/egFormat.ts';
import { sourceText, type Translate } from '../src/lib/l10n.ts';
import { KO_BUNDLE } from './helpers/l10n.ts';
import { egBoard, egModel } from './egFixtures.ts';

const ko: Translate = (m, ...a) => sourceText(Object.hasOwn(KO_BUNDLE, m) ? KO_BUNDLE[m]! : m, ...a);
const ctx = (over: Partial<EgRenderContext> = {}): EgRenderContext => ({ t: ko, connected: true, loading: false, unsupported: false, folderPath: 'C:\\Dev\\proj', ...over });

test('value labels follow eg-status notes §5: value, default, invalid, unknown, raw, off, upstream', () => {
  assert.deepEqual(egValueLabel({ value: 'sprint', basis: 'marker', source: 'AGENTS.md#L5' }, ko), { text: 'sprint', tone: 'value', title: 'AGENTS.md#L5', stale: false });
  assert.equal(egValueLabel({ value: 'compact', basis: 'resolver', source: null }, ko).text, 'compact');
  assert.deepEqual(egValueLabel({ value: 'auto', basis: 'default', source: null }, ko), { text: 'auto · 기본값', tone: 'default', title: null, stale: false });
  const inv = egValueLabel({ value: null, basis: 'invalid', source: 'AGENTS.md#L9' }, ko);
  assert.equal(inv.text, '선언 판독 불가');
  assert.equal(inv.tone, 'invalid');
  assert.equal(inv.title, 'AGENTS.md#L9');
  // 모름: basis unknown·value null·빠짐·모르는 basis 문자열·이상한 값
  for (const v of [{ value: null, basis: 'unknown', source: null }, { value: 'x', basis: 'unknown', source: null }, { value: null, basis: 'marker', source: null }, undefined, null, 'x', { value: 3, basis: 'marker' }]) {
    const l = egValueLabel(v, ko);
    assert.equal(l.text, '모름', JSON.stringify(v));
    assert.equal(l.tone, 'unknown');
  }
  assert.equal(egValueLabel({ value: 'x', basis: 'wizardry', source: null }, ko).text, '모름', 'unknown basis string → 모름');
  assert.equal(egValueLabel({ value: null, basis: 'unknown', source: null, raw: 'turbo' }, ko).text, '모름 (turbo)');
  assert.equal(egValueLabel({ value: false, basis: 'marker', source: null }, ko).text, '꺼짐');
  assert.equal(egValueLabel({ value: 'off', basis: 'marker', source: null }, ko, 'toggle').text, '꺼짐');
  assert.equal(egValueLabel({ value: 'off', basis: 'default', source: null }, ko, 'toggle').text, '꺼짐 · 기본값');
  assert.equal(egValueLabel({ value: 'off', basis: 'marker', source: null }, ko).text, 'off', 'only toggles map off → 꺼짐');
  assert.equal(egValueLabel({ value: true, basis: 'marker', source: null }, ko).text, '켜짐');
  assert.equal(egValueLabel({ value: 'none', basis: 'marker', source: null }, ko, 'edition').text, '업스트림');
  assert.equal(egValueLabel({ value: 'auto', basis: 'marker', source: null, stale: true }, ko).stale, true);
});

test('toggles: auto-demoted superscalar, subscaler family/effort, corporate open enums', () => {
  assert.equal(superscalarLabel({ value: 'auto', basis: 'marker', source: null, demotedFrom: 'always' }, ko).text, 'auto (always에서 자동 강등)');
  assert.equal(superscalarLabel({ value: 'always', basis: 'marker', source: null, demotedFrom: null }, ko).text, 'always');
  assert.equal(superscalarLabel({ value: null, basis: 'invalid', source: 'x', demotedFrom: 'always' }, ko).text, '선언 판독 불가');
  assert.equal(subscalerLabel({ value: true, basis: 'marker', source: null, family: 'claude', effort: 'high' }, ko).text, '켜짐 · claude · high');
  assert.equal(subscalerLabel({ value: false, basis: 'default', source: null, family: 'claude', effort: null }, ko).text, '꺼짐 · 기본값');
  assert.equal(plainLabel(null, ko).text, '모름');
  assert.equal(plainLabel('strict', ko).text, 'strict');
});

test('adoption, origin line, staleness and view description', () => {
  assert.equal(adoptedLabel('confirmed', ko), '확정');
  assert.equal(adoptedLabel('presumed', ko), '추정');
  assert.equal(adoptedLabel('none', ko), 'EG 미채택 확인');
  assert.equal(adoptedLabel(null, ko), '모름');
  assert.deepEqual(originLine(egModel(), ko), { text: 'eg-status.json · 기준 2026-12-11 09:30', warn: false });
  const c = egModel().contract;
  assert.equal(originLine(egModel({ origin: 'fallback', contract: { ...c, egStatus: 'absent', asOf: null } }), ko).text, '계약 없음 — 직접 읽음');
  assert.equal(originLine(egModel({ contract: { ...c, egStatus: 'newer-schema' } }), ko).text, '더 새로운 스키마 — 직접 읽음');
  assert.match(originLine(egModel({ contract: { ...c, egStatus: 'last-good' } }), ko).text, /직전 정상본$/);
  assert.equal(originLine(egModel({ contract: { ...c, egStatus: 'invalid' } }), ko).warn, true);
  assert.equal(isStale(egModel()), false);
  assert.equal(isStale(egModel({ contract: { ...c, staleSections: ['toggles'], replaced: ['toggles'] } })), false, 'replaced sections are fresh reads');
  assert.equal(isStale(egModel({ contract: { ...c, staleSections: ['seed'] } })), true);
  assert.equal(overviewDescription(egModel(), ko), 'v2.7.0');
  assert.equal(overviewDescription(egModel({ adopted: 'presumed' }), ko), '추정');
  assert.equal(overviewDescription(undefined, ko), undefined);
});

test('board origin: scheme, host and port only; path, query keys and hash dropped; userinfo and other schemes rejected', () => {
  assert.equal(boardOrigin('http://127.0.0.1:27878'), 'http://127.0.0.1:27878');
  assert.equal(boardOrigin('http://localhost:27878/board/x?key=' + 'ck' + '-abcdef0123456789#frag'), 'http://localhost:27878');
  assert.equal(boardOrigin('https://Eg.Example:443/'), 'https://eg.example');
  assert.equal(boardOrigin(' https://eg.example:8443/x '), 'https://eg.example:8443');
  assert.equal(boardOrigin('http://[::1]:7878/'), 'http://[::1]:7878');
  for (const bad of ['', '   ', 'http://user:pw@host:1/', 'http://user@host/', 'ws://localhost:27878', 'file:///C:/x', 'javascript:alert(1)', 'data:text/html,x', 'localhost:27878', 'not a url', undefined, null, 42]) {
    assert.equal(boardOrigin(bad), undefined, String(bad));
  }
  // 통합 브라우저: 빈 경로는 '/'가 되고 경로도 비교돼서 '/**'로 하위 경로 탭까지 다시 써요
  assert.deepEqual(browserOpenArgs('http://127.0.0.1:27878'), { url: 'http://127.0.0.1:27878/', reuseUrlFilter: 'http://127.0.0.1:27878/**' });
});

test('board targets: openable only, sanitized, own first, ids checked; distrusted gives none', () => {
  const b = egBoard({
    targets: [
      { id: 'upstream', kind: 'join', title: 'Up', origin: 'https://eg.example:8443/p?key=x', role: 'peer', agentId: null, openable: true, source: 'contract' },
      { id: 'own', kind: 'own', title: 'Own', origin: 'http://127.0.0.1:27878', role: null, agentId: null, openable: true, source: 'contract' },
      { id: 'local', kind: 'join', title: 'Local', origin: 'http://127.0.0.1:9000', role: 'local', agentId: null, openable: false, reason: 'other-machine', source: 'contract' },
      { id: 'BAD ID', kind: 'join', title: 'x', origin: 'http://x', role: null, agentId: null, openable: true, source: 'contract' },
      { id: 'nourl', kind: 'join', title: 'x', origin: null, role: null, agentId: null, openable: true, source: 'contract' },
      { id: 'evil', kind: 'join', title: 'x', origin: 'javascript:alert(1)', role: null, agentId: null, openable: true, source: 'contract' },
    ],
  });
  const ts = openableTargets(b);
  assert.deepEqual(ts.map((x) => [x.id, x.origin]), [['own', 'http://127.0.0.1:27878'], ['upstream', 'https://eg.example:8443']]);
  assert.deepEqual(openableTargets(egBoard({ declared: 'distrusted' })), []);
  assert.deepEqual(openableTargets(egBoard({ declared: 'contract-none', own: null, joins: [], targets: [] })), []);
  assert.deepEqual(openableTargets(undefined), []);
  assert.deepEqual(targetPickItem(ts[0]!, ko), { label: 'Own', description: 'http://127.0.0.1:27878', detail: '직접 운영' });
  assert.equal(targetPickItem(ts[1]!, ko).detail, '합류(peer)');
});

test('board state labels: contract-none is a normal «no board», detected is presumed, nothing detected stays «unknown»', () => {
  assert.equal(boardStateLabel(egBoard(), ko), undefined);
  assert.equal(boardStateLabel(egBoard({ declared: 'contract-none' }), ko)?.text, '보드 없음(정상)');
  assert.equal(boardStateLabel(egBoard({ declared: 'detected' }), ko)?.text, '선언 없음 — 탐지 결과(추정)');
  assert.equal(boardStateLabel(egBoard({ declared: 'none-detected' }), ko)?.text, '선언 없음 — 탐지 0(모름)');
  assert.doesNotMatch(boardStateLabel(egBoard({ declared: 'none-detected' }), ko)!.text, /보드 없음/);
  assert.equal(boardStateLabel(egBoard({ declared: 'unknown' }), ko)?.text, '모름');
  assert.equal(boardStateLabel(egBoard({ declared: 'distrusted' }), ko)?.text, '보드 선언 불신 — 작성 도구 결함');
});

test('live label: «declared port responds», never «connected»; digest counts with «unknown»', () => {
  const at = '2026-12-11T10:00:00Z';
  assert.equal(liveLabel({ reachable: true, recognized: true, loginRequired: true, operatorCount: 1, exposed: false, checkedAt: at }, ko).text, '선언된 포트 응답함');
  assert.equal(liveLabel({ reachable: false, recognized: null, loginRequired: null, operatorCount: null, exposed: null, checkedAt: at }, ko).text, '선언됨 · 응답 없음');
  assert.equal(liveLabel({ reachable: true, recognized: false, loginRequired: null, operatorCount: null, exposed: null, checkedAt: at }, ko).text, '응답은 있지만 보드 모양이 아님');
  assert.equal(liveLabel(undefined, ko).text, '모름');
  const m = egModel();
  assert.equal(digestLine(m, ko), undefined);
  m.board.own!.digest = { updatedAt: null, counts: { current: 3, planned: null, done: 7, decisionsOpen: 1 }, current: [] };
  assert.equal(digestLine(m, ko), '진행 3 · 예정 모름 · 결정 대기 1');
  const live = renderStatusBody(
    egModel({ board: egBoard({ own: { ...egBoard().own!, live: { reachable: true, recognized: true, loginRequired: true, operatorCount: 2, exposed: false, checkedAt: at } } }) }),
    ctx(),
  );
  assert.match(live, /선언된 포트 응답함 · 운영자 로그인 사용/);
  assert.doesNotMatch(live, /연결됨|connected/i);
});

test('auto-open truth table: editor + confirmed + setting on + not closed + no tab', () => {
  const base: AutoOpenInput = { role: 'editor', adopted: 'confirmed', openOnStart: true, closedByUser: false, tabExists: false };
  assert.equal(shouldAutoOpen(base), true);
  for (const role of ['hub', 'agent-claude', 'agent-codex', 'agent-antigravity', undefined] as const) assert.equal(shouldAutoOpen({ ...base, role }), false, String(role));
  for (const adopted of ['presumed', 'none', null, undefined] as const) assert.equal(shouldAutoOpen({ ...base, adopted }), false, String(adopted));
  assert.equal(shouldAutoOpen({ ...base, openOnStart: false }), false);
  assert.equal(shouldAutoOpen({ ...base, closedByUser: true }), false);
  assert.equal(shouldAutoOpen({ ...base, tabExists: true }), false);
  assert.equal(hasEgStatusTab(['mainThreadWebview-mark42.egStatus']), true, 'restored tabs carry the prefix');
  assert.equal(hasEgStatusTab([undefined, 'mark42.egStatus']), true);
  assert.equal(hasEgStatusTab(['mark42.hub', 'mainThreadWebview-mark42.hub', undefined]), false);
});

test('context keys: editor only; hasBoard needs an openable target and an adopted project', () => {
  assert.deepEqual(egContextValues(egModel(), true), { adopted: 'confirmed', hasBoard: true });
  assert.deepEqual(egContextValues(egModel(), false), { adopted: '', hasBoard: false });
  assert.deepEqual(egContextValues(undefined, true), { adopted: '', hasBoard: false });
  assert.deepEqual(egContextValues(egModel({ adopted: 'none' }), true), { adopted: 'none', hasBoard: false });
  assert.deepEqual(egContextValues(egModel({ board: egBoard({ declared: 'contract-none', own: null, joins: [], targets: [] }) }), true), { adopted: 'confirmed', hasBoard: false });
});

test('doc links: only existing rel paths from the daemon list; traversal and absolute paths rejected', () => {
  const m = egModel();
  assert.equal(allowedDocRel(m, 'AGENTS.md'), 'AGENTS.md');
  assert.equal(allowedDocRel(m, '.agent/rules.md'), '.agent/rules.md');
  assert.equal(allowedDocRel(m, '.agent/decisions.md'), undefined, 'missing file');
  for (const bad of ['../x', '.agent/../AGENTS.md', 'C:/Windows/win.ini', '/etc/passwd', '\\\\server\\x', '.agent\\rules.md', 'README.md', '', 5]) assert.equal(allowedDocRel(m, bad), undefined, String(bad));
  assert.equal(allowedDocRel(egModel({ docs: [{ rel: '../x', exists: true }] }), '../x'), undefined, 'even if the daemon listed it');
  assert.equal(allowedDocRel(undefined, 'AGENTS.md'), undefined);
});

test('webview and daemon messages are validated: board ids only, never URLs', () => {
  assert.deepEqual(parseEgMessage({ type: 'refresh' }), { type: 'refresh' });
  assert.deepEqual(parseEgMessage({ type: 'openBoard', boardId: 'own' }), { type: 'openBoard', boardId: 'own' });
  assert.deepEqual(parseEgMessage({ type: 'openBoard' }), { type: 'openBoard' });
  assert.equal(parseEgMessage({ type: 'openBoard', boardId: 'http://evil.example/' }), undefined);
  assert.deepEqual(parseEgMessage({ type: 'openDoc', rel: 'AGENTS.md' }), { type: 'openDoc', rel: 'AGENTS.md' });
  assert.equal(parseEgMessage({ type: 'openDoc', rel: 3 }), undefined);
  assert.equal(parseEgMessage({ type: 'runCommand', id: 'x' }), undefined);
  assert.equal(parseEgMessage('refresh'), undefined);
  assert.deepEqual(parseShowEg({ target: 'status' }), { target: 'status' });
  assert.deepEqual(parseShowEg({ target: 'board', boardId: 'det-0123abcd' }), { target: 'board', boardId: 'det-0123abcd' });
  assert.deepEqual(parseShowEg({ target: 'board' }), { target: 'board' });
  assert.equal(parseShowEg({ target: 'status', boardId: 'own' }), undefined);
  assert.equal(parseShowEg({ target: 'board', boardId: 'https://x/' }), undefined);
  assert.equal(parseShowEg({ target: 'web' }), undefined);
  assert.equal(parseShowEg(null), undefined);
});

test('status shape check: {} from an old or fake daemon is not EG', () => {
  assert.equal(isEgProjectStatus(egModel()), true);
  assert.equal(isEgProjectStatus({}), false);
  assert.equal(isEgProjectStatus({ ...egModel(), adopted: 'maybe' }), false);
  assert.equal(isEgProjectStatus({ ...egModel(), board: { declared: 'contract' } }), false);
  assert.equal(isEgProjectStatus(null), false);
});

const XSS = '<img src=x onerror=alert(1)>';

test('status tab renders every section and escapes values from project files', () => {
  const m = egModel({
    seed: { tier: XSS, language: null, version: 'v2.7.0', date: null, source: null },
    pace: { value: XSS, basis: 'marker', source: `"${XSS}` },
    board: egBoard({
      own: { ...egBoard().own!, title: XSS, primaryAgentId: 'main-agent', statePresent: false },
      joins: [{ id: 'upstream', origin: 'https://eg.example:8443', role: XSS, agentId: XSS, title: XSS, bridge: 'unknown', dir: null, source: 'contract' }],
    }),
  });
  const html = renderStatusBody(m, ctx());
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /확정/);
  assert.match(html, /eg-status\.json · 기준 2026-12-11 09:30/);
  assert.match(html, /<th>언어<\/th><td class="tone-unknown">모름<\/td>/, 'partial seed members render 모름');
  assert.match(html, /auto · 기본값/);
  assert.match(html, /꺼짐 · 기본값/);
  assert.match(html, /<th>하네스 티어<\/th><td class="tone-unknown">모름<\/td>/, 'unknown harness tier is normal');
  assert.match(html, /선언은 있는데 자리가 없음/);
  assert.match(html, /«main-agent»는 자리표시 이름이에요/);
  assert.match(html, /data-cmd="openBoard" data-board="own"/);
  assert.match(html, /data-cmd="openBoard" data-board="upstream"/);
  assert.match(html, /data-cmd="openDoc" data-rel="AGENTS\.md"/);
  assert.match(html, /\.agent\/decisions\.md · 없음/);
  assert.match(html, /data-cmd="revealQuestions">열린 질문 2/);
  assert.match(html, /constellation@estregenesis-plugins/);
  assert.match(html, /좌석/);
  assert.doesNotMatch(html, /http:\/\/127\.0\.0\.1:27878\/|\?key=/, 'origins only');
});

test('status tab: seed null, distrusted board, not adopted, loading, unsupported, disconnected, stale', () => {
  assert.match(renderStatusBody(egModel({ seed: null }), ctx()), /<th>시드<\/th><td class="tone-unknown">모름<\/td>/);
  const distrusted = renderStatusBody(egModel({ board: egBoard({ declared: 'distrusted' }) }), ctx());
  assert.match(distrusted, /보드 선언 불신/);
  assert.doesNotMatch(distrusted, /Mark42 board|eg\.example|data-cmd="openBoard"/, 'no values from a distrusted file');
  const none = renderStatusBody(egModel({ adopted: 'none' }), ctx());
  assert.match(none, /EG 미채택 확인/);
  assert.doesNotMatch(none, /Superscalar/);
  assert.match(renderStatusBody(undefined, ctx({ loading: true })), /불러오는 중/);
  assert.match(renderStatusBody(undefined, ctx({ unsupported: true })), /이 데몬은 EG 현황을 알려 주지 않아요/);
  assert.match(renderStatusBody(egModel(), ctx({ connected: false })), /class="banner">데몬 연결 안 됨/);
  const c = egModel().contract;
  const stale = renderStatusBody(egModel({ contract: { ...c, staleSections: ['seed'], staleInputs: ['.agent/seed_prompt.md'] } }), ctx());
  assert.match(stale, /시드 <span class="badge stale">낡음<\/span>/);
  assert.match(stale, /계약 뒤에 바뀐 입력: \.agent\/seed_prompt\.md/);
  assert.match(stale, /\/egstatus/);
  const noBoard = renderStatusBody(egModel({ board: egBoard({ declared: 'contract-none', own: null, joins: [], targets: [] }) }), ctx());
  assert.match(noBoard, /보드 없음\(정상\)/);
  assert.doesNotMatch(noBoard, /data-cmd="openBoard"/);
  assert.match(renderStatusBody(egModel({ board: egBoard({ machine: 'other' }) }), ctx()), /다른 기계의 보드/);
});

test('overview view: two buttons (board disabled without a target), compact sections', () => {
  const html = renderOverviewBody(egModel(), ctx());
  assert.match(html, /data-cmd="openStatus">EG 현황 열기/);
  assert.match(html, /data-cmd="openBoard">보드 열기/);
  assert.match(html, /v2\.7\.0 · Compact · Korean/);
  assert.match(html, /직접 운영 :27878/);
  assert.match(html, /합류 1/);
  assert.match(html, /Claude Code 플러그인 1개/);
  assert.match(html, /title="constellation 0\.3\.47"/);
  const none = renderOverviewBody(egModel({ board: egBoard({ declared: 'contract-none', own: null, joins: [], targets: [] }), claudePlugins: null }), ctx());
  assert.match(none, /data-cmd="openBoard" disabled title="열 수 있는 보드 선언·탐지 없음"/);
  assert.match(none, /보드 없음\(정상\)/);
  assert.match(none, /하네스 플러그인<\/h2><div class="line tone-unknown">모름/);
  assert.doesNotMatch(none, /decisions\.md/, 'overview links only existing docs');
  assert.match(renderOverviewBody(undefined, ctx({ loading: true })), /불러오는 중/);
});

test('webview document: CSP with a nonce, no connect-src or frame-src, no remote resources', () => {
  const csp = egCsp('abc123');
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'nonce-abc123'/);
  assert.doesNotMatch(csp, /connect-src|frame-src|unsafe-eval|https?:/);
  const doc = egHtml('<p>x</p>', 'abc123', 'ko');
  assert.match(doc, /<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;;/);
  assert.match(doc, /<script nonce="abc123">/);
  assert.match(doc, /<main id="root"><p>x<\/p><\/main>/);
  assert.doesNotMatch(doc, /<iframe|fetch\(|XMLHttpRequest|WebSocket|src="http/);
  assert.equal((doc.match(/<script/g) ?? []).length, 1);
});

/** 웹뷰 스크립트를 돌릴 최소 가짜 DOM — data-cmd 단추·링크만 만들어요(본문 바꿔 끼우기·포커스만 봐요) */
function runEgScript(body: string) {
  const unesc = (x: string) => x.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  interface El {
    attrs: Map<string, string>;
    getAttribute(n: string): string | null;
    hasAttribute(n: string): boolean;
    focus(o?: unknown): void;
  }
  const doc = { activeElement: null as unknown, body: { tag: 'body' } };
  let els: El[] = [];
  const parse = (html: string) => {
    els = [...html.matchAll(/<(button|a)\b([^>]*)>/g)].map((m) => {
      const attrs = new Map([...m[2]!.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map((a) => [a[1]!, unesc(a[2] ?? '')] as [string, string]));
      const el: El = {
        attrs,
        getAttribute: (n) => attrs.get(n) ?? null,
        hasAttribute: (n) => attrs.has(n),
        focus: () => void (doc.activeElement = el),
      };
      return el;
    });
    if (!els.includes(doc.activeElement as El)) doc.activeElement = doc.body; // 지운 요소의 포커스는 body로 떨어져요
  };
  const root = {
    set innerHTML(v: string) {
      parse(v);
    },
    contains: (x: unknown) => els.includes(x as El),
    querySelectorAll: (sel: string) => {
      assert.equal(sel, '[data-cmd]');
      return els.filter((e) => e.hasAttribute('data-cmd'));
    },
  };
  const listeners: ((e: unknown) => void)[] = [];
  const sandbox = {
    document: { ...doc, get activeElement() { return doc.activeElement; }, body: doc.body, getElementById: (id: string) => (id === 'root' ? root : null), addEventListener() {} },
    window: { addEventListener: (t: string, l: (e: unknown) => void) => void (t === 'message' && listeners.push(l)) },
    acquireVsCodeApi: () => ({ postMessage() {}, setState() {} }),
  };
  parse(body);
  doc.activeElement = doc.body;
  const html = egHtml(body, 'N', 'ko');
  vm.runInNewContext(/<script nonce="N">([\s\S]*?)<\/script>/.exec(html)![1]!, sandbox);
  const find = (cmd: string, attr?: string, v?: string) => els.find((e) => e.getAttribute('data-cmd') === cmd && (!attr || e.getAttribute(attr) === v));
  return {
    doc,
    find,
    post: (b: string) => {
      for (const l of listeners) l({ data: { body: b } });
    },
  };
}

test('webview script: the focused control keeps focus across a body swap (same data-cmd/data-board/data-rel), status tab and overview', () => {
  const a = egModel();
  const b = egModel({ openQuestions: 7 }); // 본문이 바뀌어요
  const w = runEgScript(renderStatusBody(a, ctx()));
  const cases: [string, string?, string?][] = [['refresh'], ['openBoard'], ['openBoard', 'data-board', 'upstream'], ['openDoc', 'data-rel', '.agent/rules.md'], ['revealQuestions']];
  for (const [cmd, attr, v] of cases) {
    const old = w.find(cmd, attr, v)!;
    assert.ok(old, `${cmd} rendered`);
    old.focus();
    w.post(renderStatusBody(b, ctx()));
    const now = w.doc.activeElement as ReturnType<typeof w.find>;
    assert.notEqual(now, old, 'the body was swapped (new element)');
    assert.equal(now?.getAttribute('data-cmd'), cmd, `focus back on ${cmd}`);
    if (attr) assert.equal(now?.getAttribute(attr), v);
    else if (cmd === 'openBoard') assert.equal(now?.getAttribute('data-board'), null, 'the header button, not a card button');
  }
  // 포커스가 본문 밖(body)이면 건드리지 않아요
  w.doc.activeElement = w.doc.body;
  w.post(renderStatusBody(a, ctx()));
  assert.equal(w.doc.activeElement, w.doc.body);
  // 같은 것이 새 본문에 없으면 body로 떨어진 채(다른 것에 억지로 주지 않아요)
  w.find('openBoard', 'data-board', 'upstream')!.focus();
  w.post(renderStatusBody(egModel({ board: egBoard({ targets: [] }) }), ctx()));
  assert.equal(w.doc.activeElement, w.doc.body);

  const o = runEgScript(renderOverviewBody(a, ctx()));
  o.find('openStatus')!.focus();
  o.post(renderOverviewBody(b, ctx()));
  assert.equal((o.doc.activeElement as ReturnType<typeof o.find>)?.getAttribute('data-cmd'), 'openStatus', 'overview keeps focus too');
});

test('model objects from the daemon pass through unchanged (rendering never mutates)', () => {
  const m: EgProjectStatus = egModel();
  const before = JSON.stringify(m);
  renderStatusBody(m, ctx());
  renderOverviewBody(m, ctx());
  openableTargets(m.board);
  assert.equal(JSON.stringify(m), before);
});

// EG 현황(업데이트 2) 표시 규칙 — vscode에 기대지 않는 순수 함수만 있어요(편집 창의 EG 현황 탭·EG 보기가 같이 써요).
// 데몬이 읽은 EgProjectStatus를 «모름»·기본값·판독 불가·낡음 라벨과 이스케이프한 HTML로 바꿔요. 웹뷰는 이 HTML을 그리기만 하고
// 아무것도 가져오지 않아요(CSP에 connect-src·frame-src 없음). null·빠진 값은 «모름»이에요(꺼짐·없음으로 지어내지 않아요).
// 보드 주소는 scheme://host[:port]만 남기고(경로·질의·키·userinfo 버림), 열기는 id로만 고르고 주소는 이 모델에서만 풀어요.
import {
  EG_BOARD_ID_RE,
  type EditorShowEgParams,
  type EgAdopted,
  type EgBasis,
  type EgBoardLive,
  type EgBoardSummary,
  type EgBoardTarget,
  type EgOpenTarget,
  type EgProjectStatus,
  type EgValue,
  type WindowRole,
} from '@mark42/protocol';
import type { Translate } from './l10n.ts';
import { normalizeViewType } from './routing.ts';

/** 편집 창 EG 현황 탭(WebviewPanel) — 직렬화기도 이 이름으로 등록해요 */
export const EG_STATUS_VIEW_TYPE = 'mark42.egStatus';
/** 활동 막대 EG 컨테이너(mark42-eg)의 웹뷰 보기 */
export const EG_OVERVIEW_VIEW_ID = 'mark42.eg.overview';
/** 사용자가 EG 현황 탭을 닫았음(workspaceState — 역할 워크스페이스가 폴더마다라서 폴더마다 기억해요) */
export const EG_CLOSED_KEY = 'mark42.eg.statusClosedByUser';
/** 문맥 키 — '' | confirmed | presumed | none */
export const EG_ADOPTED_CONTEXT = 'mark42.eg.adopted';
/** 문맥 키 — 열 수 있는 보드가 하나라도 있는지 */
export const EG_HAS_BOARD_CONTEXT = 'mark42.eg.hasBoard';
/** 설정 — EG 프로젝트 편집 창을 열 때 EG 현황 탭을 첫 탭으로 열지(mark42. 접두사 뺀 키) */
export const EG_OPEN_ON_START_SETTING = 'eg.openStatusOnStart';
/** Code-OSS 통합 브라우저 열기 명령(내부 명령 — 없으면 시스템 브라우저로) */
export const BROWSER_OPEN_COMMAND = 'workbench.action.browser.open';

const BASES: readonly EgBasis[] = ['marker', 'resolver', 'default', 'invalid', 'unknown'];
const ADOPTED: readonly EgAdopted[] = ['confirmed', 'presumed', 'none'];
const DECLARED: readonly EgBoardSummary['declared'][] = ['contract', 'contract-none', 'detected', 'none-detected', 'distrusted', 'unknown'];

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const strOrNull = (x: unknown): string | null => (typeof x === 'string' && x.length > 0 ? x : null);

/** 글을 n자로 자르고 끝에 …를 붙여요(데몬이 이미 가렸어도 화면이 넘치지 않게) */
export function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s;
}

/**
 * eg.status 결과 모양 확인 — 옛 데몬·가짜 데몬이 {}를 주면 EG가 아닌 것으로 다뤄요(지어내지 않아요).
 * 세세한 칸은 그릴 때 하나씩 «모름»으로 물러나요.
 */
export function isEgProjectStatus(x: unknown): x is EgProjectStatus {
  if (!isObj(x)) return false;
  if (typeof x.folderPath !== 'string' || !ADOPTED.includes(x.adopted as EgAdopted)) return false;
  if (x.origin !== 'contract' && x.origin !== 'fallback') return false;
  if (!isObj(x.contract) || !isObj(x.toggles) || !isObj(x.board)) return false;
  const b = x.board;
  return DECLARED.includes(b.declared as EgBoardSummary['declared']) && Array.isArray(b.targets) && Array.isArray(b.joins) && Array.isArray(x.docs);
}

// ---- 값 라벨

export type EgTone = 'value' | 'default' | 'invalid' | 'unknown' | 'off';
export interface EgLabel {
  text: string;
  tone: EgTone;
  /** 마우스를 올리면 보일 출처(프로젝트 상대 경로) */
  title: string | null;
  stale: boolean;
}

/**
 * {value, basis, source} 한 칸의 라벨(eg-status notes §5):
 * marker·resolver = 값, default = «값 · 기본값», invalid = «선언 판독 불가»(경고색, 출처와 함께), unknown·null·빠짐 = «모름»(회색),
 * 어휘 밖 값 = «모름 (원문)», off·false = «꺼짐», 판형 'none' = «업스트림»
 */
export function egValueLabel(v: unknown, t: Translate, kind: 'plain' | 'edition' | 'toggle' = 'plain'): EgLabel {
  if (!isObj(v)) return { text: t('Unknown'), tone: 'unknown', title: null, stale: false };
  const stale = v.stale === true;
  const title = strOrNull(v.source);
  const basis: EgBasis = BASES.includes(v.basis as EgBasis) ? (v.basis as EgBasis) : 'unknown';
  if (basis === 'invalid') return { text: t('Declaration unreadable'), tone: 'invalid', title, stale };
  const value = v.value;
  if (basis === 'unknown' || value === null || value === undefined || (typeof value !== 'string' && typeof value !== 'boolean')) {
    const raw = strOrNull(v.raw);
    return { text: raw ? t('Unknown ({0})', clip(raw, 40)) : t('Unknown'), tone: 'unknown', title, stale };
  }
  let text: string;
  let tone: EgTone = 'value';
  if (value === false || (kind === 'toggle' && value === 'off')) {
    text = t('Off');
    tone = 'off';
  } else if (value === true) text = t('On');
  else if (kind === 'edition' && value === 'none') text = t('Upstream');
  else text = clip(value, 60);
  if (basis === 'default') {
    text = t('{0} · default', text);
    if (tone === 'value') tone = 'default';
  }
  return { text, tone, title, stale };
}

/** superscalar — always에서 auto로 자동 강등됐으면 «auto (always에서 자동 강등)» */
export function superscalarLabel(v: unknown, t: Translate): EgLabel {
  const l = egValueLabel(v, t, 'toggle');
  const from = isObj(v) ? strOrNull(v.demotedFrom) : null;
  if (from && isObj(v) && v.value === 'auto' && l.tone !== 'invalid' && l.tone !== 'unknown') {
    const text = t('auto (auto-demoted from {0})', clip(from, 20));
    return { ...l, text: v.basis === 'default' ? t('{0} · default', text) : text };
  }
  return l;
}

/** subscaler — 켜져 있으면 계열·강도를 붙여요 */
export function subscalerLabel(v: unknown, t: Translate): EgLabel {
  const l = egValueLabel(v, t, 'toggle');
  if (!isObj(v) || v.value !== true || l.tone === 'invalid' || l.tone === 'unknown') return l;
  const extra = [strOrNull(v.family), strOrNull(v.effort)].filter((x): x is string => x !== null).map((x) => clip(x, 24));
  return extra.length ? { ...l, text: `${l.text} · ${extra.join(' · ')}` } : l;
}

/** 열린 enum·평문 값(시드 칸·corporate) — null이면 «모름» */
export function plainLabel(v: unknown, t: Translate): EgLabel {
  const s = strOrNull(v);
  return s ? { text: clip(s, 60), tone: 'value', title: null, stale: false } : { text: t('Unknown'), tone: 'unknown', title: null, stale: false };
}

export function adoptedLabel(a: EgAdopted | null | undefined, t: Translate): string {
  switch (a) {
    case 'confirmed':
      return t('Confirmed');
    case 'presumed':
      return t('Presumed');
    case 'none':
      return t('EG not adopted');
    default:
      return t('Unknown');
  }
}

/** 계약 출처 한 줄 — eg-status.json · 기준 …, 계약 없음 — 직접 읽음, 더 새 스키마·직전 정상본·판독 불가 */
export function originLine(m: EgProjectStatus, t: Translate): { text: string; warn: boolean } {
  const c = isObj(m.contract) ? m.contract : undefined;
  const asOf = c ? strOrNull(c.asOf) : null;
  switch (c?.egStatus) {
    case 'present':
      return { text: asOf ? t('eg-status.json · as of {0}', shortTime(asOf)) : 'eg-status.json', warn: false };
    case 'last-good':
      return { text: `${asOf ? t('eg-status.json · as of {0}', shortTime(asOf)) : 'eg-status.json'} · ${t('Last good copy')}`, warn: true };
    case 'newer-schema':
      return { text: t('Newer schema — read directly'), warn: true };
    case 'invalid':
      return { text: t('Contract unreadable — read directly'), warn: true };
    default:
      return { text: t('No contract — read directly'), warn: false };
  }
}

/** ISO 시각 → «YYYY-MM-DD HH:mm»(모양이 아니면 그대로, 잘라서) */
export function shortTime(iso: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(iso);
  return m ? `${m[1]} ${m[2]}` : clip(iso, 25);
}

/** 계약 섹션 중 하나라도 낡았는지(직접 읽기로 바꾼 섹션은 빼요 — 그건 지금 값이에요) */
export function isStale(m: EgProjectStatus): boolean {
  const c = m.contract;
  if (!isObj(c) || !Array.isArray(c.staleSections)) return false;
  const replaced = Array.isArray(c.replaced) ? c.replaced : [];
  return c.staleSections.some((s) => !replaced.includes(s));
}

// ---- 보드

/**
 * 보드 주소 → origin(scheme://host[:port]). http·https만, userinfo가 있으면 거부, 경로·질의(?key=)·#는 버려요.
 * 못 쓰면 undefined — URL은 IPC로 오가지 않고 열 때 이 함수만 거쳐요.
 */
export function boardOrigin(s: unknown): string | undefined {
  if (typeof s !== 'string') return undefined;
  const raw = s.trim();
  if (!raw || raw.length > 2048) return undefined;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
  if (u.username || u.password || !u.hostname) return undefined;
  return `${u.protocol}//${u.host}`;
}

/** 통합 브라우저 열기 인자 — reuseUrlFilter는 경로까지 비교해서(빈 경로 → '/') 같은 보드의 하위 경로 탭도 다시 쓰게 '/**' */
export function browserOpenArgs(origin: string): { url: string; reuseUrlFilter: string } {
  return { url: `${origin}/`, reuseUrlFilter: `${origin}/**` };
}

export type OpenableTarget = EgBoardTarget & { origin: string };

/** 열 수 있는 보드(openable이고 주소가 깨끗한 것만) — 직접 운영 먼저, id 중복은 앞의 것만 */
export function openableTargets(board: EgBoardSummary | null | undefined): OpenableTarget[] {
  if (!isObj(board) || !Array.isArray(board.targets) || board.declared === 'distrusted') return [];
  const seen = new Set<string>();
  const out: OpenableTarget[] = [];
  for (const tg of board.targets) {
    if (!isObj(tg) || tg.openable !== true || typeof tg.id !== 'string' || !EG_BOARD_ID_RE.test(tg.id) || seen.has(tg.id)) continue;
    const origin = boardOrigin(tg.origin);
    if (!origin) continue;
    seen.add(tg.id);
    out.push({ ...tg, origin });
  }
  return out.sort((a, b) => (a.kind === 'own' ? 0 : 1) - (b.kind === 'own' ? 0 : 1));
}

/** 보드 선언 상태 한 줄 — contract(카드로 그려요)면 undefined. 탐지 0은 «모름»이지 «보드 없음»이 아니에요 */
export function boardStateLabel(board: EgBoardSummary | null | undefined, t: Translate): { text: string; tone: EgTone } | undefined {
  switch (isObj(board) ? board.declared : 'unknown') {
    case 'contract':
      return undefined;
    case 'contract-none':
      return { text: t('No board (normal)'), tone: 'value' };
    case 'detected':
      return { text: t('Not declared — detected (presumed)'), tone: 'default' };
    case 'none-detected':
      return { text: t('Not declared — nothing detected (unknown)'), tone: 'unknown' };
    case 'distrusted':
      return { text: t('Board declaration distrusted — writer defect'), tone: 'invalid' };
    default:
      return { text: t('Unknown'), tone: 'unknown' };
  }
}

/** 루프백 whoami 결과 — «선언된 포트 응답함»까지만(그 보드라는 증명이 아니라서 «연결됨»이라고 하지 않아요) */
export function liveLabel(live: EgBoardLive | null | undefined, t: Translate): { text: string; tone: EgTone } {
  if (!isObj(live) || live.reachable === null || live.reachable === undefined) return { text: t('Unknown'), tone: 'unknown' };
  if (live.reachable === false) return { text: t('Declared · not responding'), tone: 'invalid' };
  if (live.recognized === false) return { text: t('Responds, but not like a board'), tone: 'default' };
  return { text: t('Declared port responds'), tone: 'value' };
}

export function targetReasonLabel(reason: EgBoardTarget['reason'] | undefined, t: Translate): string | undefined {
  switch (reason) {
    case 'other-machine':
      return t('Board on another machine');
    case 'unverified-machine':
      return t('Machine not verified');
    case 'no-url':
      return t('Address unknown');
    default:
      return undefined;
  }
}

/** 보드 고르기(QuickPick) 항목 글 */
export function targetPickItem(tg: OpenableTarget, t: Translate): { label: string; description: string; detail: string } {
  const kind = tg.kind === 'own' ? t('Own board') : tg.role ? t('Joined ({0})', clip(tg.role, 24)) : t('Joined');
  return { label: clip(tg.title ?? tg.origin, 60), description: tg.origin, detail: [kind, tg.agentId ? clip(tg.agentId, 40) : undefined].filter(Boolean).join(' · ') };
}

/** 보드 활동 요약 «진행 a · 예정 b · 결정 대기 c»(각각 모르면 «모름») — 요약이 없으면 undefined */
export function digestLine(m: EgProjectStatus, t: Translate): string | undefined {
  const d = m.board?.own?.digest;
  if (!isObj(d) || !isObj(d.counts)) return undefined;
  const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? String(x) : t('Unknown'));
  return t('In progress {0} · planned {1} · decisions open {2}', n(d.counts.current), n(d.counts.planned), n(d.counts.decisionsOpen));
}

// ---- 탭·문맥 키·메시지

export interface AutoOpenInput {
  role: WindowRole | undefined;
  adopted: EgAdopted | null | undefined;
  /** 설정 mark42.eg.openStatusOnStart(기본 true) */
  openOnStart: boolean;
  /** 사용자가 이 폴더에서 탭을 닫았음 */
  closedByUser: boolean;
  /** 어느 탭 묶음에든 EG 현황 탭이 이미 있음(아직 되살리지 않은 복원 탭 포함) */
  tabExists: boolean;
}

/** 뜰 때 EG 현황 탭을 첫 탭으로 열지 — 편집 창 + 확정(confirmed) + 설정 켬 + 닫은 적 없음 + 탭 없음. 추정은 열지 않아요 */
export function shouldAutoOpen(o: AutoOpenInput): boolean {
  return o.role === 'editor' && o.adopted === 'confirmed' && o.openOnStart && !o.closedByUser && !o.tabExists;
}

/** 탭 viewType 목록에 EG 현황 탭이 있는지('mainThreadWebview-' 접두사 무시) */
export function hasEgStatusTab(viewTypes: readonly unknown[]): boolean {
  return viewTypes.some((v) => typeof v === 'string' && normalizeViewType(v) === EG_STATUS_VIEW_TYPE);
}

/** 문맥 키 값 — 모델이 없거나 편집 창이 아니면 ''·false */
export function egContextValues(m: EgProjectStatus | undefined, isEditor: boolean): { adopted: '' | EgAdopted; hasBoard: boolean } {
  if (!isEditor || !m) return { adopted: '', hasBoard: false };
  return { adopted: m.adopted, hasBoard: m.adopted !== 'none' && openableTargets(m.board).length > 0 };
}

/** 문서 링크 허용 목록 — 데몬이 존재를 잰 docs[]에 있는 상대 경로만(임의 경로를 이어 붙이지 않아요) */
export function allowedDocRel(m: EgProjectStatus | undefined, rel: unknown): string | undefined {
  if (!m || typeof rel !== 'string' || !Array.isArray(m.docs)) return undefined;
  if (!/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(rel) || rel.split('/').some((s) => s === '.' || s === '..')) return undefined;
  return m.docs.some((d) => isObj(d) && d.rel === rel && d.exists === true) ? rel : undefined;
}

/** 웹뷰 → 확장 메시지(모양이 틀리면 undefined) */
export type EgWebviewMessage =
  | { type: 'refresh' }
  | { type: 'openStatus' }
  | { type: 'openBoard'; boardId?: string }
  | { type: 'openDoc'; rel: string }
  | { type: 'revealQuestions' };

export function parseEgMessage(m: unknown): EgWebviewMessage | undefined {
  if (!isObj(m)) return undefined;
  switch (m.type) {
    case 'refresh':
    case 'openStatus':
    case 'revealQuestions':
      return { type: m.type };
    case 'openBoard': {
      if (m.boardId === undefined || m.boardId === null || m.boardId === '') return { type: 'openBoard' };
      return typeof m.boardId === 'string' && EG_BOARD_ID_RE.test(m.boardId) ? { type: 'openBoard', boardId: m.boardId } : undefined;
    }
    case 'openDoc':
      return typeof m.rel === 'string' && m.rel.length <= 200 ? { type: 'openDoc', rel: m.rel } : undefined;
    default:
      return undefined;
  }
}

/** 데몬 알림 editor.showEg 확인 — target은 status|board, boardId는 board일 때만·id 모양만(URL이 아니에요) */
export function parseShowEg(p: unknown): EditorShowEgParams | undefined {
  if (!isObj(p)) return undefined;
  const target = p.target as EgOpenTarget;
  if (target !== 'status' && target !== 'board') return undefined;
  if (p.boardId === undefined) return { target };
  if (target !== 'board' || typeof p.boardId !== 'string' || !EG_BOARD_ID_RE.test(p.boardId)) return undefined;
  return { target, boardId: p.boardId };
}

/** 폴더 경로의 마지막 이름 */
export function folderName(p: string | undefined): string {
  if (!p) return '';
  const parts = p.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

// ---- HTML(모든 데이터는 esc로 — 데몬이 가렸어도 마커·제목·에이전트 id는 프로젝트 파일에서 온 값이에요)

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]!);
}

/** 웹뷰 CSP — 가져오기·프레임 없음(connect-src·frame-src를 두지 않아요), 스크립트는 nonce 하나 */
export function egCsp(nonce: string): string {
  return `default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'nonce-${nonce}';`;
}

export interface EgRenderContext {
  t: Translate;
  connected: boolean;
  /** 아직 한 번도 못 읽음(불러오는 중) */
  loading: boolean;
  /** 데몬이 eg.status를 모름(옛 데몬) */
  unsupported: boolean;
  /** 아직 한 번도 못 읽었는데 eg.status가 실패함(시간 초과·경로 거절·데몬 오류) — «읽지 못함» + 새로 읽기 단추 */
  failed?: boolean;
  folderPath: string | undefined;
}

function badge(text: string, cls: string, title?: string | null): string {
  return `<span class="badge ${cls}"${title ? ` title="${esc(title)}"` : ''}>${esc(text)}</span>`;
}

function staleBadge(t: Translate): string {
  return badge(t('Stale'), 'stale');
}

function labelCell(l: EgLabel, t: Translate): string {
  return `<td class="tone-${l.tone}"${l.title ? ` title="${esc(l.title)}"` : ''}>${esc(l.text)}${l.tone === 'invalid' && l.title ? ` <span class="src">${esc(l.title)}</span>` : ''}${l.stale ? ` ${staleBadge(t)}` : ''}</td>`;
}

function row(name: string, l: EgLabel, t: Translate): string {
  return `<tr><th>${esc(name)}</th>${labelCell(l, t)}</tr>`;
}

function section(title: string, inner: string, stale: boolean, t: Translate): string {
  return `<section><h2>${esc(title)}${stale ? ` ${staleBadge(t)}` : ''}</h2>${inner}</section>`;
}

function sectionStale(m: EgProjectStatus, name: string): boolean {
  const c = m.contract;
  if (!isObj(c) || !Array.isArray(c.staleSections)) return false;
  return c.staleSections.includes(name) && !(Array.isArray(c.replaced) && c.replaced.includes(name));
}

function adoptedBadge(m: EgProjectStatus, t: Translate): string {
  const why = Array.isArray(m.adoptedWhy) ? m.adoptedWhy.filter((x) => typeof x === 'string').join(', ') : '';
  return badge(adoptedLabel(m.adopted, t), `adopted-${m.adopted}`, why || null);
}

function banner(ctx: EgRenderContext): string {
  const { t } = ctx;
  return ctx.connected ? '' : `<div class="banner">${esc(t('Daemon not connected'))}</div>`;
}

function emptyState(ctx: EgRenderContext): string {
  const { t } = ctx;
  if (!ctx.unsupported && ctx.failed) {
    return `${banner(ctx)}<p class="empty tone-invalid">${esc(t('Could not read the EG status.'))}</p><div class="actions"><button class="secondary" data-cmd="refresh">${esc(
      t('Refresh'),
    )}</button></div>`;
  }
  const text = ctx.unsupported ? t('This daemon does not provide EG status.') : t('Loading…');
  return `${banner(ctx)}<p class="empty">${esc(text)}</p>`;
}

function boardButton(id: string, t: Translate): string {
  return `<button class="small" data-cmd="openBoard" data-board="${esc(id)}">${esc(t('Open board'))}</button>`;
}

function seatsList(m: EgProjectStatus, t: Translate): string {
  const seats = Array.isArray(m.board.own?.seats) ? m.board.own!.seats : [];
  if (!seats.length) return '';
  const bridge = (b: string) => (b === 'running' ? t('Bridge running') : b === 'stopped' ? t('Bridge stopped') : t('Bridge unknown'));
  return `<div class="sub">${esc(t('Seats'))}</div><ul class="plain">${seats
    .slice(0, 20)
    .map((s) => `<li>${esc(clip(String(s.agentId ?? ''), 40))} · <span class="muted">${esc(bridge(s.bridge))}</span></li>`)
    .join('')}</ul>`;
}

function ownCard(m: EgProjectStatus, t: Translate): string {
  const own = m.board.own;
  if (!isObj(own)) return '';
  const target = (Array.isArray(m.board.targets) ? m.board.targets : []).find((x) => isObj(x) && x.kind === 'own');
  const origin = target ? boardOrigin(target.origin) : undefined;
  const lines: string[] = [];
  const head = `<div class="card-head"><strong>${esc(clip(own.title ?? origin ?? t('Own board'), 60))}</strong> ${badge(t('Own board'), 'kind')}</div>`;
  if (origin) lines.push(`<div class="mono">${esc(origin)}</div>`);
  if (typeof own.port === 'number') lines.push(`<div>${esc(t('Port {0}', own.port))}</div>`);
  else if (typeof own.portIfUnset === 'number') lines.push(`<div class="muted">${esc(t('Port unknown (server default {0} if unset)', own.portIfUnset))}</div>`);
  if (own.exposed === true) lines.push(`<div class="tone-default">${esc(t('Exposed beyond this machine'))}</div>`);
  if (typeof own.primaryAgentId === 'string' && own.primaryAgentId) {
    const warn = own.primaryAgentId === 'main-agent';
    lines.push(
      `<div${warn ? ' class="tone-invalid"' : ''}>${esc(t('Primary agent: {0}', clip(own.primaryAgentId, 40)))}${warn ? ` — ${esc(t('The literal «main-agent» is a placeholder'))}` : ''}</div>`,
    );
  }
  if (own.live) {
    const l = liveLabel(own.live, t);
    lines.push(
      `<div class="tone-${l.tone}">${esc(l.text)}${own.live.loginRequired === true ? ` · ${esc(t('Operator login in use'))}` : ''} <span class="muted">${esc(t('Checked {0}', shortTime(String(own.live.checkedAt ?? ''))))}</span></div>`,
    );
  }
  if (own.statePresent === false) lines.push(`<div class="tone-invalid">${esc(t('Declared but state file missing'))}</div>`);
  const dl = digestLine(m, t);
  if (dl) {
    lines.push(`<div>${esc(dl)}</div>`);
    const cur = Array.isArray(own.digest?.current) ? own.digest!.current.slice(0, 10) : [];
    if (cur.length) lines.push(`<ul class="plain muted">${cur.map((c) => `<li>${esc(clip(String(c?.title ?? ''), 120))}</li>`).join('')}</ul>`);
  }
  lines.push(seatsList(m, t));
  const reason = target && target.openable !== true ? targetReasonLabel(target.reason, t) : undefined;
  if (reason) lines.push(`<div class="tone-invalid">${esc(reason)}</div>`);
  const open = target && target.openable === true && origin && EG_BOARD_ID_RE.test(String(target.id)) ? boardButton(String(target.id), t) : '';
  return `<div class="card">${head}${lines.join('')}${open}</div>`;
}

function joinCards(m: EgProjectStatus, t: Translate): string {
  const joins = Array.isArray(m.board.joins) ? m.board.joins : [];
  if (!joins.length) return '';
  const targets = Array.isArray(m.board.targets) ? m.board.targets : [];
  return joins
    .slice(0, 20)
    .map((j) => {
      if (!isObj(j)) return '';
      const target = targets.find((x) => isObj(x) && x.kind === 'join' && x.id === j.id);
      const origin = boardOrigin(target?.origin ?? j.origin);
      const kind = j.role ? t('Joined ({0})', clip(j.role, 24)) : t('Joined');
      const lines = [
        origin ? `<div class="mono">${esc(origin)}</div>` : '',
        j.agentId ? `<div>${esc(clip(j.agentId, 40))}</div>` : '',
        `<div class="muted">${esc(j.bridge === 'running' ? t('Bridge running') : j.bridge === 'stopped' ? t('Bridge stopped') : t('Bridge unknown'))}</div>`,
      ];
      const reason = target && target.openable !== true ? targetReasonLabel(target.reason, t) : undefined;
      if (reason) lines.push(`<div class="tone-invalid">${esc(reason)}</div>`);
      const open = target?.openable === true && origin && EG_BOARD_ID_RE.test(String(target.id)) ? boardButton(String(target.id), t) : '';
      return `<div class="card"><div class="card-head"><strong>${esc(clip(j.title ?? origin ?? String(j.id ?? ''), 60))}</strong> ${badge(kind, 'kind')}</div>${lines.join('')}${open}</div>`;
    })
    .join('');
}

function boardSection(m: EgProjectStatus, t: Translate): string {
  const b = m.board;
  const state = boardStateLabel(b, t);
  // 불신이면 어떤 값도 그리지 않아요(규칙 3)
  if (b.declared === 'distrusted') return `<p class="tone-invalid">${esc(state!.text)}</p>`;
  const parts: string[] = [];
  if (state) parts.push(`<p class="tone-${state.tone}">${esc(state.text)}</p>`);
  if (b.machine === 'other') parts.push(`<p class="tone-invalid">${esc(t('Board on another machine'))}</p>`);
  parts.push(ownCard(m, t), joinCards(m, t));
  return parts.join('');
}

function pluginsSection(m: EgProjectStatus, t: Translate): string {
  if (!Array.isArray(m.claudePlugins)) return `<p class="tone-unknown">${esc(t('Unknown'))}</p>`;
  if (!m.claudePlugins.length) return `<p class="muted">${esc(t('Claude Code plugins {0}', 0))}</p>`;
  return `<ul class="plain">${m.claudePlugins
    .slice(0, 40)
    .map((p) => {
      const name = `${clip(String(p.name ?? ''), 40)}@${clip(String(p.marketplace ?? ''), 40)}`;
      const ver = typeof p.version === 'string' ? ` <span class="muted">${esc(clip(p.version, 24))}</span>` : '';
      const off = p.enabled === false ? ` ${badge(t('Disabled'), 'off')}` : '';
      return `<li>${esc(name)}${ver}${off}</li>`;
    })
    .join('')}</ul>`;
}

function docsList(m: EgProjectStatus, t: Translate, onlyExisting: boolean): string {
  const docs = (Array.isArray(m.docs) ? m.docs : []).filter((d) => isObj(d) && typeof d.rel === 'string' && (!onlyExisting || d.exists === true));
  const q =
    typeof m.openQuestions === 'number'
      ? `<li><a href="#" data-cmd="revealQuestions">${esc(t('Open questions {0}', m.openQuestions))}</a></li>`
      : '';
  const items = docs
    .slice(0, 12)
    .map((d) =>
      d.exists === true && allowedDocRel(m, d.rel)
        ? `<li><a href="#" data-cmd="openDoc" data-rel="${esc(d.rel)}">${esc(d.rel)}</a></li>`
        : `<li class="muted">${esc(d.rel)} · ${esc(t('Missing'))}</li>`,
    )
    .join('');
  return `<ul class="plain">${q}${items}</ul>`;
}

function freshness(m: EgProjectStatus, t: Translate): string {
  const c = m.contract;
  if (!isObj(c)) return '';
  const list = (x: unknown) => (Array.isArray(x) ? x.filter((s) => typeof s === 'string').slice(0, 12).map((s) => clip(s, 80)) : []);
  const stale = list(c.staleInputs);
  const unverifiable = list(c.unverifiable);
  const replaced = list(c.replaced);
  if (!stale.length && !unverifiable.length && !replaced.length) return '';
  const lines: string[] = [];
  if (stale.length) lines.push(`<p class="tone-invalid">${esc(t('Changed since the contract: {0}', stale.join(', ')))}</p>`);
  if (replaced.length) lines.push(`<p>${esc(t('Read directly because stale: {0}', replaced.join(', ')))}</p>`);
  if (unverifiable.length) lines.push(`<p class="muted">${esc(t('Could not re-check: {0}', unverifiable.join(', ')))}</p>`);
  lines.push(`<p class="muted">${esc(t('Re-declare with /egstatus or the toggle skill.'))}</p>`);
  return section(t('Freshness'), lines.join(''), false, t);
}

/** EG 현황 탭 본문(<main id="root"> 안) */
export function renderStatusBody(m: EgProjectStatus | undefined, ctx: EgRenderContext): string {
  const { t } = ctx;
  if (!m) return emptyState(ctx);
  const name = folderName(m.folderPath || ctx.folderPath);
  const o = originLine(m, t);
  const targets = openableTargets(m.board);
  const head = `<header><h1>${esc(name)} ${adoptedBadge(m, t)}</h1><div class="${o.warn ? 'tone-default' : 'muted'}">${esc(o.text)}${
    m.contract?.writer ? ` · ${esc(clip(m.contract.writer, 60))}` : ''
  }</div><div class="actions"><button class="secondary" data-cmd="refresh">${esc(t('Refresh'))}</button>${
    targets.length ? `<button data-cmd="openBoard">${esc(t('Open board'))}</button>` : ''
  }</div></header>`;
  if (m.adopted === 'none') return `${banner(ctx)}${head}<p>${esc(t('EG not adopted'))}</p>`;
  const seed = isObj(m.seed) ? m.seed : null;
  const seedRows = seed
    ? [
        row(t('Tier'), plainLabel(seed.tier, t), t),
        row(t('Language'), plainLabel(seed.language, t), t),
        row(t('Version'), plainLabel(seed.version, t), t),
        row(t('Date'), plainLabel(seed.date, t), t),
        row(t('Source'), plainLabel(seed.source, t), t),
      ].join('')
    : row(t('Seed'), plainLabel(null, t), t);
  const edition = egValueLabel(m.edition, t, 'edition');
  const editionCell = m.edition?.hint === 'egos' ? { ...edition, text: `${edition.text} · EG OS` } : edition;
  const corp = isObj(m.corporate) ? m.corporate : null;
  const modules = [
    row('Superscalar', superscalarLabel(m.toggles?.superscalar, t), t),
    row('Speculation', egValueLabel(m.toggles?.speculation, t, 'toggle'), t),
    row('Subscaler', subscalerLabel(m.toggles?.subscaler, t), t),
    row(`Corporate · ${t('Roster')}`, plainLabel(corp?.roster, t), t),
    row(`Corporate · ${t('Resolver')}`, plainLabel(corp?.resolver, t), t),
  ].join('');
  return [
    banner(ctx),
    head,
    section(t('Seed'), `<table>${seedRows}</table>`, sectionStale(m, 'seed'), t),
    section(
      t('Operation'),
      `<table>${row(t('Edition'), editionCell, t)}${row(t('Harness tier'), egValueLabel(m.harnessTier, t), t)}${row(t('Pace'), egValueLabel(m.pace, t), t)}</table>`,
      sectionStale(m, 'edition') || sectionStale(m, 'harnessTier') || sectionStale(m, 'pace'),
      t,
    ),
    section(t('Modules'), `<table>${modules}</table>`, sectionStale(m, 'toggles') || sectionStale(m, 'corporate'), t),
    section(t('Board'), boardSection(m, t), sectionStale(m, 'boards'), t),
    section(t('Claude Code plugins (this machine)'), pluginsSection(m, t), false, t),
    section(t('Coordination'), docsList(m, t, false), false, t),
    freshness(m, t),
  ].join('');
}

/** 활동 막대 EG 보기 본문 — 단추 둘 + 짧은 구역들 */
export function renderOverviewBody(m: EgProjectStatus | undefined, ctx: EgRenderContext): string {
  const { t } = ctx;
  const targets = m ? openableTargets(m.board) : [];
  const buttons = `<div class="buttons"><button class="wide" data-cmd="openStatus">${esc(t('Open EG status'))}</button><button class="wide secondary" data-cmd="openBoard"${
    targets.length ? '' : ` disabled title="${esc(t('No board declared or detected that can be opened'))}"`
  }>${esc(t('Open board'))}</button></div>`;
  if (!m) return `${buttons}${emptyState(ctx)}`;
  const seed = isObj(m.seed) ? m.seed : null;
  const seedLine = seed ? [seed.version, seed.tier, seed.language].map((x) => strOrNull(x) ?? t('Unknown')).map((x) => clip(x, 24)).join(' · ') : t('Unknown');
  const o = originLine(m, t);
  const project = `<div class="line">${adoptedBadge(m, t)}${isStale(m) ? ` ${staleBadge(t)}` : ''}</div><div class="line">${esc(seedLine)}</div><div class="line ${
    o.warn ? 'tone-default' : 'muted'
  }">${esc(o.text)}</div>`;
  if (m.adopted === 'none') return `${buttons}${banner(ctx)}<section>${project}</section>`;
  const mod = (name: string, l: EgLabel) =>
    `<div class="kv"><span class="k">${esc(name)}</span><span class="v tone-${l.tone}"${l.title ? ` title="${esc(l.title)}"` : ''}>${esc(l.text)}${l.stale ? ` ${staleBadge(t)}` : ''}</span></div>`;
  const modules = [
    mod('Superscalar', superscalarLabel(m.toggles?.superscalar, t)),
    mod('Speculation', egValueLabel(m.toggles?.speculation, t, 'toggle')),
    mod('Subscaler', subscalerLabel(m.toggles?.subscaler, t)),
  ].join('');
  return [
    buttons,
    banner(ctx),
    `<section><h2>${esc(t('Project'))}</h2>${project}</section>`,
    `<section><h2>${esc(t('Modules'))}</h2>${modules}</section>`,
    `<section><h2>${esc(t('Board'))}</h2>${overviewBoard(m, t)}</section>`,
    `<section><h2>${esc(t('Coordination'))}</h2>${docsList(m, t, true)}</section>`,
    `<section><h2>${esc(t('Harness plugins'))}</h2>${overviewPlugins(m, t)}</section>`,
  ].join('');
}

function overviewBoard(m: EgProjectStatus, t: Translate): string {
  const b = m.board;
  const state = boardStateLabel(b, t);
  if (b.declared === 'distrusted') return `<div class="line tone-invalid">${esc(state!.text)}</div>`;
  const lines: string[] = [];
  if (state) lines.push(`<div class="line tone-${state.tone}">${esc(state.text)}</div>`);
  const own = b.own;
  if (isObj(own)) {
    const port = typeof own.port === 'number' ? ` :${own.port}` : '';
    const live = own.live ? ` · ${liveLabel(own.live, t).text}` : '';
    lines.push(`<div class="line">${esc(`${t('Own board')}${port}${live}`)}</div>`);
    const dl = digestLine(m, t);
    if (dl) lines.push(`<div class="line muted">${esc(dl)}</div>`);
    if (own.statePresent === false) lines.push(`<div class="line tone-invalid">${esc(t('Declared but state file missing'))}</div>`);
  }
  const joins = Array.isArray(b.joins) ? b.joins.length : 0;
  if (joins) lines.push(`<div class="line">${esc(t('Joined boards {0}', joins))}</div>`);
  if (b.machine === 'other') lines.push(`<div class="line tone-invalid">${esc(t('Board on another machine'))}</div>`);
  return lines.join('') || `<div class="line tone-unknown">${esc(t('Unknown'))}</div>`;
}

function overviewPlugins(m: EgProjectStatus, t: Translate): string {
  if (!Array.isArray(m.claudePlugins)) return `<div class="line tone-unknown">${esc(t('Unknown'))}</div>`;
  const tip = m.claudePlugins
    .slice(0, 40)
    .map((p) => `${clip(String(p.name ?? ''), 40)}${typeof p.version === 'string' ? ` ${clip(p.version, 24)}` : ''}`)
    .join('\n');
  return `<div class="line"${tip ? ` title="${esc(tip)}"` : ''}>${esc(t('Claude Code plugins {0}', m.claudePlugins.length))}</div>`;
}

/** 보기 설명(view.description) — 추정이면 «추정», 확정이면 시드 판 */
export function overviewDescription(m: EgProjectStatus | undefined, t: Translate): string | undefined {
  if (!m) return undefined;
  if (m.adopted === 'presumed') return t('Presumed');
  if (m.adopted === 'none') return t('EG not adopted');
  return strOrNull(m.seed?.version) ?? undefined;
}

const CSS = `
body { margin: 0; padding: 8px 14px 16px; color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); line-height: 1.45; }
h1 { font-size: 1.3em; margin: 4px 0 2px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
h2 { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; color: var(--vscode-descriptionForeground); margin: 0 0 6px; }
header { padding-bottom: 8px; border-bottom: 1px solid var(--vscode-panel-border, transparent); }
section { padding: 10px 0; border-bottom: 1px solid var(--vscode-panel-border, transparent); }
section:last-child { border-bottom: 0; }
table { border-collapse: collapse; }
th { text-align: left; font-weight: normal; color: var(--vscode-descriptionForeground); padding: 2px 16px 2px 0; vertical-align: top; white-space: nowrap; }
td { padding: 2px 0; }
.muted, .tone-unknown, .tone-off { color: var(--vscode-descriptionForeground); }
.tone-invalid { color: var(--vscode-editorWarning-foreground, var(--vscode-errorForeground)); }
.tone-default { opacity: .9; font-style: italic; }
.src { font-size: 11px; color: var(--vscode-descriptionForeground); }
.badge { display: inline-block; font-size: 11px; font-weight: normal; line-height: 16px; padding: 0 6px; border-radius: 8px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); vertical-align: middle; }
.badge.adopted-presumed, .badge.kind, .badge.off { background: transparent; color: var(--vscode-descriptionForeground); border: 1px solid var(--vscode-editorWidget-border, rgba(128,128,128,.45)); }
.badge.adopted-none { background: transparent; color: var(--vscode-descriptionForeground); }
.badge.stale { background: transparent; color: var(--vscode-editorWarning-foreground, var(--vscode-errorForeground)); border: 1px solid currentColor; }
.banner { padding: 6px 8px; margin: 0 0 8px; border-left: 3px solid var(--vscode-editorWarning-foreground, var(--vscode-errorForeground)); background: var(--vscode-editorWidget-background, transparent); }
.empty { color: var(--vscode-descriptionForeground); }
.actions, .buttons { display: flex; gap: 6px; margin-top: 8px; flex-wrap: wrap; }
.buttons { flex-direction: column; margin: 4px 0 8px; }
button { font-family: inherit; font-size: inherit; padding: 4px 12px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 2px; cursor: pointer; color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
button:hover:not([disabled]) { background: var(--vscode-button-hoverBackground); }
button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
button.secondary:hover:not([disabled]) { background: var(--vscode-button-secondaryHoverBackground); }
button.wide { width: 100%; }
button.small { margin-top: 6px; padding: 2px 10px; }
button[disabled] { opacity: .5; cursor: default; }
.card { padding: 8px 10px; margin: 6px 0; border: 1px solid var(--vscode-editorWidget-border, rgba(128,128,128,.35)); border-radius: 4px; }
.card-head { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; margin-bottom: 2px; }
.mono { font-family: var(--vscode-editor-font-family, monospace); font-size: 12px; }
.sub { margin-top: 4px; color: var(--vscode-descriptionForeground); font-size: 11px; }
ul.plain { list-style: none; margin: 2px 0; padding: 0; }
ul.plain li { padding: 1px 0; }
a { color: var(--vscode-textLink-foreground); text-decoration: none; }
a:hover { color: var(--vscode-textLink-activeForeground); text-decoration: underline; }
.line { padding: 1px 0; }
.kv { display: flex; gap: 8px; padding: 1px 0; }
.kv .k { color: var(--vscode-descriptionForeground); min-width: 88px; }
.kv .v { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
`;

/** 웹뷰 스크립트 — 누름을 메시지로만 보내고, 확장이 보낸 본문(이스케이프한 HTML)만 바꿔 끼워요. 가져오기·명령 URI 없음 */
const SCRIPT = `
const vscode = acquireVsCodeApi();
vscode.setState({ v: 1 });
document.addEventListener('click', (e) => {
  const el = e.target instanceof Element ? e.target.closest('[data-cmd]') : null;
  if (!el || el.hasAttribute('disabled')) return;
  e.preventDefault();
  const m = { type: el.getAttribute('data-cmd') };
  const board = el.getAttribute('data-board');
  const rel = el.getAttribute('data-rel');
  if (board) m.boardId = board;
  if (rel) m.rel = rel;
  vscode.postMessage(m);
});
// 본문을 바꿔 끼우면 포커스 받은 단추·링크가 사라져요 — data-cmd·data-board·data-rel로 같은 것을 찾아 포커스를 돌려놔요(키보드 사용자)
const focusKey = (x) => [x.getAttribute('data-cmd'), x.getAttribute('data-board') || '', x.getAttribute('data-rel') || ''].join('\\u0001');
window.addEventListener('message', (e) => {
  const m = e.data;
  if (!m || typeof m.body !== 'string') return;
  const root = document.getElementById('root');
  if (!root) return;
  const a = document.activeElement;
  const k = a && a !== document.body && root.contains(a) && a.hasAttribute('data-cmd') ? focusKey(a) : null;
  root.innerHTML = m.body;
  if (k === null) return;
  for (const x of root.querySelectorAll('[data-cmd]')) {
    if (focusKey(x) !== k) continue;
    try { x.focus({ preventScroll: true }); } catch (_) {}
    break;
  }
});
`;

/** 웹뷰 문서 — 본문은 renderStatusBody·renderOverviewBody 결과(이미 이스케이프됨) */
export function egHtml(body: string, nonce: string, lang = 'en'): string {
  return `<!DOCTYPE html><html lang="${esc(lang)}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${esc(egCsp(nonce))}"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${CSS}</style></head><body><main id="root">${body}</main><script nonce="${esc(nonce)}">${SCRIPT}</script></body></html>`;
}

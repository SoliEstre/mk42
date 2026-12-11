// 사용량 탭(D57) 순수 로직 — DOM·전송과 무관해서 node:test로 바로 시험해요.
// 숫자·기간 포맷, 차트 데이터, 비중, 캐시 적중률, 소진 예상, 경고 단계, 잔여량 문구를 여기서 만들고 usageView.ts가 그려요.
import {
  addUsageTokens,
  cacheHitRatio,
  isAgentKind,
  processedTokens,
  zeroUsageTokens,
  USAGE_MAX_SINCE_MS,
  type AgentKind,
  type AgentQuota,
  type QuotaSource,
  type UsageBucket,
  type UsageIndexing,
  type UsageLimitEvent,
  type UsagePlanPeriod,
  type UsageQuotaSeries,
  type UsageResetCredits,
  type UsageSummary,
  type UsageTokens,
  type UsageWindow,
  type UsageWindowKind,
} from '@mark42/protocol';
import { locale, t, type MessageKey } from './i18n.ts';
import { AGENT_LABEL, AGENT_ORDER, cwdBasename, formatDuration, formatRelativeTime } from './model.ts';

export { cacheHitRatio, processedTokens };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// ---- 응답 다듬기 ----

function arr<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

/**
 * usage.summary 응답 → 요약. 객체가 아니면 undefined. 빠진 목록은 빈 배열로 채워요(데몬 판이 조금 달라도 화면이 깨지지 않게).
 */
export function normalizeUsageSummary(v: unknown): UsageSummary | undefined {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
  const o = v as Partial<UsageSummary>;
  const ix = (typeof o.indexing === 'object' && o.indexing !== null ? o.indexing : {}) as Partial<UsageIndexing>;
  const indexing: UsageIndexing = {
    done: ix.done !== false,
    filesDone: Number(ix.filesDone) || 0,
    filesTotal: Number(ix.filesTotal) || 0,
  };
  if (ix.errors && typeof ix.errors === 'object') indexing.errors = ix.errors;
  return {
    generatedAt: typeof o.generatedAt === 'string' ? o.generatedAt : new Date().toISOString(),
    sinceMs: Number(o.sinceMs) || 0,
    indexing,
    agents: arr(o.agents),
    quotas: arr<AgentQuota>(o.quotas).filter((q) => q && isAgentKind(q.agent) && Array.isArray(q.windows)),
    daily: arr(o.daily),
    hourOfDay: arr<UsageSummary['hourOfDay'][number]>(o.hourOfDay).filter((h) => h && Array.isArray(h.processed)),
    projects: arr(o.projects),
    sessions: arr(o.sessions),
    workflows: arr(o.workflows),
    models: arr(o.models),
    limitEvents: arr(o.limitEvents),
    planHistory: arr(o.planHistory),
    quotaSeries: arr<UsageQuotaSeries>(o.quotaSeries).filter((x) => x && Array.isArray(x.points)),
  };
}

// ---- 기간·필터·지표 ----

/** 사용량 기간 — 오늘(로컬 자정부터)·7일·30일·90일 */
export type UsagePeriod = 'today' | '7d' | '30d' | '90d';
export const USAGE_PERIODS: readonly UsagePeriod[] = ['today', '7d', '30d', '90d'];
const PERIOD_DAYS: Record<Exclude<UsagePeriod, 'today'>, number> = { '7d': 7, '30d': 30, '90d': 90 };
const PERIOD_LABEL: Record<UsagePeriod, MessageKey> = {
  today: 'usage.period.today',
  '7d': 'usage.period.7d',
  '30d': 'usage.period.30d',
  '90d': 'usage.period.90d',
};

export function isUsagePeriod(v: unknown): v is UsagePeriod {
  return typeof v === 'string' && (USAGE_PERIODS as readonly string[]).includes(v);
}

/** 저장된 값 → 기간(모르는 값이면 7일) */
export function parseUsagePeriod(v: unknown): UsagePeriod {
  return isUsagePeriod(v) ? v : '7d';
}

export function usagePeriodLabel(p: UsagePeriod): string {
  return t(PERIOD_LABEL[p]);
}

/** 기간이 덮는 로컬 날짜 수 — 오늘 1, 7일 7(오늘 + 앞의 6일), 30일 30, 90일 90 */
export function periodDayCount(p: UsagePeriod): number {
  return p === 'today' ? 1 : PERIOD_DAYS[p];
}

/** 기간 첫날의 로컬 자정(ms) — 7일이면 6일 전 0시 */
export function periodStartMs(p: UsagePeriod, now: number = Date.now()): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (periodDayCount(p) - 1));
  return d.getTime();
}

/**
 * usage.summary의 sinceMs — 기간은 로컬 날짜 단위예요. 첫날 자정부터 지금까지(최소 1분)라 차트 첫 막대도 하루를 다 채워요.
 * 데몬 최대(90일)를 넘지 않아요(90일 = 89일 전 자정부터라 보통 안 넘지만, 일광 절약 시간이 끝나는 날이 끼면 한 시간쯤 잘려요).
 */
export function usageSinceMs(p: UsagePeriod, now: number = Date.now()): number {
  return Math.min(USAGE_MAX_SINCE_MS, Math.max(MINUTE, now - periodStartMs(p, now)));
}

/** 에이전트 필터 — 전체 또는 에이전트 하나 */
export type UsageAgentFilter = 'all' | AgentKind;
export const USAGE_AGENT_FILTERS: readonly UsageAgentFilter[] = ['all', ...AGENT_ORDER];

export function parseUsageAgentFilter(v: unknown): UsageAgentFilter {
  return isAgentKind(v) ? v : 'all';
}

export function usageAgentFilterLabel(f: UsageAgentFilter): string {
  return f === 'all' ? t('usage.agent.all') : AGENT_LABEL[f];
}

/** 필터에 드는 에이전트(화면 순서) */
export function filterAgents(f: UsageAgentFilter): AgentKind[] {
  return f === 'all' ? [...AGENT_ORDER] : [f];
}

/** 차트 지표 — 처리 토큰·출력·요청 */
export type UsageMetric = 'processed' | 'output' | 'requests';
export const USAGE_METRICS: readonly UsageMetric[] = ['processed', 'output', 'requests'];
const METRIC_LABEL: Record<UsageMetric, MessageKey> = {
  processed: 'usage.metric.processed',
  output: 'usage.metric.output',
  requests: 'usage.metric.requests',
};

export function parseUsageMetric(v: unknown): UsageMetric {
  return typeof v === 'string' && (USAGE_METRICS as readonly string[]).includes(v) ? (v as UsageMetric) : 'processed';
}

export function usageMetricLabel(m: UsageMetric): string {
  return t(METRIC_LABEL[m]);
}

export function metricValue(tk: UsageTokens | undefined, m: UsageMetric): number {
  if (!tk) return 0;
  switch (m) {
    case 'processed':
      return processedTokens(tk);
    case 'output':
      return tk.output;
    case 'requests':
      return tk.requests;
  }
}

/** 표 종류 — 프로젝트·세션·워크플로우·모델 */
export type UsageTable = 'projects' | 'sessions' | 'workflows' | 'models';
export const USAGE_TABLES: readonly UsageTable[] = ['projects', 'sessions', 'workflows', 'models'];
const TABLE_LABEL: Record<UsageTable, MessageKey> = {
  projects: 'usage.table.projects',
  sessions: 'usage.table.sessions',
  workflows: 'usage.table.workflows',
  models: 'usage.table.models',
};

export function parseUsageTable(v: unknown): UsageTable {
  return typeof v === 'string' && (USAGE_TABLES as readonly string[]).includes(v) ? (v as UsageTable) : 'projects';
}

export function usageTableLabel(x: UsageTable): string {
  return t(TABLE_LABEL[x]);
}

// ---- 숫자·시각 포맷 ----

function trimOneDecimal(x: number): string {
  return (Math.round(x * 10) / 10).toFixed(1).replace(/\.0$/, '');
}

const UNITS = [
  { s: 'K', v: 1e3 },
  { s: 'M', v: 1e6 },
  { s: 'B', v: 1e9 },
  { s: 'T', v: 1e12 },
] as const;

/** 큰 수 짧게: 950 · 1.2K · 412K · 3.4M · 5.6B(한국어 화면도 같은 단위). 반올림이 다음 단위로 넘어가면 그 단위로(999,600 → 1M) */
export function formatCount(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return '';
  const sign = n < 0 ? '-' : '';
  const v = Math.abs(n);
  if (v < 999.5) return `${sign}${Math.round(v)}`;
  let i = 0;
  while (i < UNITS.length - 1 && v >= UNITS[i + 1]!.v * 0.9995) i++;
  const u = UNITS[i]!;
  const x = v / u.v;
  return `${sign}${x < 9.95 ? trimOneDecimal(x) : String(Math.round(x))}${u.s}`;
}

/** 퍼센트(0~100) — 10 미만은 소수 1자리, 그 위는 정수. 99.5~100 미만은 «100%»로 올리지 않게 소수 1자리 내림 */
export function formatPct(p: number | undefined): string {
  if (p === undefined || !Number.isFinite(p)) return '';
  const v = Math.max(0, p);
  if (v > 0 && v < 0.05) return '<0.1%';
  if (v < 10) return `${trimOneDecimal(v)}%`;
  if (v < 99.5) return `${Math.round(v)}%`;
  if (v < 100) return `${(Math.floor(v * 10) / 10).toFixed(1)}%`;
  return `${Math.round(v)}%`;
}

/** 비율(0~1) → 퍼센트 글. undefined면 «—» */
export function formatRatio(r: number | undefined): string {
  return r === undefined || !Number.isFinite(r) ? '—' : formatPct(r * 100);
}

/** 비용 추정(달러) */
export function formatUsd(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n) || n < 0) return '';
  if (n >= 1000) return `$${formatCount(n)}`;
  return `$${n.toFixed(2)}`;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 로컬 날짜 키 YYYY-MM-DD(데몬 daily의 day와 같은 모양) */
export function localDayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 'YYYY-MM-DD' → «12/4» */
export function shortDay(day: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  return m ? `${Number(m[2])}/${Number(m[3])}` : day;
}

/** 시각(ms) → 오늘이면 «17:20», 아니면 «12/10 17:20»(로컬, 24시간) */
export function formatClock(ms: number, now: number = Date.now()): string {
  const d = new Date(ms);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return localDayKey(ms) === localDayKey(now) ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

/** 시각(ISO) → «12/10» */
export function formatMonthDay(iso: string | undefined): string {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(ms)) return '';
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

/** 남은 시간 — 1분 이상이면 분 단위로 내려요(초는 군더더기): «3시간 12분», «45분», «2일 3시간» */
export function formatCountdown(ms: number): string {
  if (!(ms > 0)) return formatDuration(0);
  if (ms < MINUTE) return formatDuration(ms);
  return formatDuration(Math.floor(ms / MINUTE) * MINUTE);
}

// ---- 합계·비중 ----

export function sumTokens(list: readonly { tokens: UsageTokens }[]): UsageTokens {
  const out = zeroUsageTokens();
  for (const b of list) addUsageTokens(out, b.tokens);
  return out;
}

/** part / total(0~1). total이 0 이하면 0 */
export function shareOf(part: number, total: number): number {
  if (!(total > 0) || !(part > 0)) return 0;
  return Math.min(1, part / total);
}

/** 필터에 드는 에이전트 묶음만(데몬이 agent로 걸러 줘도 한 번 더 — 옛 데몬·혼합 응답 대비) */
export function bucketsFor<T extends { agent?: AgentKind }>(list: readonly T[], f: UsageAgentFilter): T[] {
  return f === 'all' ? [...list] : list.filter((b) => b.agent === undefined || b.agent === f);
}

/** 기간 합계(에이전트 필터 적용) */
export function periodTotal(s: Pick<UsageSummary, 'agents'>, f: UsageAgentFilter): UsageTokens {
  return sumTokens(bucketsFor(s.agents, f));
}

export interface AgentTotals {
  tokens: UsageTokens;
  processed: number;
  cacheRatio: number | undefined;
}

/**
 * 에이전트 카드의 기간 합계. 비용은 싣지 않아요 — 비용 추정(cost-state)은 세션 평생 값이라 기간 합계에 더하면 틀려요(세션 표의 열로만 보여요).
 */
export function agentTotals(s: Pick<UsageSummary, 'agents'>, agent: AgentKind): AgentTotals | undefined {
  const list = s.agents.filter((b) => b.agent === agent || (b.agent === undefined && b.key === agent));
  if (list.length === 0) return undefined;
  const tokens = sumTokens(list);
  return { tokens, processed: processedTokens(tokens), cacheRatio: cacheHitRatio(tokens) };
}

// ---- 차트 ----

/**
 * 축 눈금: 0부터 1·2·5×10^k 간격으로, 마지막 눈금이 max 이상. max가 0 이하면 [0, 1].
 * 간격은 minStep(기본 1) 이상 — 토큰·요청은 정수라 0.5 간격이면 «0, 1, 1, 2, 2»처럼 같은 글이 겹쳐요.
 */
export function niceTicks(max: number, target = 4, minStep = 1): number[] {
  if (!(max > 0) || !Number.isFinite(max)) return [0, 1];
  const raw = max / Math.max(1, target);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = Math.max(minStep, (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag);
  const out: number[] = [];
  for (let v = 0; ; v += step) {
    out.push(Number(v.toPrecision(12)));
    if (v >= max) break;
  }
  return out;
}

export interface StackPart {
  agent: AgentKind;
  value: number;
}

export interface DayStack {
  day: string;
  parts: StackPart[];
  total: number;
}

export interface DailyChart {
  days: DayStack[];
  max: number;
  ticks: number[];
  total: number;
}

/** 기간의 날짜 목록(로컬, 오래된 것부터) — 정확히 periodDayCount(p)칸, 마지막이 now의 날짜. 기록이 없는 날도 빈 막대로 보여요 */
export function periodDays(p: UsagePeriod, now: number = Date.now()): string[] {
  const n = periodDayCount(p);
  const out: string[] = [];
  // 정오에서 하루씩 — 일광 절약 시간에도 날짜가 건너뛰지 않게
  const end = new Date(now);
  const d = new Date(end.getFullYear(), end.getMonth(), end.getDate() - (n - 1), 12);
  for (let i = 0; i < n; i++) {
    out.push(localDayKey(d.getTime()));
    d.setDate(d.getDate() + 1);
  }
  return out;
}

/** 일별 쌓은 막대 — 날짜마다 에이전트(AGENT_ORDER) 몫. 기간(period)의 날짜 수만큼 정확히 그려요 */
export function buildDailyChart(
  daily: UsageSummary['daily'],
  metric: UsageMetric,
  period: UsagePeriod,
  f: UsageAgentFilter,
  now: number = Date.now(),
): DailyChart {
  const agents = filterAgents(f);
  const byDay = new Map<string, Map<AgentKind, number>>();
  for (const d of daily) {
    if (!agents.includes(d.agent)) continue;
    let m = byDay.get(d.day);
    if (!m) byDay.set(d.day, (m = new Map()));
    m.set(d.agent, (m.get(d.agent) ?? 0) + metricValue(d.tokens, metric));
  }
  let max = 0;
  let total = 0;
  const days = periodDays(period, now).map((day): DayStack => {
    const m = byDay.get(day);
    const parts = agents.map((agent) => ({ agent, value: m?.get(agent) ?? 0 }));
    const sum = parts.reduce((a, p) => a + p.value, 0);
    max = Math.max(max, sum);
    total += sum;
    return { day, parts, total: sum };
  });
  const ticks = niceTicks(max);
  return { days, max, ticks, total };
}

export interface HourChart {
  hours: { hour: number; parts: StackPart[]; total: number }[];
  max: number;
  ticks: number[];
}

/** 시간대 분포(로컬 0~23시) — 에이전트별 처리 토큰을 쌓아요 */
export function buildHourChart(hourOfDay: UsageSummary['hourOfDay'], f: UsageAgentFilter): HourChart {
  const agents = filterAgents(f);
  let max = 0;
  const hours = Array.from({ length: 24 }, (_, hour) => {
    const parts = agents.map((agent) => {
      let value = 0;
      for (const h of hourOfDay) if (h.agent === agent) value += Number(h.processed[hour]) || 0;
      return { agent, value };
    });
    const total = parts.reduce((a, p) => a + p.value, 0);
    max = Math.max(max, total);
    return { hour, parts, total };
  });
  return { hours, max, ticks: niceTicks(max, 3) };
}

/** 막대 툴팁: «12/4 · Claude 1.2M · Codex 300K · 합계 1.5M» */
export function stackTooltip(label: string, parts: readonly StackPart[], total: number, fmt: (n: number) => string = formatCount): string {
  const segs = parts.filter((p) => p.value > 0).map((p) => `${AGENT_LABEL[p.agent]} ${fmt(p.value)}`);
  return [label, ...segs, t('usage.chart.total', fmt(total))].join(' · ');
}

// ---- 표 ----

export interface UsageRow {
  key: string;
  name: string;
  /** 툴팁(경로·id 전체) */
  title?: string;
  agent?: AgentKind;
  tokens: UsageTokens;
  processed: number;
  cacheRatio: number | undefined;
  /** 기간 합계 대비(0~1) */
  share: number;
  lastAt?: string;
  /** 세션의 서브에이전트 몫(처리 토큰) */
  subProcessed?: number;
  /** 워크플로우: agent 수·걸린 시간·상태 */
  agentCount?: number;
  durationMs?: number;
  status?: 'completed' | 'killed' | 'failed' | 'running';
  /** 세션 비용 추정(달러) — 기간 몫이 아니라 그 세션 평생 값(Claude Code cost-state) */
  costUsd?: number;
}

function rowOf(b: UsageBucket, name: string, total: number, extra: Partial<UsageRow> = {}): UsageRow {
  const processed = processedTokens(b.tokens);
  const row: UsageRow = {
    key: b.key,
    name,
    tokens: b.tokens,
    processed,
    cacheRatio: cacheHitRatio(b.tokens),
    share: shareOf(processed, total),
    ...extra,
  };
  if (b.agent) row.agent = b.agent;
  if (b.lastAt) row.lastAt = b.lastAt;
  if (typeof b.estimatedCostUsd === 'number') row.costUsd = b.estimatedCostUsd;
  return row;
}

function byProcessed(a: UsageRow, b: UsageRow): number {
  return b.processed - a.processed || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

/** 표 줄 — 처리 토큰 많은 순, 비중은 기간 합계(필터 적용) 대비 */
export function usageRows(s: UsageSummary, table: UsageTable, f: UsageAgentFilter): UsageRow[] {
  const total = processedTokens(periodTotal(s, f));
  switch (table) {
    case 'projects':
      return bucketsFor(s.projects, f)
        .map((b) => rowOf(b, b.label?.trim() || cwdBasename(b.cwd) || b.cwd, total, { title: b.cwd }))
        .sort(byProcessed);
    case 'sessions':
      return bucketsFor(s.sessions, f)
        .map((b) => {
          const extra: Partial<UsageRow> = { title: [b.sessionId, b.cwd].filter(Boolean).join('\n') };
          const sub = b.subagentTokens ? processedTokens(b.subagentTokens) : 0;
          if (sub > 0) extra.subProcessed = sub;
          return rowOf(b, b.label?.trim() || b.sessionId.slice(0, 8), total, extra);
        })
        .sort(byProcessed);
    case 'workflows':
      return bucketsFor(s.workflows, f)
        .map((b) => {
          const extra: Partial<UsageRow> = { title: [b.runId, b.cwd].filter(Boolean).join('\n') };
          if (typeof b.agentCount === 'number') extra.agentCount = b.agentCount;
          if (typeof b.durationMs === 'number') extra.durationMs = b.durationMs;
          if (b.status) extra.status = b.status;
          return rowOf(b, b.label?.trim() || b.runId, total, extra);
        })
        .sort(byProcessed);
    case 'models':
      return bucketsFor(s.models, f)
        .map((b) => rowOf(b, b.model || b.label || b.key, total, { key: `${b.agent}:${b.model || b.key}` }))
        .sort(byProcessed);
  }
}

const WF_STATUS: Record<NonNullable<UsageRow['status']>, MessageKey> = {
  completed: 'usage.wf.completed',
  killed: 'usage.wf.killed',
  failed: 'usage.wf.failed',
  running: 'usage.wf.running',
};

/** 워크플로우 줄 덧붙임: «agent 5 · 6분 31초 · 끝남» */
export function workflowDetail(r: Pick<UsageRow, 'agentCount' | 'durationMs' | 'status'>): string {
  const parts: string[] = [];
  if (r.agentCount !== undefined) parts.push(t('usage.wf.agents', r.agentCount));
  const d = formatDuration(r.durationMs);
  if (d) parts.push(d);
  if (r.status) parts.push(t(WF_STATUS[r.status]));
  return parts.join(' · ');
}

// ---- 분석 ----

export interface UsageAnalysis {
  total: UsageTokens;
  processed: number;
  cacheByAgent: { agent: AgentKind; ratio: number | undefined; processed: number }[];
  /** 서브에이전트 몫 ÷ 기간 합계 — 데몬이 에이전트 합계에 실어 주면 정확한 값, 옛 데몬이면 세션 목록(상위 N개) 안에서만 세어 하한이에요 */
  subagentShare: number | undefined;
  /** 워크플로우 몫 ÷ 기간 합계 — 위와 같고, 옛 데몬이면 목록 상한 때문에 하한 */
  workflowShare: number | undefined;
  /** 위 두 비중이 기간 전체 합계로 센 정확한 값이에요(false면 하한) */
  sharesExact: boolean;
  /** 생각(reasoning) ÷ 출력 */
  reasoningShare: number | undefined;
  /** 모델 비중(처리 토큰, 많은 순) */
  models: { key: string; agent: AgentKind; model: string; share: number; processed: number }[];
}

export function buildAnalysis(s: UsageSummary, f: UsageAgentFilter): UsageAnalysis {
  const total = periodTotal(s, f);
  const processed = processedTokens(total);
  const cacheByAgent = filterAgents(f).map((agent) => {
    const tk = sumTokens(s.agents.filter((b) => b.agent === agent || (b.agent === undefined && b.key === agent)));
    return { agent, ratio: cacheHitRatio(tk), processed: processedTokens(tk) };
  });
  // 데몬이 에이전트 합계에 서브에이전트·워크플로우 몫을 실어 주면 그 값(정확), 옛 데몬이면 목록에서 센 하한
  const agentBuckets = bucketsFor(s.agents, f);
  const sharesExact = agentBuckets.length > 0 && agentBuckets.every((b) => b.subagentTokens !== undefined && b.workflowTokens !== undefined);
  let sub = 0;
  let wf = 0;
  if (sharesExact) {
    for (const b of agentBuckets) {
      sub += processedTokens(b.subagentTokens!);
      wf += processedTokens(b.workflowTokens!);
    }
  } else {
    for (const b of bucketsFor(s.sessions, f)) if (b.subagentTokens) sub += processedTokens(b.subagentTokens);
    wf = processedTokens(sumTokens(bucketsFor(s.workflows, f)));
  }
  const models = bucketsFor(s.models, f)
    .map((b) => {
      const p = processedTokens(b.tokens);
      return { key: `${b.agent}:${b.model || b.key}`, agent: b.agent, model: b.model || b.key, share: shareOf(p, processed), processed: p };
    })
    .sort((a, b) => b.processed - a.processed || (a.key < b.key ? -1 : 1));
  return {
    total,
    processed,
    cacheByAgent,
    subagentShare: processed > 0 ? shareOf(sub, processed) : undefined,
    workflowShare: processed > 0 ? shareOf(wf, processed) : undefined,
    sharesExact,
    reasoningShare: total.output > 0 ? shareOf(total.reasoning, total.output) : undefined,
    models,
  };
}

/** 한도에 걸린 기록 — 최근 것부터(필터 적용) */
export function recentLimitEvents(list: readonly UsageLimitEvent[], f: UsageAgentFilter): UsageLimitEvent[] {
  return bucketsFor(list, f).sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
}

/** 플랜 이력 — 최근 기간부터(필터 적용) */
export function planPeriods(list: readonly UsagePlanPeriod[], f: UsageAgentFilter): UsagePlanPeriod[] {
  return bucketsFor(list, f).sort((a, b) => (Date.parse(b.from) || 0) - (Date.parse(a.from) || 0));
}

// ---- 잔여량 카드 ----

/** 사용률 경고 단계: 70% 이상 주의, 90% 이상 경고 */
export type QuotaLevel = 'ok' | 'caution' | 'warn';
export function quotaLevel(pct: number): QuotaLevel {
  if (pct >= 90) return 'warn';
  if (pct >= 70) return 'caution';
  return 'ok';
}

/**
 * 창 순서: scope 없는 창(5시간 → 주간 → 그 밖)이 먼저, 그다음 scope 이름순으로 묶어 그 안에서 같은 순서.
 * Claude는 5시간 → 주간 → 주간 · Fable, Antigravity는 그룹마다 5시간 → 주간이 이웃해요.
 */
const WINDOW_ORDER: Record<UsageWindowKind, number> = { fiveHour: 0, weekly: 1, weeklyScoped: 2, other: 3 };
export function sortWindows(ws: readonly UsageWindow[]): UsageWindow[] {
  return [...ws].sort(
    (a, b) => (a.scope ?? '').localeCompare(b.scope ?? '') || (WINDOW_ORDER[a.kind] ?? 9) - (WINDOW_ORDER[b.kind] ?? 9),
  );
}

/** 창 이름: «5시간», «주간», «주간 · Fable», Antigravity는 «5시간 · Gemini Models» */
export function windowLabel(w: Pick<UsageWindow, 'kind' | 'scope' | 'windowMinutes'>): string {
  let base: string;
  switch (w.kind) {
    case 'fiveHour':
      base = t('usage.window.fiveHour');
      break;
    case 'weekly':
    case 'weeklyScoped':
      base = t('usage.window.weekly');
      break;
    default:
      base = w.windowMinutes && w.windowMinutes > 0 ? formatDuration(w.windowMinutes * MINUTE) : t('usage.window.other');
  }
  const scope = w.scope?.trim();
  return scope ? `${base} · ${scope}` : base;
}

/** 창 값 글: «62% 사용 · 38% 남음» — 남은 양은 0~100으로 잘라요(쓴 값이 100%를 넘어도 «0% 남음») */
export function windowPctText(usedPercent: number): string {
  const used = Math.max(0, Number.isFinite(usedPercent) ? usedPercent : 0);
  const left = Math.max(0, Math.min(100, 100 - used));
  return t('usage.window.usedLeft', formatPct(used), formatPct(left));
}

/**
 * 카드에 보일 한도 값이 있는지 — 확인 시각도 창도 없으면(한 번도 성공한 적 없이 새로고침만 실패) 값이 없는 거예요.
 * 그때 카드는 출처·오래됨·«창이 없어요» 줄 없이 «아직 확인한 값이 없어요»와 오류만 보여요.
 */
export function hasQuotaValue(q: Pick<AgentQuota, 'observedAt' | 'windows'> | undefined): boolean {
  return !!q && (!!q.observedAt || q.windows.length > 0);
}

/** 창 상태: 리셋 시각이 지났으면 reset(«리셋됨 — 새로 확인 전»), 데몬이 오래됐다고 하면 stale, 아니면 live */
export type WindowState = 'live' | 'stale' | 'reset';
export function windowState(w: Pick<UsageWindow, 'resetsAt'>, q: Pick<AgentQuota, 'stale'>, now: number = Date.now()): WindowState {
  const r = w.resetsAt ? Date.parse(w.resetsAt) : Number.NaN;
  if (!Number.isNaN(r) && r <= now) return 'reset';
  return q.stale ? 'stale' : 'live';
}

/** «리셋까지 3시간 12분 (17:20)» / «리셋됨 — 새로 확인 전» / 모르면 undefined */
export function resetText(w: Pick<UsageWindow, 'resetsAt'>, now: number = Date.now()): string | undefined {
  const r = w.resetsAt ? Date.parse(w.resetsAt) : Number.NaN;
  if (Number.isNaN(r)) return undefined;
  if (r <= now) return t('usage.reset.done');
  return t('usage.reset.in', formatCountdown(r - now), formatClock(r, now));
}

const SOURCE_TEXT: Record<QuotaSource, MessageKey> = {
  claudeCache: 'usage.source.claudeCache',
  codexRollout: 'usage.source.codexRollout',
  codexAccount: 'usage.source.server',
  agyUsage: 'usage.source.server',
  claudeAccount: 'usage.source.server',
};

/** 출처·확인 시각: «Claude Code가 확인한 값 · 3시간 전», «Codex 기록 · 12분 전», «서버 확인 · 1분 전» */
export function sourceText(q: Pick<AgentQuota, 'source' | 'observedAt'>, now: number = Date.now()): string {
  const when = formatRelativeTime(q.observedAt, now) || t('usage.source.unknownTime');
  return t(SOURCE_TEXT[q.source] ?? 'usage.source.server', when);
}

/** 확인한 지 이보다 오래된 한도 값은 오래됨 — 데몬 QUOTA_STALE_MS와 같아요 */
const QUOTA_STALE_MS = 6 * 3_600_000;

/**
 * «오래됨» 배지 풀이 — 왜 오래됐는지(창 리셋 지남·6시간 넘음, 둘 다 아니면 일반 풀이) + 마지막 새로고침 실패 한 줄.
 * 데몬과 시계가 조금 달라도 늘 풀이 한 줄은 있어요.
 */
export function staleReasonText(q: Pick<AgentQuota, 'observedAt' | 'windows' | 'error'>, now: number = Date.now()): string {
  const parts: string[] = [];
  const reset = q.windows.some((w) => {
    const r = w.resetsAt ? Date.parse(w.resetsAt) : Number.NaN;
    return !Number.isNaN(r) && r <= now;
  });
  const at = q.observedAt ? Date.parse(q.observedAt) : Number.NaN;
  if (reset) parts.push(t('usage.staleTitle.reset'));
  else if (Number.isNaN(at) || now - at > QUOTA_STALE_MS) parts.push(t('usage.staleTitle.old', formatRelativeTime(q.observedAt, now) || t('usage.source.unknownTime')));
  else parts.push(t('usage.staleTitle'));
  if (q.error) parts.push(t('usage.quotaError', q.error));
  return parts.join('\n');
}

/** 리셋권: «리셋권 2개 · 가장 빠른 만료 12/10» / «리셋권 0개» / «리셋권 확인 안 됨» */
export function resetCreditsText(rc: UsageResetCredits | undefined): string {
  if (!rc) return t('usage.credits.unknown');
  const n = Math.max(0, Math.floor(rc.available || 0));
  const exp = n > 0 ? formatMonthDay(rc.nextExpiresAt) : '';
  return exp ? t('usage.credits.countExpires', n, exp) : t('usage.credits.count', n);
}

/** 한도 밖 결제 상태: Codex 크레딧·Claude 추가 사용량. 없으면 undefined */
export function extraText(extra: AgentQuota['extra']): string | undefined {
  if (!extra) return undefined;
  if (extra.kind === 'credits') {
    if (extra.enabled === false) return t('usage.extra.creditsNone');
    return extra.balance !== undefined && extra.balance !== '' ? t('usage.extra.creditsBalance', extra.balance) : t('usage.extra.creditsOn');
  }
  if (extra.enabled === false) return t('usage.extra.extraOff');
  return typeof extra.usedPercent === 'number' ? t('usage.extra.extraOnPct', formatPct(extra.usedPercent)) : t('usage.extra.extraOn');
}

/** 가장 최근 확인 시각(ms) — 새로고침 단추 툴팁. 없으면 undefined */
export function latestObservedAt(quotas: readonly Pick<AgentQuota, 'observedAt'>[]): number | undefined {
  let best: number | undefined;
  for (const q of quotas) {
    const ms = q.observedAt ? Date.parse(q.observedAt) : Number.NaN;
    if (!Number.isNaN(ms) && (best === undefined || ms > best)) best = ms;
  }
  return best;
}

/** 새로고침 결과를 요약에 끼워요 — 같은 에이전트 항목을 바꾸고 없으면 더해요(AGENT_ORDER 순서) */
export function mergeQuotas(cur: readonly AgentQuota[], fresh: readonly AgentQuota[]): AgentQuota[] {
  const by = new Map<AgentKind, AgentQuota>();
  for (const q of cur) by.set(q.agent, q);
  for (const q of fresh) if (q && isAgentKind(q.agent)) by.set(q.agent, q);
  return AGENT_ORDER.filter((a) => by.has(a)).map((a) => by.get(a)!);
}

// ---- 소진 예상 ----

export type Forecast = { kind: 'limit'; at: number } | { kind: 'ok' } | { kind: 'reached' };

/** 같은 창의 시계열 찾기 — agent·kind·scope가 같고 resetsAt이 2분 안(서버마다 초 단위가 조금씩 달라요) */
export function findSeries(
  series: readonly UsageQuotaSeries[],
  agent: AgentKind,
  w: Pick<UsageWindow, 'kind' | 'scope' | 'resetsAt'>,
): UsageQuotaSeries | undefined {
  const wr = w.resetsAt ? Date.parse(w.resetsAt) : Number.NaN;
  return series.find((s) => {
    if (s.agent !== agent || s.kind !== w.kind || (s.scope ?? '') !== (w.scope ?? '')) return false;
    const sr = s.resetsAt ? Date.parse(s.resetsAt) : Number.NaN;
    if (Number.isNaN(wr) || Number.isNaN(sr)) return Number.isNaN(wr) && Number.isNaN(sr);
    return Math.abs(sr - wr) <= 2 * MINUTE;
  });
}

/** 소진 예상에 쓰는 마지막 확인값의 최대 나이 — 이보다 오래되면 지금 속도를 모르니 예상하지 않아요 */
export const FORECAST_MAX_AGE_MS = HOUR;

/** 기울기 계산에 쓰는 최근 구간 — 마지막 점에서 3시간. 그 안의 점이 30분을 못 덮으면 전체 */
const RECENT_MS = 3 * HOUR;
const MIN_SPAN_MS = 30 * MINUTE;

/**
 * 소진 예상 — 현재 창 확인값들의 최근 기울기(최소제곱 직선, 최소 2점·30분 이상)로 100%에 닿는 시각을 어림해요.
 * 리셋보다 먼저면 limit(«이 속도면 HH:MM쯤 한도»), 아니면(또는 늘지 않으면) ok(«리셋 전까지 여유»), 이미 100%면 reached.
 * 점이 모자라거나, 창이 이미 리셋됐거나, 값이 오래됐으면(stale·마지막 확인이 1시간 넘게 전) undefined(문구 없이 생략).
 * 어림한 시각이 이미 지났어도(옛 기울기) 지금으로 당겨 «지금쯤 한도»라고 하지 않고 생략해요.
 */
export function forecastWindow(
  q: Pick<AgentQuota, 'agent' | 'observedAt' | 'stale'>,
  w: UsageWindow,
  series: readonly UsageQuotaSeries[],
  now: number = Date.now(),
): Forecast | undefined {
  if (q.stale) return undefined;
  if (windowState(w, { stale: false }, now) === 'reset') return undefined;
  if (w.usedPercent >= 100) return { kind: 'reached' };
  const s = findSeries(series, q.agent, w);
  const pts: [number, number][] = [];
  for (const [iso, pct] of s?.points ?? []) {
    const ms = Date.parse(iso);
    if (!Number.isNaN(ms) && Number.isFinite(pct) && ms <= now + MINUTE) pts.push([ms, pct]);
  }
  const obs = q.observedAt ? Date.parse(q.observedAt) : Number.NaN;
  pts.sort((a, b) => a[0] - b[0]);
  if (!Number.isNaN(obs) && (pts.length === 0 || obs > pts[pts.length - 1]![0])) pts.push([obs, w.usedPercent]);
  if (pts.length < 2) return undefined;
  const lastT = pts[pts.length - 1]![0];
  if (now - lastT > FORECAST_MAX_AGE_MS) return undefined;
  let use = pts.filter(([ms]) => ms >= lastT - RECENT_MS);
  if (use.length < 2 || lastT - use[0]![0] < MIN_SPAN_MS) use = pts;
  if (use.length < 2 || lastT - use[0]![0] < MIN_SPAN_MS) return undefined;
  // 최소제곱 기울기(%/ms) — 시각은 첫 점 기준으로 옮겨 자릿수를 줄여요
  const t0 = use[0]![0];
  const n = use.length;
  let sx = 0;
  let sy = 0;
  for (const [x, y] of use) {
    sx += x - t0;
    sy += y;
  }
  const mx = sx / n;
  const my = sy / n;
  let num = 0;
  let den = 0;
  for (const [x, y] of use) {
    const dx = x - t0 - mx;
    num += dx * (y - my);
    den += dx * dx;
  }
  const slope = den > 0 ? num / den : 0;
  const lastPct = pts[pts.length - 1]![1];
  if (lastPct >= 100) return { kind: 'reached' };
  // 시간당 0.01%p도 안 늘면 늘지 않는 것으로
  if (!(slope * HOUR > 0.01)) return { kind: 'ok' };
  const at = lastT + (100 - lastPct) / slope;
  const reset = w.resetsAt ? Date.parse(w.resetsAt) : Number.NaN;
  if (!Number.isNaN(reset) && at >= reset) return { kind: 'ok' };
  if (at <= now) return undefined;
  return { kind: 'limit', at };
}

export function forecastText(f: Forecast, now: number = Date.now()): string {
  switch (f.kind) {
    case 'limit':
      return t('usage.forecast.limit', formatClock(f.at, now));
    case 'ok':
      return t('usage.forecast.ok');
    case 'reached':
      return t('usage.forecast.reached');
  }
}

// ---- 처음 훑기 ----

/** 처음 훑기 진행(0~1)·문구. 끝났으면 undefined */
export function indexingView(ix: UsageIndexing | undefined): { ratio: number; text: string } | undefined {
  if (!ix || ix.done) return undefined;
  const total = Math.max(0, ix.filesTotal || 0);
  const done = Math.min(total, Math.max(0, ix.filesDone || 0));
  return { ratio: total > 0 ? done / total : 0, text: t('usage.indexing', done.toLocaleString(locale()), total.toLocaleString(locale())) };
}

const LIMIT_KIND: Record<UsageWindowKind, MessageKey> = {
  fiveHour: 'usage.window.fiveHour',
  weekly: 'usage.window.weekly',
  weeklyScoped: 'usage.window.weeklyScoped',
  other: 'usage.window.other',
};

/** 한도 기록 한 줄: «Claude · 5시간 한도 · 12/4 15:20 (리셋 17:00)» */
export function limitEventText(e: UsageLimitEvent, now: number = Date.now()): string {
  const at = Date.parse(e.at);
  const when = Number.isNaN(at) ? e.at : formatClock(at, now);
  const r = e.resetsAt ? Date.parse(e.resetsAt) : Number.NaN;
  const kind = t(LIMIT_KIND[e.kind] ?? 'usage.window.other');
  const base = t('usage.limitEvent', AGENT_LABEL[e.agent] ?? e.agent, kind, when);
  return Number.isNaN(r) ? base : `${base} ${t('usage.limitEventReset', formatClock(r, now))}`;
}

// ---- 화면 상태 ----

/** 요약이 어느 기간·필터로 읽은 것인지(store가 요약과 함께 적어 둬요) */
export interface UsageShownFor {
  period: UsagePeriod;
  agent: UsageAgentFilter;
}

/**
 * 보이는 요약이 고른 기간·필터와 맞는지 — current(맞음), loading(다른 것을 보여 주며 고른 것을 읽는 중), other(고른 것을 못 읽어 다른 것을 보여 줌).
 * 맞는 요약을 다시 읽는 동안(알림마다)은 current — 몇 초마다 흐려지지 않게요.
 */
export type UsageShownState = 'current' | 'loading' | 'other';
export function usageShownState(shown: UsageShownFor | undefined, want: UsageShownFor, loading: boolean): UsageShownState {
  if (shown && shown.period === want.period && shown.agent === want.agent) return 'current';
  return loading ? 'loading' : 'other';
}

/** «7일 · Codex»처럼 기간(필터가 있으면 에이전트까지) */
export function usageShownLabel(f: UsageShownFor): string {
  return f.agent === 'all' ? usagePeriodLabel(f.period) : `${usagePeriodLabel(f.period)} · ${usageAgentFilterLabel(f.agent)}`;
}

/**
 * 한도 새로고침 단추 — 어느 필터든 켜요(Claude도 Claude Code CLI 자체 로그인으로 물어요). 연결이 끊겼거나 묻는 중이면 꺼요.
 */
export function refreshButtonView(_agent: UsageAgentFilter, connected: boolean, refreshing: boolean): { disabled: boolean; title: MessageKey } {
  return { disabled: !connected || refreshing, title: 'usage.refreshQuotaTitle' };
}

/**
 * 다시 그릴지 가늠하는 서명 — 요약이 같으면(진행 수치·생성 시각·sinceMs만 바뀐 알림) 본문을 다시 만들지 않아요.
 * 처음 훑기 진행은 머리의 진행 막대만 고치고, 에이전트별 오류 줄은 본문에 보이니 서명에 넣어요. extra는 화면 쪽 값(고른 값·분 단위 시각 등).
 */
export function usageRenderKey(s: UsageSummary | undefined, extra: readonly unknown[]): string {
  return JSON.stringify([extra, s ? { ...s, generatedAt: 0, sinceMs: 0, indexing: s.indexing.errors ?? null } : null]);
}

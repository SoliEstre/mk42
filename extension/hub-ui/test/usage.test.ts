import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  USAGE_MAX_SINCE_MS,
  zeroUsageTokens,
  type AgentQuota,
  type UsageQuotaSeries,
  type UsageSummary,
  type UsageTokens,
  type UsageWindow,
} from '@mark42/protocol';
import { setLanguage, t } from '../src/i18n.ts';
import {
  agentTotals,
  hasQuotaValue,
  periodDayCount,
  periodStartMs,
  refreshButtonView,
  usageRenderKey,
  usageShownLabel,
  usageShownState,
  windowPctText,
  buildAnalysis,
  buildDailyChart,
  buildHourChart,
  extraText,
  forecastText,
  forecastWindow,
  formatClock,
  formatCount,
  formatPct,
  formatRatio,
  formatUsd,
  indexingView,
  latestObservedAt,
  limitEventText,
  mergeQuotas,
  niceTicks,
  normalizeUsageSummary,
  parseUsageAgentFilter,
  parseUsageMetric,
  parseUsagePeriod,
  parseUsageTable,
  periodDays,
  quotaLevel,
  recentLimitEvents,
  resetCreditsText,
  resetText,
  shareOf,
  sortWindows,
  sourceText,
  stackTooltip,
  staleReasonText,
  usageRows,
  usageSinceMs,
  windowLabel,
  windowState,
  workflowDetail,
} from '../src/usage.ts';

setLanguage('ko');

const H = 3_600_000;
const M = 60_000;
/** 로컬 시각(이 PC의 시간대와 무관하게 같은 결과가 나오게 로컬로 만들어요) */
const local = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
const iso = (ms: number) => new Date(ms).toISOString();
const dayOf = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function tk(p: Partial<UsageTokens>): UsageTokens {
  return { ...zeroUsageTokens(), ...p };
}

function summary(p: Partial<UsageSummary> = {}): UsageSummary {
  return normalizeUsageSummary({ generatedAt: '2026-12-05T00:00:00Z', sinceMs: 7 * 24 * H, indexing: { done: true, filesDone: 0, filesTotal: 0 }, ...p })!;
}

test('formatCount: 1.2K·3.4M·5.6B — 반올림이 다음 단위로 넘어가면 그 단위로', () => {
  assert.equal(formatCount(0), '0');
  assert.equal(formatCount(950), '950');
  assert.equal(formatCount(999.6), '1K');
  assert.equal(formatCount(1234), '1.2K');
  assert.equal(formatCount(9960), '10K');
  assert.equal(formatCount(412_300), '412K');
  assert.equal(formatCount(999_600), '1M');
  assert.equal(formatCount(3_400_000), '3.4M');
  assert.equal(formatCount(5_600_000_000), '5.6B');
  assert.equal(formatCount(2.1e12), '2.1T');
  assert.equal(formatCount(-1500), '-1.5K');
  assert.equal(formatCount(undefined), '');
  assert.equal(formatCount(Number.NaN), '');
});

test('formatPct·formatRatio·formatUsd: 소수 0~1자리, 100% 직전은 올리지 않아요', () => {
  assert.equal(formatPct(0), '0%');
  assert.equal(formatPct(0.01), '<0.1%');
  assert.equal(formatPct(3.44), '3.4%');
  assert.equal(formatPct(9.96), '10%');
  assert.equal(formatPct(42.4), '42%');
  assert.equal(formatPct(99.77), '99.7%');
  assert.equal(formatPct(100), '100%');
  assert.equal(formatPct(-3), '0%');
  assert.equal(formatRatio(0.5), '50%');
  assert.equal(formatRatio(undefined), '—');
  assert.equal(formatUsd(12.345), '$12.35');
  assert.equal(formatUsd(1530), '$1.5K');
  assert.equal(formatUsd(undefined), '');
});

test('기간: 로컬 날짜 단위 — 오늘은 자정부터, 7일은 오늘 + 앞의 6일(6일 전 자정부터), 저장 값 되살리기', () => {
  const now = local(2026, 12, 5, 10, 30);
  assert.equal(usageSinceMs('today', now), 10.5 * H);
  assert.equal(usageSinceMs('today', local(2026, 12, 5, 0, 0)), M, 'at least a minute');
  assert.equal(now - usageSinceMs('7d', now), local(2026, 11, 29), '7d starts at local midnight six days ago');
  assert.equal(periodStartMs('7d', now), local(2026, 11, 29));
  assert.equal(now - usageSinceMs('30d', now), local(2026, 11, 6));
  assert.equal(now - usageSinceMs('90d', now), local(2026, 9, 7));
  assert.ok(usageSinceMs('90d', local(2026, 12, 5, 23, 59)) <= USAGE_MAX_SINCE_MS, 'never past the daemon maximum');
  assert.deepEqual(
    (['today', '7d', '30d', '90d'] as const).map((p) => periodDayCount(p)),
    [1, 7, 30, 90],
  );
  assert.equal(parseUsagePeriod('30d'), '30d');
  assert.equal(parseUsagePeriod('1y'), '7d');
  assert.equal(parseUsageAgentFilter('codex'), 'codex');
  assert.equal(parseUsageAgentFilter('grok'), 'all');
  assert.equal(parseUsageMetric('requests'), 'requests');
  assert.equal(parseUsageMetric(1), 'processed');
  assert.equal(parseUsageTable('models'), 'models');
  assert.equal(parseUsageTable(undefined), 'projects');
});

test('niceTicks: 0부터 1·2·5 간격, 마지막 눈금이 최댓값 이상', () => {
  assert.deepEqual(niceTicks(0), [0, 1]);
  assert.deepEqual(niceTicks(4), [0, 1, 2, 3, 4]);
  assert.deepEqual(niceTicks(950), [0, 500, 1000]);
  assert.deepEqual(niceTicks(3_400_000), [0, 1_000_000, 2_000_000, 3_000_000, 4_000_000]);
  for (const max of [1, 7, 13, 99, 12345, 9.9e9]) {
    const ticks = niceTicks(max);
    assert.equal(ticks[0], 0);
    assert.ok(ticks[ticks.length - 1]! >= max, `${max}`);
    assert.ok(ticks.length <= 7, `${max}: ${ticks}`);
  }
});

test('niceTicks: 작은 수는 간격 1 이상 — 정수 지표에 «0, 1, 1, 2, 2» 같은 겹친 눈금이 없어요', () => {
  assert.deepEqual(niceTicks(2), [0, 1, 2]);
  assert.deepEqual(niceTicks(1), [0, 1]);
  assert.deepEqual(niceTicks(1, 3), [0, 1]);
  assert.deepEqual(niceTicks(0.3), [0, 1]);
  for (const max of [1, 2, 3, 5, 7]) {
    const labels = niceTicks(max).map((x) => formatCount(x));
    assert.equal(new Set(labels).size, labels.length, `${max}: ${labels}`);
    assert.ok(niceTicks(max).every((x) => Number.isInteger(x)), `${max}`);
  }
  // minStep을 0으로 주면 예전처럼 소수 간격도 돼요
  assert.deepEqual(niceTicks(2, 4, 0), [0, 0.5, 1, 1.5, 2]);
});

test('일별 차트: 기간의 날짜를 빈 날까지 채우고 에이전트별로 쌓아요(필터·지표)', () => {
  const now = local(2026, 12, 5, 12);
  const days = periodDays('7d', now);
  assert.equal(days.length, 7, 'exactly N bars — no partial first day');
  assert.equal(days[0], '2026-11-29');
  assert.equal(days.at(-1), '2026-12-05');
  assert.equal(days[0], dayOf(now - usageSinceMs('7d', now)), 'first bar = first day the daemon is asked for');
  assert.deepEqual(periodDays('today', now), ['2026-12-05']);
  assert.equal(periodDays('30d', now).length, 30);
  assert.equal(periodDays('90d', now).length, 90);
  assert.equal(periodDays('90d', now)[0], '2026-09-07');
  // 하루 끝·자정 직후도 같은 칸 수
  assert.equal(periodDays('7d', local(2026, 12, 5, 23, 59)).length, 7);
  assert.equal(periodDays('7d', local(2026, 12, 5, 0, 0)).at(-1), '2026-12-05');
  // 달·해 넘김
  assert.deepEqual(periodDays('7d', local(2027, 1, 2, 9)), ['2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']);

  const daily: UsageSummary['daily'] = [
    { key: '2026-12-04', day: '2026-12-04', agent: 'claude', tokens: tk({ input: 100, cacheRead: 900, output: 50, requests: 3 }) },
    { key: '2026-12-04', day: '2026-12-04', agent: 'codex', tokens: tk({ input: 500, output: 10, requests: 1 }) },
    { key: '2026-12-05', day: '2026-12-05', agent: 'codex', tokens: tk({ input: 200, requests: 2 }) },
    { key: '2026-10-01', day: '2026-10-01', agent: 'codex', tokens: tk({ input: 99999 }) },
  ];
  const c = buildDailyChart(daily, 'processed', '7d', 'all', now);
  assert.equal(c.days.length, 7);
  const d4 = c.days.find((d) => d.day === '2026-12-04')!;
  assert.deepEqual(d4.parts, [
    { agent: 'claude', value: 1050 },
    { agent: 'codex', value: 510 },
    { agent: 'antigravity', value: 0 },
  ]);
  assert.equal(d4.total, 1560);
  assert.equal(c.max, 1560);
  assert.equal(c.total, 1760, 'out-of-range days are left out');
  assert.ok(c.ticks.at(-1)! >= 1560);

  const r = buildDailyChart(daily, 'requests', '7d', 'codex', now);
  assert.deepEqual(r.days.at(-1)!.parts, [{ agent: 'codex', value: 2 }]);
  assert.equal(r.total, 3);
  assert.deepEqual(r.ticks, [0, 1, 2], 'request counts get integer ticks');
  assert.equal(stackTooltip('12/4', d4.parts, d4.total), '12/4 · Claude 1.1K · Codex 510 · 합계 1.6K');
});

test('시간대 분포: 24칸, 에이전트별로 쌓고 모자란 배열도 견뎌요', () => {
  const p = Array.from({ length: 24 }, (_, i) => (i === 9 ? 1000 : 0));
  const c = buildHourChart(
    [
      { agent: 'claude', processed: p },
      { agent: 'codex', processed: [5, 6] },
    ],
    'all',
  );
  assert.equal(c.hours.length, 24);
  assert.equal(c.hours[9]!.total, 1000);
  assert.equal(c.hours[1]!.total, 6);
  assert.equal(c.hours[23]!.total, 0);
  assert.equal(c.max, 1000);
  assert.equal(buildHourChart([{ agent: 'claude', processed: p }], 'codex').max, 0);
});

test('표: 처리 토큰 많은 순, 비중은 기간 합계 대비, 세션 서브에이전트 몫·워크플로우 덧붙임', () => {
  const s = summary({
    agents: [
      { key: 'claude', agent: 'claude', tokens: tk({ input: 600, cacheRead: 300, output: 100, requests: 5 }) },
      { key: 'codex', agent: 'codex', tokens: tk({ input: 1000, requests: 1 }) },
    ],
    projects: [
      { key: 'c:\\dev\\a', cwd: 'c:\\dev\\a', label: 'A', tokens: tk({ input: 500 }), lastAt: '2026-12-05T00:00:00Z' },
      { key: 'c:\\dev\\b', cwd: 'c:\\dev\\b', tokens: tk({ input: 1500 }) },
    ],
    sessions: [
      {
        key: 'claude:s1',
        agent: 'claude',
        sessionId: 's1234567890',
        tokens: tk({ input: 1000 }),
        subagentTokens: tk({ input: 400 }),
      },
    ],
    workflows: [{ key: 'r1', agent: 'claude', runId: 'r1', sessionId: 's1', label: 'review', tokens: tk({ output: 100 }), agentCount: 5, durationMs: 391_000, status: 'completed' }],
  });
  const projects = usageRows(s, 'projects', 'all');
  assert.deepEqual(projects.map((r) => r.name), ['b', 'A']);
  assert.equal(projects[0]!.share, 0.75);
  assert.equal(projects[0]!.title, 'c:\\dev\\b');
  const sessions = usageRows(s, 'sessions', 'all');
  assert.equal(sessions[0]!.name, 's1234567', 'no title → short id');
  assert.equal(sessions[0]!.subProcessed, 400);
  const wf = usageRows(s, 'workflows', 'all')[0]!;
  assert.equal(wf.name, 'review');
  assert.equal(workflowDetail(wf), 'agent 5개 · 6분 31초 · 끝남');
  // 필터: codex만이면 claude 세션은 빠지고 비중의 분모도 codex 합계
  assert.equal(usageRows(s, 'sessions', 'codex').length, 0);
  assert.equal(usageRows(s, 'projects', 'codex')[1]!.share, 0.5, 'project buckets without agent stay; total = codex 1000');
  assert.equal(shareOf(5, 0), 0);
  assert.equal(shareOf(5, 2), 1);
});

test('분석·카드 합계: 캐시 적중률·생각 비중·서브에이전트 비중(카드에는 비용 없음)', () => {
  const s = summary({
    agents: [
      { key: 'claude', agent: 'claude', tokens: tk({ input: 100, cacheRead: 800, cacheWrite: 100, output: 200, reasoning: 50, requests: 4 }), estimatedCostUsd: 1.5 },
      { key: 'codex', agent: 'codex', tokens: tk({ input: 1000, output: 0 }) },
    ],
    sessions: [{ key: 'claude:s', agent: 'claude', sessionId: 's', tokens: tk({ input: 600 }), subagentTokens: tk({ input: 220 }) }],
    models: [
      { key: 'opus', agent: 'claude', model: 'claude-opus', tokens: tk({ input: 1200 }) },
      { key: 'gpt', agent: 'codex', model: 'gpt-5.5', tokens: tk({ input: 1000 }) },
    ],
  });
  const a = buildAnalysis(s, 'all');
  assert.equal(a.processed, 2200);
  assert.equal(a.cacheByAgent[0]!.ratio, 0.8);
  assert.equal(a.cacheByAgent[1]!.ratio, 0);
  assert.equal(a.cacheByAgent[2]!.ratio, undefined, 'no input → no ratio');
  assert.equal(a.reasoningShare, 0.25);
  assert.equal(a.subagentShare, 0.1);
  assert.equal(a.sharesExact, false, 'old daemon → lower bound from the session list');
  assert.deepEqual(a.models.map((m) => m.model), ['claude-opus', 'gpt-5.5']);
  const tt = agentTotals(s, 'claude')!;
  assert.equal(tt.processed, 1200);
  assert.equal(tt.cacheRatio, 0.8);
  assert.equal('costUsd' in tt, false, 'session lifetime cost is not a period total');
  assert.equal(agentTotals(s, 'antigravity'), undefined);
});

test('세션 표 비용: 세션 버킷의 추정값(세션 평생)을 줄에 싣고, 없으면 비워요', () => {
  const s = summary({
    agents: [{ key: 'claude', agent: 'claude', tokens: tk({ input: 1000 }) }],
    sessions: [
      { key: 'claude:a', agent: 'claude', sessionId: 'aaaaaaaa-1', tokens: tk({ input: 600 }), estimatedCostUsd: 12.5 },
      { key: 'claude:b', agent: 'claude', sessionId: 'bbbbbbbb-2', tokens: tk({ input: 400 }) },
    ],
  });
  const rows = usageRows(s, 'sessions', 'all');
  assert.equal(rows[0]!.costUsd, 12.5);
  assert.equal(rows[1]!.costUsd, undefined);
  assert.equal(formatUsd(rows[0]!.costUsd), '$12.50');
});

test('경고 단계: 70% 이상 주의, 90% 이상 경고', () => {
  assert.equal(quotaLevel(0), 'ok');
  assert.equal(quotaLevel(69.9), 'ok');
  assert.equal(quotaLevel(70), 'caution');
  assert.equal(quotaLevel(89.99), 'caution');
  assert.equal(quotaLevel(90), 'warn');
  assert.equal(quotaLevel(130), 'warn');
});

test('창 이름·순서: Claude는 5시간 → 주간 → 모델별 주간, Antigravity는 그룹마다 5시간 → 주간', () => {
  assert.equal(windowLabel({ kind: 'fiveHour' }), '5시간');
  assert.equal(windowLabel({ kind: 'weeklyScoped', scope: 'Fable' }), '주간 · Fable');
  assert.equal(windowLabel({ kind: 'fiveHour', scope: 'Gemini Models' }), '5시간 · Gemini Models');
  assert.equal(windowLabel({ kind: 'other', windowMinutes: 90 }), '1시간 30분');
  assert.equal(windowLabel({ kind: 'other' }), '기타');
  const w = (kind: UsageWindow['kind'], scope?: string): UsageWindow => ({ kind, usedPercent: 0, ...(scope ? { scope } : {}) });
  assert.deepEqual(
    sortWindows([w('weeklyScoped', 'Fable'), w('weekly'), w('fiveHour')]).map((x) => windowLabel(x)),
    ['5시간', '주간', '주간 · Fable'],
  );
  assert.deepEqual(
    sortWindows([w('weekly', 'Gemini Models'), w('fiveHour', 'Gemini Models'), w('weekly', 'Claude and GPT models'), w('fiveHour', 'Claude and GPT models')]).map((x) =>
      windowLabel(x),
    ),
    ['5시간 · Claude and GPT models', '주간 · Claude and GPT models', '5시간 · Gemini Models', '주간 · Gemini Models'],
  );
});

test('stale 문구 판단: 리셋 시각이 지나면 «리셋됨 — 새로 확인 전», 아니면 남은 시간(시각)', () => {
  const now = local(2026, 12, 5, 14, 8);
  const resetsAt = iso(local(2026, 12, 5, 17, 20));
  assert.equal(windowState({ resetsAt }, { stale: false }, now), 'live');
  assert.equal(windowState({ resetsAt }, { stale: true }, now), 'stale');
  assert.equal(windowState({ resetsAt: iso(now - M) }, { stale: false }, now), 'reset');
  assert.equal(windowState({}, { stale: false }, now), 'live');
  assert.equal(resetText({ resetsAt }, now), '리셋까지 3시간 12분 (17:20)');
  assert.equal(resetText({ resetsAt: iso(now - M) }, now), '리셋됨 — 새로 확인 전');
  assert.equal(resetText({ resetsAt: iso(local(2026, 12, 7, 9, 5)) }, now), '리셋까지 1일 18시간 (12/7 09:05)');
  assert.equal(resetText({}, now), undefined);
  assert.equal(formatClock(local(2026, 12, 5, 7, 3), now), '07:03');
  setLanguage('en');
  assert.equal(resetText({ resetsAt }, now), 'Resets in 3h 12m (17:20)');
  setLanguage('ko');
});

test('출처·리셋권·추가 사용량 문구', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  const q = (source: AgentQuota['source'], ago: number) => ({ source, observedAt: iso(now - ago) });
  assert.equal(sourceText(q('claudeCache', 3 * H), now), 'Claude Code가 확인한 값 · 3시간 전');
  assert.equal(sourceText(q('codexRollout', 12 * M), now), 'Codex 기록 · 12분 전');
  assert.equal(sourceText(q('codexAccount', M), now), '서버 확인 · 1분 전');
  assert.equal(sourceText(q('agyUsage', 10_000), now), '서버 확인 · 방금 전');
  assert.equal(sourceText(q('claudeAccount', 2 * M), now), '서버 확인 · 2분 전');
  assert.equal(sourceText({ source: 'claudeCache' }, now), 'Claude Code가 확인한 값 · 시각 모름');
  assert.equal(resetCreditsText({ available: 2, nextExpiresAt: iso(local(2026, 12, 10, 12)) }), '리셋권 2개 · 가장 빠른 만료 12/10');
  assert.equal(resetCreditsText({ available: 0 }), '리셋권 0개');
  assert.equal(resetCreditsText(undefined), '리셋권 확인 안 됨');
  assert.equal(extraText({ kind: 'credits', enabled: true, balance: '12.50' }), '크레딧 12.50');
  assert.equal(extraText({ kind: 'credits', enabled: false }), '크레딧 없음');
  assert.equal(extraText({ kind: 'extraUsage', enabled: true, usedPercent: 12 }), '추가 사용량 켜짐 · 12% 사용');
  assert.equal(extraText({ kind: 'extraUsage', enabled: false }), '추가 사용량 꺼짐');
  assert.equal(extraText(undefined), undefined);
  assert.equal(latestObservedAt([{ observedAt: iso(now - H) }, { observedAt: iso(now) }, {}]), now);
  assert.equal(latestObservedAt([]), undefined);
});

function quota(p: Partial<AgentQuota> = {}): AgentQuota {
  return { agent: 'claude', source: 'claudeCache', windows: [], stale: false, ...p };
}

test('소진 예상: 최근 기울기로 100% 닿는 시각 — 리셋보다 먼저면 «이 속도면 HH:MM쯤 한도»', () => {
  const now = local(2026, 12, 5, 12, 0);
  const resetsAt = iso(now + 10 * H);
  const w: UsageWindow = { kind: 'fiveHour', usedPercent: 50, resetsAt };
  // 시간당 10%p: 30분 전 45, 1시간 전 40 → 지금 50 → 5시간 뒤(17:00) 100
  const series: UsageQuotaSeries[] = [
    { agent: 'claude', kind: 'fiveHour', resetsAt: iso(now + 10 * H + 30_000), points: [[iso(now - H), 40], [iso(now - 30 * M), 45], [iso(now), 50]] },
  ];
  const q = quota({ observedAt: iso(now), windows: [w] });
  const f = forecastWindow(q, w, series, now);
  assert.equal(f?.kind, 'limit');
  assert.equal(f?.kind === 'limit' ? Math.round((f.at - now) / M) : -1, 300);
  assert.equal(forecastText(f!, now), '이 속도면 17:00쯤 한도');

  // 리셋이 3시간 뒤면 여유
  const w2: UsageWindow = { ...w, resetsAt: iso(now + 3 * H) };
  const s2: UsageQuotaSeries[] = [{ ...series[0]!, resetsAt: iso(now + 3 * H) }];
  assert.deepEqual(forecastWindow(q, w2, s2, now), { kind: 'ok' });
  assert.equal(forecastText({ kind: 'ok' }), '리셋 전까지 여유');
  // 늘지 않으면 여유
  const flat: UsageQuotaSeries[] = [{ ...series[0]!, points: [[iso(now - H), 50], [iso(now), 50]] }];
  assert.deepEqual(forecastWindow(q, w, flat, now), { kind: 'ok' });
  // 점이 모자라거나(1점) 30분을 못 덮으면 생략
  assert.equal(forecastWindow(q, w, [{ ...series[0]!, points: [[iso(now), 50]] }], now), undefined);
  assert.equal(forecastWindow(q, w, [{ ...series[0]!, points: [[iso(now - 10 * M), 40], [iso(now), 50]] }], now), undefined);
  // 다른 창(scope·resetsAt이 다름)의 점은 쓰지 않아요
  assert.equal(forecastWindow(q, w, [{ ...series[0]!, resetsAt: iso(now + 20 * H) }], now), undefined);
  assert.equal(forecastWindow(q, w, [{ ...series[0]!, scope: 'Fable' }], now), undefined);
  // 이미 리셋된 창은 생략, 100%면 닿았어요
  assert.equal(forecastWindow(q, { ...w, resetsAt: iso(now - M) }, series, now), undefined);
  assert.deepEqual(forecastWindow(q, { ...w, usedPercent: 100 }, series, now), { kind: 'reached' });
  // 시계열이 없어도 확인값(observedAt)이 마지막 점으로 붙어요
  const q2 = quota({ observedAt: iso(now) });
  const onlyOld: UsageQuotaSeries[] = [{ ...series[0]!, points: [[iso(now - H), 40]] }];
  assert.equal(forecastWindow(q2, w, onlyOld, now)?.kind, 'limit');
});

test('소진 예상: 오래된 값(stale·1시간 넘음)이면 생략하고, 이미 지난 예상 시각을 지금으로 당기지 않아요', () => {
  const now = local(2026, 12, 5, 12, 0);
  const w: UsageWindow = { kind: 'fiveHour', usedPercent: 70, resetsAt: iso(now + H) };
  // 리뷰 시나리오: 2시간 전 확인, 그 전 한 시간 동안 40% → 70%(시간당 30%p) → 어림은 1시간 전
  const series: UsageQuotaSeries[] = [{ agent: 'claude', kind: 'fiveHour', resetsAt: iso(now + H), points: [[iso(now - 3 * H), 40], [iso(now - 2 * H), 70]] }];
  assert.equal(forecastWindow(quota({ observedAt: iso(now - 2 * H), stale: true }), w, series, now), undefined, 'stale');
  assert.equal(forecastWindow(quota({ observedAt: iso(now - 2 * H), stale: false }), w, series, now), undefined, 'older than an hour');
  // 59분 전이면 아직 써요(어림이 앞이면)
  const w50: UsageWindow = { ...w, usedPercent: 50, resetsAt: iso(now + 10 * H) };
  const fresh: UsageQuotaSeries[] = [{ ...series[0]!, resetsAt: w50.resetsAt, points: [[iso(now - 119 * M), 40], [iso(now - 59 * M), 50]] }];
  assert.equal(forecastWindow(quota({ observedAt: iso(now - 59 * M) }), w50, fresh, now)?.kind, 'limit');
  // 새 값이어도 어림이 이미 지났으면(빠르게 오르던 값) 지금으로 당기지 않고 생략
  const steep: UsageQuotaSeries[] = [{ ...series[0]!, points: [[iso(now - 50 * M), 20], [iso(now - 10 * M), 98]] }];
  const w98: UsageWindow = { ...w, usedPercent: 98 };
  const f = forecastWindow(quota({ observedAt: iso(now - 10 * M) }), w98, steep, now);
  assert.ok(f === undefined || (f.kind === 'limit' && f.at > now), JSON.stringify(f));
  const past: UsageQuotaSeries[] = [{ ...series[0]!, points: [[iso(now - 55 * M), 10], [iso(now - 50 * M), 11], [iso(now - 15 * M), 99]] }];
  assert.equal(forecastWindow(quota({ observedAt: iso(now - 15 * M) }), { ...w, usedPercent: 99 }, past, now), undefined, 'projected hit already in the past');
});

test('창 값 글: 사용·남음을 둘 다 적어요', () => {
  assert.equal(windowPctText(62), '62% 사용 · 38% 남음');
  assert.equal(windowPctText(0), '0% 사용 · 100% 남음');
  assert.equal(windowPctText(120), '120% 사용 · 0% 남음');
  assert.equal(windowPctText(3.4), '3.4% 사용 · 97% 남음');
  setLanguage('en');
  assert.equal(windowPctText(62), '62% used · 38% left');
  setLanguage('ko');
});

test('카드 값 유무: 확인 시각도 창도 없으면(새로고침 실패만) 값이 없어요', () => {
  assert.equal(hasQuotaValue(undefined), false);
  assert.equal(hasQuotaValue(quota({ source: 'agyUsage', stale: true, error: 'agy not found' })), false);
  assert.equal(hasQuotaValue(quota({ observedAt: iso(Date.now()) })), true, 'checked, no windows → «창이 없어요» is true');
  assert.equal(hasQuotaValue(quota({ windows: [{ kind: 'weekly', usedPercent: 3 }] })), true);
});

test('한도 새로고침 단추: 어느 필터든 켜지고(Claude도 CLI로 물어요), 끊겼거나 묻는 중이면 꺼져요', () => {
  assert.deepEqual(refreshButtonView('claude', true, false), { disabled: false, title: 'usage.refreshQuotaTitle' });
  assert.deepEqual(refreshButtonView('claude', false, false), { disabled: true, title: 'usage.refreshQuotaTitle' });
  assert.deepEqual(refreshButtonView('all', true, false), { disabled: false, title: 'usage.refreshQuotaTitle' });
  assert.deepEqual(refreshButtonView('codex', false, false), { disabled: true, title: 'usage.refreshQuotaTitle' });
  assert.deepEqual(refreshButtonView('antigravity', true, true), { disabled: true, title: 'usage.refreshQuotaTitle' });
  assert.match(t('usage.refreshQuota'), /^한도 새로고침$/);
  assert.match(t('usage.refreshQuotaTitle'), /Claude Code/);
  assert.match(t('usage.refreshQuotaTitle'), /5분마다/);
});

test('오래됨 배지 풀이: 리셋 지남·6시간 넘음·그 밖, 새로고침 실패 한 줄을 덧붙여요', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  const reset = quota({ observedAt: iso(now - H), stale: true, windows: [{ kind: 'fiveHour', usedPercent: 40, resetsAt: iso(now - M) }] });
  assert.equal(staleReasonText(reset, now), t('usage.staleTitle.reset'));
  assert.match(staleReasonText(reset, now), /리셋됐어요/);
  const old = quota({ observedAt: iso(now - 22 * H), stale: true, windows: [{ kind: 'weekly', usedPercent: 62, resetsAt: iso(now + 48 * H) }] });
  assert.equal(staleReasonText(old, now), '오래됐어요 — 22시간 전 확인한 값이에요(6시간이 넘은 값은 믿지 않아요)');
  assert.equal(
    staleReasonText({ ...old, error: 'claude get_usage timed out after 30s' }, now),
    '오래됐어요 — 22시간 전 확인한 값이에요(6시간이 넘은 값은 믿지 않아요)\n마지막 새로고침 실패: claude get_usage timed out after 30s',
  );
  assert.match(staleReasonText(quota({ stale: true }), now), /시각 모름/);
  // 데몬과 시계가 조금 달라 이 쪽에서는 둘 다 아니면 일반 풀이
  assert.equal(staleReasonText(quota({ observedAt: iso(now - H), stale: true }), now), t('usage.staleTitle'));
  setLanguage('en');
  assert.match(staleReasonText(old, now), /^Out of date — last checked 22 h ago/);
  setLanguage('ko');
});

test('보이는 요약 상태: 고른 기간·필터와 다르면 읽는 중(loading)·못 읽음(other), 맞으면 다시 읽는 중에도 current', () => {
  const want = { period: '90d', agent: 'all' } as const;
  assert.equal(usageShownState({ period: '90d', agent: 'all' }, want, true), 'current', 'routine reload does not dim');
  assert.equal(usageShownState({ period: '7d', agent: 'all' }, want, true), 'loading');
  assert.equal(usageShownState({ period: '7d', agent: 'all' }, want, false), 'other');
  assert.equal(usageShownState({ period: '90d', agent: 'codex' }, want, false), 'other');
  assert.equal(usageShownState(undefined, want, true), 'loading');
  assert.equal(usageShownLabel({ period: '7d', agent: 'all' }), '7일');
  assert.equal(usageShownLabel({ period: '30d', agent: 'codex' }), '30일 · Codex');
});

test('그리기 서명: 진행 수치·생성 시각·sinceMs만 바뀐 요약은 같고, 값·오류·고른 값이 바뀌면 달라요', () => {
  const a = summary({ agents: [{ key: 'claude', agent: 'claude', tokens: tk({ input: 5 }) }], indexing: { done: false, filesDone: 10, filesTotal: 100 } });
  const b = { ...a, generatedAt: '2026-12-05T00:00:05Z', sinceMs: a.sinceMs + 5000, indexing: { done: false, filesDone: 40, filesTotal: 100 } };
  assert.equal(usageRenderKey(a, ['x']), usageRenderKey(b, ['x']), 'progress-only change keeps the body');
  assert.notEqual(usageRenderKey(a, ['x']), usageRenderKey(a, ['y']), 'view state change rebuilds');
  const c = { ...b, indexing: { ...b.indexing, errors: { codex: 'db locked' } } };
  assert.notEqual(usageRenderKey(a, ['x']), usageRenderKey(c, ['x']), 'per-agent errors are shown in the body');
  const d = { ...a, agents: [{ key: 'claude', agent: 'claude' as const, tokens: tk({ input: 6 }) }] };
  assert.notEqual(usageRenderKey(a, ['x']), usageRenderKey(d, ['x']));
  assert.notEqual(usageRenderKey(undefined, ['x']), usageRenderKey(a, ['x']));
});

test('요약 다듬기·잔여량 끼우기·처음 훑기·한도 기록', () => {
  assert.equal(normalizeUsageSummary(null), undefined);
  assert.equal(normalizeUsageSummary([]), undefined);
  const s = normalizeUsageSummary({ sinceMs: 5, indexing: { done: false, filesDone: 3, filesTotal: 10 }, quotas: [{ agent: 'nope', windows: [] }, quota()] })!;
  assert.deepEqual(s.agents, []);
  assert.deepEqual(s.quotaSeries, []);
  assert.equal(s.quotas.length, 1);
  assert.equal(s.indexing.done, false);
  const ix = indexingView(s.indexing)!;
  assert.equal(ix.ratio, 0.3);
  assert.equal(ix.text, '과거 기록을 읽는 중 3/10 — 합계가 아직 모자라요');
  assert.equal(indexingView({ done: true, filesDone: 1, filesTotal: 1 }), undefined);

  const merged = mergeQuotas([quota({ agent: 'codex', plan: 'old' }), quota()], [quota({ agent: 'codex', plan: 'new' }), quota({ agent: 'antigravity' })]);
  assert.deepEqual(merged.map((q) => `${q.agent}:${q.plan ?? ''}`), ['claude:', 'codex:new', 'antigravity:']);

  const now = local(2026, 12, 5, 12);
  const events = recentLimitEvents(
    [
      { agent: 'claude', at: iso(local(2026, 12, 4, 15, 20)), kind: 'fiveHour', resetsAt: iso(local(2026, 12, 4, 17)) },
      { agent: 'codex', at: iso(local(2026, 12, 5, 9)), kind: 'weekly' },
    ],
    'all',
  );
  assert.deepEqual(events.map((e) => e.agent), ['codex', 'claude']);
  assert.equal(limitEventText(events[0]!, now), 'Codex · 주간 한도 · 09:00');
  assert.equal(limitEventText(events[1]!, now), 'Claude · 5시간 한도 · 12/4 15:20 (리셋 12/4 17:00)');
});

test('분석: 데몬이 에이전트 합계에 서브에이전트·워크플로우 몫을 실으면 그 값을 써요(정확)', () => {
  const s = summary({
    agents: [
      { key: 'claude', agent: 'claude', tokens: tk({ input: 1000 }), subagentTokens: tk({ input: 400 }), workflowTokens: tk({ input: 100 }) },
      { key: 'codex', agent: 'codex', tokens: tk({ input: 1000 }), subagentTokens: tk({}), workflowTokens: tk({}) },
    ],
    // 목록에는 일부만 — 정확한 값이 있으면 목록은 쓰지 않아요
    sessions: [{ key: 'claude:s', agent: 'claude', sessionId: 's', tokens: tk({ input: 600 }), subagentTokens: tk({ input: 10 }) }],
  });
  const a = buildAnalysis(s, 'all');
  assert.equal(a.sharesExact, true);
  assert.equal(a.subagentShare, 0.2);
  assert.equal(a.workflowShare, 0.05);
  const c = buildAnalysis(s, 'claude');
  assert.equal(c.subagentShare, 0.4);
  assert.equal(c.workflowShare, 0.1);
});

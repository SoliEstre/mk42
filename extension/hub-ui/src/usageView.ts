// 사용량 탭(D57) 화면 — usage.ts가 만든 수를 그려요. 차트는 SVG를 직접(CSP 때문에 외부 라이브러리 없이), 막대 너비는 CSSOM(style.width)으로.
import type { AgentKind, AgentQuota, UsageSummary, UsageWindow } from '@mark42/protocol';
import { clear, el } from './dom.ts';
import { language, locale, t } from './i18n.ts';
import { AGENT_LABEL, formatRelativeTime } from './model.ts';
import type { HubStore } from './store.ts';
import {
  agentTotals,
  buildAnalysis,
  buildDailyChart,
  buildHourChart,
  extraText,
  filterAgents,
  forecastText,
  forecastWindow,
  formatCount,
  formatRatio,
  formatUsd,
  hasQuotaValue,
  indexingView,
  latestObservedAt,
  limitEventText,
  planPeriods,
  quotaLevel,
  recentLimitEvents,
  refreshButtonView,
  resetCreditsText,
  resetText,
  shortDay,
  sortWindows,
  sourceText,
  stackTooltip,
  staleReasonText,
  USAGE_AGENT_FILTERS,
  USAGE_METRICS,
  USAGE_PERIODS,
  USAGE_TABLES,
  usageAgentFilterLabel,
  usageMetricLabel,
  usagePeriodLabel,
  usageRenderKey,
  usageRows,
  usageShownLabel,
  usageShownState,
  usageTableLabel,
  windowLabel,
  windowPctText,
  windowState,
  workflowDetail,
  formatMonthDay,
  type StackPart,
  type UsageAgentFilter,
  type UsageMetric,
  type UsagePeriod,
  type UsageRow,
  type UsageShownFor,
  type UsageTable,
} from './usage.ts';

export interface UsageViewPrefs {
  period: UsagePeriod;
  agent: UsageAgentFilter;
  metric: UsageMetric;
  table: UsageTable;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
type SvgAttrs = Record<string, string | number | undefined>;

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: SvgAttrs = {}, ...children: (Node | string | null | undefined)[]): SVGElementTagNameMap[K] {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined) e.setAttribute(k, String(v));
  for (const c of children) if (c !== null && c !== undefined) e.append(c);
  return e;
}

/** 표에 보이는 줄 상한(데몬 limit과 같게) */
const TABLE_ROWS = 30;
/** 분석의 모델 비중·한도 기록 줄 상한 */
const ANALYSIS_ROWS = 8;
const LIMIT_ROWS = 20;

export class UsageView {
  #panel: HTMLElement;
  #store: HubStore;
  #prefs: UsageViewPrefs;
  #onPrefs: (p: UsageViewPrefs) => void;
  #periodBtns = new Map<UsagePeriod, HTMLButtonElement>();
  #agentBtns = new Map<UsageAgentFilter, HTMLButtonElement>();
  #refreshBtn!: HTMLButtonElement;
  #indexing!: HTMLElement;
  #indexingBar!: HTMLProgressElement;
  #indexingText!: HTMLElement;
  #body!: HTMLElement;
  /** 접은 영역(분석 등) — 다시 그려도 그대로 */
  #closed = new Set<string>();
  /** 안 보일 때 미룬 그리기 */
  #dirty = true;
  /** 마지막으로 그린 본문의 서명 — 같으면 본문을 다시 만들지 않아요(초점·스크롤·툴팁이 그대로) */
  #lastKey: string | undefined;
  /** 본문이 그리는 요약의 기간·필터 — 고른 것을 아직 못 읽었으면 지금 요약의 것(글·차트가 데이터와 맞게) */
  #shown: UsageShownFor;

  constructor(panel: HTMLElement, store: HubStore, prefs: UsageViewPrefs, onPrefs: (p: UsageViewPrefs) => void) {
    this.#panel = panel;
    this.#store = store;
    this.#prefs = { ...prefs };
    this.#shown = { period: prefs.period, agent: prefs.agent };
    this.#onPrefs = onPrefs;
    this.#build();
  }

  get prefs(): UsageViewPrefs {
    return { ...this.#prefs };
  }

  #setPrefs(patch: Partial<UsageViewPrefs>): void {
    this.#prefs = { ...this.#prefs, ...patch };
    this.#onPrefs(this.prefs);
  }

  #build(): void {
    const seg = (label: string, ...btns: HTMLButtonElement[]) =>
      el('div', { cls: 'seg', attrs: { role: 'group', 'aria-label': label } }, ...btns);
    const periodBtns = USAGE_PERIODS.map((p) => {
      const b = el('button', {
        cls: 'seg-btn',
        attrs: { type: 'button' },
        text: usagePeriodLabel(p),
        on: {
          click: () => {
            if (this.#prefs.period === p) return;
            this.#setPrefs({ period: p });
            this.#store.setUsageFilter({ period: p });
            this.render();
          },
        },
      });
      this.#periodBtns.set(p, b);
      return b;
    });
    const agentBtns = USAGE_AGENT_FILTERS.map((f) => {
      const b = el(
        'button',
        {
          cls: ['seg-btn', f !== 'all' && `agent-filter ${f}`],
          attrs: { type: 'button' },
          on: {
            click: () => {
              if (this.#prefs.agent === f) return;
              this.#setPrefs({ agent: f });
              this.#store.setUsageFilter({ agent: f });
              this.render();
            },
          },
        },
        f !== 'all' ? el('span', { cls: ['agent-dot', f], attrs: { 'aria-hidden': 'true' } }) : null,
        usageAgentFilterLabel(f),
      );
      this.#agentBtns.set(f, b);
      return b;
    });
    this.#refreshBtn = el('button', {
      cls: 'btn small',
      attrs: { type: 'button' },
      text: t('usage.refreshQuota'),
      on: { click: () => void this.#store.refreshQuota(true) },
    });
    this.#indexingBar = el('progress', { attrs: { max: 1, value: 0, 'aria-label': t('usage.indexingLabel') } });
    this.#indexingText = el('span', { cls: 'muted small' });
    this.#indexing = el('div', { cls: 'usage-indexing task-progress', attrs: { role: 'status', hidden: true } }, this.#indexingBar, this.#indexingText);
    this.#body = el('div', { cls: 'usage-body' });
    // 접기 기억(toggle은 거품이 안 일어서 capture로)
    this.#body.addEventListener(
      'toggle',
      (ev) => {
        const d = ev.target;
        if (!(d instanceof HTMLDetailsElement) || !d.dataset.openKey) return;
        if (d.open) this.#closed.delete(d.dataset.openKey);
        else this.#closed.add(d.dataset.openKey);
      },
      true,
    );
    // 도구 줄(기간·에이전트·새로고침 + 색인 진행)은 위에 붙어 있고 본문만 스크롤돼요
    this.#panel.append(
      el(
        'div',
        { cls: 'pane-toolbar' },
        el(
          'div',
          { cls: 'section-head usage-head' },
          seg(t('usage.periodLabel'), ...periodBtns),
          seg(t('usage.agentLabel'), ...agentBtns),
          this.#refreshBtn,
        ),
        this.#indexing,
      ),
      el('div', { cls: 'pane-body' }, this.#body),
    );
  }

  /** 다시 그리기 — 패널이 안 보이면 미뤄요(탭을 열 때 그려요) */
  render(): void {
    if (this.#panel.hidden) {
      this.#dirty = true;
      return;
    }
    this.#dirty = false;
    const data = this.#store.data;
    const connected = this.#store.connection.connected;
    const now = Date.now();
    for (const [p, b] of this.#periodBtns) b.setAttribute('aria-pressed', String(p === this.#prefs.period));
    for (const [f, b] of this.#agentBtns) b.setAttribute('aria-pressed', String(f === this.#prefs.agent));

    const s = data.usage;
    // 한도 새로고침 단추 — Claude 필터면 꺼요(물을 길이 없어요)
    const rb = refreshButtonView(this.#prefs.agent, connected, data.refreshing);
    const last = s && rb.title === 'usage.refreshQuotaTitle' ? latestObservedAt(s.quotas) : undefined;
    this.#refreshBtn.disabled = rb.disabled;
    this.#refreshBtn.textContent = data.refreshing ? t('usage.refreshingQuota') : t('usage.refreshQuota');
    this.#refreshBtn.title = [t(rb.title), last !== undefined ? t('usage.lastChecked', formatRelativeTime(new Date(last).toISOString(), now)) : '']
      .filter(Boolean)
      .join('\n');

    // 처음 훑기 진행은 머리의 막대만 고쳐요(본문은 아래 서명이 같으면 그대로)
    const ix = indexingView(s?.indexing);
    this.#indexing.hidden = !ix;
    if (ix) {
      this.#indexingBar.value = ix.ratio;
      this.#indexingText.textContent = ix.text;
    }

    // 고른 기간·필터를 아직 못 읽었으면(읽는 중·실패) 지금 요약의 것으로 그리고 흐리게 + 한 줄 안내
    const want: UsageShownFor = { period: this.#prefs.period, agent: this.#prefs.agent };
    const shownState = s ? usageShownState(data.usageFor, want, data.loading.has('usage')) : 'current';
    this.#shown = s && data.usageFor ? { ...data.usageFor } : want;

    // 같은 요약·같은 고른 값·같은 분이면 본문을 다시 만들지 않아요(알림마다 초점·표 스크롤·차트 툴팁이 날아가지 않게)
    const key = usageRenderKey(s, [
      want,
      this.#shown,
      shownState,
      this.#prefs.metric,
      this.#prefs.table,
      connected,
      data.usageError ?? '',
      Math.floor(now / 60_000),
      language(),
    ]);
    if (key === this.#lastKey) return;
    this.#lastKey = key;

    // 다시 그린 뒤 같은 요소로 초점을, 표에는 가로 스크롤을 돌려줘요
    const active = document.activeElement;
    const focusKey = active instanceof HTMLElement && this.#body.contains(active) ? active.dataset.focusKey : undefined;
    const tableScroll = this.#body.querySelector<HTMLElement>('.usage-table-wrap')?.scrollLeft ?? 0;
    clear(this.#body);
    const dim = shownState !== 'current';
    this.#body.classList.toggle('usage-dim', dim);
    if (shownState === 'loading') this.#body.setAttribute('aria-busy', 'true');
    else this.#body.removeAttribute('aria-busy');
    if (data.usageError) this.#body.append(el('p', { cls: 'error-line', text: data.usageError }));
    if (!s) {
      if (!data.usageError) {
        this.#body.append(el('p', { cls: 'empty muted', text: connected ? t('loading.connected') : t('loading.waiting') }));
      }
    } else {
      if (dim) {
        const msg = shownState === 'loading' ? 'usage.shown.loading' : 'usage.shown.other';
        this.#body.append(el('p', { cls: 'usage-shown-note muted small', attrs: { role: 'status' }, text: t(msg, usageShownLabel(want), usageShownLabel(this.#shown)) }));
      }
      this.#body.append(
        el(
          'div',
          { cls: 'usage-content' },
          this.#cards(s, now),
          this.#dailySection(s),
          this.#hourSection(s),
          this.#tableSection(s, now),
          this.#analysisSection(s, now),
        ),
      );
    }
    if (tableScroll > 0) {
      const wrap = this.#body.querySelector<HTMLElement>('.usage-table-wrap');
      if (wrap) wrap.scrollLeft = tableScroll;
    }
    if (focusKey) {
      for (const b of this.#body.querySelectorAll<HTMLElement>('[data-focus-key]')) {
        if (b.dataset.focusKey === focusKey) {
          b.focus({ preventScroll: true });
          break;
        }
      }
    }
  }

  /** 탭을 열 때 — 미뤄 둔 그리기가 있으면 */
  show(): void {
    if (this.#dirty) this.render();
  }

  // ---- 에이전트 카드 ----

  #cards(s: UsageSummary, now: number): HTMLElement {
    return el(
      'div',
      { cls: 'usage-cards' },
      filterAgents(this.#shown.agent).map((agent) => this.#card(agent, s, now)),
    );
  }

  #card(agent: AgentKind, s: UsageSummary, now: number): HTMLElement {
    const found = s.quotas.find((x) => x.agent === agent);
    // 확인 시각도 창도 없으면(새로고침만 실패) 값이 없는 것 — 출처·오래됨·«창이 없어요» 없이 «아직 확인한 값이 없어요» + 오류
    const q = found && hasQuotaValue(found) ? found : undefined;
    const totals = agentTotals(s, agent);
    const indexErr = s.indexing.errors?.[agent];
    const head = el(
      'div',
      { cls: 'usage-card-head' },
      el('span', { cls: ['agent-chip', agent], text: AGENT_LABEL[agent] }),
      q?.plan ? el('span', { cls: 'chip', attrs: { title: t('usage.plan') }, text: q.plan }) : null,
      q?.stale ? el('span', { cls: 'badge usage-stale', attrs: { title: staleReasonText(q, now) }, text: t('usage.stale') }) : null,
      q ? el('span', { cls: 'muted small usage-source', attrs: { title: q.observedAt ?? '' }, text: sourceText(q, now) }) : null,
    );
    const body: (HTMLElement | null)[] = [];
    if (q) {
      const windows = sortWindows(q.windows);
      if (windows.length) body.push(el('div', { cls: 'usage-windows' }, windows.map((w) => this.#windowRow(q, w, s, now))));
      else body.push(el('p', { cls: 'muted small', text: t('usage.noWindows') }));
      const lines: string[] = [];
      if (agent !== 'antigravity' || q.resetCredits) lines.push(resetCreditsText(q.resetCredits));
      const ex = extraText(q.extra);
      if (ex) lines.push(ex);
      if (lines.length) body.push(el('p', { cls: 'muted small usage-credits', attrs: { title: q.resetCredits?.titles?.join('\n') ?? '' }, text: lines.join(' · ') }));
      if (q.error) body.push(el('p', { cls: 'error-line small', text: t('usage.quotaError', q.error) }));
    } else {
      body.push(el('p', { cls: 'muted small', text: t('usage.noQuota') }));
      if (found?.error) body.push(el('p', { cls: 'error-line small', text: t('usage.quotaError', found.error) }));
    }
    if (indexErr) body.push(el('p', { cls: 'error-line small', text: t('usage.indexError', indexErr) }));
    body.push(this.#totals(totals));
    return el('article', { cls: ['usage-card', agent], attrs: { 'aria-label': AGENT_LABEL[agent] } }, head, body);
  }

  #windowRow(q: AgentQuota, w: UsageWindow, s: UsageSummary, now: number): HTMLElement {
    const state = windowState(w, q, now);
    const pct = Math.max(0, Math.min(100, w.usedPercent));
    const label = windowLabel(w);
    const fill = el('div', { cls: 'qfill' });
    fill.style.width = `${pct}%`;
    const foot: string[] = [];
    const rt = resetText(w, now);
    if (rt) foot.push(rt);
    // 예상은 forecastWindow가 오래된 값(stale·1시간 넘음)이면 스스로 빼요
    const fc = state === 'reset' ? undefined : forecastWindow(q, w, s.quotaSeries, now);
    // 보이는 값에 «사용»·«남음»을 둘 다 — 맨 퍼센트만이면 남은 양으로 읽힐 수 있어요
    const pctText = windowPctText(w.usedPercent);
    return el(
      'div',
      { cls: 'usage-window', attrs: { 'data-level': quotaLevel(w.usedPercent), 'data-state': state } },
      el(
        'div',
        { cls: 'uw-top' },
        el('span', { cls: 'uw-label', text: label }),
        el('span', { cls: 'uw-pct', text: state === 'reset' ? t('usage.reset.short', pctText) : pctText }),
      ),
      el('div', { cls: 'qbar', attrs: { role: 'img', 'aria-label': t('usage.windowAria', label, pctText) } }, fill),
      el(
        'div',
        { cls: 'uw-foot muted small' },
        foot.length ? el('span', { text: foot.join(' ') }) : null,
        fc ? el('span', { cls: ['uw-forecast', fc.kind], text: forecastText(fc, now) }) : null,
      ),
    );
  }

  #totals(tt: ReturnType<typeof agentTotals>): HTMLElement {
    if (!tt || tt.processed <= 0) return el('p', { cls: 'muted small usage-totals', text: t('usage.noUsage') });
    const item = (label: string, value: string, title?: string) =>
      el('div', { cls: 'usage-stat', attrs: { title: title ?? '' } }, el('dt', { cls: 'muted small', text: label }), el('dd', { text: value }));
    return el(
      'dl',
      { cls: 'usage-totals' },
      item(t('usage.metric.processed'), formatCount(tt.processed), tt.processed.toLocaleString(locale())),
      item(t('usage.metric.output'), formatCount(tt.tokens.output), tt.tokens.output.toLocaleString(locale())),
      item(t('usage.metric.requests'), formatCount(tt.tokens.requests), tt.tokens.requests.toLocaleString(locale())),
      item(t('usage.cacheHit'), formatRatio(tt.cacheRatio), t('usage.cacheHitTitle')),
    );
  }

  // ---- 차트 ----

  #segButtons<T extends string>(values: readonly T[], cur: T, label: (v: T) => string, key: string, pick: (v: T) => void): HTMLElement {
    return el(
      'div',
      { cls: 'seg small', attrs: { role: 'group' } },
      values.map((v) =>
        el('button', {
          cls: 'seg-btn',
          attrs: { type: 'button', 'aria-pressed': String(v === cur), 'data-focus-key': `${key}:${v}` },
          text: label(v),
          on: {
            click: () => {
              if (v === cur) return;
              pick(v);
              this.render();
            },
          },
        }),
      ),
    );
  }

  #dailySection(s: UsageSummary): HTMLElement {
    const metric = this.#prefs.metric;
    // 날짜는 요약 자신의 기간·만든 시각으로(고른 기간을 아직 못 읽었어도 막대 수가 데이터와 맞게)
    const end = Date.parse(s.generatedAt);
    const chart = buildDailyChart(s.daily, metric, this.#shown.period, this.#shown.agent, Number.isNaN(end) ? Date.now() : end);
    const W = 720;
    const H = 170;
    const padL = 44;
    const padR = 6;
    const padT = 8;
    const padB = 20;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const axisMax = chart.ticks[chart.ticks.length - 1] || 1;
    const n = Math.max(1, chart.days.length);
    const band = plotW / n;
    const barW = Math.max(1, band * 0.72);
    const y = (v: number) => padT + plotH - (v / axisMax) * plotH;
    const grid = chart.ticks.map((tk) =>
      svg(
        'g',
        { class: 'uaxis' },
        svg('line', { x1: padL, x2: W - padR, y1: y(tk), y2: y(tk), class: 'ugrid' }),
        svg('text', { x: padL - 4, y: y(tk) + 3, 'text-anchor': 'end' }, formatCount(tk)),
      ),
    );
    const labelStep = Math.ceil(n / 8);
    const bars: SVGElement[] = [];
    chart.days.forEach((d, i) => {
      const x0 = padL + i * band;
      bars.push(...this.#stack(d.parts, x0 + (band - barW) / 2, barW, y, padT + plotH));
      if (i % labelStep === 0) bars.push(svg('text', { x: x0 + band / 2, y: H - 6, 'text-anchor': 'middle', class: 'uaxis' }, shortDay(d.day)));
      bars.push(
        svg('rect', { x: x0, y: padT, width: band, height: plotH, class: 'uhit' }, svg('title', {}, stackTooltip(shortDay(d.day), d.parts, d.total))),
      );
    });
    const metricLabel = usageMetricLabel(metric);
    const chartEl = svg(
      'svg',
      {
        class: 'usage-chart',
        viewBox: `0 0 ${W} ${H}`,
        role: 'img',
        'aria-label': t('usage.chart.dailyAria', metricLabel, usagePeriodLabel(this.#shown.period), formatCount(chart.total)),
      },
      ...grid,
      ...bars,
    );
    return this.#section(
      'daily',
      t('usage.chart.daily'),
      [
        el('span', { cls: 'muted small', text: t('usage.chart.total', formatCount(chart.total)) }),
        this.#segButtons(USAGE_METRICS, metric, usageMetricLabel, 'metric', (m) => this.#setPrefs({ metric: m })),
      ],
      [chartEl, this.#legend()],
    );
  }

  /** 쌓은 막대 조각 — 아래부터 AGENT_ORDER 순서 */
  #stack(parts: readonly StackPart[], x: number, w: number, y: (v: number) => number, base: number): SVGElement[] {
    const out: SVGElement[] = [];
    let acc = 0;
    for (const p of parts) {
      if (!(p.value > 0)) continue;
      const top = y(acc + p.value);
      const bottom = acc === 0 ? base : y(acc);
      out.push(svg('rect', { x, y: top, width: w, height: Math.max(0.5, bottom - top), class: `ubar ${p.agent}` }));
      acc += p.value;
    }
    return out;
  }

  #legend(): HTMLElement | null {
    const agents = filterAgents(this.#shown.agent);
    if (agents.length < 2) return null;
    return el(
      'div',
      { cls: 'usage-legend muted small' },
      agents.map((a) => el('span', {}, el('span', { cls: ['agent-dot', a], attrs: { 'aria-hidden': 'true' } }), AGENT_LABEL[a])),
    );
  }

  #hourSection(s: UsageSummary): HTMLElement {
    const chart = buildHourChart(s.hourOfDay, this.#shown.agent);
    const W = 720;
    const H = 120;
    const padL = 44;
    const padR = 6;
    const padT = 8;
    const padB = 20;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const axisMax = chart.ticks[chart.ticks.length - 1] || 1;
    const band = plotW / 24;
    const barW = band * 0.72;
    const y = (v: number) => padT + plotH - (v / axisMax) * plotH;
    const nodes: SVGElement[] = chart.ticks.map((tk) =>
      svg(
        'g',
        { class: 'uaxis' },
        svg('line', { x1: padL, x2: W - padR, y1: y(tk), y2: y(tk), class: 'ugrid' }),
        svg('text', { x: padL - 4, y: y(tk) + 3, 'text-anchor': 'end' }, formatCount(tk)),
      ),
    );
    let total = 0;
    for (const h of chart.hours) {
      total += h.total;
      const x0 = padL + h.hour * band;
      nodes.push(...this.#stack(h.parts, x0 + (band - barW) / 2, barW, y, padT + plotH));
      if (h.hour % 3 === 0) nodes.push(svg('text', { x: x0 + band / 2, y: H - 6, 'text-anchor': 'middle', class: 'uaxis' }, String(h.hour)));
      const label = t('usage.chart.hourRange', String(h.hour).padStart(2, '0'), String((h.hour + 1) % 24).padStart(2, '0'));
      nodes.push(svg('rect', { x: x0, y: padT, width: band, height: plotH, class: 'uhit' }, svg('title', {}, stackTooltip(label, h.parts, h.total))));
    }
    const chartEl = svg(
      'svg',
      { class: 'usage-chart hours', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': t('usage.chart.hourAria', formatCount(total)) },
      ...nodes,
    );
    return this.#section('hours', t('usage.chart.hours'), [el('span', { cls: 'muted small', text: t('usage.chart.hoursHint') })], [chartEl]);
  }

  // ---- 표 ----

  #tableSection(s: UsageSummary, now: number): HTMLElement {
    const table = this.#prefs.table;
    const rows = usageRows(s, table, this.#shown.agent).slice(0, TABLE_ROWS);
    const content: HTMLElement[] = [];
    if (rows.length === 0) content.push(el('p', { cls: 'empty muted', text: t('usage.table.empty') }));
    else {
      const th = (text: string, num = false, title?: string) => el('th', { cls: num ? 'num' : undefined, attrs: { scope: 'col', title }, text });
      // 세션 표만 비용 열 — 세션 평생 추정이라 기간 합계와 섞지 않아요
      const withCost = table === 'sessions';
      content.push(
        el(
          'div',
          // 좁은 창에서 가로로 스크롤하는 영역 — 키보드로도 닿게(tabindex) 하고, 다시 그려도 초점이 돌아오게 키를 달아요
          { cls: 'usage-table-wrap', attrs: { tabindex: 0, role: 'region', 'aria-label': usageTableLabel(table), 'data-focus-key': 'table-wrap' } },
          el(
            'table',
            { cls: 'usage-table' },
            el(
              'thead',
              {},
              el(
                'tr',
                {},
                th(t('usage.col.name')),
                th(t('usage.metric.processed'), true),
                th(t('usage.metric.output'), true),
                th(t('usage.cacheHit'), true),
                th(t('usage.metric.requests'), true),
                th(t('usage.col.share')),
                withCost ? th(t('usage.col.cost'), true, t('usage.col.costTitle')) : null,
                th(t('usage.col.lastUsed'), true),
              ),
            ),
            el('tbody', {}, rows.map((r) => this.#row(r, table, now, withCost))),
          ),
        ),
      );
    }
    return this.#section(
      'tables',
      t('usage.tables'),
      [this.#segButtons(USAGE_TABLES, table, usageTableLabel, 'table', (x) => this.#setPrefs({ table: x }))],
      content,
    );
  }

  #row(r: UsageRow, table: UsageTable, now: number, withCost: boolean): HTMLElement {
    const name = el(
      'td',
      { cls: 'name' },
      el(
        'div',
        { cls: 'cell' },
        r.agent ? el('span', { cls: ['agent-dot', r.agent], attrs: { title: AGENT_LABEL[r.agent], role: 'img', 'aria-label': AGENT_LABEL[r.agent] } }) : null,
        // 프로젝트(폴더)·세션 이름만 고를 수 있어요
        el('span', { cls: ['usage-name', (table === 'projects' || table === 'sessions') && 'selectable'], attrs: { title: r.title ?? r.name }, text: r.name }),
        r.subProcessed ? el('span', { cls: 'chip sub', attrs: { title: t('usage.subTitle') }, text: t('usage.sub', formatCount(r.subProcessed)) }) : null,
        table === 'workflows' && workflowDetail(r) ? el('span', { cls: 'muted small usage-wf', text: workflowDetail(r) }) : null,
      ),
    );
    const shareFill = el('div', { cls: 'sharefill' });
    shareFill.style.width = `${Math.round(r.share * 1000) / 10}%`;
    const num = (text: string, title?: string) => el('td', { cls: 'num', attrs: { title: title ?? '' }, text });
    return el(
      'tr',
      {},
      name,
      num(formatCount(r.processed), r.processed.toLocaleString(locale())),
      num(formatCount(r.tokens.output), r.tokens.output.toLocaleString(locale())),
      num(formatRatio(r.cacheRatio)),
      num(formatCount(r.tokens.requests), r.tokens.requests.toLocaleString(locale())),
      el(
        'td',
        { cls: 'share' },
        el(
          'div',
          { cls: 'cell' },
          el('div', { cls: 'sharebar', attrs: { role: 'img', 'aria-label': formatRatio(r.share) } }, shareFill),
          el('span', { cls: 'muted small', text: formatRatio(r.share) }),
        ),
      ),
      withCost ? num(r.costUsd !== undefined ? formatUsd(r.costUsd) : '—', t('usage.col.costTitle')) : null,
      num(formatRelativeTime(r.lastAt, now), r.lastAt ?? ''),
    );
  }

  // ---- 분석 ----

  #analysisSection(s: UsageSummary, now: number): HTMLElement {
    const f = this.#shown.agent;
    const a = buildAnalysis(s, f);
    const shareLine = (label: string, value: number | undefined, title?: string) =>
      el('li', { attrs: { title: title ?? '' } }, el('span', { text: label }), this.#miniBar(value), el('span', { cls: 'num', text: formatRatio(value) }));
    const ratios = el(
      'ul',
      { cls: 'usage-ratios' },
      a.cacheByAgent.map((c) => shareLine(t('usage.analysis.cacheOf', AGENT_LABEL[c.agent]), c.ratio, t('usage.cacheHitTitle'))),
      shareLine(
        t('usage.analysis.subagents'),
        a.subagentShare,
        a.sharesExact ? t('usage.analysis.subagentsExactTitle') : t('usage.analysis.subagentsTitle', Math.min(TABLE_ROWS, s.sessions.length)),
      ),
      shareLine(t('usage.analysis.workflows'), a.workflowShare, a.sharesExact ? t('usage.analysis.workflowsExactTitle') : t('usage.analysis.workflowsTitle')),
      shareLine(t('usage.analysis.reasoning'), a.reasoningShare, t('usage.analysis.reasoningTitle')),
    );
    const models = a.models.slice(0, ANALYSIS_ROWS);
    const modelList = models.length
      ? el(
          'ul',
          { cls: 'usage-ratios' },
          models.map((m) =>
            el(
              'li',
              { attrs: { title: `${AGENT_LABEL[m.agent]} · ${m.model} · ${m.processed.toLocaleString(locale())}` } },
              el('span', {}, el('span', { cls: ['agent-dot', m.agent], attrs: { 'aria-hidden': 'true' } }), m.model),
              this.#miniBar(m.share),
              el('span', { cls: 'num', text: formatRatio(m.share) }),
            ),
          ),
        )
      : el('p', { cls: 'muted small', text: t('usage.table.empty') });
    const events = recentLimitEvents(s.limitEvents, f).slice(0, LIMIT_ROWS);
    const eventList = events.length
      ? el('ul', { cls: 'usage-events' }, events.map((e) => el('li', { attrs: { title: e.at }, text: limitEventText(e, now) })))
      : el('p', { cls: 'muted small', text: t('usage.analysis.noLimits') });
    const plans = planPeriods(s.planHistory, f);
    const planList = plans.length
      ? el(
          'ul',
          { cls: 'usage-events' },
          plans.map((p) => el('li', { text: t('usage.analysis.planPeriod', AGENT_LABEL[p.agent], p.plan, formatMonthDay(p.from), formatMonthDay(p.to)) })),
        )
      : null;
    return this.#section('analysis', t('usage.analysis'), [], [
      el(
        'div',
        { cls: 'usage-analysis' },
        el('div', {}, el('h4', { text: t('usage.analysis.ratios') }), ratios),
        el('div', {}, el('h4', { text: t('usage.analysis.models') }), modelList),
        el('div', {}, el('h4', { text: t('usage.analysis.limits') }), eventList),
        planList ? el('div', {}, el('h4', { text: t('usage.analysis.plans') }), planList) : null,
      ),
    ]);
  }

  #miniBar(ratio: number | undefined): HTMLElement {
    const fill = el('div', { cls: 'sharefill' });
    fill.style.width = `${Math.round(Math.max(0, Math.min(1, ratio ?? 0)) * 1000) / 10}%`;
    return el('div', { cls: 'sharebar', attrs: { 'aria-hidden': 'true' } }, fill);
  }

  /** 접을 수 있는 영역(<details>) — 접은 것은 기억해요 */
  #section(key: string, title: string, tools: (HTMLElement | null)[], content: (Element | null)[]): HTMLElement {
    const d = el(
      'details',
      { cls: 'usage-section', attrs: { 'data-open-key': key } },
      // summary도 초점을 받아요 — 다시 그려도 같은 영역 머리로 초점이 돌아오게 키를 달아요
      el('summary', { cls: 'usage-section-head', attrs: { 'data-focus-key': `section:${key}` } }, el('h3', { text: title })),
      el('div', { cls: 'usage-section-tools' }, ...tools),
      ...content,
    );
    d.open = !this.#closed.has(key);
    return d;
  }
}

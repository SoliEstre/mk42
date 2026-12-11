// 고정 세션 탭 — 두 줄 도구 줄(검색·묶어 보기 / 자동 실행·모두 선택·선택 세션 재개·모두 지금 재개)과 카드 목록.
// 상태는 HubStore가 들고, 여기서는 그리기와 입력 연결만 해요(app.ts에서 나눴어요 — 2026-12-07 통합 창 개편).
import type { AntigravitySettings, ClaudeSettings, CodexSettings, PinnedSession, ResumePromptChoice, SessionSummary } from '@mark42/protocol';
import { AGENT_ROLES, assertNever, PINNED_GROUP_MAX, PINNED_PROMPT_MAX, PINNED_SESSION_PROMPTS_MAX } from '@mark42/protocol';
import { clear, el, keepScroll, wireSelectPick } from './dom.ts';
import { t } from './i18n.ts';
import {
  AGENT_LABEL,
  CLAUDE_EFFORTS,
  codexChoices,
  codexEffortApplied,
  type CodexChoices,
  egActions,
  egBoardTooltip,
  egStatusTooltip,
  folderLabel,
  groupPinned,
  isClaudeEffort,
  isPinnedGroupBy,
  newSessionPromptId,
  orderedSelection,
  PINNED_GROUP_BY,
  pinnedGroupByLabel,
  pinnedGroupNames,
  pinnedMatches,
  type PinnedGroupBy,
  type PinnedView,
  pruneSelection,
  removeSessionPrompt,
  resolveGroupName,
  selectAllState,
  sessionPromptDefaultOf,
  sessionPromptsOf,
  sessionTitle,
  setSessionPromptText,
} from './model.ts';
import type { HubStore } from './store.ts';

/** 알림 줄의 단추 하나(예: 고정 해제 «되돌리기») */
export interface ToastAction {
  label: string;
  run: () => void;
}

/** 저장해 두는 고정 세션 탭 보기 설정(UiPrefs의 pinnedQuery·pinnedGroupBy·collapsedPinnedGroups) */
export interface PinnedPrefs {
  query: string;
  groupBy: PinnedGroupBy;
  collapsed: string[];
}

export function parsePinnedPrefs(query: unknown, groupBy: unknown, collapsed: unknown): PinnedPrefs {
  return {
    query: typeof query === 'string' ? query : '',
    groupBy: isPinnedGroupBy(groupBy) ? groupBy : 'none',
    collapsed: Array.isArray(collapsed) ? collapsed.filter((x): x is string => typeof x === 'string') : [],
  };
}

export interface PinnedPanelDeps {
  store: HubStore;
  prefs: PinnedPrefs;
  onPrefs: (p: PinnedPrefs) => void;
  toast: (message: string, kind?: 'error' | 'info', action?: ToastAction) => void;
  /** 포인터를 누르고 있는 동안이면 true(다시 그리기를 미뤄요 — app.ts가 손을 뗄 때 다시 불러요) */
  holdRender: () => boolean;
  loadingText: () => string;
  statusBadge: (s: SessionSummary) => HTMLElement | null;
}

type Patch = Partial<Omit<PinnedSession, 'id'>>;

interface RowContext {
  groupNames: string[];
  codex: CodexChoices;
}

/** 다시 그리기를 미루는 입력 — 글을 고치는 칸만(체크·동그라미는 눌러도 목록이 멈추지 않게 빼요) */
const EDITING_SELECTOR = 'input:not([type=checkbox]):not([type=radio]), textarea, select';

export class PinnedPanel {
  /** 탭 패널(<section role=tabpanel>) — 분할 보기도 이 요소를 옮겨 써요 */
  readonly element: HTMLElement;
  /** 탭 단추 옆 개수 */
  readonly countEl: HTMLElement;
  #deps: PinnedPanelDeps;
  #store: HubStore;
  #query: string;
  #groupBy: PinnedGroupBy;
  #collapsed: Set<string>;
  /** 고른 카드(메모리에만 — 다시 그릴 때마다 없어진 것을 빼요) */
  #selected = new Set<string>();
  /** «+ 추가»로 막 연 빈 프롬프트 칸(아직 저장 전): pinnedId → 프롬프트 id */
  #promptDrafts = new Map<string, string>();
  /** 다시 그린 뒤 초점을 줄 칸(data-focus-key) */
  #focusAfter: string | undefined;
  /** 카드별 진행 중인 저장 — 재개 단추는 이걸 기다린 뒤 보내요(막 고친 프롬프트를 데몬이 읽게) */
  #saving = new Map<string, Promise<void>>();
  /** 지금 보이는(찾기로 걸러진) 카드 id — «모두 선택»의 범위 */
  #shownIds: string[] = [];
  #dirty = false;

  #list: HTMLElement;
  #filter: HTMLInputElement;
  #filterCount: HTMLElement;
  #autostartInput: HTMLInputElement;
  #autostartLabel: HTMLElement;
  #selectAll: HTMLInputElement;
  #resumeSelectedBtn: HTMLButtonElement;

  constructor(deps: PinnedPanelDeps) {
    this.#deps = deps;
    this.#store = deps.store;
    this.#query = deps.prefs.query;
    this.#groupBy = deps.prefs.groupBy;
    this.#collapsed = new Set(deps.prefs.collapsed);
    this.countEl = el('span', { cls: 'count muted' });

    this.#list = el('ol', {
      cls: 'pinned-list',
      on: {
        focusout: (ev) => {
          // 편집이 끝나면(포커스가 목록 밖으로 나가면) 미뤄 둔 다시 그리기를 해요.
          const next = ev.relatedTarget;
          if (next instanceof Node && this.#list.contains(next)) return;
          setTimeout(() => {
            if (this.#dirty && !this.#list.contains(document.activeElement)) this.render();
          }, 0);
        },
        // 목록 안에서 글 칸 → 단추로 옮겨 가도(밖으로 안 나가도) 미뤄 둔 걸 그려요
        focusin: (ev) => {
          if (!this.#dirty) return;
          const target = ev.target;
          if (target instanceof HTMLElement && !target.matches(EDITING_SELECTOR)) setTimeout(() => this.render(), 0);
        },
      },
    });

    this.#filter = el('input', {
      cls: 'search',
      attrs: { type: 'search', placeholder: t('pinned.searchPlaceholder'), 'aria-label': t('pinned.searchLabel'), value: this.#query },
      on: {
        input: () => {
          this.#query = this.#filter.value;
          this.#savePrefs();
          this.render();
        },
        keydown: (ev) => {
          if (ev.key === 'Escape' && this.#filter.value) {
            this.#filter.value = '';
            this.#query = '';
            this.#savePrefs();
            this.render();
          }
        },
      },
    });
    this.#filterCount = el('span', { cls: 'search-count muted' });
    const groupBy = el(
      'select',
      {
        attrs: { 'aria-label': t('pinned.groupBy'), title: t('pinned.groupBy'), value: this.#groupBy },
      },
      ...PINNED_GROUP_BY.map((g) => el('option', { attrs: { value: g }, text: pinnedGroupByLabel(g) })),
    );
    wireSelectPick(groupBy, (v) => {
      if (isPinnedGroupBy(v)) this.#groupBy = v;
      this.#savePrefs();
      this.render();
    });

    this.#autostartInput = el('input', {
      attrs: { type: 'checkbox', disabled: true },
      on: { change: () => void this.#store.setAutostart(this.#autostartInput.checked) },
    });
    this.#autostartLabel = el('span', { text: t('pinned.autostart') });

    this.#selectAll = el('input', {
      cls: 'pin-select-all',
      attrs: { type: 'checkbox', 'aria-label': t('pinned.selectAll') },
      on: { change: () => this.#toggleSelectAll() },
    });
    this.#resumeSelectedBtn = el('button', {
      cls: 'btn',
      attrs: { type: 'button', title: t('pinned.resumeSelectedTitle'), disabled: true },
      text: t('pinned.resumeSelected'),
      on: {
        click: () => {
          const ids = orderedSelection(this.#selected, this.#cardOrder());
          void this.#resume(ids.map((pinnedId) => ({ pinnedId, prompt: 'default' })));
        },
      },
    });

    this.element = el(
      'section',
      { cls: 'section pinned-section', attrs: { role: 'tabpanel', id: 'tab-pinned', 'aria-labelledby': 'tabbtn-pinned' } },
      el(
        'div',
        { cls: 'pane-toolbar pinned-toolbar' },
        el(
          'div',
          { cls: 'section-head pinned-toolbar-row' },
          el('div', { cls: 'searchbar inline' }, this.#filter, this.#filterCount),
          el('label', { cls: 'check' }, `${t('pinned.groupBy')} `, groupBy),
        ),
        el(
          'div',
          { cls: 'section-head pinned-toolbar-row' },
          el('label', { cls: 'check' }, this.#autostartInput, this.#autostartLabel),
          el('label', { cls: 'check select-all', attrs: { title: t('pinned.selectAllTitle') } }, this.#selectAll, t('pinned.selectAll')),
          this.#resumeSelectedBtn,
          el('button', {
            cls: 'btn',
            attrs: { type: 'button', title: t('pinned.resumeAllTitle') },
            text: t('pinned.resumeAll'),
            on: { click: () => void this.#resume(this.#cardOrder().map((pinnedId) => ({ pinnedId, prompt: 'default' }))) },
          }),
        ),
      ),
      el('div', { cls: 'pane-body pinned-body' }, this.#list),
    );
  }

  /** 다시 그려요 — 누르고 있거나 글 칸을 고치는 중이면 미뤄요(초점이 풀리지 않게) */
  render(): void {
    if (this.#deps.holdRender()) return;
    const active = document.activeElement;
    // 글을 고치는 중(입력칸·여러 줄·고르기)일 때만 미뤄요 — 단추·체크(↑↓·고르기)는 다시 그린 뒤 같은 칸으로 초점을 돌려줘요
    if (active instanceof HTMLElement && this.#list.contains(active) && active.matches(EDITING_SELECTOR)) {
      this.#dirty = true;
      return;
    }
    const focusKey = active instanceof HTMLElement && this.#list.contains(active) ? active.dataset.focusKey : undefined;
    this.#dirty = false;
    // 통째로 다시 그려도 스크롤 자리는 그대로(체크·↑↓·다른 창 변경 뒤 맨 위로 튀지 않게)
    keepScroll(this.#list, () => this.#renderNow());
    const want = this.#focusAfter ?? focusKey;
    this.#focusAfter = undefined;
    if (want) {
      for (const b of this.#list.querySelectorAll<HTMLElement>('[data-focus-key]')) {
        if (b.dataset.focusKey === want) {
          b.focus({ preventScroll: true });
          break;
        }
      }
    }
  }

  renderAutostart(): void {
    const a = this.#store.data.autostart;
    this.#autostartInput.disabled = !a;
    this.#autostartInput.checked = !!a?.enabled;
    this.#autostartLabel.title = a?.taskName ? t('pinned.autostartTask', a.taskName) : '';
  }

  #savePrefs(): void {
    this.#deps.onPrefs({ query: this.#query, groupBy: this.#groupBy, collapsed: [...this.#collapsed] });
  }

  #current(pinnedId: string): PinnedSession | undefined {
    return this.#store.data.pinned.find((p) => p.id === pinnedId);
  }

  #update(pinnedId: string, patch: Patch): void {
    const prev = this.#saving.get(pinnedId);
    const job = this.#store.updatePinned(pinnedId, patch);
    const all: Promise<void> = (prev ? Promise.all([prev, job]).then(() => undefined) : job).finally(() => {
      if (this.#saving.get(pinnedId) === all) this.#saving.delete(pinnedId);
    });
    this.#saving.set(pinnedId, all);
  }

  async #resume(items: { pinnedId: string; prompt: ResumePromptChoice }[]): Promise<void> {
    // 막 고친 프롬프트·기본값 저장이 끝난 뒤에 — 데몬은 레지스트리에서 프롬프트를 읽어요
    await Promise.all(items.map((i) => this.#saving.get(i.pinnedId)).filter(Boolean));
    await this.#store.resumeSessions(items);
  }

  #views(list: readonly PinnedSession[]): PinnedView[] {
    return list.map((p) => {
      const s = this.#store.findSession(p.agent, p.sessionId);
      const folder = this.#store.folderForPath(p.folderPath);
      return { pinned: p, title: s ? sessionTitle(s) : p.label?.trim() || p.sessionId, folderName: folder ? folderLabel(folder) : p.folderPath };
    });
  }

  /** 카드 순서(찾기와 무관하게 모든 고정 세션, 지금 묶어 보기 그대로) — «모두 지금 재개»·«선택 세션 재개»가 이 순서로 보내요 */
  #cardOrder(): string[] {
    return groupPinned(this.#views(this.#store.data.pinned), this.#groupBy).flatMap((g) => g.items.map((v) => v.pinned.id));
  }

  #syncSelection(): void {
    const st = selectAllState(this.#shownIds, this.#selected);
    this.#selectAll.checked = st === 'all';
    this.#selectAll.indeterminate = st === 'some';
    this.#selectAll.disabled = this.#shownIds.length === 0;
    const n = this.#selected.size;
    this.#resumeSelectedBtn.disabled = n === 0;
    this.#resumeSelectedBtn.textContent = n ? t('pinned.resumeSelectedCount', n) : t('pinned.resumeSelected');
  }

  #toggleSelectAll(): void {
    const all = selectAllState(this.#shownIds, this.#selected) === 'all';
    for (const id of this.#shownIds) {
      if (all) this.#selected.delete(id);
      else this.#selected.add(id);
    }
    for (const cb of this.#list.querySelectorAll<HTMLInputElement>('input.pin-select')) {
      const id = cb.dataset.pinnedId;
      if (id) cb.checked = this.#selected.has(id);
    }
    this.#syncSelection();
  }

  #renderNow(): void {
    const store = this.#store;
    const list = store.data.pinned;
    this.countEl.textContent = list.length ? String(list.length) : '';
    const ids = list.map((p) => p.id);
    pruneSelection(this.#selected, ids);
    for (const id of [...this.#promptDrafts.keys()]) if (!ids.includes(id)) this.#promptDrafts.delete(id);
    clear(this.#list);
    this.#shownIds = [];
    if (list.length === 0) {
      this.#filterCount.textContent = '';
      const loaded = store.data.loaded.has('pinned');
      this.#list.append(el('li', { cls: 'empty muted', text: loaded ? t('pinned.empty') : this.#deps.loadingText() }));
      this.#syncSelection();
      return;
    }
    const views = this.#views(list);
    const query = this.#query.trim();
    const shown = views.filter((v) => pinnedMatches(v, query));
    this.#shownIds = shown.map((v) => v.pinned.id);
    this.#syncSelection();
    this.#filterCount.textContent = query ? `${shown.length} / ${views.length}` : '';
    if (shown.length === 0) {
      this.#list.append(el('li', { cls: 'empty muted', text: t('pinned.noMatch') }));
      return;
    }
    const ctx: RowContext = {
      groupNames: pinnedGroupNames(list),
      codex: codexChoices([...store.data.sessions.values()].flat(), list),
    };
    if (this.#groupBy === 'none') {
      const among = shown.map((v) => v.pinned.id);
      shown.forEach((v, i) => this.#list.append(this.#row(v, i, among, ctx)));
      return;
    }
    for (const g of groupPinned(shown, this.#groupBy)) {
      const among = g.items.map((v) => v.pinned.id);
      const collapsed = this.#collapsed.has(g.key) && !query; // 찾는 중에는 펼쳐요
      const inner = el('ol', { cls: 'pinned-list nested' });
      if (!collapsed) g.items.forEach((v, i) => inner.append(this.#row(v, i, among, ctx)));
      const head = el(
        'div',
        { cls: 'pinned-group-head' },
        el(
          'button',
          {
            cls: 'link group-toggle',
            // 찾는 중에는 모두 펼쳐 보여서 접기를 막아요(눌러도 안 보이는데 저장된 접힘만 뒤집히지 않게)
            attrs: {
              type: 'button',
              'aria-expanded': String(!collapsed),
              disabled: !!query,
              title: query ? t('pinned.searchExpanded') : undefined,
              'data-focus-key': `group:${g.key}`,
            },
            on: {
              click: () => {
                if (query) return;
                if (this.#collapsed.has(g.key)) this.#collapsed.delete(g.key);
                else this.#collapsed.add(g.key);
                this.#savePrefs();
                this.render();
              },
            },
          },
          collapsed ? '▸ ' : '▾ ',
          // 폴더별로 묶을 때만 묶음 이름이 폴더 이름이라 고를 수 있어요(에이전트·내 묶음 이름은 화면 틀)
          el('strong', { cls: this.#groupBy === 'folder' ? 'selectable' : undefined, text: g.label }),
          el('span', { cls: 'count muted', text: ` ${g.items.length}` }),
        ),
        // 폴더별로 묶어 볼 때: 편집기 창 왼쪽에 «보드 열기»(열 수 있는 보드가 있을 때만) → «EG 현황»(EG 프로젝트, 추정이면 툴팁에) — 업데이트 2.
        // 데몬 eg.summary로만 정해요(옛 데몬·아직 모름이면 없음). 이름이 아니라 단추라 고를 수 없어요(.selectable 없음)
        this.#groupBy === 'folder' && g.items[0] ? this.#egButtons(g.key, g.items[0].pinned.folderPath) : null,
        // 폴더별로 묶어 볼 때: 그 폴더의 편집기 창(2026-11-02 사용자 요청)
        this.#groupBy === 'folder' && g.items[0]
          ? el('button', {
              cls: 'btn small',
              attrs: { type: 'button', title: t('pinned.openEditorTitle', g.items[0].pinned.folderPath), 'data-focus-key': `editor:${g.key}` },
              text: t('pinned.openEditor'),
              on: { click: () => void store.openWindow({ folderPath: g.items[0]!.pinned.folderPath, role: 'editor' }) },
            })
          : null,
        el('button', {
          cls: 'btn small',
          attrs: { type: 'button', title: t('pinned.resumeGroupTitle'), 'data-focus-key': `resume:${g.key}` },
          text: t('pinned.resumeGroup'),
          on: { click: () => void this.#resume(among.map((pinnedId) => ({ pinnedId, prompt: 'default' }))) },
        }),
      );
      this.#list.append(el('li', { cls: 'pinned-group' }, head, collapsed ? null : inner));
    }
  }

  /** 폴더 묶음 머리의 EG 단추(보드 → EG 현황 순서, 둘 다 없으면 빈 배열) */
  #egButtons(groupKey: string, folderPath: string): HTMLElement[] {
    const store = this.#store;
    const brief = store.egFor(folderPath);
    const a = egActions(brief);
    const out: HTMLElement[] = [];
    if (a.board) {
      out.push(
        el('button', {
          cls: 'btn small eg-action',
          attrs: { type: 'button', title: egBoardTooltip(folderPath, brief), 'data-focus-key': `board:${groupKey}` },
          text: t('eg.openBoard'),
          on: { click: () => void store.openEg(folderPath, 'board') },
        }),
      );
    }
    if (a.status) {
      out.push(
        el('button', {
          cls: ['btn small eg-action', a.presumed && 'presumed'],
          attrs: { type: 'button', title: egStatusTooltip(folderPath, brief), 'data-focus-key': `eg:${groupKey}` },
          text: t('eg.status'),
          on: { click: () => void store.openEg(folderPath, 'status') },
        }),
      );
    }
    return out;
  }

  // ---- 카드 ----

  #row(v: PinnedView, index: number, among: readonly string[], ctx: RowContext): HTMLElement {
    const p = v.pinned;
    const store = this.#store;
    const s = store.findSession(p.agent, p.sessionId);
    const title = v.title;
    const update = (patch: Patch) => this.#update(p.id, patch);

    const select = el('input', {
      cls: 'pin-select',
      attrs: {
        type: 'checkbox',
        checked: this.#selected.has(p.id),
        'aria-label': t('pinned.selectOne', title),
        'data-focus-key': `psel:${p.id}`,
        'data-pinned-id': p.id,
      },
      on: {
        change: () => {
          if (select.checked) this.#selected.add(p.id);
          else this.#selected.delete(p.id);
          this.#syncSelection();
        },
      },
    });

    const head = el(
      'div',
      { cls: 'pinned-head' },
      select,
      el('span', { cls: ['agent-chip', p.agent], text: AGENT_LABEL[p.agent] }),
      el(
        'button',
        {
          cls: 'link pinned-title',
          attrs: { type: 'button', title: t('pinned.openWindowTitle', p.sessionId) },
          on: { click: () => void store.openWindow({ folderPath: p.folderPath, role: AGENT_ROLES[p.agent], sessionId: p.sessionId }) },
        },
        el('span', { cls: 'selectable', text: title }),
      ),
      this.#groupBy === 'folder' ? null : el('span', { cls: 'muted folder-ref selectable', attrs: { title: p.folderPath }, text: v.folderName }),
      p.group && this.#groupBy !== 'group' ? el('span', { cls: 'chip', attrs: { title: t('pinned.myGroup') }, text: p.group }) : null,
      s ? this.#deps.statusBadge(s) : null,
      el(
        'span',
        { cls: 'row-actions' },
        el('button', {
          cls: 'btn icon',
          attrs: { type: 'button', title: t('pinned.up'), 'aria-label': t('pinned.up'), disabled: index === 0, 'data-focus-key': `up:${p.id}` },
          text: '↑',
          on: { click: () => void store.movePinned(p.id, -1, among) },
        }),
        el('button', {
          cls: 'btn icon',
          attrs: { type: 'button', title: t('pinned.down'), 'aria-label': t('pinned.down'), disabled: index === among.length - 1, 'data-focus-key': `down:${p.id}` },
          text: '↓',
          on: { click: () => void store.movePinned(p.id, 1, among) },
        }),
        el('button', {
          cls: 'btn',
          attrs: { type: 'button', title: t('pinned.resumeNowTitle'), 'data-focus-key': `resumenow:${p.id}` },
          text: t('pinned.resumeNow'),
          on: { click: () => void this.#resume([{ pinnedId: p.id, prompt: 'default' }]) },
        }),
        // 폴더 탭과 같은 별 — 누르면 바로 해제하고 «되돌리기»를 띄워요
        el('button', {
          cls: ['pin', 'on'],
          attrs: { type: 'button', 'aria-pressed': 'true', title: t('pinned.unpin'), 'aria-label': t('pinned.unpin'), 'data-focus-key': `unpin:${p.id}` },
          text: '★',
          on: { click: () => void this.#unpin(p.id, title, among) },
        }),
      ),
    );

    const opts = el('div', { cls: 'pinned-opts' }, ...this.#agentSettings(p, ctx), this.#groupField(p, ctx.groupNames));
    return el('li', { cls: ['pinned', !p.enabled && 'disabled'] }, head, opts, this.#bootBlock(p, update), this.#sessionPromptsBlock(p, title, update));
  }

  async #unpin(pinnedId: string, title: string, among: readonly string[]): Promise<void> {
    // 카드가 사라져도 키보드 초점이 문서 처음으로 떨어지지 않게 — 옆 카드(다음, 없으면 앞)의 별로, 카드가 없으면 찾기 칸으로
    const i = among.indexOf(pinnedId);
    const next = among[i + 1] ?? among[i - 1];
    const hadFocus = document.activeElement instanceof HTMLElement && document.activeElement.dataset.focusKey === `unpin:${pinnedId}`;
    if (hadFocus) this.#focusAfter = next ? `unpin:${next}` : undefined;
    const rec = await this.#store.removePinned(pinnedId);
    if (!rec) {
      if (hadFocus) this.#focusAfter = undefined;
      return;
    }
    if (hadFocus && !next) this.#filter.focus({ preventScroll: true });
    this.#selected.delete(pinnedId);
    this.#promptDrafts.delete(pinnedId);
    this.#deps.toast(t('pinned.unpinned', title), 'info', { label: t('common.undo'), run: () => void this.#store.restorePinned(rec) });
  }

  /** 부팅 재개 세트: «부팅 때 재개»·«자동 전송»과 부팅 재개 프롬프트 */
  #bootBlock(p: PinnedSession, update: (patch: Patch) => void): HTMLElement {
    const enabled = el('input', {
      attrs: { type: 'checkbox', checked: p.enabled, 'data-focus-key': `boot:${p.id}` },
      on: { change: () => update({ enabled: enabled.checked }) },
    });
    const autoSend = el('input', {
      attrs: { type: 'checkbox', checked: p.autoSend, 'data-focus-key': `autosend:${p.id}` },
      on: { change: () => update({ autoSend: autoSend.checked }) },
    });
    const prompt = el('textarea', {
      cls: 'prompt',
      attrs: {
        rows: 2,
        maxlength: PINNED_PROMPT_MAX,
        'aria-label': t('pinned.bootPrompt'),
        placeholder: t('pinned.bootPrompt'),
        value: p.resumePrompt,
        'data-focus-key': `bprompt:${p.id}`,
      },
      on: { change: () => update({ resumePrompt: prompt.value }) },
    });
    // 데몬이 기본값을 알려 줬을 때만 «기본값으로»를 보여요(옛 데몬이면 무엇이 기본인지 몰라요)
    const defaults = this.#store.data.pinnedDefaults;
    return el(
      'div',
      { cls: 'prompt-block boot-set', attrs: { role: 'group', 'aria-label': t('pinned.bootSet') } },
      el(
        'div',
        { cls: 'prompt-block-head' },
        el('strong', { cls: 'prompt-block-title', attrs: { title: t('pinned.bootSetTitle') }, text: t('pinned.bootSet') }),
        el('label', { cls: 'check', attrs: { title: t('pinned.bootResumeTitle') } }, enabled, t('pinned.bootResume')),
        el('label', { cls: 'check', attrs: { title: t('pinned.autoSendTitle') } }, autoSend, t('pinned.autoSend')),
      ),
      el(
        'div',
        { cls: 'prompt-row boot-row' },
        prompt,
        defaults && !defaults.knownPrompts.includes(p.resumePrompt)
          ? el('button', {
              cls: 'btn small',
              attrs: { type: 'button', 'data-focus-key': `bpreset:${p.id}` },
              text: t('pinned.resetPrompt'),
              on: { click: () => update({ resumePrompt: defaults.resumePrompt }) },
            })
          : null,
      ),
    );
  }

  /** 세션 재개 프롬프트: 첫 줄 «프롬프트 없음»(기본 제공), 저장한 프롬프트들, 막 추가한 빈 칸. 동그라미 = 여러 세션 재개 때의 기본값 */
  #sessionPromptsBlock(p: PinnedSession, cardTitle: string, update: (patch: Patch) => void): HTMLElement {
    const prompts = sessionPromptsOf(p);
    const def = sessionPromptDefaultOf(p);
    const draftId = this.#promptDrafts.get(p.id);
    const draft = draftId && !prompts.some((x) => x.id === draftId) ? draftId : undefined;
    if (draftId && !draft) this.#promptDrafts.delete(p.id);
    const name = `sprompt-${p.id}`;

    const radio = (id: string, label: string, disabled = false) => {
      const r = el('input', {
        cls: 'sprompt-radio',
        attrs: {
          type: 'radio',
          name,
          value: id,
          checked: !disabled && def === id,
          disabled,
          title: t('pinned.promptDefaultLabel'),
          'aria-label': `${t('pinned.promptDefaultLabel')}: ${label}`,
          'data-focus-key': `sradio:${p.id}:${id}`,
        },
        on: {
          change: () => {
            if (r.checked) update({ sessionPromptDefault: id });
          },
        },
      });
      return r;
    };
    // 줄마다 이름이 같지 않게(화면 읽기 프로그램이 «이 메시지로 재개» 여럿을 구별하게) — 몇 번째 프롬프트인지와 첫 줄을 붙여요
    const resumeBtn = (
      choice: ResumePromptChoice,
      key: string,
      titleKey: 'pinned.resumeWithThisTitle' | 'pinned.resumeOpenOnlyTitle',
      ariaLabel: string,
      disabled = false,
    ) =>
      el('button', {
        cls: 'btn small',
        attrs: { type: 'button', title: t(titleKey), 'aria-label': ariaLabel, disabled, 'data-focus-key': `sresume:${p.id}:${key}` },
        text: t('pinned.resumeWithThis'),
        on: { click: () => void this.#resume([{ pinnedId: p.id, prompt: choice }]) },
      });

    const rows: HTMLElement[] = [
      el(
        'div',
        { cls: 'sprompt-row builtin' },
        radio('', t('pinned.noPrompt')),
        el('span', { cls: 'sprompt-none muted', attrs: { title: t('pinned.noPromptTitle') }, text: t('pinned.noPrompt') }),
        resumeBtn('none', '', 'pinned.resumeOpenOnlyTitle', t('pinned.resumeNoPromptLabel')),
        // 지우기 칸 자리(«이 메시지로 재개» 단추를 아래 줄들과 맞춰요)
        el('span', { cls: 'btn icon sprompt-spacer', attrs: { 'aria-hidden': 'true' }, text: '✕' }),
      ),
    ];
    const promptRow = (id: string, text: string, isDraft: boolean, n: number) => {
      const label = text.split('\n', 1)[0]!.slice(0, 40);
      const numbered = label ? `${n}: ${label}` : String(n);
      const ta = el('textarea', {
        cls: 'prompt',
        attrs: {
          rows: 2,
          maxlength: PINNED_PROMPT_MAX,
          placeholder: t('pinned.sessionPromptPlaceholder'),
          'aria-label': t('pinned.sessionPromptLabel', n),
          value: text,
          'data-focus-key': `sprompt:${p.id}:${id}`,
        },
        on: {
          // 막 추가한 칸: 글을 적으면 바로 동그라미·«이 메시지로 재개»를 켜요(떠나서 저장될 때까지 기다리면 첫 클릭이 헛돌아요).
          // 누르면 textarea의 change(저장)가 먼저 오고, 재개는 그 저장을 기다려요(#resume → #saving)
          input: () => {
            if (!isDraft) return;
            const has = ta.value.trim() !== '';
            r.disabled = !has;
            go.disabled = !has;
          },
          change: () => {
            const cur = this.#current(p.id);
            if (!cur) return;
            if (isDraft && ta.value.trim()) this.#promptDrafts.delete(p.id);
            update(setSessionPromptText(cur, id, ta.value));
          },
          blur: () => {
            // 아무것도 적지 않고 떠나면 빈 칸을 거둬요
            if (isDraft && !ta.value.trim() && this.#promptDrafts.get(p.id) === id) {
              this.#promptDrafts.delete(p.id);
              setTimeout(() => this.render(), 0);
            }
          },
        },
      });
      const r = radio(id, numbered, isDraft);
      const go = resumeBtn({ id }, id, 'pinned.resumeWithThisTitle', t('pinned.resumeWithPromptLabel', numbered), isDraft);
      return el(
        'div',
        { cls: ['sprompt-row', isDraft && 'draft'] },
        r,
        ta,
        go,
        el('button', {
          cls: 'btn icon',
          attrs: { type: 'button', title: t('pinned.removePrompt'), 'aria-label': t('pinned.removePromptLabel', numbered), 'data-focus-key': `sdel:${p.id}:${id}` },
          text: '✕',
          on: {
            click: () => {
              if (isDraft) {
                this.#promptDrafts.delete(p.id);
                this.render();
                return;
              }
              const cur = this.#current(p.id);
              if (cur) update(removeSessionPrompt(cur, id));
            },
          },
        }),
      );
    };
    prompts.forEach((sp, i) => rows.push(promptRow(sp.id, sp.text, false, i + 1)));
    if (draft) rows.push(promptRow(draft, '', true, prompts.length + 1));

    const full = prompts.length + (draft ? 1 : 0) >= PINNED_SESSION_PROMPTS_MAX;
    const add = el('button', {
      cls: 'link sprompt-add',
      attrs: { type: 'button', disabled: full, title: full ? t('pinned.sessionPromptsFull', PINNED_SESSION_PROMPTS_MAX) : undefined, 'data-focus-key': `sadd:${p.id}` },
      text: t('pinned.addSessionPrompt'),
      on: {
        click: () => {
          const existing = this.#promptDrafts.get(p.id);
          const cur = this.#current(p.id) ?? p;
          const id = existing ?? newSessionPromptId(sessionPromptsOf(cur));
          this.#promptDrafts.set(p.id, id);
          this.#focusAfter = `sprompt:${p.id}:${id}`;
          this.render();
        },
      },
    });

    return el(
      'div',
      { cls: 'prompt-block session-prompts' },
      el('div', { cls: 'prompt-block-head' }, el('strong', { cls: 'prompt-block-title', attrs: { title: t('pinned.sessionPromptsTitle') }, text: t('pinned.sessionPrompts') })),
      el('div', { cls: 'sprompt-list', attrs: { role: 'radiogroup', 'aria-label': `${t('pinned.sessionPrompts')}: ${cardTitle}` } }, rows),
      add,
    );
  }

  /** 그룹: «없음» + 있는 그룹(모든 고정 세션에서) + «그룹 추가…»(그 자리에서 이름 칸으로 바뀌어요) */
  #groupField(p: PinnedSession, names: readonly string[]): HTMLElement {
    const wrap = el('span', { cls: 'group-field' });
    const makeSelect = (value: string): HTMLSelectElement => {
      const all = value && !names.includes(value) ? [...names, value] : [...names];
      const sel = el(
        'select',
        {
          cls: 'group-select',
          attrs: { 'aria-label': t('pinned.myGroup'), title: t('pinned.groupFieldTitle'), value, 'data-focus-key': `pgroup:${p.id}` },
        },
        el('option', { attrs: { value: '' }, text: t('pinned.groupNone') }),
        all.map((g) => el('option', { attrs: { value: g }, text: g })),
        el('option', { attrs: { value: '', 'data-add': '1' }, text: t('pinned.groupAdd') }),
      );
      // 키로 옮길 때는 Enter·떠날 때 한 번만 저장(키마다 그룹이 바뀌거나 «그룹 추가…»에서 이름 칸으로 바뀌지 않게)
      wireSelectPick(sel, (v, option) => {
        if (option?.dataset.add) {
          sel.value = value;
          startAdd(value);
          return;
        }
        if (v !== value) this.#update(p.id, { group: v });
      });
      return sel;
    };
    const startAdd = (prev: string) => {
      let done = false;
      const input = el('input', {
        cls: 'group-input',
        attrs: {
          type: 'text',
          maxlength: PINNED_GROUP_MAX,
          placeholder: t('pinned.groupNamePlaceholder'),
          'aria-label': t('pinned.groupAdd'),
          'data-focus-key': `pgroupnew:${p.id}`,
        },
        on: {
          keydown: (ev) => {
            if (ev.key === 'Enter') {
              ev.preventDefault();
              finish(true);
            } else if (ev.key === 'Escape') {
              ev.preventDefault();
              ev.stopPropagation();
              finish(false);
            }
          },
          // 다른 곳을 누르면: 적은 게 있으면 만들고, 비었으면 그만둬요
          blur: () => finish(input.value.trim() !== ''),
        },
      });
      const finish = (commit: boolean) => {
        if (done) return;
        done = true;
        const name = commit ? resolveGroupName(input.value, names) : '';
        const next = name || prev;
        const hadFocus = document.activeElement === input;
        const sel = makeSelect(next);
        wrap.replaceChildren(sel);
        if (hadFocus) sel.focus({ preventScroll: true });
        if (name && name !== prev) this.#update(p.id, { group: name });
      };
      wrap.replaceChildren(input);
      input.focus({ preventScroll: true });
    };
    wrap.append(makeSelect(p.group ?? ''));
    return el('label', { cls: 'check group-label' }, `${t('pinned.groupField')} `, wrap);
  }

  // ---- 에이전트별 설정 ----

  /** 에이전트별 고정 세션 설정 칸 — 새 에이전트가 다른 에이전트의 편집기로 새지 않게 빠짐없이 나눠요 */
  #agentSettings(p: PinnedSession, ctx: RowContext): HTMLElement[] {
    switch (p.agent) {
      case 'claude':
        return this.#claudeSettings(p);
      case 'codex':
        return this.#codexSettings(p, ctx.codex);
      case 'antigravity':
        return this.#antigravitySettings(p);
      default:
        return assertNever(p.agent, 'agent');
    }
  }

  /** 지금 저장소의 설정(다시 그리기가 미뤄졌어도 다른 칸에서 바꾼 값을 덮지 않게) */
  #settingsOf<T>(p: PinnedSession): T {
    return ((this.#current(p.id) ?? p).settings ?? {}) as T;
  }

  /** Antigravity는 모델·모드를 확장이 대화마다 쥐고 있어 고칠 칸이 없어요 — 안내 한 줄과 기록된 모델만 */
  #antigravitySettings(p: PinnedSession): HTMLElement[] {
    const st = p.settings as AntigravitySettings;
    return [
      el('span', { cls: 'settings-note muted', text: t('settings.antigravityNote') }),
      st.model ? el('span', { cls: 'chip', attrs: { title: t('settings.antigravityModelTitle') }, text: st.model }) : null,
    ].filter((x): x is HTMLElement => x !== null);
  }

  #claudeSettings(p: PinnedSession): HTMLElement[] {
    const st = p.settings as ClaudeSettings;
    const effort = el(
      'select',
      {
        attrs: { 'aria-label': 'effort', title: t('settings.effortTitle'), value: st.effort ?? '', 'data-focus-key': `peffort:${p.id}` },
        on: {
          change: () => {
            const v = effort.value;
            const next: ClaudeSettings = { ...this.#settingsOf<ClaudeSettings>(p) };
            if (isClaudeEffort(v)) next.effort = v;
            else delete next.effort;
            this.#update(p.id, { settings: next });
          },
        },
      },
      // 빈 값 = 재개 때 effort 명령을 보내지 않아요(세션에 있던 선택 그대로)
      el('option', { attrs: { value: '' }, text: t('settings.keepCurrent') }),
      CLAUDE_EFFORTS.map((e) => el('option', { attrs: { value: e }, text: e })),
    );
    const ultra = el('input', {
      attrs: { type: 'checkbox', checked: !!st.ultracode, 'data-focus-key': `pultra:${p.id}` },
      on: { change: () => this.#update(p.id, { settings: { ...this.#settingsOf<ClaudeSettings>(p), ultracode: ultra.checked } }) },
    });
    return [
      el('label', { cls: 'field' }, el('span', { cls: 'field-label', text: 'effort' }), effort),
      el('label', { cls: 'check', attrs: { title: t('settings.ultracodeTitle') } }, ultra, 'ultracode'),
      st.model ? el('span', { cls: 'chip', attrs: { title: t('settings.modelRestored') }, text: st.model }) : null,
    ].filter((x): x is HTMLElement => x !== null);
  }

  /** Codex 모델·추론 강도: 좁은 글 칸 + 옆의 작은 ▾(본 값 목록). 비우면 바꾸지 않아요 */
  #codexSettings(p: PinnedSession, choices: CodexChoices): HTMLElement[] {
    const st = p.settings as CodexSettings;
    const combo = (label: string, key: 'model' | 'reasoningEffort', options: readonly string[], pickLabel: string, cls: string) => {
      const value = st[key] ?? '';
      // 추론 강도는 재개 때 Codex가 받는 값만 적용돼요(대소문자는 맞춰 저장) — 그 밖의 값은 경고색과 «적용되지 않아요» 안내
      const mark = (v: string) => {
        const bad = key === 'reasoningEffort' && v !== '' && !codexEffortApplied(v);
        input.classList.toggle('warn', bad);
        input.title = bad ? t('settings.effortNotApplied', v) : v || label;
        if (bad) input.setAttribute('aria-description', t('settings.effortNotApplied', v));
        else input.removeAttribute('aria-description');
      };
      const commit = (raw: string) => {
        const trimmed = raw.trim();
        const v = key === 'reasoningEffort' && codexEffortApplied(trimmed) ? trimmed.toLowerCase() : trimmed;
        input.value = v;
        mark(v);
        const next: CodexSettings = { ...this.#settingsOf<CodexSettings>(p) };
        if (v) next[key] = v;
        else delete next[key];
        this.#update(p.id, { settings: next });
      };
      const input = el('input', {
        cls: ['combo-input', cls],
        attrs: {
          type: 'text',
          value,
          placeholder: t('settings.unchanged'),
          spellcheck: 'false',
          'aria-label': label,
          'data-focus-key': `pc-${key}:${p.id}`,
        },
        on: { change: () => commit(input.value) },
      });
      mark(value);
      const pick = el(
        'select',
        {
          cls: 'combo-pick',
          attrs: { 'aria-label': pickLabel, title: pickLabel, disabled: options.length === 0, 'data-focus-key': `pc-${key}-pick:${p.id}` },
        },
        el('option', { attrs: { value: '', hidden: true }, text: '▾' }),
        options.map((o) => el('option', { attrs: { value: o }, text: o })),
      );
      // 키로 옮길 때는 Enter·떠날 때 한 번만(화살표마다 저장하면 키보드로는 첫 항목만 고를 수 있어요)
      wireSelectPick(
        pick,
        (v) => {
          if (v) commit(v);
        },
        '',
      );
      return el('span', { cls: 'field combo' }, el('span', { cls: 'field-label', text: label }), el('span', { cls: 'combo-box' }, input, pick));
    };
    return [
      combo(t('settings.model'), 'model', choices.models, t('settings.pickModel'), 'combo-model'),
      combo(t('settings.reasoningEffort'), 'reasoningEffort', choices.efforts, t('settings.pickEffort'), 'combo-effort'),
    ];
  }
}

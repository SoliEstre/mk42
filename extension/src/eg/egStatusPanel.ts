// 편집 창의 EG 현황 탭(WebviewPanel 'mark42.egStatus') — 직렬화기를 등록해서 다시 로드·재실행 뒤에도 사용자가 둔 자리에 그대로 되살아나요
// (복제·이동 없음). 뜰 때 자동으로 열 때만 첫 탭으로 옮기고(moveActiveEditor), 사용자가 닫으면 이 폴더에서는 기억해요(workspaceState).
// 다른 묶음·보조 창으로 옮기면 «닫힘 + 열림»이 와서, 1초 뒤에도 우리 탭이 어디에도 없을 때만 «사용자가 닫음»으로 쳐요.
// 창을 끄거나 다시 로드하면 확장 호스트가 먼저 죽어서 타이머가 돌지 않아요(닫음으로 세지 않음).
// 복원됐지만 아직 되살리지 않은(한 번도 안 보인) 탭은 패널 객체가 없어서 onDidDispose가 안 와요 — 탭 모델의 닫힘(onDidChangeTabs)도 같이 봐요.
// createWebviewPanel은 본 창에 기다림 없이 보내고 탭 모델(tabGroups)은 나중에 따라와요 — 첫 탭으로 옮기기 전에 우리 탭이 활성 탭으로 뜰 때까지 기다려요.
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { EG_CLOSED_KEY, EG_STATUS_VIEW_TYPE, egHtml, hasEgStatusTab, parseEgMessage, type EgWebviewMessage } from '../lib/egFormat.ts';
import type { Logger } from '../log.ts';

/** 닫힘을 «사용자가 닫음»으로 칠지 보기 전에 기다리는 시간(옮기기의 닫힘+열림을 걸러요) — 시험에서 줄여요 */
export const EG_PANEL_TUNING = { closeSettleMs: 1000, tabWaitMs: 1500 };

const WEBVIEW_OPTIONS: vscode.WebviewOptions = { enableScripts: true, enableCommandUris: false, localResourceRoots: [] };

export interface EgPanelHost {
  log: Logger;
  /** 이 창(역할 워크스페이스 = 폴더)의 workspaceState — 시험 컨텍스트엔 없을 수 있어요 */
  memento: () => vscode.Memento | undefined;
  /** 지금 그릴 본문(이스케이프한 HTML)과 탭 제목 */
  content: () => { body: string; title: string };
  onMessage: (m: EgWebviewMessage) => void;
}

interface TabLike {
  input?: unknown;
  isActive?: boolean;
  label?: string;
}
interface GroupLike {
  tabs: readonly TabLike[];
  viewColumn?: vscode.ViewColumn;
  isActive?: boolean;
  activeTab?: TabLike;
}

export interface EgAutoOpenOptions {
  /** 늦게 온 첫 결과(문이 상한으로 먼저 풀림) — 사용자가 이미 보고 있는 탭을 빼앗지 않아요(포커스 유지 + 그 탭을 다시 앞으로 — 파일은 주소로, 웹·미리보기는 자리로) */
  late?: boolean;
}

function tabViewType(tab: TabLike | undefined): string | undefined {
  const input = tab?.input as { viewType?: unknown } | undefined;
  return input instanceof vscode.TabInputWebview && typeof input.viewType === 'string' ? input.viewType : undefined;
}

function isEgTab(tab: TabLike | undefined): boolean {
  return hasEgStatusTab([tabViewType(tab)]);
}

/** 다시 앞으로 가져올 수 있는 탭의 주소(파일·사용자 지정 편집기·노트북) — 없으면 undefined */
function tabUri(tab: TabLike | undefined): vscode.Uri | undefined {
  const input = tab?.input;
  if (input instanceof vscode.TabInputText || input instanceof vscode.TabInputCustom || input instanceof vscode.TabInputNotebook) return input.uri;
  return undefined;
}

export class EgStatusPanel implements vscode.Disposable {
  #host: EgPanelHost;
  #panel: vscode.WebviewPanel | undefined;
  #panelSubs: vscode.Disposable[] = [];
  /** 웹뷰에 마지막으로 건넨 본문(문서 또는 메시지) — 같으면 다시 보내지 않아요 */
  #body = '';
  /** webview.html에 실제로 써 넣은 본문 — 메시지로 바꿔 끼운 본문은 숨었다 보이면 사라져서 따로 기억해요 */
  #htmlBody = '';
  /** 마지막으로 본 패널 보임 상태 — 숨음 → 보임으로 바뀔 때만 문서를 다시 써요 */
  #lastVisible = false;
  #subs: vscode.Disposable[] = [];
  #timers = new Set<ReturnType<typeof setTimeout>>();
  #disposed = false;

  constructor(host: EgPanelHost) {
    this.#host = host;
  }

  /** 복원된 탭을 되살리는 직렬화기 — activate에서 바로(동기) 등록해야 복원 탭이 붙어요 */
  register(): void {
    this.#subs.push(
      vscode.window.registerWebviewPanelSerializer(EG_STATUS_VIEW_TYPE, {
        deserializeWebviewPanel: async (panel: vscode.WebviewPanel) => this.#adopt(panel),
      }),
    );
    // 되살리지 않은 복원 탭을 사용자가 닫아도 기억해요(패널 객체가 없어 onDidDispose가 안 와요).
    // open()이 스스로 닫는 낡은 탭은 타이머가 돌 때쯤엔 새 패널이 있어서 닫음으로 세지 않아요
    const onTabs = vscode.window.tabGroups?.onDidChangeTabs;
    if (onTabs) {
      this.#subs.push(
        onTabs((e) => {
          if (this.#disposed || this.#panel) return;
          if ((e.closed as readonly TabLike[]).some(isEgTab)) this.#scheduleClosedCheck();
        }),
      );
    }
  }

  get isOpen(): boolean {
    return this.#panel !== undefined;
  }

  /** 어느 탭 묶음에든 EG 현황 탭이 있는지(아직 되살리지 않은 복원 탭 포함) */
  tabExists(): boolean {
    return hasEgStatusTab(this.#groups().flatMap((g) => g.tabs.map(tabViewType)));
  }

  closedByUser(): boolean {
    return this.#host.memento()?.get<boolean>(EG_CLOSED_KEY) === true;
  }

  /** 뜰 때 자동으로 열기 — 첫째 탭으로 옮겨요. 이미 있으면 아무것도 안 해요.
   * late면 포커스를 지키고, 옮긴 뒤 원래 보던 탭(파일·웹·미리보기)을 다시 앞으로 가져와요 — 그 사이 더 새 탭이 앞에 왔으면 그대로 둬요 */
  async autoOpen(o: EgAutoOpenOptions = {}): Promise<boolean> {
    if (this.#disposed || this.#panel || this.tabExists()) return false;
    const before = this.#activeGroup();
    const prevTab = before?.activeTab ?? before?.tabs.find((x) => x.isActive);
    const prevUri = o.late ? tabUri(prevTab) : undefined;
    const prevColumn = before?.viewColumn;
    this.#create(vscode.ViewColumn.One, o.late === true);
    const panel = this.#panel;
    // 탭 모델은 본 창이 만든 뒤에야 따라와요 — 우리 탭이 활성 탭으로 보일 때까지(상한 있음) 기다려요
    const idx = await this.#waitForActiveEgTab(EG_PANEL_TUNING.tabWaitMs);
    if (this.#disposed || this.#panel !== panel) return true;
    // 그 사이에 다른 탭(줄 선 editor.openUri 파일 등)이 활성이 됐으면 그 탭을 옮기지 않아요
    if (idx !== undefined && idx > 0) {
      await Promise.resolve(vscode.commands.executeCommand('moveActiveEditor', { to: 'first', by: 'tab' })).catch((e: unknown) =>
        this.#host.log.debug(`moveActiveEditor failed: ${e instanceof Error ? e.message : String(e)}`),
      );
    }
    // 원래 보던 탭은 우리 EG 탭이 지금 그 앞을 가릴 때만 다시 앞으로 가져와요 — 그 사이 더 새 탭(줄 선 openUri 등)이 활성이 됐으면 그대로 둬요
    if (o.late && prevTab && !isEgTab(prevTab) && !this.#newerTabActive(prevTab, prevUri)) {
      const fail = (e: unknown) => this.#host.log.debug(`re-activating the previous tab failed: ${e instanceof Error ? e.message : String(e)}`);
      if (prevUri) {
        await Promise.resolve(
          vscode.commands.executeCommand('vscode.open', prevUri, { viewColumn: prevColumn ?? vscode.ViewColumn.One, preserveFocus: false }),
        ).catch(fail);
      } else {
        // 주소가 없는 탭(통합 브라우저·마크다운 미리보기 같은 웹뷰) — 활성 묶음 안 지금 자리(EG를 옮긴 뒤)로 다시 열어요.
        // workbench.action.openEditorAtIndex는 활성 편집기 묶음에서 0부터 센 자리를 받아요
        const i = this.#indexInActiveGroup(prevTab);
        if (i !== undefined) await Promise.resolve(vscode.commands.executeCommand('workbench.action.openEditorAtIndex', i)).catch(fail);
        else this.#host.log.debug('previous tab not found in the active group; leaving the EG tab in front');
      }
    }
    return true;
  }

  /** 활성 묶음의 활성 탭이 EG 탭도 원래 보던 탭도 아닌 다른 탭인지 — 그 사이 사용자·줄 선 openUri가 연 탭이라 앞에 그대로 둬요.
   * 탭 모델이 아직 못 따라왔으면(활성 탭 모름) 예전처럼 다시 앞으로 가져와요 */
  #newerTabActive(prevTab: TabLike, prevUri: vscode.Uri | undefined): boolean {
    const g = this.#activeGroup();
    const cur = g?.activeTab ?? g?.tabs.find((x) => x.isActive);
    if (!cur || cur === prevTab || isEgTab(cur)) return false;
    const curUri = tabUri(cur);
    if (prevUri && curUri && curUri.toString() === prevUri.toString()) return false;
    return true;
  }

  /** 활성 묶음에서 이 탭의 지금 자리 — 같은 Tab 객체로 찾고, 못 찾으면 이름·입력 종류가 같은 탭이 하나뿐일 때만 그것으로 쳐요 */
  #indexInActiveGroup(tab: TabLike): number | undefined {
    const g = this.#activeGroup();
    if (!g) return undefined;
    const tabs = [...g.tabs];
    const i = tabs.indexOf(tab);
    if (i >= 0) return i;
    const label = tab.label;
    const kind = (tab.input as object | undefined)?.constructor;
    if (typeof label !== 'string' || !kind) return undefined;
    const same = tabs.flatMap((x, j) => (x.label === label && (x.input as object | undefined)?.constructor === kind && !isEgTab(x) ? [j] : []));
    return same.length === 1 ? same[0] : undefined;
  }

  /** 명시적으로 열기(보기 단추·명령·통합 창·에이전트 창) — 닫음 기억을 지우고, 있으면 앞으로, 되살리지 않은 탭이면 닫고 그 자리에 새로 */
  async open(): Promise<void> {
    if (this.#disposed) return;
    await this.#host.memento()?.update(EG_CLOSED_KEY, undefined);
    if (this.#panel) {
      this.#panel.reveal(undefined, false);
      return;
    }
    let column: vscode.ViewColumn = vscode.ViewColumn.One;
    for (const g of this.#groups()) {
      for (const tab of g.tabs) {
        if (!hasEgStatusTab([tabViewType(tab)])) continue;
        // 확장 API로는 탭을 «활성화»할 수 없고 되살리기 전엔 패널 객체도 없어요 — 닫고 그 묶음에 새로 만들어요
        if (g.viewColumn !== undefined) column = g.viewColumn;
        await Promise.resolve(vscode.window.tabGroups.close(tab as vscode.Tab)).catch(() => false);
      }
    }
    if (!this.#panel) this.#create(column, false);
  }

  /** 본문을 다시 그려요(바뀐 때만). 보이면 본문만 바꿔 끼우고(스크롤 유지), 숨어 있으면 문서를 새로 써요 */
  update(): void {
    const panel = this.#panel;
    if (!panel || this.#disposed) return;
    const { body, title } = this.#host.content();
    if (panel.title !== title) panel.title = title;
    if (body === this.#body) return;
    this.#body = body;
    if (panel.visible) void panel.webview.postMessage({ body });
    else this.#writeHtml(panel, body);
  }

  #writeHtml(panel: vscode.WebviewPanel, body: string): void {
    this.#htmlBody = body;
    panel.webview.html = egHtml(body, nonce(), vscode.env.language);
  }

  #create(column: vscode.ViewColumn, preserveFocus: boolean): void {
    const { title } = this.#host.content();
    const panel = vscode.window.createWebviewPanel(EG_STATUS_VIEW_TYPE, title, { viewColumn: column, preserveFocus }, WEBVIEW_OPTIONS);
    this.#adopt(panel);
  }

  #adopt(panel: vscode.WebviewPanel): void {
    if (this.#disposed) {
      panel.dispose();
      return;
    }
    if (this.#panel && this.#panel !== panel) {
      // 두 번째로 되살아난 탭(있으면 안 되지만) — 하나만 둬요. 이 닫힘은 사용자 닫음이 아니에요
      this.#host.log.warn('second EG status panel restored; closing it');
      panel.dispose();
      return;
    }
    this.#panel = panel;
    panel.webview.options = WEBVIEW_OPTIONS;
    panel.iconPath = new vscode.ThemeIcon('dashboard');
    const { body, title } = this.#host.content();
    panel.title = title;
    this.#body = body;
    this.#lastVisible = panel.visible === true;
    this.#writeHtml(panel, body);
    this.#panelSubs.push(
      panel.webview.onDidReceiveMessage((m: unknown) => {
        const msg = parseEgMessage(m);
        if (msg) this.#host.onMessage(msg);
        else this.#host.log.debug('ignored malformed EG webview message');
      }),
      // 숨었다 다시 보이면 문서가 webview.html로 다시 그려져요 — 그 사이 메시지로만 바꾼 본문이 있으면 그때만 다시 써요.
      // 활성·열(viewColumn)만 바뀐 이벤트는 무시해요(스크롤·깜빡임)
      ...(panel.onDidChangeViewState
        ? [
            panel.onDidChangeViewState((e) => {
              const visible = e.webviewPanel.visible === true;
              const shown = visible && !this.#lastVisible;
              this.#lastVisible = visible;
              if (!shown) return;
              const body = this.#host.content().body;
              this.#body = body;
              if (body !== this.#htmlBody) this.#writeHtml(e.webviewPanel, body);
            }),
          ]
        : []),
      panel.onDidDispose(() => this.#onDisposed(panel)),
    );
  }

  #onDisposed(panel: vscode.WebviewPanel): void {
    if (this.#panel !== panel) return;
    this.#panel = undefined;
    this.#body = '';
    this.#htmlBody = '';
    this.#lastVisible = false;
    for (const s of this.#panelSubs.splice(0)) s.dispose();
    if (this.#disposed) return;
    this.#scheduleClosedCheck();
  }

  /** 잠깐 뒤에도 패널도 우리 탭도 없으면 «사용자가 닫음»으로 기억해요(옮기기의 닫힘+열림은 걸러요) */
  #scheduleClosedCheck(): void {
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      if (this.#disposed || this.#panel || this.tabExists()) return;
      void Promise.resolve(this.#host.memento()?.update(EG_CLOSED_KEY, true)).catch(() => undefined);
      this.#host.log.info('EG status tab closed by the user — not reopening it on start for this folder');
    }, EG_PANEL_TUNING.closeSettleMs);
    this.#timers.add(timer);
  }

  #groups(): GroupLike[] {
    const all = vscode.window.tabGroups?.all as readonly GroupLike[] | undefined;
    return Array.isArray(all) ? all : [];
  }

  #activeGroup(): GroupLike | undefined {
    const active = vscode.window.tabGroups?.activeTabGroup as GroupLike | undefined;
    return active ?? this.#groups().find((g) => g.isActive);
  }

  /** 활성 묶음의 활성 탭이 우리 EG 탭이면 그 묶음 안 위치 — 아니면 undefined */
  #activeEgTabIndex(): number | undefined {
    const g = this.#activeGroup();
    if (!g) return undefined;
    const tabs = [...g.tabs];
    const active = g.activeTab ?? tabs.find((x) => x.isActive);
    if (!active || !isEgTab(active)) return undefined;
    const i = tabs.indexOf(active);
    return i >= 0 ? i : undefined;
  }

  /** 우리 탭이 활성 탭으로 탭 모델에 뜰 때까지 기다려요(탭 바뀜·보기 상태 바뀜 때마다 다시 봐요, 상한 ms) */
  #waitForActiveEgTab(ms: number): Promise<number | undefined> {
    const now = this.#activeEgTabIndex();
    if (now !== undefined) return Promise.resolve(now);
    return new Promise((resolve) => {
      const subs: vscode.Disposable[] = [];
      let done = false;
      const finish = (v: number | undefined) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.#timers.delete(timer);
        for (const s of subs.splice(0)) s.dispose();
        resolve(v);
      };
      const check = () => {
        if (this.#disposed || !this.#panel) return finish(undefined);
        const i = this.#activeEgTabIndex();
        if (i !== undefined) finish(i);
      };
      const timer = setTimeout(() => finish(this.#activeEgTabIndex()), ms);
      this.#timers.add(timer);
      const onTabs = vscode.window.tabGroups?.onDidChangeTabs;
      if (onTabs) subs.push(onTabs(check));
      const panel = this.#panel;
      if (panel?.onDidChangeViewState) subs.push(panel.onDidChangeViewState(check));
    });
  }

  dispose(): void {
    this.#disposed = true;
    for (const t of this.#timers) clearTimeout(t);
    this.#timers.clear();
    for (const s of this.#panelSubs.splice(0)) s.dispose();
    for (const s of this.#subs.splice(0)) s.dispose();
    // 패널은 닫지 않아요 — 확장 호스트가 내려가도 탭은 직렬화돼서 다음에 되살아나요
    this.#panel = undefined;
  }
}

function nonce(): string {
  return randomBytes(16).toString('base64');
}

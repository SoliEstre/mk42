// 활동 막대 EG 컨테이너(mark42-eg)의 «EstreGenesis» 보기(webview 'mark42.eg.overview') — 단추 둘(EG 현황 열기·보드 열기)과 짧은 구역
// (프로젝트·모듈·보드·협업 문서·하네스)만 그려요. 보기의 when(편집 창 + 확정·추정)이 EG가 아닌 창에서는 컨테이너째 숨겨요.
// 문서는 보일 때 한 번 쓰고, 그다음엔 본문만 메시지로 바꿔 끼워요(tasksView와 같은 방식). 명령 URI·로컬 파일·가져오기는 막아요.
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { EG_OVERVIEW_VIEW_ID, egHtml, parseEgMessage, type EgWebviewMessage } from '../lib/egFormat.ts';
import type { Logger } from '../log.ts';

export interface EgViewHost {
  log: Logger;
  content: () => { body: string; description: string | undefined };
  onMessage: (m: EgWebviewMessage) => void;
}

export class EgOverviewView implements vscode.WebviewViewProvider, vscode.Disposable {
  #host: EgViewHost;
  #views = new Map<vscode.WebviewView, { subs: vscode.Disposable[]; body: string; shell: boolean }>();
  #subs: vscode.Disposable[] = [];
  #disposed = false;

  constructor(host: EgViewHost) {
    this.#host = host;
  }

  register(): void {
    this.#subs.push(vscode.window.registerWebviewViewProvider(EG_OVERVIEW_VIEW_ID, this));
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    if (this.#disposed) return;
    view.webview.options = { enableScripts: true, enableCommandUris: false, localResourceRoots: [] };
    const entry = { subs: [] as vscode.Disposable[], body: '', shell: false };
    this.#views.set(view, entry);
    entry.subs.push(
      view.onDidChangeVisibility(() => {
        // 숨기면 웹뷰 문서가 버려져요 — 다시 보일 때 문서부터 다시 써요
        if (!view.visible) entry.shell = false;
        else this.#renderView(view);
      }),
      view.onDidDispose(() => {
        for (const s of entry.subs.splice(0)) s.dispose();
        this.#views.delete(view);
      }),
      view.webview.onDidReceiveMessage((m: unknown) => {
        const msg = parseEgMessage(m);
        if (msg) this.#host.onMessage(msg);
      }),
    );
    this.#renderView(view);
  }

  /** 모델이 바뀌면 — 설명은 늘, 본문은 보이는 보기만 */
  update(): void {
    for (const view of this.#views.keys()) this.#renderView(view);
  }

  #renderView(view: vscode.WebviewView): void {
    const entry = this.#views.get(view);
    if (!entry || this.#disposed) return;
    const { body, description } = this.#host.content();
    view.description = description;
    if (!view.visible) return;
    if (!entry.shell) {
      entry.shell = true;
      entry.body = body;
      view.webview.html = egHtml(body, randomBytes(16).toString('base64'), vscode.env.language);
      return;
    }
    if (body === entry.body) return;
    entry.body = body;
    void view.webview.postMessage({ body });
  }

  dispose(): void {
    this.#disposed = true;
    for (const e of this.#views.values()) for (const s of e.subs.splice(0)) s.dispose();
    this.#views.clear();
    for (const s of this.#subs.splice(0)) s.dispose();
  }
}

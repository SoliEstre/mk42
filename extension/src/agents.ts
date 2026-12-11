// 에이전트 어댑터 — Claude Code / Codex / Antigravity 확장을 공개 명령·URI로만 조작해요.
// 명령 ID·인자 순서는 설치된 번들(Claude 2.1.301, Codex 26.1007.21434, Antigravity 1.14.0)에서 읽은 내부 계약이라 버전마다 스모크로 확인해요.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { AgentKind } from '@mark42/protocol';
import { parseCodexCatalog, parseCodexSettingCommand, vetCodexSettingCommands } from './lib/agentPlan.ts';
import { claudeOpenUri, codexConversationEditorUri, codexThreadUri, isSafeSessionId } from './lib/agentUris.ts';
import { ANTIGRAVITY_EXTENSION_ID, CLAUDE_EXTENSION_ID, CODEX_EXTENSION_ID } from './lib/role.ts';
import { normalizeViewType } from './lib/routing.ts';
import type { SendVia } from './lib/smoke.ts';
import type { Logger } from './log.ts';
import type { KeyOptions, OsKeySender, SendResult } from './sender.ts';

export interface FillResult {
  /** 입력창에 채웠는지(또는 채울 텍스트가 없었는지) */
  filled: boolean;
  detail?: string;
  /**
   * false면 채운 곳이 send()가 포커스하는 입력창이 아닐 수 있어요(편집기 탭 패널 등) — OS 키로 보내지 말아요.
   * 엉뚱한 입력창에 Enter를 치고 «보냈다»고 보고하지 않게 해요.
   */
  sendable?: boolean;
  /** false면 세션 자체를 열지 못했어요(명령이 없는 판). 없으면 열었어요 */
  opened?: boolean;
}

/**
 * 보내는 길(SendVia): osKeys = 입력창에 포커스를 주고 OS 키(Enter·붙여 넣기)를 쳐요(창이 전경이어야 해요).
 * command = 확장 명령으로 보내요(포커스·OS 키·클립보드 없음).
 */
export type { SendVia };

/** 이 창의 product-scheme URI를 «이 창으로» 돌아오게 바꿔요(windowId 쿼리). 실패하면 그대로. */
async function toThisWindow(uri: vscode.Uri): Promise<vscode.Uri> {
  try {
    return await vscode.env.asExternalUri(uri);
  } catch {
    return uri;
  }
}

/** Claude 편집기 탭 패널(claudeVSCodePanel)이 이 창에 열려 있는지 */
function claudePanelTabOpen(): boolean {
  return vscode.window.tabGroups.all.some((g) =>
    g.tabs.some((t) => t.input instanceof vscode.TabInputWebview && normalizeViewType(t.input.viewType) === 'claudeVSCodePanel'),
  );
}

export interface AgentAdapter {
  readonly agent: AgentKind;
  readonly extensionId: string;
  /** 보내는 길 — gateSend가 이걸 보고 포커스·sender 설정을 따질지 정해요 */
  readonly sendVia: SendVia;
  installed(): boolean;
  version(): string | undefined;
  /** 세션 열기 + (있으면) 프롬프트 채우기. sessionId 없으면 새 세션 */
  open(sessionId: string | undefined, fillText: string | undefined): Promise<FillResult>;
  /** 이미 열린 세션 입력창에 다시 채우기(설정 명령 → 재개 프롬프트 순서) */
  fill(sessionId: string | undefined, text: string): Promise<FillResult>;
  /** 입력창에 포커스 — OS 키 입력 직전 */
  focusInput(): Promise<void>;
  /** 채운 내용을 보내요(Enter). Codex는 채우기 공식 경로가 없어 붙여 넣기까지 여기서 해요 */
  send(sender: OsKeySender, pendingText: string | undefined, o?: SendOptions): Promise<SendResult>;
  /**
   * 설정 명령 하나를 적용해요(2026-12-07) — 입력창에 채워 Enter로 보내는 길이 아닌 에이전트만(Codex: 슬래시 메뉴 고르기).
   * 없으면 Claude처럼 설정 명령도 프롬프트처럼 채우고 보내요.
   */
  applySetting?(sender: OsKeySender, command: string): Promise<SendResult>;
  /** 적용 전에 설정 명령을 걸러요(Codex: 모델 목록에 없는 모델·그 모델이 안 받는 추론 강도는 빼요). 없으면 그대로 */
  vetSettings?(commands: readonly string[]): Promise<{ keep: string[]; dropped: string[] }>;
}

/** send() 옵션 — 키 옵션(다시 치기면 requireIdle) + 보낸 뒤 입력창 확인(Codex: 비었는지 다시 읽어요) */
export interface SendOptions extends KeyOptions {
  confirm?: boolean;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 보내기 옵션 중 손 뗌 조건(requireIdle·quietSince)만 키 옵션으로 */
function idleOptions(o: SendOptions): KeyOptions {
  return { ...(o.requireIdle ? { requireIdle: true } : {}), ...(o.quietSince !== undefined ? { quietSince: o.quietSince } : {}) };
}

async function ensureActive(id: string): Promise<vscode.Extension<unknown> | undefined> {
  const ext = vscode.extensions.getExtension(id);
  if (ext && !ext.isActive) await ext.activate();
  return ext;
}

function extVersion(id: string): string | undefined {
  const v = vscode.extensions.getExtension(id)?.packageJSON?.version;
  return typeof v === 'string' ? v : undefined;
}

/** Claude: editor.open(sessionId?, prompt?, viewColumn?, groupId?, fullEditor?, {programmatic}) — 번들 2.1.301 */
export class ClaudeAdapter implements AgentAdapter {
  readonly agent = 'claude' as const;
  readonly extensionId = CLAUDE_EXTENSION_ID;
  readonly sendVia = 'osKeys' as const;
  #log: Logger;
  constructor(log: Logger) {
    this.#log = log;
  }
  installed(): boolean {
    return vscode.extensions.getExtension(this.extensionId) !== undefined;
  }
  version(): string | undefined {
    return extVersion(this.extensionId);
  }

  async open(sessionId: string | undefined, fillText: string | undefined): Promise<FillResult> {
    if (sessionId !== undefined && !isSafeSessionId(sessionId)) throw new Error(`invalid session id`);
    await ensureActive(this.extensionId);
    // 번들 2.1.301: honor-preferred-location은 그 세션이 이미 편집기 탭 패널에 있으면 패널을 써요(sidebar가 아님).
    // 탭 라벨로는 세션을 알 수 없어서, Claude 패널 탭이 하나라도 있으면 «어디에 채웠는지 모름»으로 봐요.
    const panelOpen = claudePanelTabOpen();
    try {
      // programmatic 없이 부르면 claudeCode.preferredLocation을 사용자 설정 'panel'로 덮어써요 — 꼭 넣어요
      await vscode.commands.executeCommand(
        'claude-vscode.editor.open',
        sessionId,
        fillText,
        undefined,
        undefined,
        undefined,
        { programmatic: 'honor-preferred-location' },
      );
      return panelOpen ? { filled: true, sendable: false, detail: 'claude panel tab open (target unknown)' } : { filled: true };
    } catch (e) {
      this.#log.warn(`claude-vscode.editor.open failed, falling back to URI: ${e instanceof Error ? e.message : String(e)}`);
      // 대안: URI /open → primaryEditor.open(편집기 탭, fullEditor). 사이드바가 아니라서 OS 키로 보내지 않아요.
      // asExternalUri가 windowId를 붙여서 메인 프로세스가 이 창으로 돌려보내요(URLHandlerRouter).
      const uri = await toThisWindow(vscode.Uri.parse(claudeOpenUri(vscode.env.uriScheme, sessionId, fillText)));
      const ok = await vscode.env.openExternal(uri);
      return { filled: ok, sendable: false, detail: 'uri-fallback (editor tab)' };
    }
  }

  fill(sessionId: string | undefined, text: string): Promise<FillResult> {
    // 사이드바에 이미 있는 세션이면 activateInSidebar(session, prompt)로 입력창만 다시 채워요
    return this.open(sessionId, text);
  }

  async focusInput(): Promise<void> {
    try {
      await vscode.commands.executeCommand('claudeVSCodeSidebarSecondary.focus');
    } catch {
      await vscode.commands.executeCommand('claudeVSCodeSidebar.focus');
    }
  }

  async send(sender: OsKeySender, _pendingText?: string, o: SendOptions = {}): Promise<SendResult> {
    await this.focusInput();
    await sleep(300);
    return sender.enter(idleOptions(o));
  }
}

/** Codex: URI <scheme>://openai.chatgpt/local/<threadId> → 사이드바를 그 스레드로. 새 스레드는 chatgpt.newChat */
export class CodexAdapter implements AgentAdapter {
  readonly agent = 'codex' as const;
  readonly extensionId = CODEX_EXTENSION_ID;
  readonly sendVia = 'osKeys' as const;
  #log: Logger;
  constructor(log: Logger) {
    this.#log = log;
  }
  installed(): boolean {
    return vscode.extensions.getExtension(this.extensionId) !== undefined;
  }
  version(): string | undefined {
    return extVersion(this.extensionId);
  }

  async open(threadId: string | undefined, fillText: string | undefined): Promise<FillResult> {
    await ensureActive(this.extensionId);
    if (threadId === undefined) {
      await vscode.commands.executeCommand('chatgpt.newChat');
    } else {
      // openExternal만 쓰면 메인 프로세스가 마지막 활성 창으로 보내요 — asExternalUri로 windowId를 붙여 이 창으로 돌려받아요
      const uri = await toThisWindow(vscode.Uri.parse(codexThreadUri(vscode.env.uriScheme, threadId)));
      const ok = await vscode.env.openExternal(uri);
      if (!ok) {
        this.#log.warn('codex thread URI not handled, falling back to conversation editor');
        await vscode.commands.executeCommand(
          'vscode.openWith',
          vscode.Uri.parse(codexConversationEditorUri(threadId)),
          'chatgpt.conversationEditor',
        );
      }
    }
    // 프롬프트를 넘기는 공식 경로가 없어요 — send()에서 붙여 넣어요
    return { filled: fillText === undefined, detail: fillText === undefined ? undefined : 'codex-no-fill-path' };
  }

  async fill(): Promise<FillResult> {
    return { filled: false, detail: 'codex-no-fill-path' };
  }

  async focusInput(): Promise<void> {
    await vscode.commands.executeCommand('chatgpt.openSidebar');
  }

  /**
   * 붙여 넣고(pendingText) Enter. confirm이면 보낸 뒤 입력창을 다시 읽어요(2026-12-11, ITEM 1): 비었으면 verified, 글이 남았으면 600ms 뒤
   * Enter 한 번 더, 그래도 남았으면 «채웠지만 안 보냄»(leftInInput — 다시 붙여 넣으면 겹쳐서 Enter만 다시 쳐야 해요).
   * requireIdle이면 붙여 넣기는 사용자가 손을 떼고 있을 때만, Enter는 붙여 넣은 뒤로 입력이 하나도 없을 때만 쳐요(quietSince) —
   * 붙여 넣기 키(^v)도 OS에는 «입력»이라 Enter에 requireIdle(1.5초)을 걸면 우리 키 때문에 멈출 수 있어요.
   */
  async send(sender: OsKeySender, pendingText: string | undefined, o: SendOptions = {}): Promise<SendResult> {
    await this.focusInput();
    await sleep(300);
    let enterOpts: KeyOptions = idleOptions(o);
    if (pendingText !== undefined) {
      const r = await this.#paste(sender, pendingText, idleOptions(o));
      // ^v가 이 창에 갔으면(그 뒤 포커스만 바뀜) 글은 입력창에 있어요 — 다시 붙여 넣지 말고 Enter만
      if (!r.ok) return r.sent ? { ...r, leftInInput: true } : r;
      if (o.requireIdle || o.quietSince !== undefined) enterOpts = { quietSince: r.sentAt };
    }
    const e = await sender.enter(enterOpts);
    if (!e.ok) {
      // Enter가 이 창에 갔어요(그 뒤 포커스만 바뀜) — 보냈어요. 다시 읽기는 포커스가 없어서 못 해요 — «확인 못 함»
      if (e.sent) return { ok: true, detail: e.detail, verified: false };
      // 붙여 넣은 글(또는 이미 채워 둔 글)이 입력창에 남았어요 — 다시 하기는 Enter만(다시 붙여 넣으면 두 번 들어가요)
      return { ...e, leftInInput: true };
    }
    if (!o.confirm) return e;
    await sleep(CODEX_SENT_CHECK_MS);
    // 보낸 뒤 Codex가 포커스를 입력창 밖(대화·멈춤 버튼)으로 옮길 수 있어요 — 다시 읽기·다시 치기 전마다 입력창에 포커스를 줘요
    let c = await this.#readBack(sender);
    if (!c.ok) return { ok: true, detail: e.detail, verified: false };
    if (c.text.trim() === '') return { ok: true, detail: e.detail, verified: true };
    // 붙여 넣은 프롬프트보다 길면 입력창이 아닌 곳(대화 글)을 읽었을 수 있어요 — Enter를 더 치지 않고 «확인 못 함»
    if (pendingText !== undefined && c.text.trim().length > pendingText.trim().length) {
      this.#log.info('codex input box read-back is longer than the pasted prompt — not pressing Enter again (unverified)');
      return { ok: true, detail: e.detail, verified: false };
    }
    this.#log.info('codex prompt still in the input box after Enter — pressing Enter once more');
    await sleep(CODEX_SENT_CHECK_MS);
    await this.focusInput();
    await sleep(300);
    // 다시 치기는 사용자가 손을 떼고 있을 때만(사용자가 쓰는 글을 보내지 않게)
    const again = await sender.enter({ requireIdle: true });
    // 키가 갔으면(sent) 아래 다시 읽기로 확인해요
    if (!again.ok && !again.sent) return { ok: false, detail: `filled but not sent (${again.detail})`, leftInInput: true };
    await sleep(CODEX_SENT_CHECK_MS);
    c = await this.#readBack(sender);
    if (!c.ok) return { ok: true, detail: again.detail, verified: false };
    if (c.text.trim() === '') return { ok: true, detail: again.detail, verified: true };
    return { ok: false, detail: 'filled but not sent (prompt left in the Codex input box)', leftInInput: true };
  }

  /** 입력창에 포커스를 준 뒤 그 글을 읽어요(보낸 뒤 확인) */
  async #readBack(sender: OsKeySender): Promise<{ ok: true; text: string } | { ok: false; detail: string }> {
    await this.focusInput();
    await sleep(300);
    return this.#composerText(sender);
  }

  /**
   * 클립보드로 붙여 넣고 원래 클립보드를 되돌려요(한글 입력기 상태와 상관없이 글자 그대로 들어가요 — SendKeys로 치지 않아요).
   * sentAt = 붙여 넣기 키가 끝난 시각(그 뒤 사용자 입력이 없어야 Enter를 쳐요)
   */
  async #paste(sender: OsKeySender, text: string, o?: KeyOptions): Promise<SendResult & { sentAt: number }> {
    const prev = await vscode.env.clipboard.readText();
    await vscode.env.clipboard.writeText(text);
    try {
      const r = await sender.paste(false, o);
      const sentAt = Date.now();
      if (r.ok) await sleep(400);
      return { ...r, sentAt };
    } finally {
      await sleep(200);
      await vscode.env.clipboard.writeText(prev);
    }
  }

  /** ~/.codex/models_cache.json(CODEX_HOME이 있으면 거기) — Codex 확장·CLI가 받아 둔 모델 목록. 자격증명은 들어 있지 않아요 */
  async vetSettings(commands: readonly string[]): Promise<{ keep: string[]; dropped: string[] }> {
    let catalog;
    try {
      const home = process.env.CODEX_HOME || join(homedir(), '.codex');
      catalog = parseCodexCatalog(JSON.parse(await readFile(join(home, 'models_cache.json'), 'utf8')));
    } catch {
      catalog = undefined; // 없거나 못 읽으면 거르지 않아요(고른 뒤 입력창 확인이 남아요)
    }
    return vetCodexSettingCommands(commands, catalog);
  }

  /**
   * 모델·추론 강도 적용(2026-12-07, 대표 결정 4). Codex 확장에는 이걸 바꾸는 명령·URI·설정이 없어서 입력창 슬래시 메뉴를 키로 골라요
   * (번들 26.1201 실측: 슬래시 제안은 문서 변경마다 다시 계산돼서 붙여 넣기로도 열리고, 맨 처음 항목이 자동으로 골라져 있어요).
   * 1) « /model» 붙여 넣기 → Enter = 하위 메뉴 열기(입력창의 «model»이 지워지고 «/»만 남아요)
   * 2) 검색어(모델 슬러그·추론 강도 키 = 항목 id) 붙여 넣기 → Enter = 맨 위 항목 고르기 → 메뉴가 «/검색어»를 지우고 닫혀요.
   * 앞에 띄어쓰기를 둬요 — 슬래시 제안은 줄 처음이나 공백 뒤의 «/»에서만 열려서, 입력창에 쓰다 만 글이 있어도 열리게요.
   * 메뉴가 안 열리면 Enter가 글을 보낼 수 있어서 키마다 이 창이 전경인지 sender가 확인해요(다른 앱·창이면 안 보내요).
   * 3) 고른 뒤 입력창을 다시 읽어 처음과 같은지 봐요(2026-12-07 검토) — 맞는 항목이 없으면(모델이 안 받는 강도·목록을 아직 못 읽음)
   *    Enter는 메뉴만 닫고 «/검색어»가 남아요. 그러면 처음 글로 되돌리고 실패로 알려요(뒤에 프롬프트를 붙여 보내지 않게).
   */
  async applySetting(sender: OsKeySender, command: string): Promise<SendResult> {
    const pick = parseCodexSettingCommand(command);
    if (!pick) return { ok: false, detail: `invalid codex setting: ${command}` };
    await this.focusInput();
    await sleep(300);
    const before = await this.#composerText(sender);
    if (!before.ok) return { ok: false, detail: `${pick.menu}: ${before.detail}` };
    for (const text of [` /${pick.menu}`, pick.query]) {
      const p = await this.#paste(sender, text);
      if (!p.ok) return { ok: false, detail: `${pick.menu}: ${p.detail}` };
      // 제안 목록이 걸러지고 첫 항목이 강조될 시간
      await sleep(CODEX_MENU_SETTLE_MS);
      const e = await sender.enter();
      if (!e.ok) return { ok: false, detail: `${pick.menu}: ${e.detail}` };
      await sleep(CODEX_MENU_SETTLE_MS);
    }
    const after = await this.#composerText(sender);
    if (!after.ok) return { ok: false, detail: `${pick.menu}: ${after.detail}` };
    if (after.text.trimEnd() !== before.text.trimEnd()) {
      // 메뉴가 아무것도 고르지 않았어요 — 입력창을 처음 글로 되돌려요
      const restored = await this.#replaceComposer(sender, before.text);
      this.#log.warn(`codex ${pick.menu} ${pick.query}: no matching menu item; composer ${restored.ok ? 'restored' : `not restored (${restored.detail})`}`);
      return { ok: false, detail: `${pick.menu} ${pick.query}: no matching item in the Codex menu` };
    }
    return { ok: true, detail: `${pick.menu} ${pick.query}` };
  }

  /**
   * 입력창 글 읽기 — 전부 고르기·복사(클립보드로) 뒤 커서를 끝으로. 빈 입력창은 복사해도 클립보드가 그대로라 표시 글로 알아봐요.
   * 사용자 클립보드는 되돌려요.
   */
  async #composerText(sender: OsKeySender): Promise<{ ok: true; text: string } | { ok: false; detail: string }> {
    const prev = await vscode.env.clipboard.readText();
    const mark = `\u0000mk42-composer-${Date.now()}`;
    await vscode.env.clipboard.writeText(mark);
    try {
      const r = await sender.keys('^a^c^{END}');
      if (!r.ok) return { ok: false, detail: r.detail ?? 'copy failed' };
      await sleep(COMPOSER_COPY_SETTLE_MS);
      const got = await vscode.env.clipboard.readText();
      return { ok: true, text: got === mark ? '' : got };
    } finally {
      await vscode.env.clipboard.writeText(prev);
    }
  }

  /** 입력창 글을 통째로 바꿔요(빈 글이면 지우기만) */
  async #replaceComposer(sender: OsKeySender, text: string): Promise<SendResult> {
    if (text === '') return sender.keys('^a{DEL}');
    const prev = await vscode.env.clipboard.readText();
    await vscode.env.clipboard.writeText(text);
    try {
      const r = await sender.keys('^a^v');
      if (r.ok) await sleep(400);
      return r;
    } finally {
      await sleep(200);
      await vscode.env.clipboard.writeText(prev);
    }
  }
}

/** Codex 슬래시 메뉴가 걸러지고 하위 메뉴가 열릴 시간(붙여 넣기 → Enter 사이, 고른 뒤) */
const CODEX_MENU_SETTLE_MS = 700;
/** 복사(^c) 뒤 클립보드에 내려앉을 시간 */
const COMPOSER_COPY_SETTLE_MS = 150;
/** 프롬프트를 보낸 뒤 입력창을 다시 읽기 전(보내면 입력창이 비어요) */
const CODEX_SENT_CHECK_MS = 600;

/**
 * Antigravity(Google, Gemini) 확장 명령 — 번들 1.14.0. openConversation·addContext·triggerSend는 package.json에 없는 숨은 명령이라
 * 쓰기 전에 getCommands(true)로 있는지 보고, 없으면 «antigravity-no-<명령>»으로 물러나요.
 * 확장이 activate()에서 내보내는 {csrfToken, port}는 쓰지 않아요(AGENTS.md §5.11 — 토큰은 읽지 않아요). hub RPC·agy 실행도 없어요.
 */
export const ANTIGRAVITY_COMMANDS = {
  /** (workspaceUri?: string) → 새 대화 */
  newConversation: 'antigravity.startNewConversation',
  /** (cascadeId?: string, path?: string) → 보기에 포커스 + 그 대화 열기(숨은 명령) */
  openConversation: 'antigravity.openConversation',
  /** (...items) → 입력창에 넣기 — 문자열은 글로 들어가요. 확장 안에서 500ms 간격으로 10번까지 다시 해 봐요(숨은 명령) */
  addContext: 'antigravity.addContext',
  /** () → 입력창 내용을 보내요(숨은 명령) */
  triggerSend: 'antigravity.triggerSend',
  /** ('focus') → 입력창에 포커스 */
  toggleChatFocus: 'antigravity.toggleChatFocus',
  /** 보기 antigravity.panel의 자동 포커스 명령 */
  panelFocus: 'antigravity.panel.focus',
} as const;

/** 이 창이 든 세션의 패널만 보여 줄 때 부르는 명령(세션 탭의 «열기») — claude-vscode.sidebar.open은 사용자 설정을 바꿔서 쓰지 않아요 */
export const PANEL_FOCUS_COMMANDS: Record<AgentKind, string> = {
  claude: 'claudeVSCodeSidebarSecondary.focus',
  codex: 'chatgpt.openSidebar',
  antigravity: ANTIGRAVITY_COMMANDS.panelFocus,
};

/** 대화를 연 뒤 입력창에 넣기 전 잠깐(웹뷰가 그 대화로 바뀌는 시간). addContext가 따로 다시 해 봐서 짧아도 돼요 */
const ANTIGRAVITY_OPEN_SETTLE_MS = 800;

export interface AntigravityAdapterOptions {
  /** 새 대화의 작업 영역 폴더(이 창 폴더). 없으면 첫 작업 영역 폴더 */
  folder?: () => string | undefined;
  /** 시험에서 줄여요 */
  settleMs?: number;
  /** 대화를 열기 직전에 불러요(패널을 보조 사이드바로 다시 맞추기 — 열린 뒤 옮기면 웹뷰가 다시 만들어져요). 실패해도 열어요 */
  beforeOpen?: () => Promise<unknown>;
}

/** Antigravity: 명령만으로 열기·채우기·보내기(OS 키·클립보드 없음) */
export class AntigravityAdapter implements AgentAdapter {
  readonly agent = 'antigravity' as const;
  readonly extensionId = ANTIGRAVITY_EXTENSION_ID;
  readonly sendVia = 'command' as const;
  #log: Logger;
  #folder: () => string | undefined;
  #settleMs: number;
  #beforeOpen: (() => Promise<unknown>) | undefined;
  constructor(log: Logger, o: AntigravityAdapterOptions = {}) {
    this.#log = log;
    this.#folder = o.folder ?? (() => undefined);
    this.#settleMs = o.settleMs ?? ANTIGRAVITY_OPEN_SETTLE_MS;
    this.#beforeOpen = o.beforeOpen;
  }
  installed(): boolean {
    return vscode.extensions.getExtension(this.extensionId) !== undefined;
  }
  version(): string | undefined {
    return extVersion(this.extensionId);
  }

  /** 숨은 명령은 판마다 없어질 수 있어요 — 부르기 전에 있는지 봐요 */
  async #has(command: string): Promise<boolean> {
    try {
      return (await vscode.commands.getCommands(true)).includes(command);
    } catch {
      return false;
    }
  }

  #workspaceUri(): string | undefined {
    const folder = this.#folder();
    if (folder) return vscode.Uri.file(folder).toString();
    return vscode.workspace.workspaceFolders?.find((f) => f.uri.scheme === 'file')?.uri.toString();
  }

  async open(sessionId: string | undefined, fillText: string | undefined): Promise<FillResult> {
    if (sessionId !== undefined && !isSafeSessionId(sessionId)) throw new Error(`invalid session id`);
    await ensureActive(this.extensionId);
    try {
      await this.#beforeOpen?.();
    } catch (e) {
      this.#log.warn(`antigravity beforeOpen failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (sessionId === undefined) {
      if (!(await this.#has(ANTIGRAVITY_COMMANDS.newConversation))) return { filled: false, opened: false, detail: 'antigravity-no-startNewConversation' };
      const ws = this.#workspaceUri();
      await vscode.commands.executeCommand(ANTIGRAVITY_COMMANDS.newConversation, ...(ws ? [ws] : []));
    } else {
      if (!(await this.#has(ANTIGRAVITY_COMMANDS.openConversation))) return { filled: false, opened: false, detail: 'antigravity-no-openConversation' };
      await vscode.commands.executeCommand(ANTIGRAVITY_COMMANDS.openConversation, sessionId);
    }
    if (fillText === undefined) return { filled: true };
    await sleep(this.#settleMs);
    return this.fill(sessionId, fillText);
  }

  /** 지금 보이는 대화의 입력창에 넣어요(addContext는 그 웹뷰 입력창으로만 가요 — 그래서 그대로 보낼 수 있어요) */
  async fill(_sessionId: string | undefined, text: string): Promise<FillResult> {
    if (!(await this.#has(ANTIGRAVITY_COMMANDS.addContext))) return { filled: false, detail: 'antigravity-no-addContext' };
    try {
      await vscode.commands.executeCommand(ANTIGRAVITY_COMMANDS.addContext, text);
    } catch (e) {
      this.#log.warn(`antigravity.addContext failed: ${e instanceof Error ? e.message : String(e)}`);
      return { filled: false, detail: 'antigravity-addContext-failed' };
    }
    return { filled: true, sendable: true };
  }

  async focusInput(): Promise<void> {
    if (await this.#has(ANTIGRAVITY_COMMANDS.toggleChatFocus)) {
      try {
        await vscode.commands.executeCommand(ANTIGRAVITY_COMMANDS.toggleChatFocus, 'focus');
        return;
      } catch {
        // 아래 보기 포커스로
      }
    }
    await vscode.commands.executeCommand(ANTIGRAVITY_COMMANDS.panelFocus).then(undefined, () => {});
  }

  /** 명령으로 보내요 — sender(OS 키)는 쓰지 않아요. pendingText가 있으면 먼저 넣어요 */
  async send(_sender: OsKeySender, pendingText: string | undefined): Promise<SendResult> {
    if (pendingText !== undefined) {
      const f = await this.fill(undefined, pendingText);
      if (!f.filled) return { ok: false, detail: f.detail ?? 'not filled' };
    }
    if (!(await this.#has(ANTIGRAVITY_COMMANDS.triggerSend))) return { ok: false, detail: 'antigravity-no-triggerSend' };
    try {
      await vscode.commands.executeCommand(ANTIGRAVITY_COMMANDS.triggerSend);
    } catch (e) {
      return { ok: false, detail: `antigravity.triggerSend failed: ${e instanceof Error ? e.message : String(e)}` };
    }
    return { ok: true, detail: 'triggerSend' };
  }
}

export function createAdapters(
  log: Logger,
  o: { folder?: () => string | undefined; beforeAntigravityOpen?: () => Promise<unknown> } = {},
): Record<AgentKind, AgentAdapter> {
  return {
    claude: new ClaudeAdapter(log),
    codex: new CodexAdapter(log),
    antigravity: new AntigravityAdapter(log, { folder: o.folder, beforeOpen: o.beforeAntigravityOpen }),
  };
}

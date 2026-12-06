// 에이전트 창 레이아웃: 에이전트 패널(보조 사이드바)이 창을 꽉 채우게. `maximizedInWorkspace`는 처음 한 번만 적용되고, 활동 막대를
// 누르거나 편집기를 열면 최대화가 풀린 채 다음 실행에도 그대로 복원돼요(2026-10-26 사용자 보고). 그래서 창이 뜰 때와 편집기가 모두
// 닫힐 때 `workbench.action.maximizeAuxiliaryBar`(켜기만 하는 명령, 여러 번 불러도 같음)를 불러요. 상태 표시줄 단추도 같은 명령이에요.
//
// Antigravity 확장은 보조 사이드바 컨테이너가 없어서(활동 막대의 antigravity-sidebar = 왼쪽) 패널(antigravity.panel)을 Mark42가 만든
// 보조 사이드바 컨테이너(mark42-antigravity, package.json)로 옮겨요 — 내장 명령 vscode.moveViews. 앱을 다시 빌드하지 않아도 돼요.
// 예전에는 프로필마다 한 번만 옮겼는데(globalState 표시), 옮긴 자리가 사라져도 다시 옮기지 않아 패널이 왼쪽에 남았어요(2026-12-06 사용자 보고):
//  - 에이전트 확장 업데이트 적용(확장 다시 시작)·실행 중 설치·사용 안 함 → 보기 등록이 풀릴 때 VS Code가 옮긴 자리 기록을 지워요
//  - «보기 위치 초기화», 동시에 뜬 다른 창의 오래된 기록 저장, 명령이 조용히 아무것도 안 한 경우
// 그래서 이제는 표시 없이 매번 다시 옮겨요(«다시 맞추기»): Antigravity 역할 창이 뜰 때(STARTUP_DELAY_MS 뒤), 이 창에 Antigravity 확장이
// 새로 생기거나 판이 바뀔 때(잠깐 기다렸다가), 역할이 나중에 정해질 때(신뢰 허용), 설정을 다시 켤 때, 마지막 편집기 탭이 닫힐 때 —
// 이 경우들은 편집기 탭이 열려 있으면 건너뛰어요(옮기기 명령이 보조 사이드바를 열고 포커스를 가져가요). 대화를 열기 직전에는 탭이 있어도 해요.
// 이미 그 컨테이너에 있으면 VS Code의 moveViewsToContainer는 아무것도 하지 않아요(from === to — 저장·이벤트 없음). 명령은 그 컨테이너를
// 열어(포커스) 줘서, 최대화가 내장 «채팅» 대신 Antigravity를 키워요. 확장 API로는 지금 위치를 읽을 수 없어 매번 다시 맞추는 게 가장 튼튼해요.
// 왼쪽에 두고 싶으면 사용자 설정 mark42.antigravity.panelInSecondarySidebar = false(끄면 Mark42가 패널을 건드리지 않아요).
import * as vscode from 'vscode';
import { ANTIGRAVITY_EXTENSION_ID } from './lib/role.ts';
import type { Logger } from './log.ts';

export const MAXIMIZE_AUX_COMMAND = 'workbench.action.maximizeAuxiliaryBar';
/** 보기를 다른 컨테이너로 옮기는 내장 명령({viewIds, destinationId}) — 옮긴 뒤(이미 거기 있어도) 그 컨테이너를 열어요 */
export const MOVE_VIEWS_COMMAND = 'vscode.moveViews';
export const ANTIGRAVITY_PANEL_VIEW = 'antigravity.panel';
/** package.json viewsContainers.secondarySidebar의 mark42-antigravity → 작업대 컨테이너 ID */
export const ANTIGRAVITY_CONTAINER = 'workbench.view.extension.mark42-antigravity';
/** 패널을 Mark42 보조 사이드바 컨테이너에 둘지(사용자 설정, 기본 true). `mark42.` 아래 키 */
export const ANTIGRAVITY_PANEL_SETTING = 'antigravity.panelInSecondarySidebar';
/**
 * 예전 «프로필마다 한 번» 표시 — 더는 읽지 않지만 true로 둬요: user-data를 같이 쓰는 옛 Mk42 판이 이 표시가 없으면 패널을 다시 옮겨
 * 사용자 설정(끄기)과 다투지 않게
 */
export const LEGACY_ANTIGRAVITY_MOVED_KEY = 'mark42.layout.antigravityPanelMoved';

/** 창이 복원을 끝낼 시간 — 그 전에 부르면 복원된 레이아웃이 덮어써요 */
export const STARTUP_DELAY_MS = 1500;
/** 확장이 새로 생긴 뒤 보기가 자리 잡을 시간(여러 번 바뀌면 마지막 뒤 한 번) */
export const EXTENSION_SETTLE_MS = 500;

export async function maximizeAgentPanel(): Promise<void> {
  try {
    await vscode.commands.executeCommand(MAXIMIZE_AUX_COMMAND);
  } catch {
    // 이 명령이 없는 버전
  }
}

export function anyTabs(): boolean {
  return vscode.window.tabGroups.all.some((g) => g.tabs.length > 0);
}

/** 사용자 설정 mark42.antigravity.panelInSecondarySidebar(없으면 true) */
export function antigravityPanelPlacementEnabled(): boolean {
  return vscode.workspace.getConfiguration('mark42').get<boolean>(ANTIGRAVITY_PANEL_SETTING) !== false;
}

function antigravityVersion(): string | undefined {
  const ext = vscode.extensions.getExtension(ANTIGRAVITY_EXTENSION_ID);
  if (!ext) return undefined;
  const v = (ext.packageJSON as { version?: unknown } | undefined)?.version;
  return typeof v === 'string' ? v : '?';
}

export interface AntigravityPanelPlacerOptions {
  /** 이 창이 Antigravity 역할 창인지(부를 때마다 봐요 — 역할이 나중에 정해질 수 있어요) */
  isAntigravityWindow: () => boolean;
  /** 설정이 켜져 있는지(기본: {@link antigravityPanelPlacementEnabled}) */
  enabled?: () => boolean;
  log?: Pick<Logger, 'info' | 'warn'>;
  /** 확장이 새로 생긴 뒤 기다릴 시간(시험에서 줄여요) */
  settleMs?: number;
}

export interface ReassertOptions {
  /** 옮긴 뒤 편집기 탭이 하나도 없으면 보조 사이드바를 최대화 */
  maximize?: boolean;
  /**
   * 편집기 탭이 있어도 옮겨요(대화를 열기 직전 — 어차피 Antigravity가 패널에 포커스를 줘요). 기본은 탭이 있으면 건너뛰어요:
   * 옮기기 명령은 이미 제자리여도 보조 사이드바를 열고 포커스를 가져가서, 편집 중인 사용자의 포커스를 빼앗지 않게 해요.
   * 건너뛴 자리는 마지막 탭이 닫힐 때(watchAgentLayout) 또는 대화를 열 때 다시 맞춰요
   */
  force?: boolean;
}

/**
 * Antigravity 패널을 Mark42 보조 사이드바 컨테이너에 «다시 맞추기». 표시를 남기지 않고 부를 때마다 옮겨요(이미 있으면 VS Code가 아무것도
 * 안 해요). 동시에 여러 번 부르면 줄을 세우고, 아직 시작하지 않은 차례는 하나로 합쳐요. 실패해도 던지지 않아요(경고는 한 번만).
 * 이 창에 Antigravity 확장이 새로 생기거나 판이 바뀌면(vscode.extensions.onDidChange, 매번) 잠깐 뒤 다시 맞추고, 설정을 다시 켜도 그래요.
 */
export class AntigravityPanelPlacer implements vscode.Disposable {
  #o: AntigravityPanelPlacerOptions;
  #enabled: () => boolean;
  #settleMs: number;
  #tail: Promise<unknown> = Promise.resolve();
  #waiting: Promise<boolean> | undefined;
  /** 기다리는 차례에 force 요청이 합쳐졌는지 */
  #waitingForce = false;
  #warned = false;
  #seenVersion: string | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #subs: vscode.Disposable[] = [];
  #disposed = false;

  constructor(o: AntigravityPanelPlacerOptions) {
    this.#o = o;
    this.#enabled = o.enabled ?? antigravityPanelPlacementEnabled;
    this.#settleMs = o.settleMs ?? EXTENSION_SETTLE_MS;
    this.#seenVersion = antigravityVersion();
    this.#subs.push(
      vscode.extensions.onDidChange(() => {
        const v = antigravityVersion();
        const appeared = v !== undefined && v !== this.#seenVersion;
        this.#seenVersion = v;
        if (appeared) this.#schedule('extension');
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration(`mark42.${ANTIGRAVITY_PANEL_SETTING}`) && this.#enabled()) void this.reassert('setting', { maximize: true });
      }),
    );
  }

  /** 지금 다시 맞춰요. 실제로 옮기기 명령을 불렀으면(성공) true */
  reassert(reason: string, opts: ReassertOptions = {}): Promise<boolean> {
    if (this.#disposed) return Promise.resolve(false);
    if (opts.force) this.#waitingForce = true;
    const run = this.#waiting ?? this.#enqueue(reason);
    if (!opts.maximize) return run;
    return run.then(async (moved) => {
      if (moved && !this.#disposed && !anyTabs()) await maximizeAgentPanel();
      return moved;
    });
  }

  #enqueue(reason: string): Promise<boolean> {
    const p = this.#tail.then(() => {
      const force = this.#waitingForce;
      this.#waitingForce = false;
      this.#waiting = undefined;
      return this.#move(reason, force);
    });
    this.#waiting = p;
    this.#tail = p.catch(() => undefined);
    return p;
  }

  #schedule(reason: string): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.reassert(reason, { maximize: true });
    }, this.#settleMs);
  }

  async #move(reason: string, force: boolean): Promise<boolean> {
    if (this.#disposed || !this.#o.isAntigravityWindow() || !this.#enabled()) return false;
    if (!vscode.extensions.getExtension(ANTIGRAVITY_EXTENSION_ID)) return false;
    if (!force && anyTabs()) return false; // 편집 중 — 포커스를 빼앗지 않아요(마지막 탭이 닫히거나 대화를 열 때 다시)
    try {
      await vscode.commands.executeCommand(MOVE_VIEWS_COMMAND, { viewIds: [ANTIGRAVITY_PANEL_VIEW], destinationId: ANTIGRAVITY_CONTAINER });
    } catch (e) {
      if (!this.#warned) {
        this.#warned = true;
        this.#o.log?.warn(`antigravity panel not placed (${reason}): ${e instanceof Error ? e.message : String(e)}`);
      }
      return false;
    }
    this.#o.log?.info(`antigravity panel placed in the Mark42 secondary sidebar container (${reason})`);
    return true;
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#timer) clearTimeout(this.#timer);
    for (const s of this.#subs) s.dispose();
    this.#subs = [];
  }
}

/**
 * 에이전트 역할 창이면(`isAgent()`가 true): 뜬 뒤 {@link STARTUP_DELAY_MS}에 편집기가 없으면 최대화, 그 뒤 탭이 닫혀 편집기가
 * 하나도 없게 되면 최대화. 편집기를 여는 것은 막지 않아요(사용자가 연 파일).
 * `prepare`는 최대화 전마다(뜰 때·마지막 탭이 닫힐 때) 불러요(Antigravity 패널 다시 맞추기 — 실패해도 최대화는 해요).
 */
export function watchAgentLayout(isAgent: () => boolean, delayMs = STARTUP_DELAY_MS, prepare?: () => Promise<unknown>): vscode.Disposable {
  const timer = setTimeout(() => {
    if (!isAgent()) return;
    void (async () => {
      try {
        await prepare?.();
      } catch {
        // 옮기기 실패는 최대화를 막지 않아요
      }
      if (!anyTabs()) await maximizeAgentPanel();
    })();
  }, delayMs);
  const sub = vscode.window.tabGroups.onDidChangeTabs((e) => {
    if (!(e.closed.length > 0 && isAgent() && !anyTabs())) return;
    void (async () => {
      try {
        await prepare?.();
      } catch {
        // 옮기기 실패는 최대화를 막지 않아요
      }
      if (!anyTabs()) await maximizeAgentPanel();
    })();
  });
  return {
    dispose: () => {
      clearTimeout(timer);
      sub.dispose();
    },
  };
}

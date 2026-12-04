// 에이전트 창 레이아웃: 에이전트 패널(보조 사이드바)이 창을 꽉 채우게. `maximizedInWorkspace`는 처음 한 번만 적용되고, 활동 막대를
// 누르거나 편집기를 열면 최대화가 풀린 채 다음 실행에도 그대로 복원돼요(2026-10-26 사용자 보고). 그래서 창이 뜰 때와 편집기가 모두
// 닫힐 때 `workbench.action.maximizeAuxiliaryBar`(켜기만 하는 명령, 여러 번 불러도 같음)를 불러요. 상태 표시줄 단추도 같은 명령이에요.
//
// Antigravity 확장은 보조 사이드바 컨테이너가 없어서(활동 막대의 antigravity-sidebar) 패널(antigravity.panel)을 Mark42가 만든
// 보조 사이드바 컨테이너(mark42-antigravity, package.json)로 옮겨요 — 내장 명령 vscode.moveViews(프로필마다 저장돼요). 프로필마다 한 번만
// 해요(globalState 표시): 사용자가 나중에 되돌려 놓으면 그대로 둬요. 앱을 다시 빌드하지 않아도 돼요.
import * as vscode from 'vscode';
import { ANTIGRAVITY_EXTENSION_ID } from './lib/role.ts';
import type { Logger } from './log.ts';

export const MAXIMIZE_AUX_COMMAND = 'workbench.action.maximizeAuxiliaryBar';
/** 보기를 다른 컨테이너로 옮기는 내장 명령({viewIds, destinationId}) — 옮긴 뒤 그 컨테이너를 열어요 */
export const MOVE_VIEWS_COMMAND = 'vscode.moveViews';
export const ANTIGRAVITY_PANEL_VIEW = 'antigravity.panel';
/** package.json viewsContainers.secondarySidebar의 mark42-antigravity → 작업대 컨테이너 ID */
export const ANTIGRAVITY_CONTAINER = 'workbench.view.extension.mark42-antigravity';
/** 이 프로필에서 패널을 한 번 옮겼다는 표시(globalState — 프로필마다 따로예요) */
export const ANTIGRAVITY_MOVED_KEY = 'mark42.layout.antigravityPanelMoved';

interface FlagStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void>;
}

/**
 * Antigravity 창: 패널을 Mark42 보조 사이드바 컨테이너로 옮겨요(프로필마다 한 번). 확장이 없으면(아직 안 깔림) 건너뛰어요 — 다음에 다시 봐요.
 * 옮겼으면 true. 명령이 없거나 실패하면 표시를 남기지 않아요(다음 창에서 다시 해 봐요).
 */
export async function moveAntigravityPanelOnce(state: FlagStore, log?: Pick<Logger, 'info' | 'warn'>): Promise<boolean> {
  if (state.get<boolean>(ANTIGRAVITY_MOVED_KEY) === true) return false;
  if (!vscode.extensions.getExtension(ANTIGRAVITY_EXTENSION_ID)) return false;
  try {
    await vscode.commands.executeCommand(MOVE_VIEWS_COMMAND, { viewIds: [ANTIGRAVITY_PANEL_VIEW], destinationId: ANTIGRAVITY_CONTAINER });
  } catch (e) {
    log?.warn(`antigravity panel not moved: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
  await state.update(ANTIGRAVITY_MOVED_KEY, true);
  log?.info('antigravity panel moved to the Mark42 secondary sidebar container');
  return true;
}

/** 창이 복원을 끝낼 시간 — 그 전에 부르면 복원된 레이아웃이 덮어써요 */
export const STARTUP_DELAY_MS = 1500;

export async function maximizeAgentPanel(): Promise<void> {
  try {
    await vscode.commands.executeCommand(MAXIMIZE_AUX_COMMAND);
  } catch {
    // 이 명령이 없는 버전
  }
}

function anyTabs(): boolean {
  return vscode.window.tabGroups.all.some((g) => g.tabs.length > 0);
}

/**
 * 에이전트 역할 창이면(`isAgent()`가 true): 뜬 뒤 {@link STARTUP_DELAY_MS}에 편집기가 없으면 최대화, 그 뒤 탭이 닫혀 편집기가
 * 하나도 없게 되면 최대화. 편집기를 여는 것은 막지 않아요(사용자가 연 파일).
 * `prepare`는 처음 최대화 전에 한 번 불러요(Antigravity 패널 옮기기 — 실패해도 최대화는 해요).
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
    if (e.closed.length > 0 && isAgent() && !anyTabs()) void maximizeAgentPanel();
  });
  return {
    dispose: () => {
      clearTimeout(timer);
      sub.dispose();
    },
  };
}

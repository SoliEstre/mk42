// Constellation 보드 탭 — Code-OSS 통합 브라우저(최상위 WebContentsView)로 열어요. 웹뷰 iframe이 아니라서 보드의 SameSite=Strict
// 운영자 쿠키가 1st-party로 붙고 /ws Origin 검사도 통과해요. 통합 브라우저 명령이 없으면(옛 빌드) 시스템 브라우저로 열어요.
// 자동 로그인 없음 — 로그인 화면을 그대로 보여요. 주소는 모델의 origin만(경로·질의·키를 붙이지 않아요).
import * as vscode from 'vscode';
import { BROWSER_OPEN_COMMAND, boardOrigin, browserOpenArgs, targetPickItem, type OpenableTarget } from '../lib/egFormat.ts';
import type { Translate } from '../lib/l10n.ts';
import type { Logger } from '../log.ts';

/** 보드 하나를 열어요 — 통합 브라우저(같은 보드 탭은 '/**' 필터로 다시 써요) 또는 시스템 브라우저 */
export async function openBoardTarget(target: OpenableTarget, log?: Logger): Promise<'browser' | 'external'> {
  const origin = boardOrigin(target.origin);
  if (!origin || target.openable !== true) throw new Error('board target not openable');
  const commands = await vscode.commands.getCommands(true);
  if (commands.includes(BROWSER_OPEN_COMMAND)) {
    try {
      await vscode.commands.executeCommand(BROWSER_OPEN_COMMAND, browserOpenArgs(origin));
      return 'browser';
    } catch (e) {
      // 내부 명령이라 판이 바뀌면 모양이 달라질 수 있어요 — 시스템 브라우저로 물러나요
      log?.warn(`integrated browser failed, opening externally: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  await vscode.env.openExternal(vscode.Uri.parse(`${origin}/`));
  return 'external';
}

/** 열 보드 고르기 — 하나면 그것, 여럿이면 QuickPick(직접 운영 먼저), 없으면 undefined */
export async function chooseBoardTarget(targets: readonly OpenableTarget[], t: Translate): Promise<OpenableTarget | undefined> {
  if (targets.length === 0) return undefined;
  if (targets.length === 1) return targets[0];
  const items = targets.map((target) => ({ ...targetPickItem(target, t), target }));
  const picked = await vscode.window.showQuickPick(items, { placeHolder: t('Choose a board to open'), matchOnDescription: true });
  return picked?.target;
}

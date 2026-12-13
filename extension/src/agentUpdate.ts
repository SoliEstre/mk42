// 에이전트 창의 «업데이트 확인·적용» 단추(에이전트 패널 제목줄, 최대화 단추 옆). 이 창의 에이전트 확장(Claude Code·Codex·Antigravity)이 실행 중인
// 버전보다 높은 버전이 확장 폴더에 깔려 있으면 «업데이트 적용»으로 바뀌어요. 아니면 누르면 데몬에 지금 확인을 맡기고
// (extensions.checkUpdates — 갤러리 판을 데몬이 검증해서 깔아요), 새 버전이 깔리면 적용할지 물어요.
// 적용: 밖(CLI·데몬)에서 깐 새 버전은 «확장 다시 로드»(restartExtensionHost)로는 안 바뀌어요(확장 목록을 다시 읽지 않아요) — Mk42 패치의
// `mark42.extensions.restartUpdated`(VS Code «확장 다시 시작»과 같은 길)로, 그 명령이 없거나 바꿀 게 없다고 하면 창 다시 로드로.
// 검증: 데몬은 갤러리 판을 공식 판의 기준 해시와 대조해 같을 때만 깔아요. 대조하지 못한 새 버전은 단추가 «검증 안 된 새 버전»
// (`$(warning)`)으로 바뀌고, 누르면 면책 문구와 함께 위험을 감수하고 깔지 묻고, 다르면 막아요.
// 공식 VSIX 길(«VSIX에서 직접 설치…»·«공식 빌드 받기…»·명령 팔레트): 사용자의 에이전트에게 줄 프롬프트를 복사해 주고(게시자의 공식
// 페이지에서 VSIX를 받아 «내려받기» 폴더에 두게), 사용자가 고른 파일을 데몬이 검증해 깔아요(extensions.installVsix — 같으면 깔고,
// 다르면 막고, 기준이 없으면 면책 확인). 옛 데몬(그 메서드 없음)이면 앱의 검증 없는 VSIX 설치로 물러서요.
// 데몬이 권하면(userVsix — 공개판 Codex) 갤러리에 판이 없을 때·공식 목록에 더 새 판이 있을 때 먼저 알려요. Open VSX에 정식판이 없으면
// (시험판만 — 2026-12 Codex) 첫 실행(확장 없음)에는 창이 열릴 때, 깔린 뒤에는 «업데이트 확인» 때 공식 VSIX 길을 권해요.
import { promises as fsp } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import * as vscode from 'vscode';
import {
  AGENT_EXTENSION_IDS,
  ErrorCode,
  type AgentExtensionUpdate,
  type DaemonApi,
  type ExtensionReferenceVia,
  type UserVsixOffer,
  type WindowRole,
} from '@mark42/protocol';
import { localTargetPlatform, officialVsixPrompt, promptVersion } from './lib/agentVsixPrompt.ts';
import { compareVersions, newestVersion } from './lib/extVersions.ts';
import type { Logger } from './log.ts';

export const UPDATE_READY_CONTEXT = 'mark42.agentUpdateReady';
/** 데몬이 검증하지 못한 새 버전이 사용자 확인을 기다려요 */
export const UPDATE_UNVERIFIED_CONTEXT = 'mark42.agentUpdateUnverified';
export const AGENT_WINDOW_CONTEXT = 'mark42.agentWindow';
export const AGENT_UPDATE_CHECK_COMMAND = 'mark42.agentUpdate.check';
export const AGENT_UPDATE_APPLY_COMMAND = 'mark42.agentUpdate.apply';
export const AGENT_UPDATE_UNVERIFIED_COMMAND = 'mark42.agentUpdate.unverified';
/** 업데이트와 따로 있는 «확장 다시 로드» 단추(2026-11-02 사용자 요청 — 둘을 나눠 줘) */
export const AGENT_RELOAD_COMMAND = 'mark42.agentUpdate.reload';
/** Mk42 패치(2026-11-02~): 보기 제목줄 단추 왼쪽 글자(에이전트 확장 버전) */
export const SET_TITLE_LABEL_COMMAND = 'mark42.views.setTitleLabel';
/** Mk42 패치(2026-10-30~): 밖에서 깐 새 버전으로 확장을 다시 시작해요. 다시 시작한 확장 수 */
export const RESTART_UPDATED_COMMAND = 'mark42.extensions.restartUpdated';
/** 공식 VSIX 길(프롬프트 복사 → 파일 고르기 → 데몬 검증 설치) — 어느 Mark42 창에서든(명령 팔레트) */
export const AGENT_UPDATE_FROM_VSIX_COMMAND = 'mark42.agentUpdate.installFromVsix';
/** 앱의 VSIX 설치(검증 없음) — 옛 데몬일 때만, 고른 파일 그대로 */
const INSTALL_FROM_VSIX_APP_COMMAND = 'workbench.extensions.command.installFromVSIX';

type AgentInfo = { id: string; name: string; views: readonly string[] };
const AGENTS: Partial<Record<WindowRole, { id: string; name: string; views: readonly string[] }>> = {
  'agent-claude': { id: 'anthropic.claude-code', name: 'Claude Code', views: ['claudeVSCodeSidebarSecondary', 'claudeVSCodeSidebar'] },
  'agent-codex': { id: 'openai.chatgpt', name: 'Codex', views: ['chatgpt.sidebarSecondaryView', 'chatgpt.sidebarView'] },
  // 보기 하나(antigravity.panel) — Mark42 컨테이너로 옮겨도 보기 ID는 같아요
  'agent-antigravity': { id: AGENT_EXTENSION_IDS.antigravity, name: 'Antigravity', views: ['antigravity.panel'] },
};

/** 검증 설명 — verified는 기준의 출처(by: 공식 판·공식 해시 목록·둘 다)에 따라 달라요. 출처를 모르면(옛 데몬) 공식 판 문구 */
function verificationLabel(v: string, by?: ExtensionReferenceVia): string | undefined {
  switch (v) {
    case 'verified':
      if (by === 'hashList') return vscode.l10n.t('Verified against the official hash list');
      if (by === 'both') return vscode.l10n.t('Verified against the official build and the official hash list');
      return vscode.l10n.t('Verified against the official build');
    case 'unverified':
      return vscode.l10n.t('Not verified against the official build');
    case 'mismatch':
      return vscode.l10n.t('Differs from the official build — it may have been tampered with');
    case 'marketplace':
      return vscode.l10n.t('Downloaded from a trusted source');
    default:
      return undefined;
  }
}

/** Codex VSIX 받기(약 600MB)·설치까지 기다려요 */
const CHECK_TIMEOUT_MS = 20 * 60_000;
const POLL_MS = 15 * 60_000;
const FOCUS_THROTTLE_MS = 60_000;

// 단추 이름 — 언어 번들이 정해진 뒤(활성화 때) 읽도록 함수로 둬요
const APPLY = (): string => vscode.l10n.t('Apply update');
const RELOAD = (): string => vscode.l10n.t('Reload');
const INSTALL_ANYWAY = (): string => vscode.l10n.t('Install at my own risk');
const FROM_VSIX = (): string => vscode.l10n.t('Install from VSIX directly…');
const RETRY = (): string => vscode.l10n.t('Retry');
const GET_OFFICIAL = (): string => vscode.l10n.t('Get the official build…');
const COPY_PROMPT = (): string => vscode.l10n.t('Copy a prompt for my agent');
const CHOOSE_VSIX = (): string => vscode.l10n.t('Choose the VSIX file…');
const NOT_NOW = (): string => vscode.l10n.t('Not now');

/** 데몬이 공식 VSIX 길을 권한 까닭(모달 본문 첫 줄) */
function offerReasonText(o: UserVsixOffer, name: string, latest: string | undefined): string | undefined {
  switch (o.reason) {
    case 'no-gallery-build':
      return vscode.l10n.t('{0} is not available from Open VSX for this PC ({1}) yet.', name, o.targetPlatform);
    case 'gallery-behind':
      if (!o.version) return undefined;
      // 갤러리 판을 모르면(갤러리에 이 PC용 정식판이 없다고 확인됨) 깔린 판을 «Open VSX 판» 으로 쓰지 않아요
      return latest
        ? vscode.l10n.t('A newer official version ({0}) exists than the one on Open VSX ({1}).', o.version, latest)
        : vscode.l10n.t('A newer official version ({0}) exists, and Open VSX has no release for this PC ({1}).', o.version, o.targetPlatform);
    case 'gallery-unverified':
      return vscode.l10n.t('The Open VSX build could not be verified against the official build.');
    case 'gallery-mismatch':
      return vscode.l10n.t('The Open VSX build differs from the official build.');
    case 'installed-mismatch':
      return vscode.l10n.t('The installed copy differs from the official build.');
    default:
      return undefined;
  }
}

function isMethodNotFound(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: unknown }).code === ErrorCode.MethodNotFound;
}
/** 검증되지 않은 확장을 깔 때 보여 주는 면책 문구 */
export function unverifiedDisclaimer(): string {
  return vscode.l10n.t(
    'This version has not been verified against the official build. Installing it runs code whose origin could not be confirmed, and any resulting problems are your responsibility. Mark42 does not vouch for the contents of this extension. You can also install a VSIX you downloaded yourself from the publisher\'s official source.',
  );
}

export class AgentUpdateButton implements vscode.Disposable {
  #role: () => WindowRole | undefined;
  #api: () => DaemonApi | undefined;
  #log: Logger;
  #disposables: vscode.Disposable[] = [];
  /** 깔려 있지만 아직 실행되지 않은 새 버전 */
  #pending: string | undefined;
  /** 데몬이 마지막으로 알려 준 이 확장의 상태(검증 대기·막힘) */
  #daemonState: AgentExtensionUpdate | undefined;
  #lastRefresh = 0;

  /** role은 읽을 때마다 — 제한 모드에서 신뢰를 받으면 역할이 늦게 정해져요 */
  constructor(role: () => WindowRole | undefined, api: () => DaemonApi | undefined, log: Logger) {
    this.#role = role;
    this.#api = api;
    this.#log = log;
    const timer = setInterval(() => void this.refresh(), POLL_MS);
    this.#disposables.push(
      vscode.commands.registerCommand(AGENT_UPDATE_CHECK_COMMAND, () => this.check()),
      vscode.commands.registerCommand(AGENT_UPDATE_APPLY_COMMAND, () => this.apply()),
      vscode.commands.registerCommand(AGENT_UPDATE_UNVERIFIED_COMMAND, () => this.check()),
      vscode.commands.registerCommand(AGENT_RELOAD_COMMAND, () => this.reload()),
      vscode.commands.registerCommand(AGENT_UPDATE_FROM_VSIX_COMMAND, () => this.officialVsix()),
      { dispose: () => clearInterval(timer) },
      vscode.window.onDidChangeWindowState((s) => {
        if (s.focused && Date.now() - this.#lastRefresh > FOCUS_THROTTLE_MS) void this.refresh();
      }),
      // Mk42 자체 자동 업데이트(Claude Code)가 깔았을 때도
      vscode.extensions.onDidChange(() => void this.refresh()),
    );
    void this.refresh();
  }

  #agent(): AgentInfo | undefined {
    const role = this.#role();
    return role ? AGENTS[role] : undefined;
  }

  /** 지금 실행 중인 버전 */
  running(): string | undefined {
    const agent = this.#agent();
    const v = agent ? (vscode.extensions.getExtension(agent.id)?.packageJSON as { version?: unknown } | undefined)?.version : undefined;
    return typeof v === 'string' ? v : undefined;
  }

  /** 확장 폴더를 다시 살펴 단추를 맞춰요. 깔린 새 버전(없으면 undefined) */
  async refresh(): Promise<string | undefined> {
    this.#lastRefresh = Date.now();
    const agent = this.#agent();
    const ext = agent ? vscode.extensions.getExtension(agent.id) : undefined;
    const running = this.running();
    let pending: string | undefined;
    if (agent && ext && running && typeof ext.extensionPath === 'string') {
      const dir = dirname(ext.extensionPath);
      try {
        const names = (await fsp.readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
        let obsolete = new Set<string>();
        try {
          obsolete = new Set(Object.keys(JSON.parse(await fsp.readFile(join(dir, '.obsolete'), 'utf8')) as object).map((k) => k.toLowerCase()));
        } catch {
          // 없으면 없음
        }
        const newest = newestVersion(names, obsolete, agent.id);
        // 반쯤 깔린 폴더(package.json 아직 없음)는 아직 아니에요
        if (newest && compareVersions(newest, running) > 0 && (await hasManifest(dir, names, agent.id, newest))) pending = newest;
      } catch (e) {
        this.#log.warn(`agent update: ${dir} not read (${e instanceof Error ? e.message : String(e)})`);
      }
    }
    if (pending !== this.#pending) {
      this.#pending = pending;
      if (pending) this.#log.info(`agent update ready: ${agent?.id} ${running} -> ${pending}`);
    }
    if (agent) {
      await this.#readDaemonState(agent.id);
      this.#warnInstalledMismatch(agent);
      this.#promptMissing(agent);
      this.#offerNewer(agent);
    }
    await vscode.commands.executeCommand('setContext', AGENT_WINDOW_CONTEXT, agent !== undefined);
    await vscode.commands.executeCommand('setContext', UPDATE_READY_CONTEXT, pending !== undefined);
    await vscode.commands.executeCommand('setContext', UPDATE_UNVERIFIED_CONTEXT, pending === undefined && this.#daemonState?.status === 'pending');
    if (agent) await this.#showVersion(agent, running, pending);
    return pending;
  }

  #versionLabel: string | undefined;

  /** 패널 제목줄 단추 왼쪽에 실행 중 버전(Mk42 패치 명령이 있을 때만). 눌러도 업데이트 확인 */
  async #showVersion(agent: { name: string; views: readonly string[] }, running: string | undefined, pending: string | undefined): Promise<void> {
    if (!running) return;
    const ver = this.#daemonState?.installed === running ? this.#daemonState.installedVerification : undefined;
    const verBy = ver === 'verified' ? this.#daemonState?.installedVerifiedBy : undefined;
    const mark = ver === 'verified' || ver === 'marketplace' ? ' ✓' : ver === 'mismatch' ? ' ✖' : ver === 'unverified' ? ' ⚠' : '';
    const text = `${running}${mark}`;
    const tooltip = [
      vscode.l10n.t('{0} {1} running', agent.name, running),
      ver ? verificationLabel(ver, verBy) : undefined,
      pending ? vscode.l10n.t('{0} installed — switch with the apply update button', pending) : undefined,
      !pending && this.#daemonState?.userVsix?.reason === 'no-gallery-build' && this.#daemonState.installed
        ? vscode.l10n.t('Open VSX has no release for this PC — update with the official build (click to check)')
        : undefined,
    ]
      .filter(Boolean)
      .join('\n');
    const key = `${text}|${tooltip}`;
    if (key === this.#versionLabel) return;
    const commands = await vscode.commands.getCommands(true);
    if (!commands.includes(SET_TITLE_LABEL_COMMAND)) return; // 옛 빌드
    this.#versionLabel = key;
    for (const view of agent.views) await vscode.commands.executeCommand(SET_TITLE_LABEL_COMMAND, view, text, tooltip, AGENT_UPDATE_CHECK_COMMAND);
  }

  /** 데몬이 마지막으로 확인한 이 확장의 상태(네트워크 없이). 옛 데몬·연결 끊김이면 그대로 */
  async #readDaemonState(id: string): Promise<void> {
    const api = this.#api();
    if (!api) return;
    try {
      const r = await api.request('extensions.status', { ids: [id] });
      this.#daemonState = r.updates.find((u) => u.id.toLowerCase() === id.toLowerCase());
    } catch {
      // 옛 데몬(MethodNotFound) — 검증 상태 없이
    }
  }

  #warnedMismatch: string | undefined;
  #promptedMissing: string | undefined;
  /** 이 창이 고른 VSIX를 데몬에 맡겨 둔 수 — 그동안 «처음 실행» 프롬프트는 묻지 않아요(응답이 오면 그쪽이 물어요) */
  #vsixInFlight = 0;
  /** 이 창에서 «더 새 공식 판» 을 알린 버전(버전마다 한 번) */
  #offeredNewer: string | undefined;

  /**
   * 이 창의 에이전트 확장이 아직 없을 때(첫 실행) — 그 확장의 보기·단추가 없으니 여기서 직접 물어요.
   * 검증 대기면 면책 확인, 실패면 다시 시도. 상태·버전마다 한 번만.
   */
  #promptMissing(agent: { id: string; name: string }): void {
    const u = this.#daemonState;
    if (this.#vsixInFlight > 0 || this.running() || !u || (u.status !== 'pending' && u.status !== 'failed')) return;
    const key = `${u.status}:${u.pending ?? u.latest ?? ''}`;
    if (this.#promptedMissing === key) return;
    this.#promptedMissing = key;
    if (u.status === 'pending') {
      void this.#askUnverified(agent, u, { fromUserFile: u.source === 'user-vsix' });
      return;
    }
    if (u.userVsix?.reason === 'no-gallery-build') {
      // 갤러리에 이 PC용 판이 없어요 — 다시 해 봐도 같으니 공식 VSIX 길을 먼저 권해요
      void vscode.window
        .showWarningMessage(vscode.l10n.t('{0} is not available from Open VSX for this PC yet. You can install the official build instead.', agent.name), GET_OFFICIAL(), RETRY())
        .then((pick) => (pick === GET_OFFICIAL() ? this.officialVsix(agent, u.userVsix) : pick === RETRY() ? this.check() : undefined));
      return;
    }
    void vscode.window
      .showWarningMessage(vscode.l10n.t('{0} is not installed yet: {1}', agent.name, u.error ?? vscode.l10n.t('unknown error')), RETRY())
      .then((pick) => (pick === RETRY() ? this.check() : undefined));
  }

  /** 갤러리에 이 PC용 정식판이 없을 때(데몬이 no-gallery-build로 권함) — 깔려 있으면 «Open VSX로는 올릴 수 없음», 없으면 «아직 없음» */
  async #offerNoGalleryBuild(agent: AgentInfo, u: AgentExtensionUpdate): Promise<void> {
    const msg = u.installed
      ? vscode.l10n.t('{0} {1} is installed, but Open VSX has no release of {0} for this PC, so it cannot be updated from there. Install a newer official build instead.', agent.name, u.installed)
      : vscode.l10n.t('{0} is not available from Open VSX for this PC yet. You can install the official build instead.', agent.name);
    const pick = await vscode.window.showInformationMessage(msg, GET_OFFICIAL(), NOT_NOW());
    if (pick === GET_OFFICIAL()) await this.officialVsix(agent, u.userVsix);
  }

  /** 공식 해시 목록에 Open VSX보다 새 판이 있으면(데몬이 권함) 버전마다 한 번 알려요 */
  #offerNewer(agent: AgentInfo): void {
    const u = this.#daemonState;
    const v = u?.userVsix?.reason === 'gallery-behind' ? u.userVsix.version : undefined;
    if (!u || !v || this.#offeredNewer === v) return;
    this.#offeredNewer = v;
    const offer = u.userVsix;
    const msg = u.latest
      ? vscode.l10n.t('A newer official {0} {1} can be installed (Open VSX has {2}).', agent.name, v, u.latest)
      : vscode.l10n.t('A newer official {0} {1} can be installed (Open VSX has no release for this PC).', agent.name, v);
    void vscode.window
      .showInformationMessage(msg, GET_OFFICIAL(), NOT_NOW())
      .then((pick) => (pick === GET_OFFICIAL() ? this.officialVsix(agent, offer) : undefined));
  }

  /** 지금 깔린 판이 공식 판과 다르면(데몬이 대조) 버전마다 한 번 알려요 */
  #warnInstalledMismatch(agent: { id: string; name: string }): void {
    const u = this.#daemonState;
    if (u?.installedVerification !== 'mismatch' || !u.installed || this.#warnedMismatch === u.installed) return;
    this.#warnedMismatch = u.installed;
    void vscode.window
      .showErrorMessage(
        vscode.l10n.t(
          'The installed {0} {1} differs from the official build. It may have been tampered with — reinstall it from a VSIX downloaded from the publisher\'s official source.',
          agent.name,
          u.installed,
        ),
        FROM_VSIX(),
      )
      .then((pick) => (pick === FROM_VSIX() ? this.#installFromVsix(agent) : undefined));
  }

  /**
   * 검증되지 않은 새 버전: 면책 문구와 함께 위험을 감수하고 깔지, 공식 VSIX로 깔지 물어요. 사용자가 고른 파일이 검증되지 않은 경우
   * (fromUserFile)는 위험을 감수하고 깔기만 — 다시 고르기 길로 돌지 않게요
   */
  async #askUnverified(agent: { id: string; name: string }, u: AgentExtensionUpdate, opts: { fromUserFile?: boolean } = {}): Promise<void> {
    const version = u.pending ?? u.latest ?? '?';
    const vsixButton = u.userVsix ? GET_OFFICIAL() : FROM_VSIX();
    const pick = await vscode.window.showWarningMessage(
      opts.fromUserFile
        ? vscode.l10n.t('The chosen file ({0} {1}) could not be verified against the official build.', agent.name, version)
        : vscode.l10n.t('{0} {1} is a new, unverified version.', agent.name, version),
      { modal: true, detail: `${u.reason ? `${vscode.l10n.t('Reason: {0}', u.reason)}

` : ''}${unverifiedDisclaimer()}` },
      ...(opts.fromUserFile ? [INSTALL_ANYWAY()] : [INSTALL_ANYWAY(), vsixButton]),
    );
    if (!opts.fromUserFile && pick === vsixButton) return this.#installFromVsix(agent, u.userVsix);
    if (pick !== INSTALL_ANYWAY()) return;
    const api = this.#api();
    if (!api) {
      void vscode.window.showWarningMessage(vscode.l10n.t('Not connected to the daemon, so it could not be installed.'));
      return;
    }
    let r: AgentExtensionUpdate;
    try {
      r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Installing {0} {1}…', agent.name, version) }, () =>
        api.request('extensions.installUnverified', { id: agent.id, version }, CHECK_TIMEOUT_MS),
      );
    } catch (e) {
      // 그사이 기준이 생겨 대조했더니 달랐으면 데몬이 막고 거절해요
      await this.refresh();
      if (this.#daemonState?.status === 'blocked') return this.#explainBlocked(agent, this.#daemonState);
      void vscode.window.showWarningMessage(vscode.l10n.t('Could not install: {0}', e instanceof Error ? e.message : String(e)));
      return;
    }
    await this.#afterInstall(agent, r);
  }

  /** 데몬이 깐 뒤(검증 안 된 판 확인·고른 VSIX): 실패면 까닭(같은 버전 다시 깔기 실패는 잠김 안내), 깔렸으면 적용·다시 불러오기 */
  async #afterInstall(agent: { id: string; name: string }, r: AgentExtensionUpdate): Promise<void> {
    if (r.status === 'failed') {
      const sameVersion = r.latest !== undefined && r.latest === r.installed;
      const lockHint = sameVersion ? `
${vscode.l10n.t('If {0} is open in other windows, its files may be in use. Close those windows and try again.', agent.name)}` : '';
      void vscode.window.showWarningMessage(`${vscode.l10n.t('Could not install: {0}', r.error ?? vscode.l10n.t('unknown error'))}${lockHint}`);
      return;
    }
    if (r.status === 'current') {
      void vscode.window.showInformationMessage(vscode.l10n.t('{0} {1} is already installed.', agent.name, r.installed ?? ''));
      return;
    }
    if (this.#agent()?.id.toLowerCase() !== agent.id.toLowerCase()) {
      // 다른 창(통합 창·편집기)에서 깔았어요 — 그 에이전트 창에서 적용해요
      void vscode.window.showInformationMessage(vscode.l10n.t('{0} {1} is installed. Its windows switch to it when you apply the update there.', agent.name, r.installed ?? ''));
      return;
    }
    const wasMissing = !this.running();
    const before = this.running();
    if (await this.refresh()) await this.apply();
    else if (wasMissing) await this.#reloadForFirstInstall(agent);
    // 같은 버전을 다시 깔았으면 확장을 다시 불러와야 새 파일로 떠요
    else if (r.installed && r.installed === before) await this.apply();
  }

  /** 처음 깐 에이전트 확장은 창을 다시 불러와야 떠요 */
  async #reloadForFirstInstall(agent: { name: string }): Promise<void> {
    const go = await vscode.window.showInformationMessage(vscode.l10n.t('{0} is installed. Reload the window to start it?', agent.name), RELOAD());
    if (go === RELOAD()) await vscode.commands.executeCommand('workbench.action.reloadWindow');
  }

  /**
   * 막힌 버전 — 깔지 않았다고 알리고 직접 받은 VSIX 길만 안내해요. 까닭(blockKind)마다 문구가 달라요: 공식 판과 다름 / 공식 해시 목록에서
   * 회수됨(파일은 공식 판과 같을 수도 있어서 «변조» 라고 하지 않아요) / 공식 기준끼리 어긋남. 까닭이 없으면 옛 데몬 — «다름» 문구.
   */
  async #explainBlocked(agent: { id: string; name: string }, u: AgentExtensionUpdate): Promise<void> {
    const version = u.latest ?? '';
    let message: string;
    let reasonLine: string | undefined;
    let advice: string;
    switch (u.blockKind) {
      case 'revoked':
        message = vscode.l10n.t('{0} {1} was withdrawn from the official hash list, so it was not installed.', agent.name, version);
        reasonLine = u.reason ? vscode.l10n.t('Reason: {0}', u.reason) : undefined;
        advice = vscode.l10n.t('This version is no longer trusted. Wait for a newer version, or if needed, install a VSIX downloaded from the publisher\'s official source.');
        break;
      case 'conflict':
        message = vscode.l10n.t('{0} {1} was not installed because the official references disagree.', agent.name, version);
        reasonLine = u.reason ? vscode.l10n.t('Reason: {0}', u.reason) : undefined;
        advice = vscode.l10n.t('It cannot be told which reference is right. Check again later, or if needed, install a VSIX downloaded from the publisher\'s official source.');
        break;
      default:
        message = vscode.l10n.t('{0} {1} on Open VSX differs from the official build, so it was not installed.', agent.name, version);
        reasonLine = u.reason ? vscode.l10n.t('Difference: {0}', u.reason) : undefined;
        advice = vscode.l10n.t('It may be a tampered build. If needed, install a VSIX downloaded from the publisher\'s official source.');
    }
    if (u.source === 'user-vsix' && u.blockKind !== 'revoked' && u.blockKind !== 'conflict') {
      // 사용자가 고른 파일이 공식 판과 달라요 — 다른 파일을 고르는 길만
      message = vscode.l10n.t('The chosen {0} file differs from the official build, so it was not installed.', agent.name);
      advice = vscode.l10n.t('It may be a tampered or wrong file. Get the VSIX again from the publisher\'s official source and choose it.');
    }
    const button = u.source === 'user-vsix' ? CHOOSE_VSIX() : u.userVsix ? GET_OFFICIAL() : FROM_VSIX();
    const pick = await vscode.window.showErrorMessage(message, { modal: true, detail: `${reasonLine ? `${reasonLine}\n\n` : ''}${advice}` }, button);
    if (pick !== button) return;
    if (u.source === 'user-vsix') await this.#pickAndInstall(agent);
    else await this.#installFromVsix(agent, u.userVsix);
  }

  /** «VSIX에서 직접 설치…» — 이제 늘 공식 VSIX 길(데몬이 검증해요) */
  async #installFromVsix(agent: { id: string; name: string }, offer?: UserVsixOffer): Promise<void> {
    await this.officialVsix(agent, offer);
  }

  /** 데몬이 마지막으로 알려 준 그 확장의 상태 — 이 창의 에이전트면 들고 있는 것, 아니면 물어봐요(옛 데몬·끊김이면 없음) */
  async #stateOf(id: string): Promise<AgentExtensionUpdate | undefined> {
    if (this.#daemonState?.id.toLowerCase() === id.toLowerCase()) return this.#daemonState;
    try {
      return (await this.#api()?.request('extensions.status', { ids: [id] }))?.updates.find((u) => u.id.toLowerCase() === id.toLowerCase());
    } catch {
      return undefined;
    }
  }

  /**
   * 공식 VSIX 길: 사용자의 에이전트에게 줄 프롬프트를 복사하거나(그 뒤 파일 고르기), 받아 둔 파일을 바로 골라요. 에이전트 창이 아니면
   * 어느 에이전트인지 먼저 골라요.
   */
  async officialVsix(agent?: { id: string; name: string }, offer?: UserVsixOffer): Promise<void> {
    let a = agent ?? this.#agent();
    if (!a) {
      const items = Object.values(AGENTS).map((x) => ({ label: x.name, description: x.id, agent: x }));
      const picked = await vscode.window.showQuickPick(items, { title: vscode.l10n.t('Install Agent Extension from a VSIX File'), placeHolder: vscode.l10n.t('Which agent extension?') });
      if (!picked) return;
      a = picked.agent;
    }
    const target = a;
    const st = await this.#stateOf(target.id);
    const o = offer ?? st?.userVsix;
    const why = o ? offerReasonText(o, target.name, st?.latest) : undefined;
    const pick = await vscode.window.showInformationMessage(
      vscode.l10n.t('Install the official {0} build', target.name),
      {
        modal: true,
        detail: [
          why,
          vscode.l10n.t(
            'Ask your own agent to download the official VSIX with the prompt Mark42 copies for you, then choose the file. Mark42 checks it against the official build before installing it.',
          ),
        ]
          .filter(Boolean)
          .join('\n\n'),
      },
      COPY_PROMPT(),
      CHOOSE_VSIX(),
    );
    if (pick === COPY_PROMPT()) {
      const prompt = officialVsixPrompt((m, ...args) => vscode.l10n.t(m, ...args), {
        id: target.id,
        name: target.name,
        platform: o?.targetPlatform ?? localTargetPlatform(),
        version: promptVersion(o, st),
        saveDir: join(homedir(), 'Downloads'),
      });
      await vscode.env.clipboard.writeText(prompt);
      // 사용자가 에이전트와 일하는 동안 떠 있어요 — 놓쳐도 명령 팔레트에서 다시 열 수 있어요
      const next = await vscode.window.showInformationMessage(vscode.l10n.t('Prompt copied. Paste it to your agent; when the file is saved, choose it here.'), CHOOSE_VSIX());
      if (next === CHOOSE_VSIX()) await this.#pickAndInstall(target);
      return;
    }
    if (pick === CHOOSE_VSIX()) await this.#pickAndInstall(target);
  }

  /** VSIX 파일을 골라 데몬에 검증 설치를 맡겨요. 옛 데몬이면 앱의 VSIX 설치(검증 없음)로 */
  async #pickAndInstall(agent: { id: string; name: string }): Promise<void> {
    const uris = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      filters: { VSIX: ['vsix'] },
      defaultUri: vscode.Uri.file(join(homedir(), 'Downloads')),
      openLabel: vscode.l10n.t('Verify and install'),
      title: vscode.l10n.t('Choose the {0} VSIX file', agent.name),
    });
    const file = uris?.[0];
    if (!file) return;
    const api = this.#api();
    if (!api) {
      void vscode.window.showWarningMessage(vscode.l10n.t('Not connected to the daemon, so it could not be installed.'));
      return;
    }
    let r: AgentExtensionUpdate;
    this.#vsixInFlight++;
    try {
      r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Checking and installing {0}…', agent.name) }, () =>
        api.request('extensions.installVsix', { id: agent.id, path: file.fsPath }, CHECK_TIMEOUT_MS),
      );
    } catch (e) {
      this.#vsixInFlight--;
      if (isMethodNotFound(e)) {
        // 옛 데몬은 파일을 대조할 수 없어요 — 앞서 «대조한 뒤 깔아요» 라고 했으니, 검증 없이 깐다는 것을 알리고 동의받은 뒤에만
        const pick = await vscode.window.showWarningMessage(
          vscode.l10n.t('The running Mark42 daemon cannot check this file against the official build.'),
          { modal: true, detail: `${vscode.l10n.t('Restart Mark42 to update the daemon, or install the file without verification.')}\n\n${unverifiedDisclaimer()}` },
          INSTALL_ANYWAY(),
        );
        if (pick !== INSTALL_ANYWAY()) return;
        this.#log.warn('agent update: the daemon cannot verify a VSIX (old daemon) — installing it with the app at the user\'s request');
        await vscode.commands.executeCommand(INSTALL_FROM_VSIX_APP_COMMAND, [file]);
        if (await this.refresh()) await this.apply();
        return;
      }
      void vscode.window.showWarningMessage(vscode.l10n.t('Could not install: {0}', e instanceof Error ? e.message : String(e)));
      return;
    }
    this.#vsixInFlight--;
    if (this.#agent()?.id.toLowerCase() === agent.id.toLowerCase()) {
      this.#daemonState = r;
      // 데몬이 응답보다 먼저(또는 바로 뒤) 보낸 extensions.updated로 refresh가 같은 상태를 «처음 실행» 프롬프트로 또 묻지 않게 — 여기서 묻는다고 적어 둬요
      this.#promptedMissing = `${r.status}:${r.pending ?? r.latest ?? ''}`;
    }
    if (r.status === 'pending') return this.#askUnverified(agent, r, { fromUserFile: true });
    if (r.status === 'blocked') return this.#explainBlocked(agent, r);
    await this.#afterInstall(agent, r);
  }

  /** 깔린 새 버전으로 바꿔요(확인 창) — Mk42 패치 명령, 안 되면 창 다시 로드 */
  async apply(): Promise<void> {
    const agent = this.#agent();
    const pending = await this.refresh();
    const what = agent && pending ? `${agent.name} ${this.running() ?? '?'} → ${pending}. ` : '';
    const go = await vscode.window.showWarningMessage(
      pending ? vscode.l10n.t('Apply the update?') : vscode.l10n.t('Reload the extensions?'),
      { modal: true, detail: `${what}${vscode.l10n.t('Sessions continue, but if an agent is working, the turn in progress may be cut off.')}` },
      pending ? APPLY() : RELOAD(),
    );
    if (go !== APPLY() && go !== RELOAD()) return;
    if (!pending) {
      await vscode.commands.executeCommand('workbench.action.restartExtensionHost');
      return;
    }
    const commands = await vscode.commands.getCommands(true);
    if (commands.includes(RESTART_UPDATED_COMMAND)) {
      const restarted = await vscode.commands.executeCommand<number>(RESTART_UPDATED_COMMAND);
      if (typeof restarted === 'number' && restarted > 0) return; // 확장 호스트가 새 버전으로 다시 떠요(이 확장도 다시 켜져요)
      this.#log.warn('agent update: restartUpdated changed nothing, reloading the window');
    }
    await vscode.commands.executeCommand('workbench.action.reloadWindow');
  }

  /**
   * «확장 다시 로드» 단추 — 새 버전이 깔려 있으면 그 버전으로(업데이트 적용과 같아요, 그냥 다시 시작하면 옛 버전이 다시 떠요),
   * 아니면 확인 뒤 확장 호스트를 다시 시작해요.
   */
  async reload(): Promise<void> {
    await this.apply();
  }

  /** 지금 업데이트 확인(데몬) → 새 버전이 깔리면 적용할지 물어요. 다시 로드는 따로 있는 단추로 */
  async check(): Promise<void> {
    const agent = this.#agent();
    if (!agent) return;
    if (await this.refresh()) {
      await this.apply();
      return;
    }
    const api = this.#api();
    let note = '';
    if (!api) {
      note = vscode.l10n.t('Not connected to the daemon, so new versions could not be checked.');
    } else {
      try {
        const r = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Checking for {0} updates…', agent.name) },
          () => api.request('extensions.checkUpdates', { ids: [agent.id] }, CHECK_TIMEOUT_MS),
        );
        const mine = r.updates.find((u) => u.id.toLowerCase() === agent.id.toLowerCase());
        this.#daemonState = mine;
        if (mine?.status === 'pending') {
          await this.refresh();
          return this.#askUnverified(agent, mine, { fromUserFile: mine.source === 'user-vsix' });
        }
        if (mine?.status === 'blocked') {
          await this.refresh();
          return this.#explainBlocked(agent, mine);
        }
        if (mine?.userVsix?.reason === 'no-gallery-build' && (mine.status === 'current' || mine.status === 'failed')) {
          // 갤러리(Open VSX)에 이 PC용 정식판이 없어요 — 올리거나 깔 길은 공식 VSIX뿐이라 «최신» 대신 그 길을 알려요
          // (여기서 묻으니 refresh의 «처음 실행» 프롬프트는 같은 상태로 또 묻지 않게)
          this.#promptedMissing = `${mine.status}:${mine.pending ?? mine.latest ?? ''}`;
          if (await this.refresh()) {
            await this.apply();
            return;
          }
          return this.#offerNoGalleryBuild(agent, mine);
        }
        if (!mine) note = vscode.l10n.t('The daemon did not check this extension (Mk42 app settings not found).');
        else if (mine.status === 'failed') note = vscode.l10n.t('Could not check or install the update: {0}', mine.error ?? vscode.l10n.t('unknown error'));
        else if (mine.status === 'updated' && !(await this.refresh())) {
          note = vscode.l10n.t(
            '{0} was installed but is not visible in this window’s extensions folder — try reloading the window.',
            mine.installed ?? vscode.l10n.t('A new version'),
          );
        }
      } catch (e) {
        note = vscode.l10n.t('Could not check for updates: {0}', e instanceof Error ? e.message : String(e));
      }
    }
    if (await this.refresh()) {
      await this.apply();
      return;
    }
    const msg = note || vscode.l10n.t('{0} {1} is up to date.', agent.name, this.running() ?? '');
    if (note) void vscode.window.showWarningMessage(msg);
    else void vscode.window.showInformationMessage(msg);
  }

  dispose(): void {
    for (const d of this.#disposables.splice(0)) d.dispose();
  }
}

/** 그 버전 폴더에 package.json이 있는지(설치가 끝났는지) */
async function hasManifest(dir: string, names: readonly string[], id: string, version: string): Promise<boolean> {
  const prefix = `${id}-${version}`.toLowerCase();
  const folder = names.find((n) => {
    const l = n.toLowerCase();
    return l === prefix || l.startsWith(`${prefix}-`);
  });
  if (!folder) return false;
  try {
    await fsp.access(join(dir, folder, 'package.json'));
    return true;
  } catch {
    return false;
  }
}

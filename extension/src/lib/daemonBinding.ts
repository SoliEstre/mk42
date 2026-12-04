// 데몬 세션 목록으로 새 세션 묶기 — 창에서 세션 ID를 알 길이 없는 에이전트(Antigravity)용.
// 열기 전에 sessions.list {agent, cwd}의 ID를 기억해 두고, 연 뒤 2초마다 다시 읽어 «기억에 없고, 연 뒤(5초 여유)에 바뀐» 세션을 찾아요.
// 같은 폴더의 다른 창이 같은 때 새 대화를 열면 후보가 여럿이라 묶지 않아요(엉뚱한 세션보다 안 묶는 쪽이 안전).
// 후보를 고르면 데몬에 window.claimSession으로 물어서(데몬이 한 번에 하나씩 판정) 받아들여진 창만 묶어요 — 두 창이 같은 새 대화를
// 동시에 집어도 하나만 묶여요. 다른 창이 쥔 세션(ok:false)은 «다른 창 몫»으로 빼고 계속 기다려요.
// vscode에 의존하지 않아요(시험용).
import { ErrorCode, type AgentKind, type DaemonApi, type SessionSummary } from '@mark42/protocol';

/** 연 시각보다 조금 앞서 기록될 수 있어요(시계·기록 단위) */
export const BIND_SLACK_MS = 5_000;
export const BIND_POLL_MS = 2_000;
export const BIND_TIMEOUT_MS = 120_000;
/** 바쁜 폴더의 오래된 대화까지 «열기 전 대화»로 기억하게 넉넉히 읽어요 */
export const LIST_LIMIT = 1000;
/** 첫 프롬프트를 견주는 길이(데몬 lastPrompt도 공백을 접어 200자로 잘라요) */
export const PROMPT_MATCH_CHARS = 200;

const foldSpace = (t: string) => t.replace(/\s+/g, ' ').trim();

/**
 * 대화의 첫 프롬프트(lastPrompt)가 이 창이 넣은 글로 시작하는지 — 공백을 접고 앞 200자만 봐요.
 * 데몬 쪽이 200자에서 잘렸으면 잘린 만큼만 견줘요. 어느 쪽이든 비었으면 맞지 않아요.
 */
export function promptMatches(lastPrompt: string | undefined, text: string): boolean {
  const want = foldSpace(text).slice(0, PROMPT_MATCH_CHARS);
  // 잘린 끝이 공백일 수 있어서 길이는 끝 공백을 지우기 전에 재요
  const raw = (lastPrompt ?? '').replace(/\s+/g, ' ').trimStart();
  const got = raw.trimEnd();
  if (!want || !got) return false;
  if (got.startsWith(want)) return true;
  return raw.length >= PROMPT_MATCH_CHARS && want.startsWith(got);
}

export interface NewSessionQuery {
  /** 열기 전 ID */
  exclude: ReadonlySet<string>;
  /** 다른 창이 쥔 ID(claimSession ok:false) — 후보로도, «여럿» 판정에도 세지 않아요 */
  held?: ReadonlySet<string>;
  /** 연 시각(ms) */
  openedAt: number;
  /** 이 조건에 맞는 후보가 있으면 그것만 봐요(스모크 표식 등) */
  match?: (s: SessionSummary) => boolean;
  /** true면 match에 맞는 후보만(맞는 게 보일 때까지 기다려요) */
  requireMatch?: boolean;
  slackMs?: number;
}

export type NewSessionPick = { status: 'bound'; session: SessionSummary } | { status: 'none' } | { status: 'ambiguous'; count: number };

/** 목록에서 새 세션 고르기 — 서브에이전트·기억한 ID·다른 창이 쥔 ID·열기 전에 멈춘 세션은 빼요 */
export function pickNewSession(list: readonly SessionSummary[], q: NewSessionQuery): NewSessionPick {
  const since = q.openedAt - (q.slackMs ?? BIND_SLACK_MS);
  let cands = list.filter((s) => {
    if (s.isSubagent || s.parentId || q.exclude.has(s.id) || q.held?.has(s.id)) return false;
    const t = Date.parse(s.updatedAt);
    return Number.isFinite(t) && t >= since;
  });
  if (q.match) {
    const matched = cands.filter(q.match);
    if (matched.length > 0 || q.requireMatch) cands = matched;
  }
  if (cands.length === 0) return { status: 'none' };
  if (cands.length > 1) return { status: 'ambiguous', count: cands.length };
  return { status: 'bound', session: cands[0]! };
}

export interface WaitNewSessionOptions extends Omit<NewSessionQuery, 'held'> {
  agent: AgentKind;
  cwd: string;
  timeoutMs?: number;
  pollMs?: number;
  /**
   * true면 고른 후보를 데몬에 window.claimSession으로 물어 ok:true일 때만 돌려줘요(그때 데몬 쪽 묶음도 끝나요).
   * 없거나 false면 고르기만 해요(스모크 확인).
   */
  claim?: boolean;
}

/** claimSession 결과 — held: 다른 창이 쥐었어요, unsupported: 옛 데몬(METHOD_NOT_FOUND), error: 그 밖의 실패·데몬 없음 */
export type ClaimOutcome = { status: 'ok' | 'held' | 'unsupported' } | { status: 'error'; detail: string };

interface BinderLog {
  info(msg: string): void;
  warn(msg: string): void;
}

/** 데몬 sessions.list로 새 세션을 기다려요. 데몬이 없으면(끊김) 그 회차는 건너뛰어요 */
export class DaemonSessionBinder {
  #api: () => DaemonApi | undefined;
  #log: BinderLog;
  #cancels = new Set<() => void>();
  /** 옛 데몬 경고는 한 번만 */
  #unsupportedLogged = false;

  constructor(api: () => DaemonApi | undefined, log: BinderLog) {
    this.#api = api;
    this.#log = log;
  }

  /** 이 폴더의 세션 목록. 데몬이 없거나 요청이 실패하면 undefined */
  async list(agent: AgentKind, cwd: string): Promise<SessionSummary[] | undefined> {
    const api = this.#api();
    if (!api) return undefined;
    try {
      const r = await api.request('sessions.list', { agent, cwd, limit: LIST_LIMIT, strict: true });
      return Array.isArray(r) ? r.filter((s) => s.agent === agent) : undefined;
    } catch {
      return undefined;
    }
  }

  /** 열기 전 이 폴더의 세션 ID. 목록을 못 읽으면 undefined — 그때는 묶기를 시작하지 않아요(열기 전 대화를 가릴 수 없어요) */
  async snapshot(agent: AgentKind, cwd: string): Promise<Set<string> | undefined> {
    const list = await this.list(agent, cwd);
    return list ? new Set(list.map((s) => s.id)) : undefined;
  }

  /** 데몬에 «이 세션을 이 창에 묶어도 되나» 물어요(받아들여지면 데몬 쪽 묶음까지 끝나요) */
  async claim(agent: AgentKind, sessionId: string): Promise<ClaimOutcome> {
    const api = this.#api();
    if (!api) return { status: 'error', detail: 'daemon not connected' };
    try {
      const r = await api.request('window.claimSession', { agent, sessionId });
      return { status: r !== null && typeof r === 'object' && r.ok === true ? 'ok' : 'held' };
    } catch (e) {
      const code = e !== null && typeof e === 'object' && 'code' in e ? (e as { code: unknown }).code : undefined;
      if (code === ErrorCode.MethodNotFound) {
        if (!this.#unsupportedLogged) {
          this.#unsupportedLogged = true;
          this.#log.warn(`${agent} session not bound: the daemon does not support window.claimSession (old daemon)`);
        }
        return { status: 'unsupported' };
      }
      return { status: 'error', detail: e instanceof Error ? e.message : String(e) };
    }
  }

  /** 새 세션이 보일 때까지 기다려요. 시간이 다 되거나 dispose되면(claim이면 옛 데몬일 때도) undefined */
  waitForNew(o: WaitNewSessionOptions): Promise<SessionSummary | undefined> {
    return new Promise((resolve) => {
      let done = false;
      let busy = false;
      let warnedAmbiguous = false;
      let warnedClaimError = false;
      const held = new Set<string>();
      const finish = (s: SessionSummary | undefined) => {
        if (done) return;
        done = true;
        clearInterval(timer);
        clearTimeout(deadline);
        this.#cancels.delete(cancel);
        resolve(s);
      };
      const cancel = () => finish(undefined);
      const check = async () => {
        if (done || busy) return;
        busy = true;
        try {
          const list = await this.list(o.agent, o.cwd);
          if (done || !list) return;
          // 다른 창 몫으로 빠지면 같은 목록에서 다시 골라요
          for (;;) {
            const r = pickNewSession(list, { ...o, held });
            if (r.status === 'none') return;
            if (r.status === 'ambiguous') {
              if (!warnedAmbiguous) {
                warnedAmbiguous = true;
                this.#log.warn(`${o.agent} new session not bound: ${r.count} candidates in this folder`);
              }
              return;
            }
            if (!o.claim) {
              this.#log.info(`${o.agent} new session found (daemon list): ${r.session.id}`);
              finish(r.session);
              return;
            }
            const c = await this.claim(o.agent, r.session.id);
            if (done) return;
            switch (c.status) {
              case 'ok':
                this.#log.info(`${o.agent} session bound (daemon list, claimed): ${r.session.id}`);
                finish(r.session);
                return;
              case 'held':
                this.#log.info(`${o.agent} session ${r.session.id} is held by another window — still waiting`);
                held.add(r.session.id);
                continue;
              case 'unsupported':
                // 옛 데몬: 다른 창과 겨룰 길이 없어서 묶지 않아요
                finish(undefined);
                return;
              case 'error':
                // 다음 회차에 다시 물어요(묻기에 성공할 때까지 묶지 않아요)
                if (!warnedClaimError) {
                  warnedClaimError = true;
                  this.#log.warn(`${o.agent} window.claimSession failed: ${c.detail}`);
                }
                return;
            }
          }
        } finally {
          busy = false;
        }
      };
      const timer = setInterval(() => void check(), o.pollMs ?? BIND_POLL_MS);
      const deadline = setTimeout(() => finish(undefined), o.timeoutMs ?? BIND_TIMEOUT_MS);
      this.#cancels.add(cancel);
      void check();
    });
  }

  dispose(): void {
    for (const c of [...this.#cancels]) c();
  }
}

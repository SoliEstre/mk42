// 재개 열기 파이프라인(ITEM 3)의 «전경 차례» — 키 입력 묶음(설정 명령·프롬프트) 전에 데몬에 window.foregroundTurn으로 차례를 받고,
// 묶음이 끝나면 window.foregroundRelease로 돌려줘요. 데몬은 차례만 나눠요(창을 올리는 건 전송기 — sender.ts RAISE).
// 옛 데몬(METHOD_NOT_FOUND)·시간 초과(45초)·연결 끊김이면 차례 없이 진행해요 — 전송기가 키마다 이 창이 전경인지 다시 봐서
// 엉뚱한 창으로 가지 않아요.
import type { DaemonApi } from '@mark42/protocol';

/** 차례 요청 한도 — RPC 기본 30초보다 길게(데몬의 키 차례 상한 30초 + 여유) */
export const FOREGROUND_TURN_TIMEOUT_MS = 45_000;

export type TurnOutcome = 'granted' | 'proceed-unlocked';

type TurnApi = Pick<DaemonApi, 'request' | 'notify'>;

export class ForegroundTurn {
  readonly #api: () => TurnApi | undefined;
  readonly #requestId: string;
  readonly #onWarn: ((msg: string) => void) | undefined;
  /** 받은 차례를 들고 있는지(차례 없이 진행 중이면 false) */
  #held = false;
  /** 들고 있거나 차례 없이 진행 중 — 같은 묶음 안에서 다시 묻지 않아요(재진입) */
  #active: TurnOutcome | undefined;
  #pending: Promise<TurnOutcome> | undefined;
  /** release()마다 올려요 — 묻는 중에 돌려줬으면 늦게 온 차례도 바로 돌려줘요 */
  #gen = 0;

  constructor(api: () => TurnApi | undefined, requestId: string, onWarn?: (msg: string) => void) {
    this.#api = api;
    this.#requestId = requestId;
    this.#onWarn = onWarn;
  }

  get held(): boolean {
    return this.#held;
  }

  /** 차례를 받아요(이미 받았으면 바로). 못 받으면 'proceed-unlocked' — 던지지 않아요 */
  ensure(focused: boolean): Promise<TurnOutcome> {
    if (this.#active) return Promise.resolve(this.#active);
    if (this.#pending) return this.#pending;
    const api = this.#api();
    if (!api) {
      this.#active = 'proceed-unlocked';
      return Promise.resolve(this.#active);
    }
    const gen = this.#gen;
    this.#pending = api
      .request('window.foregroundTurn', { requestId: this.#requestId, focused }, FOREGROUND_TURN_TIMEOUT_MS)
      .then(
        (r: { granted?: boolean } | undefined): TurnOutcome => {
          // 데몬이 기다리다 그만뒀으면({granted:false}) 차례가 없어요 — 들고 있다고 믿지도, 돌려주지도 않아요(같은 requestId의 다른 차례를 풀지 않게)
          if (r?.granted === false) {
            this.#onWarn?.('foreground turn not granted (daemon gave up waiting) — proceeding without it');
            return 'proceed-unlocked';
          }
          if (gen !== this.#gen) {
            this.#notifyRelease();
            return 'granted';
          }
          this.#held = true;
          return 'granted';
        },
        (e: unknown): TurnOutcome => {
          this.#onWarn?.(`foreground turn not granted (${e instanceof Error ? e.message : String(e)}) — proceeding without it`);
          return 'proceed-unlocked';
        },
      )
      .then((o) => {
        if (gen === this.#gen) {
          this.#active = o;
          this.#pending = undefined;
        }
        return o;
      });
    return this.#pending;
  }

  /** 받은 차례를 돌려줘요(들고 있을 때 한 번만). 그 뒤 ensure()는 다시 받아요 */
  release(): void {
    const held = this.#held;
    this.#held = false;
    this.#active = undefined;
    this.#gen++;
    this.#pending = undefined;
    if (held) this.#notifyRelease();
  }

  #notifyRelease(): void {
    try {
      this.#api()?.notify('window.foregroundRelease', { requestId: this.#requestId });
    } catch {
      // 끊겼으면 데몬이 연결 끊김으로 풀어요
    }
  }
}

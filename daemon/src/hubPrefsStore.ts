// 통합 창 공용 설정(분할 배치·핀 프리셋, 2026-12-07) — `<home>/hub-prefs.json`.
// exe 통합 창과 VS Code 안 통합 창이 hub.prefs.get/set으로 함께 써요. 모양 확인은 통합 창과 같은 함수(parseHubSharedPrefs)로 해요.
import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { ErrorCode, HUB_PREFS_MAX_BYTES, parseHubSharedPrefs, RpcError, type HubSharedPrefs } from '@mark42/protocol';
import { atomicWriteFile, errCode } from './fsutil.ts';
import { errMsg, type Logger } from './log.ts';

export const HUB_PREFS_FILE = 'hub-prefs.json';

export interface HubPrefsSetResult {
  prefs: HubSharedPrefs;
  /** 저장된 값이 실제로 바뀌었는지 — 같으면 state.changed를 보내지 않아요 */
  changed: boolean;
}

/** 받은 값의 크기(UTF-8 바이트)를 재요. 직렬화가 안 되면(순환 등) Infinity */
function jsonBytes(v: unknown): number {
  try {
    const s = JSON.stringify(v);
    return s === undefined ? 0 : Buffer.byteLength(s, 'utf8');
  } catch {
    return Infinity;
  }
}

/**
 * hub.prefs 값 확인 — 크기 상한(HUB_PREFS_MAX_BYTES)을 넘거나 모양이 아예 틀리면 InvalidParams.
 * 모양이 맞으면 parseHubSharedPrefs로 다듬은 값(잘못된 프리셋·없는 activePresetId는 빠져요).
 */
export function validateHubPrefs(raw: unknown): HubSharedPrefs {
  if (jsonBytes(raw) > HUB_PREFS_MAX_BYTES) {
    throw new RpcError(ErrorCode.InvalidParams, `prefs must be at most ${HUB_PREFS_MAX_BYTES} bytes`);
  }
  const prefs = parseHubSharedPrefs(raw);
  if (!prefs) throw new RpcError(ErrorCode.InvalidParams, 'prefs must be {version:1, presets:[...]}');
  return prefs;
}

/**
 * 파일 하나에 담는 작은 저장소: 처음 읽을 때 불러오고(없거나 깨졌으면 없음), 쓰기는 차례로 원자적(tmp → rename).
 * 깨진 파일은 `.corrupt-<시각>`으로 옮기지 않고 그냥 무시해요 — 다음 저장이 덮어써요(프리셋은 다시 만들 수 있는 화면 설정이에요).
 */
export class HubPrefsStore {
  readonly file: string;
  #log: Logger | undefined;
  #loaded: Promise<HubSharedPrefs | undefined> | undefined;
  #current: HubSharedPrefs | undefined;
  /** 쓰기를 차례로(늦게 끝난 옛 쓰기가 새 것을 덮지 않게) */
  #chain: Promise<unknown> = Promise.resolve();

  constructor(home: string, log?: Logger) {
    this.file = join(home, HUB_PREFS_FILE);
    this.#log = log;
  }

  #load(): Promise<HubSharedPrefs | undefined> {
    this.#loaded ??= (async () => {
      let text: string;
      try {
        text = await fsp.readFile(this.file, 'utf8');
      } catch (e) {
        if (errCode(e) !== 'ENOENT') this.#log?.warn(`hub prefs not read: ${errMsg(e)}`);
        return undefined;
      }
      try {
        const prefs = parseHubSharedPrefs(JSON.parse(text));
        if (!prefs) this.#log?.warn('hub prefs file has an unknown shape; ignored');
        return prefs;
      } catch (e) {
        this.#log?.warn(`hub prefs file is not JSON; ignored: ${errMsg(e)}`);
        return undefined;
      }
    })().then((p) => {
      this.#current ??= p;
      return this.#current;
    });
    return this.#loaded;
  }

  /** 저장된 값(없으면 undefined) */
  async get(): Promise<HubSharedPrefs | undefined> {
    await this.#load();
    // 쓰는 중이면 그 결과까지 기다려요(set 직후 get이 옛 값을 보지 않게)
    await this.#chain.catch(() => undefined);
    return this.#current;
  }

  /** 확인(validateHubPrefs)한 뒤 통째로 바꿔요. 파일에 쓴 뒤에 답해요 */
  async set(raw: unknown): Promise<HubPrefsSetResult> {
    const prefs = validateHubPrefs(raw);
    await this.#load();
    const run = this.#chain
      .catch(() => undefined)
      .then(async (): Promise<HubPrefsSetResult> => {
        const before = this.#current === undefined ? undefined : JSON.stringify(this.#current);
        const text = JSON.stringify(prefs);
        if (before === text) return { prefs, changed: false };
        await atomicWriteFile(this.file, `${JSON.stringify(prefs, null, 2)}\n`);
        this.#current = prefs;
        return { prefs, changed: true };
      });
    this.#chain = run;
    return run;
  }

  /** 끝내기 전에 남은 쓰기를 기다려요 */
  async flush(): Promise<void> {
    await this.#chain.catch(() => undefined);
  }
}

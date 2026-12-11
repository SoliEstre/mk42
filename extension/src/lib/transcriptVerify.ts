// 보낸 것 확인(ITEM 1) — Enter를 친 뒤 그 세션의 Claude 대화 기록(~/.claude/projects/<프로젝트>/<세션>.jsonl)에 새로 붙은 부분만 읽어
// 설정 명령·프롬프트가 실제로 들어갔는지 봐요. CLI는 보낸 뒤 1초쯤에 이런 줄을 붙여요(2.1.337-2.1.345 실측):
//   - 설정 명령: {"type":"system","subtype":"local_command",…,"commandRun":{"command":"effort","args":"ultracode"}}
//                또는 {"type":"user",…"<command-name>/effort</command-name>…<command-args>ultracode</command-args>…"}
//   - 프롬프트: {"type":"user",…} 안에 JSON으로 이스케이프된 프롬프트 글(queue-operation 줄은 슬래시 명령에도 붙어서 세지 않아요)
// 기록에 NUL·이진 바이트가 섞일 수 있어서 읽은 조각을 문자열로 풀어 includes로만 봐요. 내용은 로그에 남기지 않아요(AGENTS §5.11).
import { open as openFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

/** '/effort ultracode' → {command:'effort', args:'ultracode'} (설정 명령 꼴이 아니면 undefined) */
export function parseSlashCommand(text: string): { command: string; args: string } | undefined {
  const m = /^\/([A-Za-z][\w-]*)(?:\s+(.*))?$/.exec(text.trim());
  if (!m) return undefined;
  return { command: m[1]!, args: (m[2] ?? '').trim() };
}

/** JSON 문자열 안에 쓰인 꼴(앞뒤 따옴표 없이) */
function jsonInner(s: string): string {
  return JSON.stringify(s).slice(1, -1);
}

/** ASCII 밖 글자를 \uXXXX로 쓴 꼴(다른 직렬화기 대비) */
function asciiEscaped(s: string): string {
  return s.replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** 기록 조각을 줄(레코드)로 — NUL은 줄바꿈이 아니라서 그대로 둬요 */
function records(slice: string): string[] {
  return slice.split('\n');
}

/** 설정 명령(/effort X·/model X)이 이 조각에 기록됐는지 */
export function matchesSettingCommand(text: string, slice: string): boolean {
  const c = parseSlashCommand(text);
  if (!c) return false;
  const cmd = jsonInner(c.command);
  const args = jsonInner(c.args);
  const runNeedle = `"commandRun":{"command":"${cmd}","args":"${args}"`;
  const nameNeedle = `<command-name>/${cmd}</command-name>`;
  const argsNeedle = `<command-args>${args}</command-args>`;
  for (const r of records(slice)) {
    if (r.includes('"subtype":"local_command"') && r.includes(runNeedle)) return true;
    if (r.includes('"type":"user"') && r.includes(nameNeedle) && r.includes(argsNeedle)) return true;
  }
  return false;
}

/** 프롬프트를 알아보는 앞부분(코드 포인트 40개, 줄바꿈은 \n으로) */
export const PROMPT_PREFIX_CHARS = 40;

/** 프롬프트가 user 레코드로 이 조각에 기록됐는지(queue-operation enqueue만으로는 아니에요) */
export function matchesPrompt(prompt: string, slice: string): boolean {
  // 앞뒤 공백은 기록에서 빠질 수 있어서(짧은 프롬프트의 끝 줄바꿈 등) 떼고 봐요
  const head = [...prompt.replace(/\r\n?/g, '\n').trim()].slice(0, PROMPT_PREFIX_CHARS).join('').trimEnd();
  if (!head.trim()) return false;
  const raw = jsonInner(head);
  const ascii = asciiEscaped(raw);
  for (const r of records(slice)) {
    if (!r.includes('"type":"user"')) continue;
    if (r.includes(raw) || (ascii !== raw && r.includes(ascii))) return true;
  }
  return false;
}

/** 단계 하나(설정 명령이면 명령 꼴, 아니면 프롬프트)를 확인하는 함수 */
export function stepMatcher(step: { text: string; isSetting: boolean }): (slice: string) => boolean {
  return step.isSetting ? (s) => matchesSettingCommand(step.text, s) : (s) => matchesPrompt(step.text, s);
}

/** 한 번에 읽는 새 부분 상한 */
const MAX_APPENDED_BYTES = 4 * 1024 * 1024;

/** 세션 ID 꼴(파일 이름에 넣어도 되는 것만) */
const SESSION_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** 그 세션의 대화 기록 파일 — 붙은 부분만 읽어요 */
export class TranscriptTail {
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }

  /** <설정 폴더>/projects/<아무 폴더>/<세션>.jsonl 중 처음 보이는 것(없으면 undefined) */
  static async find(configDir: string, sessionId: string): Promise<TranscriptTail | undefined> {
    if (!SESSION_FILE_RE.test(sessionId)) return undefined;
    const projects = join(configDir, 'projects');
    let dirs: string[];
    try {
      dirs = await readdir(projects);
    } catch {
      return undefined;
    }
    for (const d of dirs) {
      const file = join(projects, d, `${sessionId}.jsonl`);
      try {
        if ((await stat(file)).isFile()) return new TranscriptTail(file);
      } catch {
        // 이 폴더에는 없어요
      }
    }
    return undefined;
  }

  /** 지금 크기(못 읽으면 -1) */
  async size(): Promise<number> {
    try {
      return (await stat(this.path)).size;
    } catch {
      return -1;
    }
  }

  /** offset 뒤에 붙은 부분(UTF-8로 풀어요, 4MB까지) */
  async readFrom(offset: number): Promise<string> {
    let fh;
    try {
      fh = await openFile(this.path, 'r');
    } catch {
      return '';
    }
    try {
      const { size } = await fh.stat();
      const start = Math.max(0, offset);
      if (size <= start) return '';
      const len = Math.min(size - start, MAX_APPENDED_BYTES);
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, start);
      return buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      await fh.close();
    }
  }
}

/**
 * offset 뒤에 붙은 부분에 match가 보일 때까지 pollMs마다 봐요(timeoutMs까지). 보이면 true.
 * sleep은 시험에서 바꿔요.
 */
export async function waitForRecord(
  tail: Pick<TranscriptTail, 'readFrom'>,
  offset: number,
  match: (slice: string) => boolean,
  o: { timeoutMs: number; pollMs: number; sleep?: (ms: number) => Promise<void>; now?: () => number },
): Promise<boolean> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const deadline = now() + o.timeoutMs;
  for (;;) {
    if (match(await tail.readFrom(offset))) return true;
    if (now() >= deadline) return false;
    await sleep(o.pollMs);
  }
}

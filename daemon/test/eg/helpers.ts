// EG 시험 공용 — 임시 폴더에 파일 나무를 만들어요(실제 ~/.claude·EG·Mark42 폴더는 건드리지 않아요).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setOpenSpy, type OpenAttempt } from '../../src/eg/fsGuard.ts';

export function tmp(prefix = 'mk42-eg-'): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** { 'a/b.txt': '내용' } → 파일들. 값이 null이면 폴더만 */
export function writeTree(root: string, files: Record<string, string | object | null>): void {
  for (const [rel, content] of Object.entries(files)) {
    const p = join(root, ...rel.split('/'));
    if (content === null) {
      mkdirSync(p, { recursive: true });
      continue;
    }
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content));
  }
}

/** 열기 시도를 모아요 — 끝나면 stop() */
export function spyOpens(): { attempts: OpenAttempt[]; stop: () => void } {
  const attempts: OpenAttempt[] = [];
  setOpenSpy((a) => attempts.push(a));
  return { attempts, stop: () => setOpenSpy(undefined) };
}

/** 비밀 급 이름 — 어떤 경우에도 열지 않아야 해요 */
export const SECRET_NAMES = [
  'key.json',
  'ws-keys.json',
  'access.json',
  'operators.json',
  'collab.key',
  'feedback.jsonl',
  '.vapid.json',
  '.push-subs.json',
  'uplink.json',
  'observer.a.local.json',
  'seats-off.local.json',
  'x.key',
  '.env',
];

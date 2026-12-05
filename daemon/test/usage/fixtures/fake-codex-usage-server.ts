// 가짜 `codex app-server` — 사용량 리더 시험용(account/rateLimits/read). 테스트에서 node로 실행해요.
// 환경 변수: FAKE_RATE_LIMITS(응답 JSON 파일), FAKE_LOG(받은 메서드 기록 파일), FAKE_MODE(normal|hang|error|needNull)
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const mode = process.env.FAKE_MODE ?? 'normal';
const logFile = process.env.FAKE_LOG;
const record = (line: string) => {
  if (logFile) appendFileSync(logFile, line + '\n');
};
record(`argv ${process.argv.slice(2).join(' ')}`);

type Msg = { id?: number | string; method?: string; params?: unknown };
const send = (m: unknown) => process.stdout.write(JSON.stringify(m) + '\n');

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const m = JSON.parse(line) as Msg;
  record(`${m.method ?? 'response'} ${JSON.stringify(m.params ?? null)}`);
  if (m.method === 'initialized') {
    // 알림·서버 요청 — 클라이언트는 무시·거절해야 해요
    send({ method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'codex' } } });
    send({ id: 'srv-1', method: 'item/commandExecution/requestApproval', params: {} });
    return;
  }
  if (m.id === undefined) return;
  switch (m.method) {
    case 'initialize':
      return send({ id: m.id, result: { userAgent: 'fake/0' } });
    case 'account/rateLimits/read':
      if (mode === 'hang') return;
      if (mode === 'error') return send({ id: m.id, error: { code: -32603, message: 'not signed in as someone@example.com at C:\\Users\\x\\.codex' } });
      if (mode === 'needNull' && m.params !== null) return send({ id: m.id, error: { code: -32602, message: 'invalid params' } });
      return send({ id: m.id, result: JSON.parse(readFileSync(process.env.FAKE_RATE_LIMITS!, 'utf8')) });
    case 'account/rateLimitResetCredit/consume':
      record('CONSUME REACHED SERVER');
      return send({ id: m.id, result: {} });
    default:
      return send({ id: m.id, error: { code: -32601, message: `unknown ${m.method}` } });
  }
});
rl.on('close', () => {
  record('stdin closed');
  process.exit(0);
});

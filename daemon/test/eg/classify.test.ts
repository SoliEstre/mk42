// CLASSIFY 이식 대조 — 고정본(vendored) 원문 블록을 vm으로 돌려 TS 이식과 같은 답인지 봐요. 상류 파일이 있으면 고정본과도 대조해요.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { ALLOWLIST, CLASSIFY_UPSTREAM, classify, EXCLUDE_NAMES, EXCLUDE_TYPE_PREFIX } from '../../src/eg/classify.ts';
import { redact } from '../../src/eg/redact.ts';

const FIXTURE = join(fileURLToPath(new URL('.', import.meta.url)), 'fixtures', 'classify-block.cjs.txt');
const requireCjs = createRequire(import.meta.url);

function blockOf(text: string): string {
  const L = text.replace(/\r\n/g, '\n').split('\n');
  const b = L.findIndex((l) => l.includes('CLASSIFY BEGIN'));
  const e = L.findIndex((l) => l.includes('CLASSIFY END'));
  assert.ok(b >= 0 && e > b, 'CLASSIFY markers');
  return `${L.slice(b, e + 1).join('\n')}\n`;
}

/** 원문을 vm에서 — SELF_AGENT_ID는 env로 */
interface Upstream {
  classifyMeaningful: (o: unknown) => unknown;
  redactSecrets: (s: string) => string;
  ALLOWLIST: Set<string>;
  EXCLUDE_NAMES: Set<string>;
  EXCLUDE_TYPE_PREFIX: string[];
}
function upstream(self: string | null): Upstream {
  const code = readFileSync(FIXTURE, 'utf8');
  const ctx = createContext({
    process: { env: self ? { SELF_AGENT_ID: self } : {} },
    console: { error() {} },
    require: (m: string) => requireCjs(m),
  });
  return runInContext(`${code}\n;({ classifyMeaningful, redactSecrets, ALLOWLIST, EXCLUDE_NAMES, EXCLUDE_TYPE_PREFIX })`, ctx);
}

const SELF = 'mark42-agent';
const VECTORS: unknown[] = [
  { t: 1, ev: 'sent', name: 'Report', msgId: 'm1' },
  { ev: 'inbound', msg: { type: 'CUSTOM', name: 'Report', value: {} } },
  { ev: 'inbound', msg: { type: 'CUSTOM', name: 'CUSTOM', value: { name: 'Delegate' } } },
  { ev: 'inbound', msg: { type: 'CUSTOM', value: { name: 'Request' } } },
  { ev: 'inbound', msg: { type: 'CUSTOM', name: 'Other', value: { name: 'Request' } } },
  { ev: 'inbound', msg: { type: 'CUSTOM', name: 'Say', targetAgentId: SELF, value: { text: 'hi' } } },
  { ev: 'inbound', msg: { type: 'CUSTOM', name: 'Say', targetAgentId: 'someone-else', value: { text: 'hi' } } },
  { ev: 'inbound', msg: { type: 'CUSTOM', name: 'Say', value: { addressee: [SELF, 'x'] } } },
  { ev: 'inbound', msg: { type: 'CUSTOM', name: 'Ack', targetAgentId: SELF, value: { ackFor: 'm1' } } },
  { ev: 'inbound', msg: { type: 'CUSTOM', name: 'Ack', targetAgentId: SELF, value: { ackFor: 'm1', text: '재기동 끝났어요' } } },
  { ev: 'inbound', msg: { type: 'CUSTOM', name: 'AckProcessed', targetAgentId: SELF, value: { ackFor: 'm1', tier: 'processed' } } },
  { ev: 'inbound', msg: { type: 'CUSTOM', name: 'AckCumulative', targetAgentId: SELF, value: { upTo: 3 } } },
  { ev: 'inbound', msg: { type: 'CUSTOM', name: 'KeyIssued', targetAgentId: SELF, value: { key: 'ck-ABCDEFGHIJ' } } },
  { ev: 'inbound', msg: { type: 'CUSTOM', name: 'AgentHello', targetAgentId: SELF, value: { agentId: 'x' } } },
  { ev: 'inbound', msg: { type: 'TEXT_MESSAGE_CONTENT', targetAgentId: SELF, delta: 'x' } },
  { ev: 'inbound', msg: { type: 'RUN_STARTED', targetAgentId: SELF } },
  { ev: 'inbound', msg: { type: 'CUSTOM', name: 'RelayUnreachable', source: 'server', value: { msgId: 'm9', targetAgentId: 'peer' } } },
  { ev: 'inbound', msg: { type: 'CUSTOM', name: 'UserPrompt', source: 'board', value: { text: 'go' } } },
  { ev: 'inbound', msg: { type: 'CUSTOM', name: 'Response', targetAgentId: SELF } },
  { ev: 'inbound', msg: { type: 'CUSTOM', name: 'Ping', targetAgentId: SELF } },
  { ev: 'inbound', msg: { type: 'CUSTOM', name: 'Pong', targetAgentId: SELF } },
  { ev: 'inbound', msg: { type: 'CUSTOM', name: 'Heartbeat', targetAgentId: SELF } },
  { ev: 'inbound', msg: { type: 'CUSTOM', name: 'OnboardAck', targetAgentId: SELF, value: {} } },
  { ev: 'inbound', msg: { type: 'X', targetAgentId: SELF } },
  { ev: 'inbound', msg: { targetAgentId: SELF } },
  { ev: 'inbound', msg: { name: 'AgentText', value: {} } },
  { ev: 'inbound', msg: { name: 'ArtifactChunk', targetAgentId: SELF, value: {} } },
  { ev: 'inbound', msg: { name: 'ArtifactManifest' } },
  { ev: 'inbound', msg: { name: 'CUSTOM', targetAgentId: SELF, value: { name: 'Handshake' } } },
  { ev: 'inbound', msg: { name: 'CUSTOM', targetAgentId: SELF, value: { name: 'Ack', ackFor: 'x' } } },
  { name: 'UserPrompt', text: 'local bridge record' },
  { type: 'CUSTOM', name: 'Command', value: { cmd: 'stop' } },
  { type: 'CUSTOM', name: 'Whatever', targetAgentId: SELF },
  { msg: 'string-msg' },
  { msg: null, name: 'Report' },
  {},
  null,
  42,
  'plain',
  { ev: 'inbound', msg: { name: 7, targetAgentId: SELF } },
  { ev: 'inbound', msg: { name: 'Say', value: { addressee: 'not-array' }, targetAgentId: 'x' } },
];

test('고정본 CLASSIFY 블록 sha256이 이식 머리말과 같아요', () => {
  const block = blockOf(readFileSync(FIXTURE, 'utf8'));
  assert.equal(createHash('sha256').update(block).digest('hex'), CLASSIFY_UPSTREAM.blockSha256);
});

test('이름 집합이 원문과 같아요(ALLOWLIST·EXCLUDE_NAMES·접두)', () => {
  const up = upstream(null);
  assert.deepEqual([...ALLOWLIST].sort(), [...up.ALLOWLIST].sort());
  assert.deepEqual([...EXCLUDE_NAMES].sort(), [...up.EXCLUDE_NAMES].sort());
  assert.deepEqual([...EXCLUDE_TYPE_PREFIX], [...up.EXCLUDE_TYPE_PREFIX]);
});

for (const self of [SELF, null]) {
  test(`이식 = 원문 (self=${self ?? 'null'}) — ${VECTORS.length}개 벡터`, () => {
    const up = upstream(self);
    for (const [i, v] of VECTORS.entries()) {
      const want = up.classifyMeaningful(structuredClone(v));
      const got = classify(structuredClone(v), self);
      assert.deepEqual(got, want === undefined ? null : JSON.parse(JSON.stringify(want)), `vector #${i}: ${JSON.stringify(v)}`);
    }
  });
}

test('가림 — 원문 redactSecrets와 같은 자리를 가려요', () => {
  const up = upstream(null);
  for (const s of ['key ck-ABCDEFGH and lk-123456', '{"k":"pk-abcdef_1234"}', 'sk-short', 'desk-12345678', 'uk-ZZZZZZZZZZZZ.']) {
    const ours = redact(s);
    const theirs = up.redactSecrets(s);
    // 원문은 <가림 fp:…>, 우리는 <redacted> — 가린 자리(접두)가 같아야 해요
    assert.equal(ours.replace(/<redacted>/g, '#'), theirs.replace(/<가림 fp:[0-9a-f?]+>/g, '#'), s);
  }
});

const LIVE = process.env.MARK42_EG_REPO ?? 'C:/Dev/EstreGenesis/EstreGenesis';
const LIVE_FILES = ['constellation/reference/runtime/stop-hook/pre-send-probe.cjs', 'plugins/constellation/hooks/pre-send-probe.cjs'].map((f) => join(LIVE, f));
test('상류 원본과 고정본 대조(상류 저장소가 있을 때만)', { skip: !LIVE_FILES.every((f) => existsSync(f)) && 'EstreGenesis 저장소 없음' }, () => {
  const fixture = blockOf(readFileSync(FIXTURE, 'utf8'));
  for (const f of LIVE_FILES) assert.equal(blockOf(readFileSync(f, 'utf8')), fixture, `상류 CLASSIFY가 바뀌었어요(${f}) — classify.ts와 고정본을 함께 갱신해요`);
});

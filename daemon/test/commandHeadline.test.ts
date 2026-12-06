// commandHeadline — «실행» 보기 Codex·Antigravity 제목(명령 첫 줄)의 비밀 가리기와 긴 줄 비용
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandHeadline, MASK } from '../src/tasks/common.ts';

const V = 'S3cretV4lue';

test('commandHeadline: masks common credential forms; the value never shows', () => {
  const cases: [string, string][] = [
    ['docker login -u me -p S3cretV4lue registry.io', `docker login -u me -p ${MASK} registry.io`],
    ['mysql -u root -pS3cretV4lue db', `mysql -u root -p${MASK} db`],
    ['sshpass -p S3cretV4lue ssh h', `sshpass -p ${MASK} ssh h`],
    ['curl -u admin:S3cretV4lue https://x', `curl -u admin:${MASK} https://x`],
    ['curl --user "admin:S3cretV4lue" https://x', `curl --user "admin:${MASK}" https://x`],
    [`curl -d '{"password":"S3cretV4lue"}' https://x`, `curl -d '{"password":${MASK}}' https://x`],
    ['curl -d "{\\"api_key\\": \\"S3cretV4lue\\"}" https://x', `curl -d "{\\"api_key\\": ${MASK}}" https://x`],
    ['$pass = "S3cretV4lue"', `$pass = ${MASK}`],
    ['$DB_PASS="S3cretV4lue"; run', `$DB_PASS=${MASK}; run`],
    ['$pw = ConvertTo-SecureString "S3cretV4lue" -AsPlainText -Force', `$pw = ConvertTo-SecureString ${MASK} -AsPlainText -Force`],
    ['ConvertTo-SecureString -String \'S3cretV4lue\' -AsPlainText -Force', `ConvertTo-SecureString -String ${MASK} -AsPlainText -Force`],
    ['ConvertTo-SecureString -AsPlainText -Force -String S3cretV4lue', `ConvertTo-SecureString -AsPlainText -Force -String ${MASK}`],
    ['npm config set //registry.npmjs.org/:_authToken S3cretV4lue', `npm config set //registry.npmjs.org/:_authToken ${MASK}`],
    ['yarn config set npmAuthToken S3cretV4lue', `yarn config set npmAuthToken ${MASK}`],
    ['git clone https://S3cretV4lue@github.com/a/b', `git clone https://${MASK}@github.com/a/b`],
    ['git push https://user:S3cretV4lue@host/repo', `git push https://${MASK}@host/repo`],
    ['echo glpat-S3cretV4lueS3cretV4lue12', `echo ${MASK}`],
    ['echo npm_S3cretV4lueS3cretV4lueS3cretV4lue', `echo ${MASK}`],
    ['echo hf_S3cretV4lueS3cretV4lueS3cretV4lue', `echo ${MASK}`],
    ['echo xapp-1-S3cretV4lue', `echo ${MASK}`],
    // 이미 가리던 모양
    ['npm test -- --token S3cretV4lue', `npm test -- --token ${MASK}`],
    ['$env:X_TOKEN = "S3cretV4lue"', `$env:X_TOKEN = ${MASK}`],
    ['curl -H "Authorization: Bearer S3cretV4lue" https://x', `curl -H "Authorization: ${MASK}" https://x`],
    ['psql postgres://user:S3cretV4lue@db/x', `psql postgres://${MASK}@db/x`],
  ];
  for (const [cmd, want] of cases) {
    const got = commandHeadline(cmd);
    assert.equal(got, want, cmd.replace(V, 'V'));
    assert.ok(!got!.includes(V), `value leaked: ${want}`);
  }
});

test('commandHeadline: leaves ordinary commands alone (ports, bypass, plain URLs, e-mail query)', () => {
  for (const cmd of [
    'docker run -p 8080:80 -u app image',
    'ssh -p 2222 host',
    'Set-ExecutionPolicy Bypass -Scope Process',
    '$bypass = $true',
    'curl https://example.com/path?email=a@b.com',
    'git status',
    'cp -u -p src dst',
  ]) {
    assert.equal(commandHeadline(cmd), cmd);
  }
});

test('commandHeadline: first non-empty line only, clipped to 120', () => {
  assert.equal(commandHeadline('\n  \r\nnpm test\nrm -rf x'), 'npm test');
  assert.equal(commandHeadline('   \n\t\n'), undefined);
  const long = `echo ${'word '.repeat(100)}`;
  const got = commandHeadline(long)!;
  assert.equal(got.length, 120);
  assert.ok(got.endsWith('…'));
});

test('commandHeadline: very long lines cost a bounded prefix, not quadratic time (no daemon stall)', () => {
  const b64url = Array.from({ length: 100_000 }, (_, i) => 'Ab0-_'[i % 5]).join('');
  const inputs = [
    `echo ${b64url} | base64 -d > f`,
    '-'.repeat(256 * 1024),
    `echo ${'a.'.repeat(128 * 1024)}`,
    `echo ${'ab-'.repeat(80 * 1024)}`,
    `${' '.repeat(300 * 1024)}x`,
  ];
  for (const s of inputs) {
    const t0 = performance.now();
    const got = commandHeadline(s);
    const ms = performance.now() - t0;
    assert.ok(ms < 200, `took ${Math.round(ms)} ms for ${s.length} chars`);
    assert.ok(got === undefined || got.length <= 120);
  }
});

test('commandHeadline: a secret cut at the scan boundary does not leave its start behind', () => {
  // 공백이 많아 잘린 자리가 화면 120자 안으로 들어오는 경우 — 걸친 낱말은 버려요
  const cmd = `run ${'--token x '.repeat(100)}--token ${'Z'.repeat(5000)}`;
  const got = commandHeadline(cmd)!;
  assert.ok(!got.includes('ZZZ'));
});

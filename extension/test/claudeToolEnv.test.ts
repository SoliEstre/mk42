import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLAUDE_POWERSHELL_TOOL_ENV, ensureClaudePowerShellTool, MK42_APP_NAME } from '../src/lib/claudeToolEnv.ts';

test('claude PowerShell tool: a Mk42 window on Windows turns it on (telemetry off → no feature flags, 교훈 014)', () => {
  const env: Record<string, string | undefined> = { PATH: 'p' };
  assert.equal(ensureClaudePowerShellTool(env, 'win32', MK42_APP_NAME), true);
  assert.equal(env[CLAUDE_POWERSHELL_TOOL_ENV], '1');
  assert.equal(ensureClaudePowerShellTool(env, 'win32', MK42_APP_NAME), false, 'once is enough');
});

test('claude PowerShell tool: the user value wins in any case; other apps and platforms are left alone', () => {
  const off: Record<string, string | undefined> = { claude_code_use_powershell_tool: '0' };
  assert.equal(ensureClaudePowerShellTool(off, 'win32', MK42_APP_NAME), false);
  assert.deepEqual(off, { claude_code_use_powershell_tool: '0' });

  for (const [platform, appName] of [
    ['win32', 'Visual Studio Code'],
    ['linux', MK42_APP_NAME],
    ['darwin', MK42_APP_NAME],
  ] as const) {
    const env: Record<string, string | undefined> = {};
    assert.equal(ensureClaudePowerShellTool(env, platform, appName), false, `${platform}/${appName}`);
    assert.deepEqual(env, {});
  }

  // a key present but undefined (deleted with `= undefined`) does not count as the user's choice
  const unset: Record<string, string | undefined> = { [CLAUDE_POWERSHELL_TOOL_ENV]: undefined };
  assert.equal(ensureClaudePowerShellTool(unset, 'win32', MK42_APP_NAME), true);
  assert.equal(unset[CLAUDE_POWERSHELL_TOOL_ENV], '1');
});

// Mk42 창에서 Claude Code의 PowerShell 도구가 꺼지는 것을 막아요.
// Claude Code 확장은 호스트의 원격 측정이 꺼져 있으면 CLI를 DISABLE_TELEMETRY=1로 띄우고(`vscode.env.isTelemetryEnabled ? {} :
// {DISABLE_TELEMETRY:"1"}`), 그러면 CLI가 기능 스위치를 받아 오지 않아요. PowerShell 도구는 Windows에서 그 스위치로 켜지는데
// (Git Bash가 있을 때), Mk42는 원격 측정을 꺼 둔 빌드라 같은 계정의 VS Code에서는 되던 도구가 Mk42에서는 늘 빠졌어요.
// 이 환경 변수가 있으면 CLI는 스위치 대신 그 값을 따라요. 확장은 CLI 환경을 확장 호스트의 process.env에서 시작하니,
// 여기(같은 확장 호스트)에 넣어 두면 그대로 넘어가요. 데몬이 띄운 새 main은 이미 갖고 있고(daemon launcher mark42LaunchEnv),
// 이쪽은 옛 main에 붙은 창을 다시 로드했을 때를 맡아요.

/** Claude Code CLI가 PowerShell 도구를 켤지 정하는 환경 변수 */
export const CLAUDE_POWERSHELL_TOOL_ENV = 'CLAUDE_CODE_USE_POWERSHELL_TOOL';

/** Mk42 패치 빌드의 `vscode.env.appName` */
export const MK42_APP_NAME = 'Mark42';

/**
 * Windows의 Mk42 창이면 그 변수를 켜요. 이미 값이 있으면(사용자가 환경 변수로 정함 — 끄려면 `0`) 건드리지 않아요.
 * Claude Code 설정 `claudeCode.environmentVariables`에 같은 이름을 적으면 그쪽이 이겨요(확장이 process.env 위에 덮어요).
 * @returns 이번에 넣었으면 true
 */
export function ensureClaudePowerShellTool(env: Record<string, string | undefined>, platform: string, appName: string): boolean {
  if (platform !== 'win32' || appName !== MK42_APP_NAME) return false;
  // Windows 환경 변수 이름은 대소문자를 가리지 않아요
  if (Object.keys(env).some((k) => k.toUpperCase() === CLAUDE_POWERSHELL_TOOL_ENV && env[k] !== undefined)) return false;
  env[CLAUDE_POWERSHELL_TOOL_ENV] = '1';
  return true;
}

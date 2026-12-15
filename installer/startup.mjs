import {spawnSync} from 'node:child_process';

export function assertLegacyStartupCompatible({platform = process.platform, run = spawnSync} = {}) {
  if (platform !== 'win32') return;

  // A separate Desktop Primary Runtime can be installed even when the supplied
  // CLI points at a cache or at a different Codex package.
  const probe = run('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; " +
    "if(Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*'){ 'primary' } " +
    "elseif(Get-AppxPackage -Name 'OpenAI.Codex' | Where-Object { $_.Version -ge [version]'26.1117.4957.0' }){ 'desktop' } " +
    "else{ 'none' }",
  ], {encoding: 'utf8', windowsHide: true, timeout: 8000});
  const status = probe.stdout?.trim();
  if (probe.status !== 0 || !['primary', 'desktop', 'none'].includes(status)) {
    throw Error('无法确认 Codex 桌面启动方式，已保留原生启动。请使用 --activate。');
  }
  if (status === 'primary') {
    throw Error('检测到 Codex Desktop Primary Runtime，已拒绝设置 CODEX_CLI_PATH。请使用 --activate 保留原生启动。');
  }
  if (status === 'desktop') {
    throw Error('检测到新版 Codex 桌面，已拒绝设置 CODEX_CLI_PATH。请使用 --activate 保留原生启动。');
  }
}

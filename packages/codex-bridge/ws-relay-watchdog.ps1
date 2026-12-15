param(
  [Parameter(Mandatory = $true)][string]$Config,
  [ValidateRange(1, 65535)][int]$Port = 19391,
  [string]$Node = 'node.exe'
)

$ErrorActionPreference = 'Stop'
$relay = Join-Path $PSScriptRoot 'ws-relay.mjs'
$configPath = (Resolve-Path -LiteralPath $Config).Path
$nodePath = (Get-Command -Name $Node -CommandType Application).Source
$log = Join-Path (Split-Path -Parent $configPath) 'ws-relay-watchdog.log'
while ($true) {
  $child = Start-Process -FilePath $nodePath -ArgumentList ('"{0}" {1} "{2}"' -f $relay, $Port, $configPath) -WindowStyle Hidden -Wait -PassThru
  Add-Content -LiteralPath $log -Value ("{0} relay exited with code {1}" -f (Get-Date -Format 'o'), $child.ExitCode)
  Start-Sleep -Seconds 30
}

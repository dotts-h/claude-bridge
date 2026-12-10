#Requires -Version 5.1
<#
.SYNOPSIS
Registers the Claude Bridge worker as a Task Scheduler entry that starts at logon.
Run from the repo root after `npm ci` and `npm run build`, with .env and worker.config.json in place.
#>
param(
  [string]$RepoDir = (Resolve-Path "$PSScriptRoot\..").Path,
  [string]$TaskName = 'ClaudeBridgeWorker'
)
$ErrorActionPreference = 'Stop'

if ([Environment]::GetEnvironmentVariable('ANTHROPIC_API_KEY', 'User') -or [Environment]::GetEnvironmentVariable('ANTHROPIC_API_KEY', 'Machine')) {
  throw 'ANTHROPIC_API_KEY is set in the user or machine environment. Remove it first; the worker refuses to run with it.'
}
foreach ($f in 'dist\worker\main.js', '.env', 'worker.config.json') {
  if (-not (Test-Path (Join-Path $RepoDir $f))) { throw "Missing $f in $RepoDir. Build and configure first (see README)." }
}

$node = (Get-Command node -ErrorAction Stop).Source
$log = Join-Path $RepoDir 'worker.log'
$action = New-ScheduledTaskAction -Execute 'conhost.exe' `
  -Argument "--headless cmd.exe /c `"`"$node`" dist\worker\main.js >> `"$log`" 2>&1`"" `
  -WorkingDirectory $RepoDir
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Write-Host "Registered and started $TaskName. Log: $log"

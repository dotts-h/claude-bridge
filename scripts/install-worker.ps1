#Requires -Version 5.1
<#
.SYNOPSIS
Registers the Claude Bridge worker as a Task Scheduler task that starts at logon, and starts it.

.DESCRIPTION
Run after `npm ci` and `npm run build`. WorkDir holds .env (WORKER_TOKEN) and worker.config.json;
the worker log goes to WorkDir\worker.log. Running it again with the same settings changes nothing.
-DryRun prints the task XML and registers nothing. -Script runs another node script instead of the
worker, for testing the task itself. See status-worker.ps1 and uninstall-worker.ps1.
#>
param(
  [string]$TaskName = 'ClaudeBridgeWorker',
  [string]$WorkDir = (Resolve-Path "$PSScriptRoot\..").Path,
  [string]$Script = '',
  [switch]$NoStart,
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\worker-task-common.ps1"

$repo = (Resolve-Path "$PSScriptRoot\..").Path
$WorkDir = [IO.Path]::GetFullPath($WorkDir)
$isWorker = $Script -eq ''
if ($isWorker) { $Script = Join-Path $repo 'dist\worker\main.js' }
$Script = [IO.Path]::GetFullPath($Script)
$scriptArgs = if ($isWorker) { "--env-file `"$WorkDir\.env`" --config `"$WorkDir\worker.config.json`"" } else { '' }
$log = Join-Path $WorkDir 'worker.log'
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
$node = if ($nodeCmd) { $nodeCmd.Source } else { 'node.exe' }
$user = "$env:USERDOMAIN\$env:USERNAME"

function Escape([string]$s) { [Security.SecurityElement]::Escape($s) }

function Render([string]$hash) {
  $arguments = "--headless `"$node`" `"$repo\scripts\run-logged.mjs`" `"$log`" `"$Script`" $scriptArgs".TrimEnd()
  @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Claude Bridge worker ($(Escape $Script)). settings-hash:$hash</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>$(Escape $user)</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>$(Escape $user)</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>conhost.exe</Command>
      <Arguments>$(Escape $arguments)</Arguments>
      <WorkingDirectory>$(Escape $WorkDir)</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"@
}

$sha = [Security.Cryptography.SHA256]::Create()
$hash = -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes((Render ''))) | Select-Object -First 8 | ForEach-Object { $_.ToString('x2') })
$xml = Render $hash

if ($DryRun) {
  Write-Output $xml
  return
}

if ([Environment]::GetEnvironmentVariable('ANTHROPIC_API_KEY', 'User') -or [Environment]::GetEnvironmentVariable('ANTHROPIC_API_KEY', 'Machine')) {
  throw 'ANTHROPIC_API_KEY is set in the user or machine environment. Remove it first; the worker refuses to run with it.'
}
if (-not $nodeCmd) { throw 'node is not on PATH.' }
$required = @($Script)
if ($isWorker) { $required += (Join-Path $WorkDir '.env'), (Join-Path $WorkDir 'worker.config.json') }
foreach ($f in $required) {
  if (-not (Test-Path $f)) { throw "Missing $f. Build and configure first (see README)." }
}

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing -and $existing.Description -like "*settings-hash:$hash") {
  Write-Host "$TaskName is already registered with these settings."
} else {
  if ($existing) { Stop-WorkerTask $existing }
  Register-ScheduledTask -TaskName $TaskName -Xml $xml -Force | Out-Null
  Write-Host "$(if ($existing) { 'Updated' } else { 'Registered' }) $TaskName."
}
if (-not $NoStart -and (Get-ScheduledTask -TaskName $TaskName).State -ne 'Running') {
  Start-ScheduledTask -TaskName $TaskName
  Write-Host "Started $TaskName."
}
Write-Host "Log: $log. Check it with: scripts\status-worker.ps1 -TaskName $TaskName"

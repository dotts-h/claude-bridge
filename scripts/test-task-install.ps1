#Requires -Version 5.1
<#
.SYNOPSIS
Registers a Task Scheduler task with install-worker.ps1 that runs a harmless heartbeat script, checks it
runs and that a second install changes nothing, removes it with uninstall-worker.ps1, and checks it is
gone. Leaves no task behind, even on failure.
#>
param([string]$TaskName = 'ClaudeBridgeWorkerTest')
$ErrorActionPreference = 'Stop'

function Check([bool]$ok, [string]$what) {
  if (-not $ok) { throw "FAILED: $what" }
  Write-Host "ok: $what"
}

function Wait-Until([scriptblock]$cond, [int]$seconds = 30) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    if (& $cond) { return $true }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { throw "$TaskName already exists; remove it first." }
$dir = Join-Path ([IO.Path]::GetTempPath()) "claude-bridge-task-test-$PID"
New-Item -ItemType Directory -Force $dir | Out-Null
$beat = Join-Path $dir 'heartbeat.txt'
$script = Join-Path $dir 'heartbeat.mjs'
Set-Content -Path $script -Encoding ascii -Value @"
import fs from 'node:fs';
setInterval(() => fs.writeFileSync('heartbeat.txt', String(Date.now())), 500);
"@

try {
  $xml = & "$PSScriptRoot\install-worker.ps1" -TaskName $TaskName -WorkDir $dir -Script $script -DryRun | Out-String
  Check ([xml]$xml).Task.Actions.Exec.Arguments.Contains($script) 'dry run prints task XML that runs the script'
  Check (-not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) 'dry run registers nothing'

  & "$PSScriptRoot\install-worker.ps1" -TaskName $TaskName -WorkDir $dir -Script $script
  Write-Host '--- Get-ScheduledTask after install'
  Get-ScheduledTask -TaskName $TaskName | Format-Table TaskName, State, TaskPath -AutoSize | Out-String | Write-Host
  Check (Wait-Until { (Test-Path $beat) -and ([long](Get-Content $beat)) -gt ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - 3000) }) 'the task runs the script'

  $second = & "$PSScriptRoot\install-worker.ps1" -TaskName $TaskName -WorkDir $dir -Script $script 6>&1 | Out-String
  Check ($second -match 'already registered with these settings') 'a second install changes nothing'

  & "$PSScriptRoot\status-worker.ps1" -TaskName $TaskName | Out-String | Write-Host

  & "$PSScriptRoot\uninstall-worker.ps1" -TaskName $TaskName
  Write-Host '--- Get-ScheduledTask after uninstall'
  $after = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Write-Host $(if ($after) { $after | Format-Table TaskName, State | Out-String } else { "(no task named $TaskName)" })
  Check (-not $after) 'uninstall removes the task'
  $last = [long](Get-Content $beat)
  Start-Sleep -Seconds 2
  Check ([long](Get-Content $beat) -eq $last) 'the script stopped with the task'
  $again = & "$PSScriptRoot\uninstall-worker.ps1" -TaskName $TaskName 6>&1 | Out-String
  Check ($again -match 'is not installed') 'a second uninstall does nothing'
  Write-Host 'PASS'
} finally {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "cleanup: removed $TaskName"
  }
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like "*$script*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  Remove-Item -Recurse -Force $dir -ErrorAction SilentlyContinue
}

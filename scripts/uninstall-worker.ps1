#Requires -Version 5.1
<#
.SYNOPSIS
Stops and removes the Claude Bridge worker task, then kills any Claude process the worker left behind.
Running it when the task is not installed does nothing.
#>
param([string]$TaskName = 'ClaudeBridgeWorker')
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\worker-task-common.ps1"

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $task) {
  Write-Host "$TaskName is not installed."
  return
}
$workDir = $task.Actions[0].WorkingDirectory
Stop-WorkerTask $task
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
Write-Host "Removed $TaskName."

$worker = Join-Path (Resolve-Path "$PSScriptRoot\..").Path 'dist\worker\main.js'
$config = Join-Path $workDir 'worker.config.json'
if ((Test-Path $worker) -and (Test-Path $config)) {
  & node $worker --config $config --cleanup
}

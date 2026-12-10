#Requires -Version 5.1
param([string]$TaskName = 'ClaudeBridgeWorker')
$ErrorActionPreference = 'Stop'

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $task) {
  Write-Host "$TaskName is not installed."
  return
}
Stop-ScheduledTask -TaskName $TaskName
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
Write-Host "Removed $TaskName. The worker process stops with the task."

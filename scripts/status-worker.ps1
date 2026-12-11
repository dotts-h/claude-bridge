#Requires -Version 5.1
<#
.SYNOPSIS
Shows whether the Claude Bridge worker task is installed and running, its last result, and the node
process it runs. Exits 1 when the task is not installed.
#>
param([string]$TaskName = 'ClaudeBridgeWorker')
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\worker-task-common.ps1"

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $task) {
  Write-Host "$TaskName is not installed."
  exit 1
}
$info = Get-ScheduledTaskInfo -TaskName $TaskName
[pscustomobject]@{
  TaskName       = $task.TaskName
  State          = $task.State
  LastRunTime    = $info.LastRunTime
  LastTaskResult = $info.LastTaskResult
  WorkDir        = $task.Actions[0].WorkingDirectory
  Description    = $task.Description
} | Format-List

$processes = Get-WorkerTaskProcesses $task
if ($processes) {
  $processes | Select-Object ProcessId, CreationDate, CommandLine | Format-Table -AutoSize -Wrap
} else {
  Write-Host 'No process for this task is running.'
}

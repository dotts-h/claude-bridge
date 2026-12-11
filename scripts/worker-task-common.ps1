function Get-WorkerTaskProcesses($task) {
  $log = Join-Path $task.Actions[0].WorkingDirectory 'worker.log'
  $all = @(Get-CimInstance Win32_Process)
  $wrappers = @($all | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like '*run-logged.mjs*' -and $_.CommandLine -like "*$log*" })
  $ids = @($wrappers | ForEach-Object { $_.ProcessId })
  $wrappers + @($all | Where-Object { $ids -contains $_.ParentProcessId })
}

function Stop-WorkerTask($task) {
  if ($task.State -eq 'Running') { Stop-ScheduledTask -TaskName $task.TaskName }
  foreach ($p in Get-WorkerTaskProcesses $task | Where-Object { $_.CommandLine -like '*run-logged.mjs*' }) {
    & taskkill.exe /PID $p.ProcessId /T /F 2>&1 | Out-Null
  }
}

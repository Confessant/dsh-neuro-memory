param([Parameter(Mandatory)][ValidateSet('Backup','Stability')][string]$Kind)
$ErrorActionPreference='Stop'
$name='DSH-Neuro-Codex-'+$Kind
$task=Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
if(!$task -or $task.State -ne 'Ready'){return 'inactive'}
$expected=if($Kind -eq 'Backup'){'DSH Rescue 20 minute offline backup v1'}else{'DSH Neuro offline rotating tests v1'}
$folder=if($Kind -eq 'Backup'){Join-Path (Split-Path $PSScriptRoot) 'backup'}else{$PSScriptRoot}
$exe=if($Kind -eq 'Backup'){'pythonw.exe'}else{'powershell.exe'}
if($task.Description -ne $expected -or @($task.Actions).Count -ne 1 -or
   $task.Actions.WorkingDirectory -ne $folder -or (Split-Path $task.Actions.Execute -Leaf) -ne $exe){return 'unmanaged'}
$info=Get-ScheduledTaskInfo -TaskPath '\' -TaskName $name
$minutes=((Get-Date).ToUniversalTime()-$info.LastRunTime.ToUniversalTime()).TotalMinutes
if($minutes -ge -1 -and $minutes -lt 25){return 'recent'}
Start-ScheduledTask -TaskName $name -TaskPath '\'
return 'started'

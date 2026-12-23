param([Parameter(Mandatory)][string]$NodePath)
$ErrorActionPreference='Stop'
$name='DSH-Neuro-Codex-Resident'
$task=Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
if(!$task -or $task.State -ne 'Ready'){return 'inactive'}
$folder=Join-Path (Split-Path $PSScriptRoot) 'resident-agent'
$scriptFile=Join-Path $folder 'supervisor.mjs'
$data=Join-Path $env:USERPROFILE '.dsh\neuro-memory-codex'
$state=Join-Path $env:LOCALAPPDATA 'DSH-Neuro-Resident'
$expected='"'+$scriptFile+'" "'+$data+'" "'+$state+'"'
if($task.Description -ne 'Managed by DSH Neuro Codex supervisor' -or
   @($task.Actions).Count -ne 1 -or $task.Actions.WorkingDirectory -ne $folder -or
   $task.Actions.Execute -ne $NodePath -or $task.Actions.Arguments -ne $expected){return 'unmanaged'}
$info=Get-ScheduledTaskInfo -TaskName $name -TaskPath '\'
if($info.LastTaskResult -eq 0 -or ((Get-Date)-$info.LastRunTime).TotalSeconds -lt 60){return 'recent-or-clean'}
if((Test-Path -LiteralPath (Join-Path $state 'stop')) -or !(Test-Path -LiteralPath (Join-Path $state 'monitor.pid'))){return 'inactive'}
Start-ScheduledTask -TaskName $name -TaskPath '\'
return 'requested'

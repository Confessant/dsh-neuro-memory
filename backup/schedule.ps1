[CmdletBinding(SupportsShouldProcess)]
param([ValidateSet('Install','Remove','Status')][string]$Action='Install')
$ErrorActionPreference='Stop'
$name='DSH-Neuro-Codex-Backup'
$tag='DSH Rescue 20 minute offline backup v1'
$existing=Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
if($existing -and $existing.Description -ne $tag){throw 'Task name already in use'}
if($Action -eq 'Status'){Get-ScheduledTaskInfo -TaskName $name -TaskPath '\';return}
if($Action -eq 'Remove'){
 if($existing -and $PSCmdlet.ShouldProcess($name,'Remove managed backup task only')){
  Unregister-ScheduledTask -TaskName $name -TaskPath '\' -Confirm:$false
 }
 return
}
$source=if($env:DSH_HOME){$env:DSH_HOME}else{Join-Path $HOME '.dsh'}
$source=(Resolve-Path -LiteralPath $source).ProviderPath
$dest=Join-Path $env:LOCALAPPDATA 'DSH-Rescue'
$python=(& py.exe -3.14 -c 'import sys;print(sys.executable)').Trim()
$scriptPath=Join-Path $PSScriptRoot 'scheduled.py'
if(!(Test-Path -LiteralPath $python) -or !(Test-Path -LiteralPath $scriptPath)){throw 'Python or script missing'}
$argument='-B "'+$scriptPath+'" "'+$source+'" "'+$dest+'"'
$user=[Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal=New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$trigger=New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(20)) -RepetitionInterval (New-TimeSpan -Minutes 20)
$settings=New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 19) -Hidden
$exe=Join-Path (Split-Path $python) 'pythonw.exe'
if(!(Test-Path -LiteralPath $exe)){throw 'Pythonw missing'}
$task=New-ScheduledTaskAction -Execute $exe -Argument $argument -WorkingDirectory $PSScriptRoot
if($PSCmdlet.ShouldProcess($name,'Install and run backup task')){
 Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $task -Trigger $trigger -Settings $settings -Principal $principal -Description $tag -Force | Out-Null
 Start-ScheduledTask -TaskName $name -TaskPath '\'
}

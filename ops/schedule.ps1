[CmdletBinding(SupportsShouldProcess)]
param([ValidateSet('Install','Remove','Status')][string]$Action='Status')
$ErrorActionPreference='Stop'
$name='DSH-Neuro-Codex-Stability'
$tag='DSH Neuro offline rotating tests v1'
$existing=Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
if($existing -and $existing.Description -ne $tag){throw 'Unrelated task exists'}
if($Action -eq 'Status'){Get-ScheduledTaskInfo -TaskName $name -TaskPath '\';return}
if($Action -eq 'Remove'){
 if($existing -and $PSCmdlet.ShouldProcess($name,'Remove local stability tests')){
  Unregister-ScheduledTask -TaskName $name -TaskPath '\' -Confirm:$false
 }
 return
}
$node=(Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$user=[Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal=New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$trigger=New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(20)) -RepetitionInterval (New-TimeSpan -Minutes 20)
$settings=New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 8) -Hidden
$exe=Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
$command="& '"+$node.Replace("'","''")+"' './cycle.mjs'; exit "+'$LASTEXITCODE'
$task=New-ScheduledTaskAction -Execute $exe -Argument ('-NoProfile -WindowStyle Hidden -NonInteractive -Command "'+$command+'"') -WorkingDirectory $PSScriptRoot
if($PSCmdlet.ShouldProcess($name,'Install rotating test schedule')){
 Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $task -Trigger $trigger -Settings $settings -Principal $principal -Description $tag -Force | Out-Null
 Start-ScheduledTask -TaskName $name -TaskPath '\'
}

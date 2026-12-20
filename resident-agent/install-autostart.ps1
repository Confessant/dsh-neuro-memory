# install-autostart.ps1 - register logon autostart for the CURRENT user without admin.
#   * HKCU Run value "ResidentAgent" (primary, always registered)
#   * Scheduled Task "ResidentAgent" at logon (best effort; skipped with -NoScheduledTask)
# Both launch run-forever.ps1 hidden; a named mutex makes duplicate launches harmless.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File install-autostart.ps1 [-NoStart] [-NoScheduledTask]
param([switch]$NoStart, [switch]$NoScheduledTask)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$wrapper = Join-Path $root 'run-forever.ps1'
if (-not (Test-Path -LiteralPath $wrapper)) { throw "run-forever.ps1 not found at $wrapper" }
$taskArgs = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$wrapper`""
$runValue = "powershell.exe $taskArgs"

$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
if (-not (Test-Path $runKey)) { New-Item -Path $runKey -Force | Out-Null }
Set-ItemProperty -Path $runKey -Name 'ResidentAgent' -Value $runValue
$actual = (Get-ItemProperty -Path $runKey -Name 'ResidentAgent').ResidentAgent
Write-Output ("HKCU Run\ResidentAgent registered:`n  {0}" -f $actual)

$taskState = 'skipped (-NoScheduledTask)'
if (-not $NoScheduledTask) {
  try {
    $user = "$env:USERDOMAIN\$env:USERNAME"
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $taskArgs
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)
    Register-ScheduledTask -TaskName 'ResidentAgent' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
    $task = Get-ScheduledTask -TaskName 'ResidentAgent' -ErrorAction Stop
    $info = Get-ScheduledTaskInfo -TaskName 'ResidentAgent'
    $taskState = "registered (State=$($task.State), NextRunTime=$($info.NextRunTime))"
    Write-Output "Scheduled task 'ResidentAgent' $taskState"
  } catch {
    $taskState = "registration failed (non-fatal): $($_.Exception.Message)"
    Write-Output "WARNING: scheduled task $taskState"
  }
}

if (-not $NoStart) {
  & (Join-Path $root 'start.ps1')
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} else {
  Write-Output 'Autostart installed; not started (-NoStart). Run start.ps1 to start now.'
}

# uninstall-autostart.ps1 - remove logon autostart entries for the CURRENT user.
# It does not stop an already running agent (run stop.ps1 first if desired).
$ErrorActionPreference = 'Continue'
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
if (Test-Path $runKey) {
  $existing = Get-ItemProperty -Path $runKey -Name 'ResidentAgent' -ErrorAction SilentlyContinue
  if ($existing) {
    Remove-ItemProperty -Path $runKey -Name 'ResidentAgent' -ErrorAction SilentlyContinue
    Write-Output 'Removed HKCU Run\ResidentAgent'
  } else { Write-Output 'HKCU Run\ResidentAgent was not registered' }
}
try {
  $task = Get-ScheduledTask -TaskName 'ResidentAgent' -ErrorAction Stop
  Unregister-ScheduledTask -TaskName 'ResidentAgent' -Confirm:$false -ErrorAction Stop
  Write-Output "Unregistered scheduled task 'ResidentAgent'"
} catch { Write-Output "Scheduled task 'ResidentAgent' not present or could not be removed: $($_.Exception.Message)" }

[CmdletBinding(SupportsShouldProcess)]
param([ValidateSet('Install','Remove')][string]$Action='Install')
$ErrorActionPreference='Stop'
$name='DSH-Neuro-Codex-Resident'
$marker='Managed by DSH Neuro Codex supervisor'
if ($Action -eq 'Remove') {
    if ($PSCmdlet.ShouldProcess($name,'Remove scheduled login task')) {
        $task=Get-ScheduledTask -TaskPath '\' -TaskName $name
        if ($task.Description -ne $marker) { throw 'Refusing unrelated task' }
        Unregister-ScheduledTask -TaskPath '\' -TaskName $name -Confirm:$false
    }
    return
}
if (!$env:NEURO_DATA_DIR -or !$env:NEURO_RESIDENT_DIR) { throw 'Set NEURO_DATA_DIR and NEURO_RESIDENT_DIR' }
$engine=(Resolve-Path -LiteralPath $env:NEURO_DATA_DIR).ProviderPath
$state=$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($env:NEURO_RESIDENT_DIR)
$node=(Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$script=Join-Path $PSScriptRoot 'supervisor.mjs'
if ($env:NEURO_REFLECTOR) { throw 'Login task supports offline statistics only' }
$argsList=@($script,$engine,$state)
foreach ($path in $argsList) {
    if ($path -match '["%]' -or $path.EndsWith('\')) { throw 'Path cannot be safely quoted' }
}
if (!$PSCmdlet.ShouldProcess($name,'Register offline monitor at current user logon')){return}
$user=[System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$launch=New-ScheduledTaskAction -Execute $node -Argument ('"'+($argsList -join '" "')+'"') -WorkingDirectory $PSScriptRoot
$trigger=New-ScheduledTaskTrigger -AtLogOn -User $user
$principal=New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings=New-ScheduledTaskSettingsSet -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 2) -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $name -TaskPath '\' -Principal $principal -Action $launch -Trigger $trigger -Settings $settings -Description $marker

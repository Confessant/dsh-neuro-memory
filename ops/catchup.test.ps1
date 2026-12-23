$ErrorActionPreference='Stop'
$mock=@{starts=0}
$mock.state='Ready'
$mock.age=26
$mock.desc='DSH Neuro offline rotating tests v1'
function Get-ScheduledTask {
 [pscustomobject]@{State=$mock.state;Description=$mock.desc;Actions=[pscustomobject]@{WorkingDirectory=$PSScriptRoot;Execute='powershell.exe'}}
}
function Get-ScheduledTaskInfo { [pscustomobject]@{LastRunTime=(Get-Date).AddMinutes(-$mock.age)} }
function Start-ScheduledTask {$mock.starts++}
function Assert-CatchupResult($expected){
 $result=& (Join-Path $PSScriptRoot 'catchup.ps1') -Kind Stability
 if($result -ne $expected){throw "Unexpected: $result, expected $expected"}
}
Assert-CatchupResult 'started'
$mock.age=2
Assert-CatchupResult 'recent'
$mock.age=1500
$mock.state='Running'
Assert-CatchupResult 'inactive'
$mock.state='Disabled'
Assert-CatchupResult 'inactive'
$mock.state='Ready'
$mock.desc='different task'
Assert-CatchupResult 'unmanaged'
if($mock.starts -ne 1){throw 'Unexpected call count'}
'PASS'

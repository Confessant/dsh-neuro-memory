$ErrorActionPreference='Stop'
$folder=Join-Path (Split-Path $PSScriptRoot) 'resident-agent'
$node='C:\Example\node.exe'
$action=[pscustomobject]@{WorkingDirectory=$folder;Execute=$node;Arguments='"'+$folder+'\supervisor.mjs" "'+$env:USERPROFILE+'\.dsh\neuro-memory-codex" "'+$env:LOCALAPPDATA+'\DSH-Neuro-Resident"'}
$mock=@{starts=0;state='Ready';code=3221225786;age=8;action=$action}
function Get-ScheduledTask {
 [pscustomobject]@{State=$mock.state;Description='Managed by DSH Neuro Codex supervisor';Actions=$mock.action}
}
function Get-ScheduledTaskInfo { [pscustomobject]@{LastRunTime=(Get-Date).AddMinutes(-$mock.age);LastTaskResult=$mock.code} }
function Start-ScheduledTask {$mock.starts++}
function Test-Path {param($LiteralPath) $LiteralPath.EndsWith('monitor.pid')}
function Assert-Recovery($expectedResult){
 $result=& (Join-Path $PSScriptRoot 'recover-resident.ps1') -NodePath $node
 if($result -ne $expectedResult){throw "Unexpected: $result, expected $expectedResult"}
}
Assert-Recovery 'requested'
$mock.state='Disabled'
Assert-Recovery 'inactive'
$mock.state='Running'
Assert-Recovery 'inactive'
$mock.state='Ready'
$mock.code=0
Assert-Recovery 'recent-or-clean'
$mock.code=1
$mock.age=0
Assert-Recovery 'recent-or-clean'
$mock.age=5
$mock.action.Arguments+=' --different'
Assert-Recovery 'unmanaged'
if($mock.starts -ne 1){throw 'Unexpected count'}
'PASS'

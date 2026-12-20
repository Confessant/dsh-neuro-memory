# stop.ps1 - stop the resident agent and its wrapper. Writes data\run\stop.flag so the wrapper
# exits instead of restarting, then terminates the agent process tree (including a running
# headless DSH model call). Start again with start.ps1.
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$node = 'C:\Program Files\nodejs\node.exe'
if (-not (Test-Path -LiteralPath $node)) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $node = $cmd.Source }
}
& $node (Join-Path $root 'agent.mjs') stop
exit $LASTEXITCODE

# run-forever.ps1 - single-instance supervisor loop for the independent resident agent.
# Started hidden by start.ps1, the HKCU Run value and/or the ResidentAgent scheduled task.
# It restarts agent.mjs whenever the Node process exits for any reason except an explicit stop.
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$data = Join-Path $root 'data'
$run = Join-Path $data 'run'
$logs = Join-Path $data 'logs'
New-Item -ItemType Directory -Force -Path $run, $logs | Out-Null
$log = Join-Path $logs 'wrapper.log'
function Write-Log([string]$msg) {
  try { Add-Content -LiteralPath $log -Value ("[{0}] {1}" -f (Get-Date -Format o), $msg) -Encoding UTF8 } catch { }
}

$mutex = New-Object System.Threading.Mutex($false, 'Local\ResidentAgentWrapper_7f3c1e9a')
$acquired = $false
try { $acquired = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $acquired = $true }
if (-not $acquired) {
  Write-Log ("another wrapper is already running; exiting pid={0}" -f $PID)
  try { $mutex.Dispose() } catch { }
  exit 0
}

$stopFlag = Join-Path $run 'stop.flag'
$wrapperPidFile = Join-Path $run 'wrapper.pid'
$agentLog = Join-Path $logs 'agent.log'
try {
  $node = 'C:\Program Files\nodejs\node.exe'
  if (-not (Test-Path -LiteralPath $node)) {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { $node = $cmd.Source }
  }
  if (-not (Test-Path -LiteralPath $node)) { Write-Log 'node.exe not found; cannot start resident agent'; exit 1 }
  $agent = Join-Path $root 'agent.mjs'

  # A fresh wrapper launch is an explicit start: clear an old stop marker.
  Remove-Item -LiteralPath $stopFlag -Force -ErrorAction SilentlyContinue
  Set-Content -LiteralPath $wrapperPidFile -Value $PID -Encoding Ascii
  Write-Log ("wrapper started pid={0} node={1}" -f $PID, $node)

  $streak = 0
  while ($true) {
    if (Test-Path -LiteralPath $stopFlag) { Write-Log 'stop.flag present before start; exiting'; break }
    $started = Get-Date
    $code = -1
    try {
      & $node $agent run *>> $agentLog
      $code = $LASTEXITCODE
    } catch {
      Write-Log ("failed to launch/await agent: {0}" -f $_.Exception.Message)
    }
    $runtime = [int]((Get-Date) - $started).TotalSeconds
    if (Test-Path -LiteralPath $stopFlag) {
      Write-Log ("agent exited code={0} after {1}s (stop requested)" -f $code, $runtime)
      break
    }
    if ($runtime -lt 20) { $streak = $streak + 1 } else { $streak = 0 }
    $delay = [int][Math]::Min(30, [Math]::Pow(2, [Math]::Max(0, $streak - 1)))
    if ($delay -lt 1) { $delay = 1 }
    Write-Log ("agent exited code={0} after {1}s; restarting in {2}s (crash streak={3})" -f $code, $runtime, $delay, $streak)
    Start-Sleep -Seconds $delay
  }
} finally {
  try { Remove-Item -LiteralPath $wrapperPidFile -Force -ErrorAction SilentlyContinue } catch { }
  Write-Log ("wrapper exit pid={0}" -f $PID)
  try { if ($acquired) { $mutex.ReleaseMutex() } } catch { }
  try { $mutex.Dispose() } catch { }
}

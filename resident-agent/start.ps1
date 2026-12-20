# start.ps1 - start the independent wrapper hidden. Safe to run repeatedly: a named mutex in
# run-forever.ps1 and the agent.lock file both refuse duplicate instances.
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$wrapper = Join-Path $root 'run-forever.ps1'
$runDir = Join-Path $root 'data\run'
$heartbeat = Join-Path $root 'data\heartbeat.json'
New-Item -ItemType Directory -Force -Path $runDir | Out-Null
$stopFlag = Join-Path $runDir 'stop.flag'
$lockFile = Join-Path $runDir 'agent.lock'

# If a wrapper is alive, the stop flag must not remain (start means "run now").
$wrapperAlive = $false
$wrapperPidFile = Join-Path $runDir 'wrapper.pid'
if (Test-Path -LiteralPath $wrapperPidFile) {
  try {
    $wpid = [int](Get-Content -LiteralPath $wrapperPidFile -Raw).Trim()
    if (Get-Process -Id $wpid -ErrorAction SilentlyContinue) { $wrapperAlive = $true }
  } catch { }
}
if (Test-Path -LiteralPath $lockFile) {
  try {
    $h = Get-Content -LiteralPath $lockFile -Raw | ConvertFrom-Json
    if ($h.pid -and (Get-Process -Id $h.pid -ErrorAction SilentlyContinue)) { $wrapperAlive = $true }
  } catch { }
}
if ($wrapperAlive -and (Test-Path -LiteralPath $stopFlag)) {
  # Starting while a stop is still being processed: wait briefly for it to finish, then retry once.
  for ($w = 0; $w -lt 30; $w++) {
    Start-Sleep -Milliseconds 200
    $still = $false
    if (Test-Path -LiteralPath $wrapperPidFile) {
      try { $wp2 = [int](Get-Content -LiteralPath $wrapperPidFile -Raw).Trim(); if (Get-Process -Id $wp2 -ErrorAction SilentlyContinue) { $still = $true } } catch { }
    }
    if (-not $still) { $wrapperAlive = $false; break }
  }
}
if (-not $wrapperAlive) { Remove-Item -LiteralPath $stopFlag -Force -ErrorAction SilentlyContinue }

$argLine = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$wrapper`""
Start-Process -FilePath 'powershell.exe' -ArgumentList $argLine -WindowStyle Hidden

for ($i = 0; $i -lt 80; $i++) {
  Start-Sleep -Milliseconds 250
  if (Test-Path -LiteralPath $lockFile) {
    try {
      $j = Get-Content -LiteralPath $lockFile -Raw | ConvertFrom-Json
      if ($j.pid -and (Get-Process -Id $j.pid -ErrorAction SilentlyContinue)) {
        $wrapperDisplay = ''
        if (Test-Path -LiteralPath $wrapperPidFile) { try { $wrapperDisplay = (Get-Content -LiteralPath $wrapperPidFile -Raw).Trim() } catch { } }
        Write-Output ("resident-agent running pid={0} wrapper pid={1}" -f $j.pid, $wrapperDisplay)
        if (Test-Path -LiteralPath $heartbeat) {
          try {
            $hb = Get-Content -LiteralPath $heartbeat -Raw | ConvertFrom-Json
            Write-Output ("cycle={0} status={1} lastBeatAt={2}" -f $hb.cycle, $hb.status, $hb.lastBeatAt)
          } catch { }
        }
        exit 0
      }
    } catch { }
  }
}
Write-Output 'resident-agent did not start within 20s; see data\logs\wrapper.log and data\logs\agent.log'
exit 1

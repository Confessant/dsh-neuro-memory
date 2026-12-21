[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $Destination,
    [string] $Source = $(if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }),
    [ValidateRange(1, 10080)][int] $Minutes = 60,
    [switch] $Once
)
$ErrorActionPreference = 'Stop'
$Python = (Get-Command py.exe).Source
$Tool = Join-Path $PSScriptRoot 'rescue.py'
do {
    $Now = Get-Date -Format o
    Write-Output "$Now Checking DSH snapshot"
    & $Python -3.14 -B $Tool backup $Destination --source $Source
    $Code = $LASTEXITCODE
    if ($Code -ne 0) {
        Write-Warning "Backup alert ($Code). Prior good snapshots retained. Review before continuing."
        exit $Code
    }
    if ($Once) { exit 0 }
    Start-Sleep -Seconds ($Minutes * 60)
} while ($true)

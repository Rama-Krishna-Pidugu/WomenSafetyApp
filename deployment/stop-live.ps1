<#
.SYNOPSIS
  Stops the processes started by go-live.ps1 (backend + public tunnel).
#>
[CmdletBinding()]
param(
    [switch]$KeepBackend
)

$LogDir = Join-Path $PSScriptRoot 'logs'
$ErrorActionPreference = 'SilentlyContinue'

function Stop-TrackedProcess([string]$Name) {
    $pidFile = Join-Path $LogDir "$Name.pid"
    if (-not (Test-Path $pidFile)) { return }
    $raw = (Get-Content $pidFile -Raw).Trim()
    $procId = 0
    if ([int]::TryParse($raw, [ref]$procId)) {
        $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
        if ($proc) {
            Stop-Process -Id $procId -Force
            Write-Host "Stopped $Name (pid $procId)" -ForegroundColor Yellow
        }
    }
    Remove-Item $pidFile -Force
}

if (-not $KeepBackend) {
    Stop-TrackedProcess 'backend'
    try {
        Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
            Where-Object { $_.CommandLine -like '*uvicorn app.main:app*' } |
            ForEach-Object {
                Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
                Write-Host "Stopped backend worker (pid $($_.ProcessId))" -ForegroundColor Yellow
            }
    } catch { }
}

Stop-TrackedProcess 'tunnel'
try {
    Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" |
        Where-Object { $_.CommandLine -like '*cloudflared.exe* tunnel *' } |
        ForEach-Object {
            Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
            Write-Host "Stopped tunnel (pid $($_.ProcessId))" -ForegroundColor Yellow
        }
} catch { }

$urlFile = Join-Path $LogDir 'current-url.txt'
if (Test-Path $urlFile) { Remove-Item $urlFile -Force }

Write-Host 'Stopped live tracking processes.' -ForegroundColor Green

<#
.SYNOPSIS
  Makes Aegis live tracking reachable over the public internet (no LAN/Wi-Fi address).

.DESCRIPTION
  1. Starts a public HTTPS tunnel (cloudflared quick tunnel by default - free, no account).
  2. Writes the public origin into backend/.env (TRACKING_PUBLIC_URL) and
     frontend/.env (EXPO_PUBLIC_API_URL + EXPO_PUBLIC_TRACKING_DOMAIN).
  3. Starts (or restarts) the FastAPI backend so share links point at the tunnel.
  4. Smoke-tests the public tracking page + GPS API and prints the shareable URL.

  Run:  powershell -ExecutionPolicy Bypass -File deployment\go-live.ps1
  Stop: powershell -ExecutionPolicy Bypass -File deployment\stop-live.ps1

.NOTES
  The tunnel URL changes every run unless you use a named Cloudflare tunnel.
  Restart Metro (`npx expo start -c`) after this script so the Expo app picks
  up the new EXPO_PUBLIC_* values.
#>
[CmdletBinding()]
param(
    [int]$Port = 8000,
    [ValidateSet('auto', 'cloudflared', 'ngrok')]
    [string]$Tunnel = 'auto',
    [string]$PublicUrl = '',
    [switch]$NoBackend,
    [switch]$NoSmokeTest
)

$ErrorActionPreference = 'Stop'

$Root     = Split-Path -Parent $PSScriptRoot
$Backend  = Join-Path $Root 'backend'
$Frontend = Join-Path $Root 'frontend'
$BinDir   = Join-Path $PSScriptRoot 'bin'
$LogDir   = Join-Path $PSScriptRoot 'logs'

New-Item -ItemType Directory -Force -Path $BinDir, $LogDir | Out-Null

# Any unexpected failure is persisted so it can be diagnosed after the fact.
Remove-Item (Join-Path $LogDir 'go-live.err.log') -ErrorAction SilentlyContinue
trap {
    $msg = $_ | Out-String
    try { Add-Content -Path (Join-Path $LogDir 'go-live.err.log') -Value $msg } catch { }
    Write-Host "ERROR: $msg" -ForegroundColor Red
    break
}

function Write-Step([string]$Message) { Write-Host "==> $Message" -ForegroundColor Cyan }
function Write-Ok([string]$Message)   { Write-Host "    $Message" -ForegroundColor Green }
function Write-Warn2([string]$Message){ Write-Host "    $Message" -ForegroundColor Yellow }

function Test-PortListening([int]$PortNumber) {
    try {
        $client = New-Object Net.Sockets.TcpClient
        $client.Connect('127.0.0.1', $PortNumber)
        $client.Close()
        return $true
    } catch { return $false }
}

function Wait-ForPort([int]$PortNumber, [int]$TimeoutSeconds = 60) {
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        if (Test-PortListening $PortNumber) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

function Get-PortOwnerPid([int]$PortNumber) {
    try {
        $conn = Get-NetTCPConnection -LocalPort $PortNumber -State Listen -ErrorAction Stop |
                Select-Object -First 1
        if ($conn) { return [int]$conn.OwningProcess }
    } catch { }
    return $null
}

function Set-EnvValue([string]$FilePath, [string]$Name, [string]$Value) {
    $lines = @()
    if (Test-Path $FilePath) {
        $lines = [System.IO.File]::ReadAllLines($FilePath)
    }
    $pattern = '^\s*' + [regex]::Escape($Name) + '='
    $found = $false
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -match $pattern) {
            $lines[$i] = "$Name=$Value"
            $found = $true
        }
    }
    if (-not $found) { $lines += "$Name=$Value" }
    $text = ($lines -join "`r`n") + "`r`n"
    [System.IO.File]::WriteAllText($FilePath, $text, (New-Object System.Text.UTF8Encoding($false)))
}

function Get-EnvValue([string]$FilePath, [string]$Name) {
    if (-not (Test-Path $FilePath)) { return $null }
    $pattern = '^\s*' + [regex]::Escape($Name) + '=(.*)$'
    foreach ($line in [System.IO.File]::ReadAllLines($FilePath)) {
        if ($line -match $pattern) { return $Matches[1].Trim() }
    }
    return $null
}

function Read-SharedText([string]$Path) {
    # Start-Process redirection keeps the log file open in this process, so a
    # normal ReadAllText would fail with "file is being used by another process".
    try {
        $fs = New-Object System.IO.FileStream($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        try {
            $reader = New-Object System.IO.StreamReader($fs)
            try { return $reader.ReadToEnd() } finally { $reader.Close() }
        } finally { $fs.Close() }
    } catch {
        return ''
    }
}

function Save-Pid([string]$Name, [int]$ProcessId) {
    Set-Content -Path (Join-Path $LogDir "$Name.pid") -Value $ProcessId -Encoding ASCII
}

function Read-Pid([string]$Name) {
    $path = Join-Path $LogDir "$Name.pid"
    if (Test-Path $path) {
        $raw = (Get-Content $path -Raw).Trim()
        $parsed = 0
        if ([int]::TryParse($raw, [ref]$parsed)) { return $parsed }
    }
    return $null
}

# ---------------------------------------------------------------------------
# 1. Obtain a public HTTPS origin
# ---------------------------------------------------------------------------
$cloudflared = Join-Path $BinDir 'cloudflared.exe'
$ngrokCmd = Get-Command ngrok -ErrorAction SilentlyContinue

if (-not $PublicUrl) {
    $useCloudflared = ($Tunnel -eq 'cloudflared') -or ($Tunnel -eq 'auto' -and (Test-Path $cloudflared)) -or
                      ($Tunnel -eq 'auto' -and -not $ngrokCmd)
    $useNgrok = ($Tunnel -eq 'ngrok') -or ($Tunnel -eq 'auto' -and -not $useCloudflared)

    if ($useCloudflared -and -not (Test-Path $cloudflared)) {
        Write-Step "Downloading cloudflared (free HTTPS tunnel, no account needed)..."
        $url = 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe'
        Invoke-WebRequest -Uri $url -OutFile $cloudflared -UseBasicParsing
        Write-Ok "Saved to $cloudflared"
    }

    if ($useNgrok -and -not $ngrokCmd) {
        throw "ngrok was requested but is not installed. Use -Tunnel cloudflared (default) instead."
    }

    Write-Step "Starting public HTTPS tunnel -> http://127.0.0.1:$Port"
    $tunnelLog = Join-Path $LogDir 'tunnel.log'
    $tunnelErr = Join-Path $LogDir 'tunnel.err.log'
    Remove-Item $tunnelLog, $tunnelErr -ErrorAction SilentlyContinue

    if ($useNgrok) {
        $proc = Start-Process -FilePath $ngrokCmd.Source `
            -ArgumentList @('http', "$Port", '--log-level', 'info', '--log', $tunnelLog) `
            -WindowStyle Hidden -PassThru
        Save-Pid 'tunnel' $proc.Id
        $deadline = (Get-Date).AddSeconds(45)
        while ((Get-Date) -lt $deadline -and -not $PublicUrl) {
            Start-Sleep -Seconds 1
            try {
                $tunnels = Invoke-RestMethod -Uri 'http://127.0.0.1:4040/api/tunnels' -UseBasicParsing
                $publicTunnel = $tunnels.tunnels | Where-Object { $_.public_url -like 'https://*' } | Select-Object -First 1
                if ($publicTunnel) { $PublicUrl = $publicTunnel.public_url }
            } catch { }
            if (-not $PublicUrl -and (Test-Path $tunnelLog)) {
                $content = Read-SharedText $tunnelLog
                if ($content) {
                    $match = [regex]::Match($content, 'https://[a-z0-9-]+\.ngrok[a-z.-]*')
                    if ($match.Success) { $PublicUrl = $match.Value }
                }
            }
        }
    } else {
        $proc = Start-Process -FilePath $cloudflared `
            -ArgumentList @('tunnel', '--url', "http://127.0.0.1:$Port", '--no-autoupdate') `
            -RedirectStandardOutput $tunnelLog `
            -RedirectStandardError $tunnelErr `
            -WindowStyle Hidden -PassThru
        Save-Pid 'tunnel' $proc.Id

        $deadline = (Get-Date).AddSeconds(60)
        while ((Get-Date) -lt $deadline -and -not $PublicUrl) {
            Start-Sleep -Seconds 1
            foreach ($file in @($tunnelErr, $tunnelLog)) {
                if (Test-Path $file) {
                    $content = Read-SharedText $file
                    if ($content) {
                        $m = [regex]::Match($content, 'https://[a-z0-9-]+\.trycloudflare\.com')
                        if ($m.Success) { $PublicUrl = $m.Value; break }
                    }
                }
            }
        }
    }
}

if (-not $PublicUrl) {
    throw "Could not obtain a public tunnel URL. Check deployment\logs\tunnel*.log"
}
$PublicUrl = $PublicUrl.TrimEnd('/')
Write-Ok "Public origin: $PublicUrl"

# ---------------------------------------------------------------------------
# 2. Point the backend + mobile app at the public origin
# ---------------------------------------------------------------------------
Write-Step 'Configuring public URLs in .env files...'
$backendEnv = Join-Path $Backend '.env'
$frontendEnv = Join-Path $Frontend '.env'

$previousBackendUrl = Get-EnvValue $backendEnv 'TRACKING_PUBLIC_URL'
$previousApiUrl = Get-EnvValue $frontendEnv 'EXPO_PUBLIC_API_URL'
$previousTrackingDomain = Get-EnvValue $frontendEnv 'EXPO_PUBLIC_TRACKING_DOMAIN'

Set-EnvValue $backendEnv 'TRACKING_PUBLIC_URL' $PublicUrl
Set-EnvValue $frontendEnv 'EXPO_PUBLIC_API_URL' $PublicUrl
Set-EnvValue $frontendEnv 'EXPO_PUBLIC_TRACKING_DOMAIN' $PublicUrl
Write-Ok "backend/.env  TRACKING_PUBLIC_URL=$PublicUrl"
Write-Ok "frontend/.env EXPO_PUBLIC_API_URL=$PublicUrl"
Write-Ok "frontend/.env EXPO_PUBLIC_TRACKING_DOMAIN=$PublicUrl"

# ---------------------------------------------------------------------------
# 3. Start / restart the backend so it serves share links with the new origin
# ---------------------------------------------------------------------------
if (-not $NoBackend) {
    $envChanged = ($previousBackendUrl -ne $PublicUrl)
    $running = Test-PortListening $Port

    if ($running -and $envChanged) {
        Write-Step "Restarting backend on port $Port to apply TRACKING_PUBLIC_URL..."
        $targets = @()
        $ownerPid = Get-PortOwnerPid $Port
        $savedPid = Read-Pid 'backend'
        if ($ownerPid) { $targets += $ownerPid }
        if ($savedPid) { $targets += $savedPid }
        # uvicorn may run as a parent/child pair - stop every process running this app
        try {
            Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
                Where-Object { $_.CommandLine -like '*uvicorn app.main:app*' } |
                ForEach-Object { $targets += [int]$_.ProcessId }
        } catch { }

        foreach ($target in ($targets | Where-Object { $_ } | Select-Object -Unique)) {
            if ($target -ne $PID) {
                try { Stop-Process -Id $target -Force -ErrorAction Stop; Start-Sleep -Milliseconds 700 } catch { }
            }
        }
        Start-Sleep -Seconds 2
        $running = Test-PortListening $Port
        if ($running) {
            Write-Warn2 "Port $Port is still in use - leaving the running backend as is."
        }
    }

    if (-not $running) {
        Write-Step "Starting FastAPI backend on 0.0.0.0:$Port..."
        $python = Join-Path $Root 'venv\Scripts\python.exe'
        if (-not (Test-Path $python)) { $python = 'python' }

        $outLog = Join-Path $LogDir 'backend.out.log'
        $errLog = Join-Path $LogDir 'backend.err.log'
        $proc = Start-Process -FilePath $python `
            -ArgumentList @('-m', 'uvicorn', 'app.main:app', '--host', '0.0.0.0', '--port', "$Port") `
            -WorkingDirectory $Backend `
            -RedirectStandardOutput $outLog `
            -RedirectStandardError $errLog `
            -WindowStyle Hidden -PassThru
        Save-Pid 'backend' $proc.Id

        if (-not (Wait-ForPort $Port 60)) {
            throw "Backend did not start. See $errLog"
        }
        Write-Ok "Backend up (pid $($proc.Id))"
    } else {
        Write-Ok "Backend already listening on port $Port"
    }
}

# ---------------------------------------------------------------------------
# 4. Smoke test over the PUBLIC internet URL
# ---------------------------------------------------------------------------
if (-not $NoSmokeTest) {
    Write-Step 'Smoke testing the public tracking endpoint (a brand-new tunnel can take ~30s to propagate)...'
    $testSession = 'trk_smoke_' + [guid]::NewGuid().ToString('N').Substring(0, 8)
    $smokeOk = $false
    $lastError = ''

    for ($attempt = 1; $attempt -le 6 -and -not $smokeOk; $attempt++) {
        try {
            $ping = Invoke-RestMethod -Method Post -Uri "$PublicUrl/api/v1/gps/ping" `
                -ContentType 'application/json' `
                -Body (@{ session_id = $testSession; latitude = 12.9716; longitude = 77.5946; user_name = 'Smoke Test'; battery_level = 87 } | ConvertTo-Json) `
                -UseBasicParsing
            Write-Ok "GPS ping accepted: $($ping.status)"

            $session = Invoke-RestMethod -Uri "$PublicUrl/api/v1/gps/session/$testSession" -UseBasicParsing
            Write-Ok "Session readable: lat=$($session.current_lat) lng=$($session.current_lng) name=$($session.user_name)"

            $page = Invoke-WebRequest -Uri "$PublicUrl/track/$testSession" -UseBasicParsing
            if ($page.StatusCode -eq 200 -and $page.Content -match 'TRACKING_CONFIG') {
                Write-Ok "Public tracking page reachable: $PublicUrl/track/$testSession"
                $smokeOk = $true
            } else {
                $lastError = "tracking page returned status $($page.StatusCode)"
                if ($attempt -lt 6) {
                    Write-Warn2 "Attempt ${attempt}: $lastError - retrying in 5s..."
                    Start-Sleep -Seconds 5
                }
            }
        } catch {
            $lastError = $_.Exception.Message
            if ($attempt -lt 6) {
                Write-Warn2 "Attempt ${attempt}: $lastError - retrying in 5s..."
                Start-Sleep -Seconds 5
            }
        }
    }

    if (-not $smokeOk) {
        Write-Warn2 "Smoke test failed: $lastError"
        Write-Warn2 "Check deployment\logs\backend.err.log and deployment\logs\tunnel.err.log"
    }
}

# ---------------------------------------------------------------------------
# 5. Report
# ---------------------------------------------------------------------------
Set-Content -Path (Join-Path $LogDir 'current-url.txt') -Value $PublicUrl -Encoding ASCII

Write-Host ''
Write-Host '------------------------------------------------------------' -ForegroundColor Magenta
Write-Host ' LIVE TRACKING IS PUBLIC' -ForegroundColor Magenta
Write-Host '------------------------------------------------------------' -ForegroundColor Magenta
Write-Host " Share this link (works anywhere with internet):"
Write-Host "   $PublicUrl/track/<session_id>" -ForegroundColor Yellow
Write-Host ''
Write-Host " Mobile app API base : $PublicUrl/api/v1"
Write-Host " Tracking origin     : $PublicUrl"
Write-Host " Local backend       : http://localhost:$Port  (docs: /docs)"
Write-Host ''
Write-Host ' Next steps:'
Write-Host '   1. Restart Metro so the app reloads EXPO_PUBLIC_* values:'
Write-Host '        cd frontend && npx expo start -c'
Write-Host '   2. Start SOS / navigation in the app, then share the generated link.'
Write-Host '   3. Stop everything with deployment\stop-live.ps1'
Write-Host ''
Write-Host ' NOTE: the quick-tunnel URL changes on every run. For a permanent' -ForegroundColor DarkYellow
Write-Host ' URL, create a named Cloudflare tunnel (cloudflared tunnel create)' -ForegroundColor DarkYellow
Write-Host ' or deploy backend/ to a host and set TRACKING_PUBLIC_URL.' -ForegroundColor DarkYellow
Write-Host '------------------------------------------------------------' -ForegroundColor Magenta

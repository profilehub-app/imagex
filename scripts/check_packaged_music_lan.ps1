param(
    [Parameter(Mandatory = $true)]
    [string]$Executable
)

$ErrorActionPreference = 'Stop'
$source = (Resolve-Path -LiteralPath $Executable).Path
$tempRoot = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$tempRoot = (Resolve-Path -LiteralPath $tempRoot).Path
$testDir = Join-Path $tempRoot ('imagex-music-lan-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $testDir | Out-Null

$savedEnvironment = @{}
$testEnvironment = @{
    LOCALAPPDATA = Join-Path $testDir 'localappdata'
    APPDATA = Join-Path $testDir 'appdata'
    IMAGEX_SKIP_STARTUP_MAINTENANCE = '1'
    IMAGEX_MUSIC_LAB = $null
    IMAGEX_MUSIC_LAN_TOKEN = $null
}

function Assert-WifiMusicStatus([string]$BaseUrl, [int]$ExpectedStatus) {
    # A different TCP source address takes the Wi-Fi client path without a second machine.
    $status = & curl.exe --noproxy '*' --interface 127.0.0.2 --silent --show-error --max-time 8 `
        --output NUL --write-out '%{http_code}' "$BaseUrl/api/music/metadata/releases"
    if ($LASTEXITCODE -ne 0 -or $status -ne [string]$ExpectedStatus) {
        throw "Expected Music Hub HTTP $ExpectedStatus from the second address, got $status."
    }
}

$proc = $null
try {
    foreach ($name in $testEnvironment.Keys) {
        $savedEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
        if ($null -eq $testEnvironment[$name]) {
            Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue
        } else {
            [Environment]::SetEnvironmentVariable($name, $testEnvironment[$name], 'Process')
        }
    }
    New-Item -ItemType Directory -Path $env:LOCALAPPDATA, $env:APPDATA | Out-Null
    $testExe = Join-Path $testDir 'IMAGEX.exe'
    Copy-Item -LiteralPath $source -Destination $testExe
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $port = $listener.LocalEndpoint.Port
    $listener.Stop()
    $baseUrl = "http://127.0.0.1:$port"
    $accessUrl = "$baseUrl/api/music/lan/access"

    $proc = Start-Process -FilePath $testExe -ArgumentList '--server', '--host', '127.0.0.1', '--port', $port `
        -WorkingDirectory $testDir -PassThru -WindowStyle Hidden
    $deadline = [DateTime]::UtcNow.AddSeconds(90)
    $access = $null
    do {
        if ($proc.HasExited) { throw "The executable exited before startup (code $($proc.ExitCode))." }
        try {
            $access = Invoke-RestMethod -Uri $accessUrl -NoProxy -TimeoutSec 2
        } catch {
            $access = $null
        }
        if ($null -ne $access) { break }
        Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)

    if ($null -eq $access) { throw 'The packaged Music Hub settings endpoint did not respond.' }
    if ($access.requires_pairing -ne $false) {
        throw 'A fresh executable must start with Music Hub Wi-Fi pairing disabled.'
    }
    Assert-WifiMusicStatus $baseUrl 200

    $update = @{
        Uri = $accessUrl
        Method = 'Put'
        Headers = @{ Origin = $baseUrl }
        ContentType = 'application/json'
        NoProxy = $true
        TimeoutSec = 8
    }
    $enabled = Invoke-RestMethod @update -Body '{"requires_pairing":true}'
    if ($enabled.requires_pairing -ne $true) { throw 'Could not enable optional pairing.' }
    Assert-WifiMusicStatus $baseUrl 401
    $disabled = Invoke-RestMethod @update -Body '{"requires_pairing":false}'
    if ($disabled.requires_pairing -ne $false) { throw 'Could not disable optional pairing.' }
    Assert-WifiMusicStatus $baseUrl 200
    Write-Host 'Packaged Music Hub Wi-Fi: HTTP 200 on first run, 401 when pairing is enabled, and 200 when disabled.'
} finally {
    if ($null -ne $proc -and -not $proc.HasExited) {
        $proc.Kill($true)
        $proc.WaitForExit(10000) | Out-Null
    }
    foreach ($name in $savedEnvironment.Keys) {
        if ($null -eq $savedEnvironment[$name]) {
            Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue
        } else {
            [Environment]::SetEnvironmentVariable($name, $savedEnvironment[$name], 'Process')
        }
    }
    if (Test-Path -LiteralPath $testDir) {
        $resolvedTestDir = (Resolve-Path -LiteralPath $testDir).Path
        if ((Split-Path -Parent $resolvedTestDir) -eq $tempRoot -and (Split-Path -Leaf $resolvedTestDir) -like 'imagex-music-lan-*') {
            for ($attempt = 0; $attempt -lt 5; $attempt++) {
                Remove-Item -LiteralPath $resolvedTestDir -Recurse -Force -ErrorAction SilentlyContinue
                if (-not (Test-Path -LiteralPath $resolvedTestDir)) { break }
                Start-Sleep -Milliseconds 500
            }
        }
    }
}

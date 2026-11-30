param(
    [Parameter(Mandatory = $true)]
    [string]$Executable
)

$ErrorActionPreference = 'Stop'
$source = (Resolve-Path -LiteralPath $Executable).Path
$base = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [System.IO.Path]::GetTempPath() }
$testDir = Join-Path $base ("imagex-visual-check-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $testDir | Out-Null
$testExe = Join-Path $testDir 'IMAGEX.exe'
Copy-Item -LiteralPath $source -Destination $testExe

$oldLocal = $env:LOCALAPPDATA
$oldApp = $env:APPDATA
$oldMaintenance = $env:IMAGEX_SKIP_STARTUP_MAINTENANCE
$proc = $null
try {
    $env:LOCALAPPDATA = Join-Path $testDir 'localappdata'
    $env:APPDATA = Join-Path $testDir 'appdata'
    $env:IMAGEX_SKIP_STARTUP_MAINTENANCE = '1'
    New-Item -ItemType Directory -Force -Path $env:LOCALAPPDATA, $env:APPDATA | Out-Null
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $port = $listener.LocalEndpoint.Port
    $listener.Stop()
    $proc = Start-Process -FilePath $testExe -ArgumentList '--server', '--host', '127.0.0.1', '--port', $port -WorkingDirectory $testDir -PassThru -WindowStyle Hidden
    $deadline = [DateTime]::UtcNow.AddSeconds(90)
    $status = $null
    do {
        if ($proc.HasExited) { throw "Executable exited before the visual runtime check (code $($proc.ExitCode))." }
        try {
            $status = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/content-safety/visual/status" -TimeoutSec 3
        } catch {
            $status = $null
        }
        if ($null -ne $status) { break }
        Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)
    if ($null -eq $status) { throw 'Visual runtime status endpoint timed out.' }
    if ($status.runtimeAvailable -ne $true) { throw 'Packaged visual runtime is unavailable.' }
    Write-Host 'Packaged visual runtime imports successfully.'
} finally {
    if ($null -ne $proc -and -not $proc.HasExited) {
        $proc.Kill($true)
        $proc.WaitForExit(10000) | Out-Null
    }
    $env:LOCALAPPDATA = $oldLocal
    $env:APPDATA = $oldApp
    $env:IMAGEX_SKIP_STARTUP_MAINTENANCE = $oldMaintenance
}

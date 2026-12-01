param(
    [Parameter(Mandatory = $true)]
    [string]$Executable
)

$ErrorActionPreference = 'Stop'
$source = (Resolve-Path -LiteralPath $Executable).Path
$tempRoot = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [System.IO.Path]::GetTempPath() }
$testDir = Join-Path $tempRoot ("imagex-probe-check-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $testDir | Out-Null
$testExe = Join-Path $testDir 'IMAGEX.exe'
$fixture = Join-Path $testDir 'sample.mp4'
Copy-Item -LiteralPath $source -Destination $testExe

# Generate the fixture before clearing PATH. The test app must not use host tools.
$ffmpeg = python -c "import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())"
if ($LASTEXITCODE -ne 0) { throw 'Cannot resolve the fixture generator.' }
& $ffmpeg -nostdin -v error -f lavfi -i 'color=c=blue:s=160x96:r=12:d=2' -c:v mpeg4 $fixture
if ($LASTEXITCODE -ne 0) { throw 'Cannot generate a test video.' }

$oldPath = $env:PATH
$oldLocal = $env:LOCALAPPDATA
$oldApp = $env:APPDATA
$oldMaintenance = $env:IMAGEX_SKIP_STARTUP_MAINTENANCE
$proc = $null
try {
    $env:PATH = Join-Path $env:SystemRoot 'System32'
    $env:LOCALAPPDATA = Join-Path $testDir 'localappdata'
    $env:APPDATA = Join-Path $testDir 'appdata'
    $env:IMAGEX_SKIP_STARTUP_MAINTENANCE = '1'
    New-Item -ItemType Directory -Path $env:LOCALAPPDATA, $env:APPDATA | Out-Null
    if (Get-Command ffprobe.exe -ErrorAction SilentlyContinue) { throw 'Host FFprobe leaked into the test PATH.' }
    $proc = Start-Process -FilePath $testExe -ArgumentList '--check-video-probe', 'sample.mp4', 'result.json' -WorkingDirectory $testDir -PassThru -WindowStyle Hidden
    if (-not $proc.WaitForExit(120000)) { throw 'Packaged media probe check timed out.' }
    $result = Get-Content -LiteralPath (Join-Path $testDir 'result.json') -Raw | ConvertFrom-Json
    if ($proc.ExitCode -ne 0 -or -not $result.bundled -or $result.width -ne 160 -or $result.height -ne 96 -or $result.fps -ne 12 -or [Math]::Abs($result.duration_seconds - 2.0) -gt 0.05) {
        throw "Incorrect packaged video metadata: $($result | ConvertTo-Json -Compress)"
    }
    Write-Host "Bundled FFprobe, no host FFprobe: $($result.width)x$($result.height), $($result.fps) fps, $($result.duration_seconds) s."
} finally {
    if ($null -ne $proc -and -not $proc.HasExited) {
        $proc.Kill($true)
        $proc.WaitForExit(10000) | Out-Null
    }
    $env:PATH = $oldPath
    $env:LOCALAPPDATA = $oldLocal
    $env:APPDATA = $oldApp
    $env:IMAGEX_SKIP_STARTUP_MAINTENANCE = $oldMaintenance
}

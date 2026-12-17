# ScienceDiscovery install-time file-cache warmup probe [W35-③]
#
# Launched detached by installer.nsh's customInstall (right after the three
# exe probes, same tail window). Sequentially reads every file under the
# payload's api tree (services\api\dist + node_modules) so the OS file cache
# and Defender's per-file scan both get paid DURING the install window
# instead of at first launch: the W35-lab measurements (2026-11-30) showed a
# cold graph load pays 24-27s of file IO + Defender scanning, collapsing to
# ~0.85s after one full read pass (29x).
#
# Fail-open discipline (same as the prewarm sentinel): any failure just
# exits quietly - worst case the first launch pays exactly what a pre-W35
# install paid. Never blocks the installer: cmd `start /b` + innermost
# redirection keep it off the nsExec pipe (W34R lesson).
#
# The tree walk is breadth-cheap: enumerate + stream-read each file with a
# 64KB buffer, FileShare ReadWrite (the installer's own writes are done by
# the time this runs; sharing keeps failures impossible).

$ErrorActionPreference = "SilentlyContinue"

$targetDir = $args[0]
if (-not $targetDir) { exit 0 }
if (-not (Test-Path -LiteralPath $targetDir)) { exit 0 }

$marker = Join-Path $env:TEMP "sd-sentinel\warmup-done.txt"

$dirs = @(
  (Join-Path $targetDir "services\api\dist"),
  (Join-Path $targetDir "node_modules")
)

$t0 = [Diagnostics.Stopwatch]::StartNew()
$read = 0
$buf = New-Object byte[] 65536
foreach ($d in $dirs) {
  if (-not (Test-Path -LiteralPath $d)) { continue }
  foreach ($f in (Get-ChildItem -LiteralPath $d -Recurse -File)) {
    try {
      $fs = [IO.File]::Open($f.FullName, "Open", "Read", [IO.FileShare]::ReadWrite)
      while ($fs.Read($buf, 0, $buf.Length) -gt 0) { $read++ }
      $fs.Close()
    } catch {
      # locked or being-written: skip, the file just stays cold
    }
  }
}
$t0.Stop()

# Done marker for diagnostics (next install or a support session can read
# how long the warmup actually took on this machine).
New-Item -ItemType Directory -Force -Path (Split-Path $marker) | Out-Null
Set-Content -LiteralPath $marker -Value (
  "files-read-chunks=$read seconds=$([math]::Round($t0.Elapsed.TotalSeconds,1)) at=$([DateTime]::UtcNow.ToString('o'))"
) -NoNewline

exit 0

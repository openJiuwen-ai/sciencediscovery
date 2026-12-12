# perf-2-install-duration-win.ps1 - Windows installer-duration proxy measurement
# (D5, six-metric CI guard, metric 2 - the Windows twin of
# perf-2-install-duration-mac.sh).
#
# WHAT THIS MEASURES (S2.1): the user's install step on Windows is running
# setup.exe. The CI proxy runs it silently (NSIS /S - the standard silent
# flag for electron-builder NSIS installers) and measures the wall clock
# until the process exits. The signed-installer first-run experience (UAC,
# wizard clicks) is GUI time this proxy deliberately excludes: the
# copy/unpack/register work that can REGRESS is what /S executes.
# S2.2 (first launch) is the timing gate's first-session budgets (S3.x).
#
# OUTPUT: a [perf] timeline line (the ISO wall-clock contract) plus the D3
# JSON row shape, both on stdout - CI concatenates the JSON into the
# perf-metrics artifact and the timeline line into the judged log:
#   <ISO8601> [perf] install-nsis elapsed=<N>ms
#
# VERDICT LAYERS (L-C3): hang over the absolute line (hang 300s absorbs runner
# variance); regression over baseline x 1.4 - warn / two-strike in CI. The
# baseline is 71000 ms, measured 2026-12-10; it used to be 90000 ms, which put
# the regression line above every real measurement -- see the note at
# $baselineMs below. The clock stops when the installer process exits.
#
# Exit codes: 0 pass, 1 hang, 2 usage/environment error.
#
# Usage:
#   powershell -NoProfile -File scripts/perf-2-install-duration-win.ps1 [-Installer <setup.exe>] [-InstallDir <dir>]
# Installer defaults to the release dir's newest setup*.exe (electron-builder
# output). CI passes the artifact path explicitly.
#
# Environment: SD_PERF_MACHINE (machine tag), SD_INSTALL_BUDGET (hang ms,
# default 300000).
param(
  [string]$Installer = "",
  [string]$InstallDir = ""
)

$ErrorActionPreference = "Stop"
function Die([string]$Message) {
  Write-Error "perf-2-install-duration-win: $Message"
  exit 2
}

# --- locate the installer -----------------------------------------------------
if (-not $Installer) {
  $candidates = Get-ChildItem -Path "release" -Filter "setup*.exe" -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending
  if ($candidates) { $Installer = $candidates[0].FullName }
}
if (-not (Test-Path $Installer)) { Die "installer not found: $Installer" }

$hangMs = if ($env:SD_INSTALL_BUDGET) { [int]$env:SD_INSTALL_BUDGET } else { 300000 }

# The upstream silent-install baseline is 71 s. Hyperbot's shared CI runner
# baseline comes from perf-budget.json, which records the measured package.
$budgetFile = Join-Path $PSScriptRoot "perf-budget.json"
$installBudget = $null
$globalTolerance = $null
if ($env:SD_PACKAGE_BACKEND -ne "jiuwenswarm" -and (Test-Path -LiteralPath $budgetFile)) {
  try {
    $parsed = Get-Content -Raw -LiteralPath $budgetFile | ConvertFrom-Json
    if ($parsed.install) { $installBudget = $parsed.install }
    if ($parsed.toleranceRatio) { $globalTolerance = [double]$parsed.toleranceRatio }
  } catch {
    Die "perf-budget.json is unreadable: $($_.Exception.Message)"
  }
}
$defaultBaselineMs = 71000
$defaultTolerance = 1.4
$baselineMs = if ($env:SD_INSTALL_BASELINE_MS) { [int]$env:SD_INSTALL_BASELINE_MS }
  elseif ($installBudget -and $installBudget.baselineMs) { [int]$installBudget.baselineMs }
  else { $defaultBaselineMs }
$tolerance = if ($env:SD_INSTALL_TOLERANCE) { [double]$env:SD_INSTALL_TOLERANCE }
  elseif ($installBudget -and $installBudget.toleranceRatio) { [double]$installBudget.toleranceRatio }
  elseif ($globalTolerance) { $globalTolerance }
  else { $defaultTolerance }

if (-not $InstallDir) { $InstallDir = Join-Path $env:TEMP ("sd-install-gate." + [guid]::NewGuid().ToString("N").Substring(0, 8)) }
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

Write-Host "perf-2-install-duration-win: installer $Installer"
Write-Host "perf-2-install-duration-win: target $InstallDir"

# --- run the silent install, timed to the installer process's exit ---------------
# electron-builder NSIS installers accept /S (silent) and /D=<dir> (target
# directory, must be LAST, unquoted even with spaces - NSIS syntax).
#
# WHAT ENDS THE CLOCK: the installer process exiting. This used to additionally
# require the target's (fileCount, totalBytes) pair to be unchanged across two
# consecutive 1 s polls, on the theory that NSIS relaunches itself and a child
# keeps copying after the parent exits. Measured, that theory does not hold for
# a /S install: the parent exited at 96786 ms with 29637 files / 1531.4 MB
# already in place, no same-named child was left running, and ten seconds later
# the tree held 29639 files and the same 1531.4 MB -- two files and zero bytes
# of tail work. The stability poll was therefore not measuring the install; it
# was waiting for a quiet window, and every post-exit write (the uninstaller
# registration, the log directory) reset its counter. That is where 12.9 s of
# the recorded duration came from: process exit at 90243 ms, recorded 103122 ms.
#
# The payload check below still refuses a run that wrote nothing, so a short
# elapsedMs cannot read as green -- it just no longer carries a wait that has
# nothing to do with the install.
#
# Start-Process -Wait is still not used: it has no deadline, so a hung installer
# would block the job until timeout-minutes killed it and the hang verdict could
# never fire.
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$swStartUtc = [DateTime]::UtcNow   # anchor for the timeout tree-kill filter
$procArgs = "/S /D=$InstallDir"
$proc = Start-Process -FilePath $Installer -ArgumentList $procArgs -PassThru
$timedOut = $false
while ($sw.ElapsedMilliseconds -lt $hangMs) {
  $alive = $false
  try { $alive = -not $proc.HasExited } catch { }
  if (-not $alive) { break }
  Start-Sleep -Milliseconds 200
}
if ($sw.ElapsedMilliseconds -ge $hangMs) {
  # deadline: kill the whole TREE, not just the NSIS parent - the child
  # doing the copy survives a parent-only kill and races the D7 residue
  # step (files re-appearing inside the dir being swept). Filter by
  # installer exe name + created after our launch so unrelated same-named
  # processes are untouched.
  $timedOut = $true
  Write-Host "perf-2-install-duration-win: install not complete within ${hangMs}ms - killing the process tree and judging hang"
  try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
  Get-CimInstance Win32_Process -Filter "Name = '$([System.IO.Path]::GetFileName($Installer))'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CreationDate -and ($_.CreationDate.ToUniversalTime()) -gt $swStartUtc } |
    ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch { } }
}
$sw.Stop()
$elapsedMs = [int]$sw.ElapsedMilliseconds

# --- verify the payload landed ---------------------------------------------------
# An installer that "finished" but wrote NOTHING into the target measured
# nothing - a small elapsedMs must not read as green (the F1 shape: a gate
# that measured nothing must not report ok). NSIS one-click puts the exe at
# the install root; accept the dir when it holds any file at all.
$payloadOk = $false
if (Test-Path -LiteralPath $InstallDir) {
  $anyFile = Get-ChildItem -LiteralPath $InstallDir -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($anyFile) { $payloadOk = $true }
}
if ($timedOut) {
  $verdict = "hang"; $code = 1
} elseif (-not $payloadOk) {
  Write-Host "perf-2-install-duration-win: install dir holds no payload ($InstallDir) - the install did nothing; judging as hang"
  $verdict = "hang"
  $code = 1
} else {
  # the install FAILED check: a nonzero exit that still left a (partial)
  # payload is a failed install, not a duration sample.
  #
  # The read is best-effort because the handle can be gone, but NOT because
  # the installer relaunches: a /S install does not relaunch (see the
  # measurement above - the parent exited with the payload in place and no
  # same-named child survived). The parent's exit IS the end of the work, so
  # a relaunch could not extend this sample either way; what defends the
  # number is the payload check above plus the next nightly's `elapsed=`
  # against the regression line, not a wait on a process that was never seen.
  $exitCode = $null
  try { $exitCode = $proc.ExitCode } catch { }
  if ($exitCode -ne $null -and $exitCode -ne 0) {
    Write-Host "perf-2-install-duration-win: installer exited $exitCode - judging as hang (the install FAILED)"
    $verdict = "hang"
    $code = 1
  } elseif ($sw.ElapsedMilliseconds -ge $hangMs) {
    # payload only appeared AT/after the budget - over the line is over the line
    $verdict = "hang"; $code = 1
  } elseif ($elapsedMs -gt [int]($baselineMs * $tolerance)) {
    $verdict = "regression"; $code = 0
  } else {
    $verdict = "ok"; $code = 0
  }
}

# --- emit the timeline line + JSON ------------------------------------------------
$iso = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
Write-Output "$iso [perf] install-nsis elapsed=${elapsedMs}ms"

# Collect optional installer markers after timing while the temporary install
# is still available.
$installLog = Join-Path $InstallDir "logs\install-diagnostics.log"
# NSIS GetTime can write the hour without zero padding.
$installMarker = '^\[\d{4}-\d{2}-\d{2} \d{1,2}:\d{2}:\d{2}\] install (?:start: old-install-present=(?:yes|no)|section end: extraction\+tail done)$'
$archiveMarker = '^\[\d{4}-\d{2}-\d{2} \d{1,2}:\d{2}:\d{2}\] install archive: write-start=(?<write>\d{1,16}) extract-start=(?<extract>\d{1,16}) extract-end=(?<done>\d{1,16}) fallback=(?<fallback>[01])$'
foreach ($line in (Get-Content -LiteralPath $installLog -Tail 16 -ErrorAction SilentlyContinue)) {
  if ($line -match $installMarker) {
    Write-Output "$iso [perf] install-nsis-marker $line"
  } elseif ($line -match $archiveMarker) {
    $writeMs = [long]$Matches.extract - [long]$Matches.write
    $extractMs = [long]$Matches.done - [long]$Matches.extract
    if ($writeMs -ge 0 -and $extractMs -ge 0) {
      Write-Output "$iso [perf] install-nsis-archive write=${writeMs}ms extract=${extractMs}ms fallback=$($Matches.fallback)"
    }
  }
}

$machine = if ($env:SD_PERF_MACHINE) { $env:SD_PERF_MACHINE } else { "unknown" }
$doc = [ordered]@{
  machine      = $machine
  generatedAt  = $iso
  kind         = "install"
  installer    = $Installer
  rows         = @(
    [ordered]@{
      component   = "install-nsis"
      durationMs  = $elapsedMs
      verdict     = $verdict
      budget      = $hangMs
      sessionKind = "install"
    }
  )
  exitCode     = $code
}
$doc | ConvertTo-Json -Depth 5

# SD_PERF_JSON_DIR: file the same D3 JSON for CI artifact collection.
# Best-effort - never fails the gate (stdout above is the evidence of record).
if ($env:SD_PERF_JSON_DIR) {
  try {
    New-Item -ItemType Directory -Force -Path $env:SD_PERF_JSON_DIR | Out-Null
    # PS 5.1: Set-Content -Encoding utf8 writes a BOM; the node consumers
    # (perf-two-strike / perf-report-html) use bare JSON.parse, which
    # THROWS on a BOM - the win job's install-duration rows silently never
    # entered the strike chain. WriteAllText + UTF8Encoding($false).
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText(
      (Join-Path $env:SD_PERF_JSON_DIR "perf-2-install-duration-win.json"),
      (($doc | ConvertTo-Json -Depth 5) -replace "`r?`n", "`n") + "`n",
      $utf8NoBom)
  } catch {
    Write-Host "perf-2-install-duration-win: SD_PERF_JSON_DIR write failed (continuing)"
  }
}

exit $code

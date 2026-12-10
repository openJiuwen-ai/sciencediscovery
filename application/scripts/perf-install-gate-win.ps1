# perf-install-gate-win.ps1 - Windows installer-duration proxy measurement
# (D5, six-metric CI guard, metric 2 - the Windows twin of
# perf-install-gate-mac.sh).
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
# VERDICT LAYERS (L-C3): hang over the absolute line (measured 1m30s on the
# reference win machine, issue #1165; hang 300s absorbs runner variance);
# regression over baseline x 1.4 - warn / two-strike in CI.
#
# Exit codes: 0 pass, 1 hang, 2 usage/environment error.
#
# Usage:
#   powershell -NoProfile -File scripts/perf-install-gate-win.ps1 [-Installer <setup.exe>] [-InstallDir <dir>]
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
  Write-Error "perf-install-gate-win: $Message"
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

# Regression line = baseline x tolerance. The defaults are DATA (170 s x 1.4 =
# 238 s), not a loosening of the gate: the 90 s this file shipped with was
# measured before the bundled Hyperbot payload, and silent installs of the
# current ScienceDiscovery-0.4.0-win-x64-setup.exe (528.5 MB) on the shared
# windows-latest runner took 205073, 225872 and 148246 ms across three
# consecutive runs (#2253). With 90 s the line sat at 126 s, under every one of
# those runs, so each run reported "regression" and the CI two-strike hard-failed
# on the second - a stale baseline, not a packaging defect. 170 s keeps the
# slowest measurement inside the line, and the 300 s hang budget above is
# untouched: that one is the hard ceiling, and no payload change may raise it.
# Precedence is env, then perf-budget.json's install block, then these defaults,
# so a future payload update changes data rather than code.
$budgetFile = Join-Path $PSScriptRoot "perf-budget.json"
$installBudget = $null
$globalTolerance = $null
if (Test-Path -LiteralPath $budgetFile) {
  try {
    $parsed = Get-Content -Raw -LiteralPath $budgetFile | ConvertFrom-Json
    if ($parsed.install) { $installBudget = $parsed.install }
    if ($parsed.toleranceRatio) { $globalTolerance = [double]$parsed.toleranceRatio }
  } catch {
    Die "perf-budget.json is unreadable: $($_.Exception.Message)"
  }
}
$defaultBaselineMs = 170000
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

Write-Host "perf-install-gate-win: installer $Installer"
Write-Host "perf-install-gate-win: target $InstallDir"

# --- run the silent install, timed to COMPLETION under a deadline ----------------
# electron-builder NSIS installers accept /S (silent) and /D=<dir> (target
# directory, must be LAST, unquoted even with spaces - NSIS syntax).
# Two traps the poll loop must handle:
#  (1) Start-Process -Wait has no deadline - a hung installer would block
#      the job until timeout-minutes kills it and the hang verdict could
#      never fire.
#  (2) NSIS relaunches itself: the parent exits while a CHILD still copies
#      files, and a one-click install writes its launcher early then
#      unpacks hundreds of MB. Breaking on "first file present" would
#      measure seconds, not the install. Completion is therefore defined
#      as a STABLE payload: the target's (fileCount, totalBytes) pair
#      unchanged across two consecutive polls AND no installer process
#      still running - only then is $elapsedMs the install duration.
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$swStartUtc = [DateTime]::UtcNow   # anchor for the timeout tree-kill filter
$procArgs = "/S /D=$InstallDir"
$proc = Start-Process -FilePath $Installer -ArgumentList $procArgs -PassThru
$installerName = [System.IO.Path]::GetFileNameWithoutExtension($Installer)
$timedOut = $false
function PayloadStamp([string]$dir) {
  # (fileCount, totalBytes) - only walk the tree once installer processes
  # have exited so the measurement does not compete with extraction.
  # Enumerate native metadata directly to keep PowerShell pipeline overhead
  # out of the measured install time. Use the provider's existing behavior
  # if the tree contains reparse points or the native walk cannot finish.
  try {
    $pending = [System.Collections.Generic.Stack[System.IO.DirectoryInfo]]::new()
    $pending.Push([System.IO.DirectoryInfo]::new($dir))
    $count = 0
    [long]$bytes = 0
    :nativeScan while ($pending.Count -gt 0) {
      foreach ($entry in $pending.Pop().EnumerateFileSystemInfos()) {
        if ($entry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { break nativeScan }
        if ($entry -is [System.IO.DirectoryInfo]) {
          $pending.Push($entry)
        } else {
          $count++
          $bytes += $entry.Length
        }
      }
      if ($pending.Count -eq 0) {
        if ($count -gt 0) { return "${count}:$bytes" }
        return $null
      }
    }
  } catch { }
  try {
    $files = Get-ChildItem -LiteralPath $dir -Recurse -File -Force -ErrorAction SilentlyContinue
    if (-not $files) { return $null }
    $bytes = ($files | Measure-Object -Property Length -Sum).Sum
    return "$($files.Count):$bytes"
  } catch { return $null }
}
$lastStamp = $null
$stablePolls = 0
$completed = $false
$installerExitObservedMs = $null
$payloadCheckCount = 0
$payloadCheckMs = 0
while ($sw.ElapsedMilliseconds -lt $hangMs) {
  $alive = $false
  try { $alive = -not $proc.HasExited } catch { }
  if (-not $alive) {
    $alive = $null -ne (Get-Process -Name $installerName -ErrorAction SilentlyContinue |
      Where-Object {
        try { $_.StartTime.ToUniversalTime() -ge $swStartUtc } catch { $false }
      } | Select-Object -First 1)
  }
  if ($alive) {
    $lastStamp = $null
    $stablePolls = 0
    $installerExitObservedMs = $null
    Start-Sleep -Milliseconds 1000
    continue
  }
  $checkStartedMs = $sw.ElapsedMilliseconds
  if ($null -eq $installerExitObservedMs) { $installerExitObservedMs = $checkStartedMs }
  $stamp = PayloadStamp $InstallDir
  $payloadCheckCount++
  $payloadCheckMs += $sw.ElapsedMilliseconds - $checkStartedMs
  if ($null -ne $stamp -and $stamp -eq $lastStamp) { $stablePolls++ } else { $stablePolls = 0 }
  $lastStamp = $stamp
  # complete: installer gone AND payload present AND stable across two polls
  if ($null -ne $stamp -and $stablePolls -ge 1) { $completed = $true; break }
  Start-Sleep -Milliseconds 1000
}
if (-not $completed -and $sw.ElapsedMilliseconds -ge $hangMs) {
  # deadline: kill the whole TREE, not just the NSIS parent - the child
  # doing the copy survives a parent-only kill and races the D7 residue
  # step (files re-appearing inside the dir being swept). Filter by
  # installer exe name + created after our launch so unrelated same-named
  # processes are untouched.
  $timedOut = $true
  Write-Host "perf-install-gate-win: install not complete within ${hangMs}ms - killing the process tree and judging hang"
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
  Write-Host "perf-install-gate-win: install dir holds no payload ($InstallDir) - the install did nothing; judging as hang"
  $verdict = "hang"
  $code = 1
} else {
  # the install FAILED check: a nonzero exit that still left a (partial)
  # payload is a failed install, not a duration sample. $proc.ExitCode
  # may throw once the handle is gone (NSIS relaunch) - best-effort read.
  $exitCode = $null
  try { $exitCode = $proc.ExitCode } catch { }
  if ($exitCode -ne $null -and $exitCode -ne 0) {
    Write-Host "perf-install-gate-win: installer exited $exitCode - judging as hang (the install FAILED)"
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
$installerExitPhase = if ($null -eq $installerExitObservedMs) { "unobserved" } else { "${installerExitObservedMs}ms" }
Write-Output "$iso [perf] install-nsis-phases installer-exit-observed=$installerExitPhase payload-checks=$payloadCheckCount payload-check-time=${payloadCheckMs}ms"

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
    # THROWS on a BOM - the win job's install.json rows silently never
    # entered the strike chain. WriteAllText + UTF8Encoding($false).
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText(
      (Join-Path $env:SD_PERF_JSON_DIR "install.json"),
      (($doc | ConvertTo-Json -Depth 5) -replace "`r?`n", "`n") + "`n",
      $utf8NoBom)
  } catch {
    Write-Host "perf-install-gate-win: SD_PERF_JSON_DIR write failed (continuing)"
  }
}

exit $code

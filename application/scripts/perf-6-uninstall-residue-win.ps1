# perf-6-uninstall-residue-win.ps1 - Windows uninstall-leftover check (D7 twin
# of perf-6-uninstall-residue-mac.sh; six-metric CI guard, metric 6).
#
# S6.1 processes (Win32_Process command lines referencing the install dir
#      OR the smoke's throwaway paths - shell, start-stack, packaged python
#      workers, a leaked mock node)
# S6.2 ports      (netstat -ano LISTENING whose owning PID is one of the
#      S6.1 processes - owner evidence, never blind port numbers)
# S6.3 data footprint (the install dir still HOLDS DATA after "uninstall"
#      - files/bytes, not the mere existence of the root directory - AND
#      the real userData's wizard-state.json no longer pointing at the
#      smoke's throwaway dataDir - the rail-1 restore re-proven, the same
#      footprint shape the mac checker sweeps)
#
# Verdicts: ok (no residue) / hang (residue found - the hard fail). The
# check runs AFTER a silent uninstall (NSIS /S installed, then uninstalled
# via the uninstaller exe or directory removal): anything still alive is
# residue, and so is any DATA still on disk (entries under the install
# dir - hidden and system items included). An install directory that
# survives EMPTY is not residue: the uninstaller cannot delete the
# directory that contains its own running exe, so the empty root is the
# expected shape of a clean NSIS uninstall (installer.nsh: the
# electron-builder self-delete tail removes the last file, never the
# container). Judge the data footprint, not the inode.
#
# Exit codes: 0 clean, 1 residue, 2 usage error.
param(
  [string]$InstallDir = "",
  [string]$PathsFrom = ""
  # SD_INSTALL_DIR_RESIDUE env is the preferred hand-off: passing the dir
  # via argv puts it in THIS script's own command line, and S6.1 sweeps
  # command lines containing the path - the checker would match itself
  # and report residue on every run (F16). The env var keeps the path out
  # of the swept command lines. -PathsFrom rides a FILE path (never the
  # swept paths themselves) for the same reason.
)

$ErrorActionPreference = "Stop"
function Die([string]$Message) {
  Write-Error "perf-6-uninstall-residue-win: $Message"
  exit 2
}

# --- the smoke's D7 hand-off: {appCopy, dataDir} (scan-targets file) --------
# The smoke's throwaway dirs are GONE by now (its cleanup wiped them) -
# that is fine and expected: residue is judged BY REFERENCE. A leaked
# process keeps the deleted path in its command line; a failed wizard
# restore keeps it inside wizard-state.json. The file path itself is
# argv-safe (it is not one of the swept paths).
$AppCopy = ""
$DataDirRef = ""
if ($PathsFrom) {
  if (-not (Test-Path $PathsFrom)) { Die "paths file not found: $PathsFrom" }
  try {
    $pathsDoc = Get-Content -Raw $PathsFrom | ConvertFrom-Json
  } catch {
    Die "cannot parse ${PathsFrom}: $($_.Exception.Message)"
  }
  $AppCopy = if ($pathsDoc.appCopy) { [string]$pathsDoc.appCopy } else { "" }
  $DataDirRef = if ($pathsDoc.dataDir) { [string]$pathsDoc.dataDir } else { "" }
  Write-Host "perf-6-uninstall-residue-win: paths from ${PathsFrom}: appCopy=$AppCopy dataDir=$DataDirRef"
}

# Env-first resolution (F16): SD_INSTALL_DIR_RESIDUE keeps the install dir
# out of this script's argv; -InstallDir stays for manual runs and falls
# back to the env var.
if (-not $InstallDir -and $env:SD_INSTALL_DIR_RESIDUE) { $InstallDir = $env:SD_INSTALL_DIR_RESIDUE }
if (-not $InstallDir -and -not $AppCopy) { Die "missing -InstallDir <dir> (or the SD_INSTALL_DIR_RESIDUE env var, or -PathsFrom)" }

# A clean uninstall REMOVES the install dir: "dir already gone" is the
# success shape for S6.3, not a usage error. What still must be swept in
# that case: processes and listeners whose command lines still reference
# the (now-deleted) path - residue by definition. Only an unresolvable
# NEVER-existed path is a usage error. The -PathsFrom flow (smoke's
# throwaway paths, already wiped) skips the install-dir usage check
# entirely - nothing of it needs to exist.
$installReal = $null
if ($InstallDir) {
  if (Test-Path -LiteralPath $InstallDir) {
    $installReal = (Resolve-Path -LiteralPath $InstallDir).Path
  } elseif ($InstallDir -match '^[A-Za-z]:\\' -or $InstallDir -match '^\\\\') {
    # a well-formed absolute Windows path that no longer exists: the
    # uninstaller removed it - sweep with the literal spelling
    $installReal = $InstallDir
  } else {
    Die "install dir not found and not an absolute path: $InstallDir"
  }
  Write-Host "perf-6-uninstall-residue-win: install dir ${installReal} $(if (Test-Path -LiteralPath $installReal) { 'still exists' } else { 'already removed - judging residue by reference' })"
}
# the swept references: the install dir (classic flow) or the smoke's
# throwaway pair (chain flow) - by-reference all the same
$sweepRefs = @()
if ($installReal) { $sweepRefs += $installReal }
if ($AppCopy)    { $sweepRefs += $AppCopy }
if ($DataDirRef) { $sweepRefs += $DataDirRef }
$machine = if ($env:SD_PERF_MACHINE) { $env:SD_PERF_MACHINE } else { "unknown" }
$iso = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
$rows = @()
$code = 0

# --- S6.1 process sweep ---------------------------------------------------------
Write-Host "perf-6-uninstall-residue-win: S6.1 process sweep ($($sweepRefs -join ' | '))"
# Self-exclusion (F16): the checker's OWN process tree must never count as
# residue - when the dir arrives via argv, this script's command line (and
# its powershell host's) contains the path and would match the sweep.
# F22: the walk must actually RUN. The previous shape was
# `$myTree = @{}; { ... }` - PowerShell binds bare braces as a
# script-block LITERAL that is emitted, never invoked, so $myTree stayed
# empty and the filter excluded nothing (every argv-shaped invocation
# matched itself). Inlined as plain statements: no block, no scope trap.
# Additional self-guard: the -PathsFrom FILE path itself must never count
# as a swept reference (it rides argv, and its content - not its own
# path - is what gets swept).
$myTree = @{}
$p = Get-CimInstance Win32_Process -Filter "ProcessId = $PID" -ErrorAction SilentlyContinue
while ($p) {
  $myTree[[string]$p.ProcessId] = $true
  $parent = $null
  if ($p.ParentProcessId) { $parent = Get-CimInstance Win32_Process -Filter "ProcessId = $($p.ParentProcessId)" -ErrorAction SilentlyContinue }
  # guard against PID reuse loops on long chains
  if ($parent -and $myTree.ContainsKey([string]$parent.ProcessId)) { break }
  $p = $parent
}
$procHits = Get-CimInstance Win32_Process -Filter "Name != 'System Idle Process'" -ErrorAction SilentlyContinue |
  Where-Object {
    $proc = $_
    $_.CommandLine -and -not $myTree.ContainsKey([string]$proc.ProcessId) -and
    ($sweepRefs | Where-Object { $_ -and $proc.CommandLine.Contains($_) })
  }
if ($procHits) {
  Write-Host "perf-6-uninstall-residue-win: RESIDUE processes:"
  $procHits | ForEach-Object { Write-Host "  pid=$($_.ProcessId) $($_.Name)" }
  $rows += @{ component = "processes"; verdict = "hang" }
  $code = 1
} else {
  $rows += @{ component = "processes"; verdict = "ok" }
}

# --- S6.2 port sweep (owners from S6.1's PID set; LISTENING only) -----------------
Write-Host "perf-6-uninstall-residue-win: S6.2 port sweep (listeners owned by install-dir processes)"
$hitPids = @{}
if ($procHits) { $procHits | ForEach-Object { $hitPids[[string]$_.ProcessId] = $true } }
$portHits = @()
if ($hitPids.Count -gt 0) {
  $netstat = netstat -ano -p tcp | Select-String "LISTENING"
  foreach ($line in $netstat) {
    $parts = ($line.ToString() -split '\s+') | Where-Object { $_ }
    if ($parts.Count -ge 5) {
      # NOTE: $pid is PowerShell's read-only automatic variable (the host
      # process id) - assigning it aborts under ErrorActionPreference=Stop
      # exactly on the residue path. $ownerPid keeps the sweep alive.
      $ownerPid = $parts[-1]
      if ($hitPids.ContainsKey($ownerPid)) { $portHits += $line.ToString().Trim() }
    }
  }
}
if ($portHits.Count -gt 0) {
  Write-Host "perf-6-uninstall-residue-win: RESIDUE listening sockets:"
  $portHits | ForEach-Object { Write-Host "  $_" }
  $rows += @{ component = "ports"; verdict = "hang" }
  $code = 1
} else {
  $rows += @{ component = "ports"; verdict = "ok" }
}

# --- S6.3 data footprint ------------------------------------------------------------
# Two shapes (the mac checker's S6.3, win spelling):
#   (a) the classic flow: the install dir still holds entries after
#       "uninstall" - the uninstaller left data behind. Dir already gone
#       reads ok, and so does a surviving EMPTY dir (0 entries): the
#       uninstaller lock on its own container is not data residue. Count
#       with -Force so hidden/system leftovers are seen, and treat any
#       entry (file OR subdirectory) as residue.
#   (b) the smoke flow (-PathsFrom): the REAL userData's wizard-state.json
#       must no longer point at the throwaway dataDir - the smoke's rail-1
#       restore re-proven. A wizard-state still pointing there means the
#       user's next real launch opens an empty workspace (the exact
#       residue the mac checker guards).
Write-Host "perf-6-uninstall-residue-win: S6.3 data footprint ($($sweepRefs -join ' | '))"
$footprintResidue = $false
if ($installReal -and (Test-Path -LiteralPath $installReal)) {
  # -Force: hidden and system entries are real leftovers too (a plain
  # -File sweep counts them as 0, i.e. reports a dirty tree as clean).
  $entries = @(Get-ChildItem -LiteralPath $installReal -Recurse -Force -ErrorAction SilentlyContinue)
  $files = @($entries | Where-Object { -not $_.PSIsContainer })
  $bytes = 0
  foreach ($f in $files) { $bytes += [int64]$f.Length }
  Write-Host "perf-6-uninstall-residue-win: S6.3 install dir entries=$($entries.Count) files=$($files.Count) bytes=$bytes"
  if ($entries.Count -gt 0) {
    Write-Host "perf-6-uninstall-residue-win: RESIDUE install dir still holds $($entries.Count) entries ($($files.Count) files, $bytes bytes)"
    $footprintResidue = $true
  } else {
    Write-Host "perf-6-uninstall-residue-win: NOTE empty (0 entries) - data footprint is clean"
    # Hygiene only: the root is confirmed empty, so removing it cannot
    # destroy evidence. A locked container (the uninstaller's own tail) is
    # not residue - never fail the check over this.
    try { Remove-Item -LiteralPath $installReal -Force -ErrorAction Stop } catch { }
  }
}
if ($DataDirRef) {
  foreach ($name in @("sd-shell", "ScienceDiscovery")) {
    $wizard = Join-Path $env:APPDATA "$name\wizard-state.json"
    if (Test-Path $wizard) {
      $wtext = ""
      if ((Get-Item $wizard).Length -gt 0) { $wtext = Get-Content -Raw $wizard -ErrorAction SilentlyContinue }
      if ($wtext -and $wtext.Contains($DataDirRef)) {
        Write-Host "perf-6-uninstall-residue-win: RESIDUE $wizard still points at the throwaway dataDir $DataDirRef"
        $footprintResidue = $true
      }
    }
  }
}
if ($footprintResidue) {
  $rows += @{ component = "data-footprint"; verdict = "hang" }
  $code = 1
} else {
  $rows += @{ component = "data-footprint"; verdict = "ok" }
}

# --- report ---------------------------------------------------------------------------
$rowJson = ($rows | ForEach-Object {
  '{"component": "' + $_.component + '", "durationMs": null, "verdict": "' + $_.verdict + '", "sessionKind": "uninstall"}'
}) -join ",`n    "
$appJson = if ($installReal) { $installReal } elseif ($AppCopy) { $AppCopy } else { "" }
$doc = @"
{
  "machine": "$machine",
  "generatedAt": "$iso",
  "kind": "uninstall",
  "app": "$($appJson -replace '\\', '\\')",
  "rows": [
    $rowJson
  ],
  "exitCode": $code
}
"@
Write-Output $doc

# SD_PERF_JSON_DIR: file the same D3 JSON for CI artifact collection.
# PS 5.1: Set-Content -Encoding utf8 writes a BOM the report's node
# JSON.parse chokes on - WriteAllText + UTF8Encoding($false) is BOM-less.
# Best-effort - never fails the check (stdout above is the evidence of record).
if ($env:SD_PERF_JSON_DIR) {
  try {
    New-Item -ItemType Directory -Force -Path $env:SD_PERF_JSON_DIR | Out-Null
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText((Join-Path $env:SD_PERF_JSON_DIR "perf-6-uninstall-residue-win.json"), ($doc -replace "`r?`n", "`n") + "`n", $utf8NoBom)
  } catch {
    Write-Host "perf-6-uninstall-residue-win: SD_PERF_JSON_DIR write failed (continuing)"
  }
}

exit $code

# perf-6-uninstall-residue-win.ps1 - Windows uninstall-leftover check (D7 twin
# of perf-6-uninstall-residue-mac.sh; six-metric CI guard, metric 6).
#
# S6.1 processes (Win32_Process command lines referencing the install dir
#      OR the smoke's throwaway paths - shell, start-stack, packaged python
#      workers, a leaked mock node; plus the [SD-PERF] G8 explicit Hyperbot
#      runtime shapes: backend\hyperbot\bin\node.exe, the headless service
#      script, the Python Worker worker.py and the smoke's stub script). A
#      hang prints WHAT is still alive - the matched reference (arm/ref),
#      pid, ppid, CreationDate and command line - after a bounded 6 x 5 s
#      re-check; a bare verdict is not evidence (#2499). Each round prints
#      the pids it still sees per arm, and only the LAST round decides.
# S6.1 pid set -> S6.2 ports (netstat -ano LISTENING whose owning PID is one of the
#      S6.1 processes - owner evidence, never blind port numbers; the
#      Hyperbot hits join the same pid set, so their listeners are swept too)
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
# The swept references: the install dir (classic flow) or the smoke's
# throwaway pair (chain flow) - by-reference all the same. Each one carries
# the label S6.1 prints, so a hang says WHICH reference matched: install-dir
# residue and smoke-path residue need different follow-ups.
$sweepTargets = @()
if ($installReal) { $sweepTargets += @{ name = "install dir"; ref = $installReal } }
if ($AppCopy)    { $sweepTargets += @{ name = "appCopy"; ref = $AppCopy } }
if ($DataDirRef) { $sweepTargets += @{ name = "dataDir"; ref = $DataDirRef } }
$sweepRefs = @()
foreach ($t in $sweepTargets) {
  if (-not ($sweepRefs -contains $t.ref)) { $sweepRefs += $t.ref }
}
$machine = if ($env:SD_PERF_MACHINE) { $env:SD_PERF_MACHINE } else { "unknown" }
$iso = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
$rows = @()
$code = 0

# --- [SD-PERF] G8: the embedded Hyperbot runtime shapes -------------------------
# $sweepRefs substring matching (case-sensitive Contains) is not enough for the
# embedded runtime, and a bare-name sweep would be a false-positive machine (a
# dev box with a REAL ScienceDiscovery installed owns hyperbot\bin\node.exe
# too - F22: never blind-match names, the reference is the evidence). So the
# explicit shapes are ANCHORED on a swept ref, with one exception:
#   (a) anchored: a command line under a swept ref that is any of
#       backend\hyperbot\bin\node(.exe) / hyperbot\server\dist\headless.js /
#       hyperbot\worker\worker.py (scripts/lib/hyperbot-desktop.mjs spawns the
#       first two; the service spawns the Worker under HYPERBOT_PYTHON)
#   (b) reference-free, smoke-owned: the WIN SMOKE's throwaway stub
#       sd-mock-hyperbot.mjs (perf-smoke-win.ps1: Start-Process cmd /c node
#       "$hbScript" 0). It lives in the repo scripts dir, so its command line
#       names NO swept path at all - a leaked stub was invisible to the old
#       sweep. It is smoke-only (the packaged app never runs it), so matching
#       it by file name cannot hit a real installation.
# Case-insensitive (-match) for (a): a user's install can be D:\programdata\SD
# while the recorded sweep ref was C:\... spelling, and Windows paths are
# case-insensitive. Hits join the same $procHits set, so the S6.2 port sweep
# (owner PIDs from S6.1) covers their listeners with no separate port list.
function Test-HyperbotResidue([string]$Text, [string[]]$Refs) {
  if (-not $Text) { return $false }
  if ($Text -match 'sd-mock-hyperbot\.mjs') { return $true }
  foreach ($ref in $Refs) {
    if (-not $ref) { continue }
    if ($Text.IndexOf($ref, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
    if ($Text -match 'hyperbot[\\/]bin[\\/]node(\.exe)?' -or
        $Text -match 'hyperbot[\\/]server[\\/]dist[\\/]headless\.js' -or
        $Text -match 'hyperbot[\\/]worker[\\/]worker\.py' -or
        $Text -match 'hyperbot[\\/]server[\\/]dist[\\/]main\.js') { return $true }
  }
  $false
}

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
# One S6.1 scan. Every hit keeps the reference it matched plus the process
# evidence the verdict has to explain (ppid, start time, command line) -
# Issue #2499's survivor was printed as `pid=7140 micromamba.exe` and could
# therefore not be attributed to the install dir or to a smoke path.
# The G8 Hyperbot shapes join the same hit set, and so do their descendants
# (the Worker can be fed over stdio and carry no path of its own).
$hyperbotPids = @{}
function Get-SweepHits([hashtable]$hyperbotPids) {
  $hits = @()
  $allProcs = @(Get-CimInstance Win32_Process -Filter "Name != 'System Idle Process'" -ErrorAction SilentlyContinue)
  foreach ($proc in $allProcs) {
    if (-not $proc.CommandLine) { continue }
    if ($myTree.ContainsKey([string]$proc.ProcessId)) { continue }
    $byRef = $false
    $arm = ""
    $ref = ""
    foreach ($t in $sweepTargets) {
      if ($t.ref -and $proc.CommandLine.Contains($t.ref)) {
        $byRef = $true
        $arm = $t.name
        $ref = $t.ref
        break
      }
    }
    $byShape = Test-HyperbotResidue $proc.CommandLine $sweepRefs
    if ($byShape) { $hyperbotPids[[string]$proc.ProcessId] = $true }
    if ($byRef -or $byShape) {
      if (-not $byRef) {
        $arm = "hyperbot runtime"
        $ref = "shape"
      }
      $hits += [pscustomobject]@{
        arm = $arm
        ref = $ref
        pid = $proc.ProcessId
        ppid = $proc.ParentProcessId
        created = $proc.CreationDate
        cmdline = $proc.CommandLine
      }
    }
  }
  # [SD-PERF] G8: the Worker is a CHILD of the headless service (the headless
  # node spawns worker.py under the bundled python; the child's own command line
  # need not carry the install dir or the script name - it can be fed over
  # stdio). Any descendant of a Hyperbot hit is therefore residue by parentage,
  # found via ParentProcessId from the same snapshot (no fresh CIM query in the
  # loop). Their listeners join the S6.2 pid set too.
  if ($hits.Count -gt 0) {
    $childOf = @{}
    foreach ($proc in $allProcs) {
      $parentId = [string]$proc.ParentProcessId
      if (-not $childOf.ContainsKey($parentId)) { $childOf[$parentId] = @() }
      $childOf[$parentId] += $proc
    }
    $known = @{}
    foreach ($h in $hits) { $known[[string]$h.pid] = $true }
    $queue = @($hits | ForEach-Object { [string]$_.pid })
    while ($queue.Count -gt 0) {
      $cur = $queue[0]
      $queue = @($queue | Select-Object -Skip 1)
      if (-not $childOf.ContainsKey($cur)) { continue }
      foreach ($kid in $childOf[$cur]) {
        $kidId = [string]$kid.ProcessId
        if ($known.ContainsKey($kidId)) { continue }
        if ($myTree.ContainsKey($kidId)) { continue }
        # a console host is not a runtime left behind: conhost/OpenConsole are
        # created by Windows for any console child and exit with it. Counting
        # them would put noise in the residue list without changing the verdict.
        if ($kid.Name -match '^(conhost|OpenConsole)\.exe$') { continue }
        $known[$kidId] = $true
        $childArm = "descendant"
        if ($hyperbotPids.ContainsKey($cur)) {
          $hyperbotPids[$kidId] = $true
          $childArm = "hyperbot child"
        }
        $hits += [pscustomobject]@{
          arm = $childArm
          ref = "parent=$cur"
          pid = $kid.ProcessId
          ppid = $kid.ParentProcessId
          created = $kid.CreationDate
          cmdline = $kid.CommandLine
        }
        $queue += $kidId
      }
    }
  }
  return $hits
}

# Bounded re-check (#2499): one sample must not decide the verdict. The
# leak this Issue reports outlived the smoke's own tree-kill by ~54 s, but a
# teardown that is merely slow needs a few samples - 6 x 5 s gives it that
# window. It does NOT repair that run: a process that is still there on the
# LAST round is residue, exactly as before, and the rows/exit code do not
# change. Only the last round's reading is the verdict (no rescan after it).
$S61_ROUNDS = 6
$S61_INTERVAL = 5
$round = 1
$procHits = @()
while ($round -le $S61_ROUNDS) {
  $hyperbotPids = @{}
  $procHits = @(Get-SweepHits $hyperbotPids)
  if ($procHits.Count -gt 0) {
    $arms = @()
    $seenArms = @()
    foreach ($t in $sweepTargets) {
      $armPids = @($procHits | Where-Object { $_.arm -eq $t.name } | ForEach-Object { $_.pid })
      $arms += ("{0} [{1}]" -f $t.name, ($armPids -join ' '))
      $seenArms += $t.name
    }
    foreach ($hit in $procHits) {
      if ($seenArms -contains $hit.arm) { continue }
      $seenArms += $hit.arm
      $armPids = @($procHits | Where-Object { $_.arm -eq $hit.arm } | ForEach-Object { $_.pid })
      $arms += ("{0} [{1}]" -f $hit.arm, ($armPids -join ' '))
    }
    Write-Host "perf-6-uninstall-residue-win: S6.1 round $round/${S61_ROUNDS}: still referenced - $($arms -join ' ')"
    if ($round -lt $S61_ROUNDS) { Start-Sleep -Seconds $S61_INTERVAL }
  } else {
    Write-Host "perf-6-uninstall-residue-win: S6.1 round $round/${S61_ROUNDS}: clean"
    break
  }
  $round++
}

# No rescan here: the pids printed below are the ones the verdict is based
# on, i.e. the final round's own reading.
if ($procHits.Count -gt 0) {
  Write-Host "perf-6-uninstall-residue-win: RESIDUE processes:"
  foreach ($hit in $procHits) {
    $created = "unknown"
    if ($hit.created) { $created = ([datetime]$hit.created).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ") }
    $tag = if ($hyperbotPids.ContainsKey([string]$hit.pid)) { " (hyperbot runtime)" } else { "" }
    Write-Host "  arm=$($hit.arm) ref=$($hit.ref) pid=$($hit.pid) ppid=$($hit.ppid) created=$created cmd=$($hit.cmdline)$tag"
  }
  $rows += @{ component = "processes"; verdict = "hang" }
  $code = 1
} else {
  $rows += @{ component = "processes"; verdict = "ok" }
}

# --- S6.2 port sweep (owners from S6.1's PID set; LISTENING only) -----------------
Write-Host "perf-6-uninstall-residue-win: S6.2 port sweep (listeners owned by install-dir or Hyperbot processes)"
$hitPids = @{}
if ($procHits.Count -gt 0) { $procHits | ForEach-Object { $hitPids[[string]$_.pid] = $true } }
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
    # Name what is left (first 20, path relative to the install root). A
    # count alone sent three package runs hunting for a 60-byte file through
    # the whole job log; the listing is the evidence the next fix needs.
    $shown = 0
    foreach ($e in $entries) {
      if ($shown -ge 20) { Write-Host "perf-6-uninstall-residue-win:   ... $($entries.Count - 20) more"; break }
      $rel = $e.FullName.Substring($installReal.Length).TrimStart('\')
      $kind = if ($e.PSIsContainer) { 'dir ' } else { 'file' }
      $len = if ($e.PSIsContainer) { '' } else { " $($e.Length) bytes" }
      Write-Host "perf-6-uninstall-residue-win:   $kind  $rel$len"
      $shown++
    }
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

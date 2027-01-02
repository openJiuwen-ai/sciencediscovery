# perf-local-metrics-win.ps1 - local one-click six-metric run (Windows).
# The Windows twin of perf-local-metrics.sh (macOS).
#
# WHAT THIS RUNS (the same gates CI runs, against a setup.exe you already
# have - no build needed):
#   1. install gate   perf-2-install-duration-win.ps1  (drives the install
#                                                wizard and reads the
#                                                installer's own page ticks)
#   2. size gate      perf-1-installer-size.mjs         (setup.exe bytes +
#                                                version.json piecesMB)
#   3. smoke          perf-smoke-win.ps1         (first + warm sessions,
#                                                full judgment - the same
#                                                (3)(4)(5) measurement the CI
#                                                macOS job drives through
#                                                perf-smoke-mac.sh)
#   4. uninstall      perf-6-uninstall-residue-win.ps1 (sweeps the SMOKE's
#                throwaway paths by reference - the scan-targets hand-off -
#                the mac chain's exact flow; NSIS-uninstalls the install
#                gate's tree afterwards is NOT this step's job: the
#                residue question after a real session is what (6) asks)
#   5. reports        perf-report-plan.mjs        (the six-metric report:
#                                                big-metric cards + ledger)
#                     perf-report-html.mjs       (detailed version: log
#                                                evidence + CI chain overview)
#
# OUTPUT: application/release/perf-local/<timestamp>/ holding the D3 JSONs
# (perf-1-installer-size-win.json / perf-2-install-duration-win.json /
# perf-3-cold-start-win.json / perf-4-warm-start-win.json /
# perf-5-first-chat-win.json / perf-6-uninstall-residue-win.json /
# perf-6-residue-scan-targets-win.json), every gate's captured log (*.log),
# and TWO single-file HTML reports (the Chinese-named win-install-package
# report and its "-detailed" twin; see $ReportFileName below - kept as code
# points because ps1-static-guard forbids non-ASCII source in PS 5.1 scripts).
#
# A gate FAILING does not abort the chain (each step's rc is recorded and
# the rest still run). The script's own exit code is the WORST gate code
# seen (0 all pass / 1 any hang|residue / 2 usage / 7 chat chain broke).
#
# MACHINE TAG: the report's trend chain splits curves per machine - the
# mac and win runs sharing one perf-local dir never mix. Set SD_PERF_MACHINE
# (default: local-win-<arch>) and keep it stable across runs on the same box.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/perf-local-metrics-win.ps1 [-Installer <setup.exe>] [-SkipSmoke]
# Installer defaults to the release dir's newest ScienceDiscovery-*-win-*-setup.exe
# (electron-builder output).
#
# Environment:
#   SD_PERF_MACHINE     machine tag written into every D3 JSON (see above)
#   SD_INSTALL_BUDGET    hang budget ms for the install gate (default 300000)
#   SD_SMOKE_TIMEOUT_MS / SD_SMOKE_KEEP / SD_SMOKE_SKIP_LOCK / SD_SMOKE_NO_CHAT
#   SD_SMOKE_DATA_DIR
#                       forwarded to perf-smoke-win.ps1 (see its header;
#                       SKIP_LOCK is for mock runs ONLY). The smoke needs
#                       node on PATH (mock + gate are node CLIs).
#                       DATA_DIR reuses a warm data dir instead of the
#                       throwaway one - a local steady-state measurement
#                       knob, off by default so CI keeps the first-run shape.
#   SD_SMOKE_LOG_OUT    (set by the chain) the judged delta the report tees

param(
  [string]$Installer = "",
  [switch]$SkipSmoke
)

$ErrorActionPreference = "Stop"
function Die([string]$Message) {
  Write-Error "perf-local-win: $Message"
  exit 2
}

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$AppRoot = Split-Path -Parent $ScriptDir
$ReleaseDir = Join-Path $AppRoot "release"

# PS 5.1 compat: every log this chain captures is written BOM-less via this
# encoder. Set-Content / Out-File -Encoding utf8 would prepend EF BB BF, and
# a BOM in a judged log makes the FIRST line fail any ^-anchored parser (the
# perf gate's session split drops the module-load event and reports "no perf
# sessions found" - a usage error about a healthy build). -Encoding
# utf8NoBOM is PS 7+ only, so UTF8Encoding($false) is the portability floor.
$script:utf8NoBom = New-Object System.Text.UTF8Encoding($false)

# [SD-PERF] G7: the HTML reports' output names, "<win><install><pkg>
# <perf><report>.html" (win-install-package perf report) and the same plus
# "<-><detailed><version>". Spelled as code points, NOT literals:
# ps1-static-guard rejects any non-ASCII char in a .ps1 (PS 5.1 reads BOM-less
# sources as ANSI and mangles them). perf-report-plan.mjs owns the default
# name; this script only spells it so the final step can print both paths.
$script:ReportBaseName = (-join ([char[]]@(0x77,0x69,0x6E,0x5B89,0x88C5,0x5305,0x6027,0x80FD,0x62A5,0x544A)))
$script:DetailSuffix = (-join ([char[]]@(0x2D,0x8BE6,0x7EC6,0x7248)))
$script:ReportFileName = $script:ReportBaseName + ".html"

# --- installer discovery ---------------------------------------------------------
if (-not $Installer) {
  $candidates = @()
  foreach ($pat in @("ScienceDiscovery-*-win-*-setup.exe", "setup*.exe")) {
    $candidates = Get-ChildItem -Path $ReleaseDir -Filter $pat -File -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending
    if ($candidates) { break }
  }
  if ($candidates) { $Installer = $candidates[0].FullName }
}
if (-not $Installer) { Die "no installer found - pass -Installer <setup.exe> or build one (searched: $ReleaseDir)" }
if (-not (Test-Path $Installer)) { Die "installer not found: $Installer" }

# node is required (size gate + report are node CLIs)
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Die "node is required (gates and the report are node CLIs)" }

# --- output dir + shared env ------------------------------------------------------
$machine = if ($env:SD_PERF_MACHINE) { $env:SD_PERF_MACHINE } else { "local-win-$env:PROCESSOR_ARCHITECTURE" }
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$out = Join-Path $ReleaseDir "perf-local\$stamp"
New-Item -ItemType Directory -Force -Path $out | Out-Null
$env:SD_PERF_JSON_DIR = $out
$env:SD_PERF_MACHINE = $machine

function Step([string]$Message) { Write-Host "`n[perf-local-win] $Message" -ForegroundColor Cyan }
# rc convention: 0 pass, 1 hang|residue, 2 usage - track the WORST
$script:worst = 0
function Note-Rc([string]$Name, [int]$Rc) {
  if ($Rc -gt $script:worst) { $script:worst = $Rc }
  if ($Rc -ne 0) {
    Write-Host "[perf-local-win] $Name exited $Rc - recorded, chain continues" -ForegroundColor Yellow
  }
}
function Tee-Run([string]$LogPath, [scriptblock]$Block) {
  # run the block, capture ALL output to the log, return the exit code.
  #
  # $LASTEXITCODE after a pipeline: measured on PS 5.1.26100.9818, piping a
  # native call into Out-String does NOT clear it - `& node -e "exit 3" | Out-String`
  # still leaves $LASTEXITCODE = 3, whether or not the pipeline's output is
  # assigned. This comment used to claim the opposite ("piping the call itself
  # drops it"), which was wrong; kept here as a correction so the next reader
  # does not go looking for a transfer bug that does not exist.
  #
  # What DOES clobber it: running any OTHER native command before the read -
  # `& $Block | Out-String; & node -e "exit 0"; $LASTEXITCODE` reports 0, the
  # second command's code. That is the real constraint this function relies on:
  # the block's LAST native command must be the gate itself (it is - every
  # caller ends on node/perf-*.mjs or the .ps1 gate), and nothing native may be
  # inserted between the pipeline and the read below. Insert one and the chain
  # silently records the wrong gate's verdict.
  $savedEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $outText = & $Block 2>&1 | Out-String
  } finally {
    # read immediately after the pipeline; see the constraint above
    $rc = $LASTEXITCODE
    $ErrorActionPreference = $savedEap
  }
  # BOM-less on purpose: PS 5.1's `Out-File -Encoding utf8` prepends EF BB BF,
  # and these are the capture logs a human (and the report's evidence panels)
  # read back. -Encoding utf8NoBOM is PS 7+ only, so this is the PS 5.1 form.
  [System.IO.File]::WriteAllText($LogPath, $outText, $script:utf8NoBom)
  $outText | Write-Host
  return $rc
}

Step "output: $out (machine $machine)"
Step "installer: $Installer ($([math]::Round((Get-Item $Installer).Length / 1MB, 1)) MB)"

# --- 1. install gate (drives the wizard, installer-timed) - also produces the
#        install dir the smoke (step 3) and the hygiene uninstall (step 4b)
#        use. ------
Step "1/5 install gate (wizard-driven install, installer-timed)"
# The install root is DECIDED HERE and handed to the gate explicitly, so every
# later step resolves the SAME path instead of guessing. The gate's default is
# D:\ProgramData\SD (owner's instruction 2026-12-15: the old %TEMP% throwaway
# was 66 chars and installer.nsh's length guard refused it), and this chain
# passes that same root down rather than re-deriving it.
#
# Why no %TEMP% prefix scan any more: the scan picked the newest
# sd-install-gate.* directory, which is a guess about which run it is. With a
# fixed root there is nothing to guess - and the scan could only ever find
# THIS run's tree by luck of timestamps, which is how a stale tree from an
# earlier run could be picked up instead.
$installDir = $null
foreach ($drive in @("D:", $env:SystemDrive)) {
  if (-not $drive) { continue }
  if (-not (Test-Path -LiteralPath ($drive + "\"))) { continue }
  $installDir = Join-Path ($drive + "\ProgramData") "SD"
  break
}
if (-not $installDir) { $installDir = Join-Path (Join-Path $env:SystemDrive "ProgramData") "SD" }
New-Item -ItemType Directory -Force -Path $installDir | Out-Null
$env:SD_INSTALL_DIR = $installDir
$rc = Tee-Run (Join-Path $out "install-gate.log") {
  powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $ScriptDir "perf-2-install-duration-win.ps1") -Installer $Installer -InstallDir $installDir
}
Note-Rc "install-gate" $rc

# --- 2. size gate -------------------------------------------------------------------
Step "2/5 size gate (installer + payload composition)"
# the manifest rides INSIDE the installed app (version.json) - the install
# gate left the tree (or its NSIS uninstaller already ran); prefer the
# release-side manifest the build produced, fall back to the installed copy.
$manifest = $null
foreach ($cand in @(
  (Join-Path $AppRoot "build\resources\version.json"),
  $(if ($installDir) { Get-ChildItem -Path $installDir -Recurse -Filter "version.json" -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName } else { $null })
)) {
  if ($cand -and (Test-Path $cand)) { $manifest = $cand; break }
}
if (-not $manifest) {
  Write-Host "[perf-local-win] no version.json found (release build manifest or installed copy) - size gate runs installer-bytes-only" -ForegroundColor Yellow
  $rc = Tee-Run (Join-Path $out "size-gate.log") { node (Join-Path $ScriptDir "perf-1-installer-size.mjs") $Installer --json }
} else {
  $rc = Tee-Run (Join-Path $out "size-gate.log") { node (Join-Path $ScriptDir "perf-1-installer-size.mjs") $Installer $manifest --json }
}
Note-Rc "size-gate" $rc

# --- 3. smoke ((3)(4)(5): first + warm sessions, full judgment) -------------------------
if ($SkipSmoke) {
  Step "3/5 smoke SKIPPED (-SkipSmoke) - residue check skipped too (nothing was launched)"
} else {
  Step "3/5 smoke (first + warm sessions - the same (3)(4)(5) chain the CI macOS job runs)"
  # the judged log delta lands in the report dir as evidence
  $env:SD_SMOKE_LOG_OUT = Join-Path $out "judge-shell.log"
  # the smoke needs the install gate's tree: -ExePath defaults to the
  # newest %TEMP%\sd-install-gate.* ScienceDiscovery.exe (this run's)
  $rc = Tee-Run (Join-Path $out "smoke.log") {
    powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $ScriptDir "perf-smoke-win.ps1")
  }
  Note-Rc "smoke" $rc
}

# --- 4. uninstall residue check ((6)) ------------------------------------------------
# The mac chain's exact flow: sweep the SMOKE's throwaway paths (the
# scan-targets hand-off) by reference - a leaked process keeps the deleted
# path in its argv, a failed wizard restore keeps it in wizard-state.json.
# The smoke's own cleanup already tree-killed the app and wiped its dirs;
# anything still referencing those paths IS the residue.
$smokePathsFile = Join-Path $out "perf-6-residue-scan-targets-win.json"
if ($SkipSmoke) {
  Step "4/5 residue check skipped - no smoke ran (see smoke.log)"
} elseif (Test-Path $smokePathsFile) {
  Step "4/5 uninstall residue check (by reference, from the scan-targets hand-off)"
  $rc = Tee-Run (Join-Path $out "uninstall-check.log") {
    powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $ScriptDir "perf-6-uninstall-residue-win.ps1") -PathsFrom $smokePathsFile
  }
  Note-Rc "uninstall-check" $rc
} else {
  Step "4/5 residue check skipped - the smoke wrote no scan-targets hand-off (see smoke.log)"
  Write-Host "[perf-local-win] (the smoke may have died before its hand-off - its rc is recorded above)" -ForegroundColor Yellow
}

# --- 4b. NSIS-uninstall the install gate's tree (hygiene, not (6) itself) ------------
# (6)'s verdict above came from the smoke's session residue. The install
# gate's tree (what NSIS installed into %TEMP%\sd-install-gate.*) is
# still on disk - a REAL uninstall check on top: run the NSIS uninstaller
# and confirm the dir disappears (any leftover would be its own note,
# not a (6) verdict overwrite).
#
# THE UNINSTALLER IS ONLY RUN WHEN THE REGISTRY AGREES IT IS OURS.
# NSIS records the product under one Uninstall entry per user, and installing
# again OVERWRITES that entry with the new location. So the uninstaller sitting
# in this run's temp tree is not necessarily the uninstaller for this run's
# tree: if the developer also has ScienceDiscovery installed, the entry may
# point at their real install, and running it removes THEIR application.
# Measured on a dev box: a real install under D:\ProgramData\SD was removed by
# this step while the chain was only trying to clean up %TEMP%. The entry also
# carries no InstallLocation to compare against, so the UninstallString itself
# is the only thing that says which tree it will remove -- and it has to be the
# one under THIS run's install dir, or the step reports and skips.
if ($installDir -and (Test-Path $installDir)) {
  $uninst = Get-ChildItem -Path $installDir -Recurse -Filter "Uninstall*.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
  # The entry the uninstaller will act on, read from the same place NSIS reads it.
  $registered = $null
  foreach ($root in @(
    'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
    'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
  )) {
    if ($registered) { break }
    Get-ChildItem $root -ErrorAction SilentlyContinue | ForEach-Object {
      if ($registered) { return }
      $entry = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue
      if ($entry.DisplayName -and $entry.DisplayName -like "*ScienceDiscovery*" -and $entry.UninstallString) {
        $registered = $entry
      }
    }
  }
  # UninstallString is `"<path>\Uninstall ScienceDiscovery.exe" /currentuser` --
  # quote-stripped and compared by resolved prefix.
  $registeredExe = $null
  if ($registered) {
    $raw = [string]$registered.UninstallString
    $m = [regex]::Match($raw, '"([^"]+)"')
    $registeredExe = if ($m.Success) { $m.Groups[1].Value } else { ($raw -split '\s+')[0] }
  }
  $ours = $false
  if ($registeredExe -and $uninst) {
    try { $ours = [IO.Path]::GetFullPath($registeredExe) -eq [IO.Path]::GetFullPath($uninst.FullName) } catch { $ours = $false }
  }
  if ($uninst -and $ours) {
    Step "4b/5 NSIS-uninstalling the install gate's tree (install-dir hygiene)"
    Write-Host "[perf-local-win] running uninstaller: $($uninst.FullName) /S"
    Start-Process -FilePath $uninst.FullName -ArgumentList "/S" -Wait
    # NSIS relaunch race (F16): child deletes after parent exits - bounded
    for ($i = 0; $i -lt 60 -and (Test-Path -LiteralPath $installDir); $i++) { Start-Sleep -Seconds 2 }
    if (Test-Path -LiteralPath $installDir) {
      Write-Host "[perf-local-win] NOTE: install dir still exists after the uninstaller ran - the install gate's own cleanup owns this (its rc is recorded in install-gate.log)" -ForegroundColor Yellow
    } else {
      Write-Host "[perf-local-win] install tree uninstalled cleanly"
    }
  } elseif ($uninst) {
    Step "4b/5 SKIPPED the NSIS uninstaller - it is not registered against this run's tree"
    Write-Host "[perf-local-win] the uninstaller at $($uninst.FullName) would remove:" -ForegroundColor Yellow
    Write-Host "[perf-local-win]   $(if ($registeredExe) { $registeredExe } else { '(nothing - no ScienceDiscovery Uninstall entry found)' })" -ForegroundColor Yellow
    Write-Host "[perf-local-win] which is not this run's install dir ($installDir), so running it could remove a real installation on this machine. Leaving the tree in %TEMP% instead." -ForegroundColor Yellow
  } else {
    Write-Host "[perf-local-win] no Uninstall*.exe under the install dir - leaving the tree (install-gate.log has its rc)" -ForegroundColor Yellow
  }
}

# --- 5. HTML reports -----------------------------------------------------------
# Two reports from the same JSONs, both single-file and offline:
#   - the plan report (perf-report-plan.mjs): the owner's six-metric layout -
#     big-metric cards with curves, then the current-test ledger with the
#     start/end marks of each metric. This is the one to read; it also labels
#     whether the chat numbers came from a mock or a real model.
#   - the detailed report (perf-report-html.mjs): the log evidence panels
#     and the CI chain overview. Kept for forensics, not for reading verdicts.
# Each renderer runs in its OWN Tee-Run: the block's last native command must
# be the renderer itself (see Tee-Run), so the two cannot share one block.
Step "5/5 HTML reports"
$rc = Tee-Run (Join-Path $out "report-build.log") { node (Join-Path $ScriptDir "perf-report-plan.mjs") $out }
Note-Rc "report" $rc
$detailPath = Join-Path $out ($script:ReportBaseName + $script:DetailSuffix + ".html")
$rc = Tee-Run (Join-Path $out "report-build-detail.log") { node (Join-Path $ScriptDir "perf-report-html.mjs") $out --out $detailPath }
Note-Rc "report (detailed)" $rc

Step "done - report: $(Join-Path $out $script:ReportFileName) - detailed: $detailPath (worst gate code: $script:worst)"
exit $script:worst

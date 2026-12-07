# perf-local-metrics-win.ps1 - local one-click six-metric run (Windows).
# The Windows twin of perf-local-metrics.sh (macOS).
#
# WHAT THIS RUNS (the same gates CI runs, against a setup.exe you already
# have - no build needed):
#   1. install gate   perf-install-gate-win.ps1  (NSIS /S silent install,
#                                                wall-clock)
#   2. size gate      perf-size-gate.mjs         (setup.exe bytes +
#                                                version.json piecesMB)
#   3. smoke          perf-smoke-win.ps1         (first + warm sessions,
#                                                full judgment - the same
#                                                (3)(4)(5) measurement the CI
#                                                macOS job drives through
#                                                perf-smoke-mac.sh)
#   4. uninstall      perf-uninstall-check-win.ps1 (sweeps the SMOKE's
#                throwaway paths by reference - smoke-paths.json - the
#                mac chain's exact flow; NSIS-uninstalls the install
#                gate's tree afterwards is NOT this step's job: the
#                residue question after a real session is what (6) asks)
#   5. report         perf-report-html.mjs       (single-file HTML)
#
# OUTPUT: application/release/perf-local/<timestamp>/ holding the D3 JSONs
# (size.json / install.json / sessions.json / uninstall.json /
# smoke-paths.json), every gate's captured log (*.log), and report.html.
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
#                       forwarded to perf-smoke-win.ps1 (see its header;
#                       SKIP_LOCK is for mock runs ONLY). The smoke needs
#                       node on PATH (mock + gate are node CLIs).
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
  # PS 5.1: `$LASTEXITCODE` must be read IMMEDIATELY after the native call
  # - piping the call itself (`& $Block | Out-String`) drops it, because
  # the pipeline runs Out-String between the native exit and the read.
  $savedEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $outText = & $Block 2>&1 | Out-String
  } finally {
    # read while it is still fresh (Out-String already ran; the code is
    # from the LAST native command inside the block - the gate itself)
    $rc = $LASTEXITCODE
    $ErrorActionPreference = $savedEap
  }
  $outText | Out-File -FilePath $LogPath -Encoding utf8
  $outText | Write-Host
  return $rc
}

Step "output: $out (machine $machine)"
Step "installer: $Installer ($([math]::Round((Get-Item $Installer).Length / 1MB, 1)) MB)"

# --- 1. install gate (NSIS /S, timed) - also produces the install dir the
#        smoke (step 3) and the hygiene uninstall (step 4b) use. Keep the
#        dir: perf-install-gate-win cleans its own throwaway per its CI
#        contract; the chain re-discovers it by the same prefix scan. ------
Step "1/5 install gate (NSIS silent install, timed)"
$rc = Tee-Run (Join-Path $out "install-gate.log") {
  powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $ScriptDir "perf-install-gate-win.ps1") -Installer $Installer
}
Note-Rc "install-gate" $rc
# the gate installs into $env:TEMP\sd-install-gate.<guid> and (by design)
# neither cleans it on success nor exports the path - CI rediscovers it by
# the same prefix scan; the chain does too (newest wins: THIS run's dir).
$installDir = $null
$gates = Get-ChildItem -Path $env:TEMP -Directory -Filter "sd-install-gate.*" -ErrorAction SilentlyContinue |
  Sort-Object LastWriteTime -Descending
if ($gates) { $installDir = $gates[0].FullName }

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
  $rc = Tee-Run (Join-Path $out "size-gate.log") { node (Join-Path $ScriptDir "perf-size-gate.mjs") $Installer --json }
} else {
  $rc = Tee-Run (Join-Path $out "size-gate.log") { node (Join-Path $ScriptDir "perf-size-gate.mjs") $Installer $manifest --json }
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
# The mac chain's exact flow: sweep the SMOKE's throwaway paths
# (smoke-paths.json) by reference - a leaked process keeps the deleted
# path in its argv, a failed wizard restore keeps it in wizard-state.json.
# The smoke's own cleanup already tree-killed the app and wiped its dirs;
# anything still referencing those paths IS the residue.
$smokePathsFile = Join-Path $out "smoke-paths.json"
if ($SkipSmoke) {
  Step "4/5 residue check skipped - no smoke ran (see smoke.log)"
} elseif (Test-Path $smokePathsFile) {
  Step "4/5 uninstall residue check (by reference, from smoke-paths.json)"
  $rc = Tee-Run (Join-Path $out "uninstall-check.log") {
    powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $ScriptDir "perf-uninstall-check-win.ps1") -PathsFrom $smokePathsFile
  }
  Note-Rc "uninstall-check" $rc
} else {
  Step "4/5 residue check skipped - the smoke wrote no smoke-paths.json (see smoke.log)"
  Write-Host "[perf-local-win] (the smoke may have died before its hand-off - its rc is recorded above)" -ForegroundColor Yellow
}

# --- 4b. NSIS-uninstall the install gate's tree (hygiene, not (6) itself) ------------
# (6)'s verdict above came from the smoke's session residue. The install
# gate's tree (what NSIS installed into %TEMP%\sd-install-gate.*) is
# still on disk - a REAL uninstall check on top: run the NSIS uninstaller
# and confirm the dir disappears (any leftover would be its own note,
# not a (6) verdict overwrite).
if ($installDir -and (Test-Path $installDir)) {
  Step "4b/5 NSIS-uninstalling the install gate's tree (install-dir hygiene)"
  $uninst = Get-ChildItem -Path $installDir -Recurse -Filter "Uninstall*.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($uninst) {
    Write-Host "[perf-local-win] running uninstaller: $($uninst.FullName) /S"
    Start-Process -FilePath $uninst.FullName -ArgumentList "/S" -Wait
    # NSIS relaunch race (F16): child deletes after parent exits - bounded
    for ($i = 0; $i -lt 60 -and (Test-Path -LiteralPath $installDir); $i++) { Start-Sleep -Seconds 2 }
    if (Test-Path -LiteralPath $installDir) {
      Write-Host "[perf-local-win] NOTE: install dir still exists after the uninstaller ran - the install gate's own cleanup owns this (its rc is recorded in install-gate.log)" -ForegroundColor Yellow
    } else {
      Write-Host "[perf-local-win] install tree uninstalled cleanly"
    }
  } else {
    Write-Host "[perf-local-win] no Uninstall*.exe under the install dir - leaving the tree (install-gate.log has its rc)" -ForegroundColor Yellow
  }
}

# --- 5. HTML report ------------------------------------------------------------
Step "5/5 HTML report"
$rc = Tee-Run (Join-Path $out "report-build.log") { node (Join-Path $ScriptDir "perf-report-html.mjs") $out }
Note-Rc "report" $rc

Step "done - report: $(Join-Path $out 'report.html') (worst gate code: $script:worst)"
exit $script:worst

# perf-wait-install-idle-win.ps1 - wait until no process still runs out of
# the install dir, stopping the stragglers (P-009).
#
# Why this exists. The packaged app starts detached background workers -
# micromamba creating the Python environment is the one seen in Package
# #62 - and they are NOT children of the Electron process, so neither the
# app's exit nor a tree kill reaches them. When the uninstaller runs while
# they are alive it cannot delete the executable they are running
# (Windows holds the file open), and that file then stays behind for good:
# the uninstaller has already been and gone by the time the workers finish.
# Package #62 failed its uninstall residue check on exactly that - four
# "micromamba.exe package extract" processes and the 11.3 MB micromamba.exe
# they were running - while the same code passed in #60 and #61.
#
# What it does, for every process whose command line references the install
# dir (other than this script's own process tree):
#   1. WAIT: give the workers a bounded window to finish on their own, so a
#      normal run is not interrupted mid-way;
#   2. STOP: whatever is still alive after the window is stopped by force -
#      the caller is about to remove the whole tree, so a half-created
#      environment under it does not matter;
#   3. CONFIRM: wait until none is left. If one refuses to die, the script
#      says which and exits 1 - the caller must not go on to the uninstaller.
#
# The install dir arrives by environment variable, never by argument: the
# residue check sweeps command lines for the path, and a path in this
# script's own argv would make it match itself (the F16 shape).
#
# Exit codes: 0 idle, 1 a process would not stop, 2 usage error.
param(
  [int]$WaitSeconds = 60,
  [int]$ConfirmSeconds = 30
)

$ErrorActionPreference = 'Stop'
function Die([string]$Message) {
  Write-Error "perf-wait-install-idle-win: $Message"
  exit 2
}

$installDir = $env:SD_INSTALL_DIR_RESIDUE
if (-not $installDir) { Die 'missing install dir: set SD_INSTALL_DIR_RESIDUE (the path must not ride argv)' }

# The sweep is by command line. Path spellings differ only in case and in
# separator direction between the publisher and the process, so compare
# normalized forms rather than the raw string.
$needle = ($installDir -replace '/', '\').TrimEnd('\').ToLowerInvariant()
if (-not $needle) { Die "install dir is not usable: $installDir" }

# Every process except this script's own tree that names the install dir in
# its command line. The exclusion matters twice over: this script's host has
# the path in no argv but its parent (the caller) may, and the caller is
# waiting on us - stopping it would fail the job for no reason. So the
# whole ancestry of this process is left alone.
function Get-InstallProcesses {
  $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
  $skip = @{}
  $walk = $PID
  while ($walk) {
    $skip[[int]$walk] = $true
    $parent = ($all | Where-Object { $_.ProcessId -eq $walk } | Select-Object -First 1).ParentProcessId
    if (-not $parent -or $skip.ContainsKey([int]$parent)) { break }
    $walk = $parent
  }
  foreach ($p in $all) {
    if ($skip.ContainsKey([int]$p.ProcessId)) { continue }
    if (-not $p.CommandLine) { continue }
    $line = ($p.CommandLine -replace '/', '\').ToLowerInvariant()
    if ($line.Contains($needle)) { $p }
  }
}

$procs = @(Get-InstallProcesses)
if ($procs.Count -eq 0) {
  Write-Host "perf-wait-install-idle-win: no process references $installDir"
  exit 0
}
Write-Host "perf-wait-install-idle-win: $($procs.Count) process(es) still reference $installDir - waiting up to ${WaitSeconds}s for them to finish"
foreach ($p in $procs) {
  Write-Host "perf-wait-install-idle-win:   pid=$($p.ProcessId) $($p.Name)"
}

# 1. WAIT: poll until the set is empty or the window closes.
$deadline = (Get-Date).AddSeconds($WaitSeconds)
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 2
  $procs = @(Get-InstallProcesses)
  if ($procs.Count -eq 0) {
    Write-Host "perf-wait-install-idle-win: they finished on their own"
    exit 0
  }
}

# 2. STOP: the window closed with processes still alive.
Write-Host "perf-wait-install-idle-win: $($procs.Count) still alive after ${WaitSeconds}s - stopping them (the install tree is about to be removed)"
foreach ($p in $procs) {
  try {
    Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop
    Write-Host "perf-wait-install-idle-win:   stopped pid=$($p.ProcessId) $($p.Name)"
  } catch {
    Write-Host "perf-wait-install-idle-win:   could not stop pid=$($p.ProcessId) $($p.Name): $($_.Exception.Message)"
  }
}

# 3. CONFIRM: a Stop-Process call that returned is not proof that the
# process is gone, and a newly spawned child can reappear - re-sweep.
$deadline = (Get-Date).AddSeconds($ConfirmSeconds)
while ((Get-Date) -lt $deadline) {
  $procs = @(Get-InstallProcesses)
  if ($procs.Count -eq 0) {
    Write-Host "perf-wait-install-idle-win: no process references $installDir any more"
    exit 0
  }
  foreach ($p in $procs) {
    try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
  }
  Start-Sleep -Seconds 2
}

$procs = @(Get-InstallProcesses)
if ($procs.Count -eq 0) {
  Write-Host "perf-wait-install-idle-win: no process references $installDir any more"
  exit 0
}
Write-Host "perf-wait-install-idle-win: RESIDUE - $($procs.Count) process(es) would not stop:"
foreach ($p in $procs) {
  Write-Host "perf-wait-install-idle-win:   pid=$($p.ProcessId) $($p.Name)"
  Write-Host "perf-wait-install-idle-win:     cmd=$($p.CommandLine)"
}
exit 1

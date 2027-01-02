# perf-smoke-win.ps1 - packaged setup.exe install first-launch smoke run
# (the Windows twin of perf-smoke-mac.sh; timing-gate step 6 for the win
# chain).
#
# WINDOWS FACTS this design is built on:
#   - shell.log (packaged) lives at <install>\logs\shell.log - exe dirname
#     + logs (platform/win32.ts shellLogDirPackagedWin32). NOT userData.
#   - userData (wizard-state.json) lives at %APPDATA%\<name> (Electron
#     standard; name candidates sd-shell / ScienceDiscovery, same as mac).
#   - api.log (the [api] sd-perf first-chat segments) lives at
#     <dataDir>\logs\api.log - same as mac, the payload writes it.
#
# RAILS (the mac smoke's three, translated):
#   rail 1 - data dir: the real userData's wizard-state.json is backed up,
#     seeded with step=done + a throwaway dataDir, restored on exit.
#   rail 2 - the log: byte offset of <install>\logs\shell.log recorded
#     before launch; only the appended delta is judged (rotation-safe:
#     shrank-past-offset = the whole file is the delta).
#   rail 3 - single-instance lock: a running ScienceDiscovery would make
#     the smoke instance exit instantly - detect up front, die with a
#     message.
#
# THE CHAT (the (5) metric's own measurement, F33/F34/F39/F40 rails from
# the mac smoke all apply): mock model on 127.0.0.1 (port 0, kernel
# atomic), register via POST /api/models, inbox project + session, PUT
# settings with round-trip verification, POST messages, drain the SSE to
# a terminal status. The wait is bounded by the SUM of the eight api hang
# budgets (read from perf-budget.json - node one-liner, same as mac).
#
# ROUNDS: three launches, because the two cold starts are two DIFFERENT
# spans and only one of them can be produced by a given precondition pair
# (see the "seed helpers" note in the try for the full table):
#   round 0 - no-user-data cold start: no wizard-state.json AND an empty
#     catalog, on its own throwaway data dir, so the shell wizard opens and
#     the SPA lands on the model-configuration page. The click on Next is
#     delivered over CDP by scripts/click-wizard-next.mjs; the measured span
#     is that click -> the model-configuration page. No chat.
#   round 1 - with-data cold start: wizard-state seeded step=done AND a
#     catalog that already lists a model, so the launch lands on the
#     workspace. Fresh copy + fresh dataDir + two real chats on one session:
#     the first is metric 5 (the FIRST chat), the second is metric 5b (a
#     LATER chat, the data dir's 2nd - sent only after the first has COMPLETED).
#   round 2 - relaunches the same exe on the same dataDir (warm session,
#     bootstrap short-circuits) with NO chat - the no-chat exemption covers
#     its (5) rows. SD_SMOKE_ROUNDS=1 keeps single-round behaviour for the
#     two measured rounds.
# SD_SMOKE_NO_WIZARD_ROUND=1 drops round 0 only (the two-round shape this
# script had before the no-data cold start was measured).
#
# Exit codes (gate codes pass through; smoke-specific ones beyond them):
#   0  smoke ran AND the gate passed
#   1  gate: hang found
#   2  usage error (bad path / instance running)
#   3  gate: sessions exist but none judged (F1)
#   6  the app produced no judgable log delta at all
#   7  the first-chat chain broke before the (5) pairs could be measured
#
# Environment:
#   SD_SMOKE_TIMEOUT_MS   AGENT-READY wait budget, default 300000
#   SD_SMOKE_KEEP=1       keep the throwaway dirs (paths printed on exit)
#   SD_SMOKE_NO_CHAT=1    skip the chat (launch-only; (5) = no-chat exemption)
#   SD_SMOKE_NO_LATER_CHAT=1  send the first chat only - no second message, so
#                         the metric-5b later-chat rows report "not measured".
#   SD_SMOKE_SKIP_LOCK=1  bypass the single-instance preflight (mock runs)
#   SD_SMOKE_NO_WIZARD_ROUND=1  skip round 0 (the wizard launch). Rounds 1 and
#                         2 keep measuring the with-data cold start and the
#                         warm start; the no-user-data cold start's row then
#                         reads "not applicable" rather than a number.
#   SD_SMOKE_PROBE_WAIT_MS  how long to wait out the installer's detached
#                         probes before the preflight judges what is left
#                         (default 180000; 0 = do not wait)
#   SD_SMOKE_LOG_OUT=path also copy the judged delta to <path>
#   SD_SMOKE_DATA_DIR=dir reuse a WARM data dir instead of the throwaway one.
#                         Off by default so CI keeps the first-run shape. The
#                         first launch on a fresh dir pays the JiuwenSwarm
#                         instance cold init (minutes on a cold machine) -
#                         provisioning cost, not the startup path the budgets
#                         judge, and it makes every run a cold run. Point this
#                         at a warmed dir to measure the steady-state path.
#                         Cleanup still removes only the throwaway smoke dir,
#                         never this one.
#   SD_SMOKE_HYPERBOT=0   skip the Windows Hyperbot stub even on a hyperbot
#                         package (launch-only / debugging)
#
# The smoke uses the installed Hyperbot runtime when present. To measure
# older Hyperbot packages, it can supply a loopback fixture if there is no
# bundled runtime or operator-provided endpoint.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File perf-smoke-win.ps1 [-ExePath <ScienceDiscovery.exe>] [-GateArgs <string[]>]
#   ExePath defaults to the install gate's newest %TEMP%\sd-install-gate.*
#   tree's ScienceDiscovery.exe (the local chain runs the smoke right
#   after the install gate), falling back to release\*.exe.

param(
  [string]$ExePath = "",
  [string[]]$GateArgs = @()
)

$ErrorActionPreference = "Stop"
function Die([string]$Message, [int]$Code) {
  Write-Host "[perf-smoke-win] FAIL: $Message" -ForegroundColor Red
  # Evidence before exit: first-chat-sse / judged delta must leave the throwaway
  # dir before Cleanup wipes it (Package 48001338203 lost the SSE log this way).
  try { Preserve-Evidence } catch {}
  exit $Code
}
# A launch that lost the single-instance lock exits in ~100ms having measured
# nothing. Every round below would then read "not applicable" and the gate
# would still report green, so the loss has to be fatal where it happens
# rather than something a reader has to notice in the rows. (Measured: a
# dev-run electron.exe holding %APPDATA%\sd-shell made rounds 0 and 1 both
# exit this way, and the run still judged.)
function Assert-NotLockLoss {
  param([string]$Delta, [string]$Round)
  if ($Delta -and $Delta -match "single-instance lock not acquired") {
    Die "${Round} lost the single-instance lock - another shell owns %APPDATA%\sd-shell, so this launch exited immediately and measured NOTHING. Quit it and re-run." 2
  }
}
function Step([string]$Message) { Write-Host "`n[perf-smoke-win] $Message" -ForegroundColor Cyan }

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$AppRoot = Split-Path -Parent $ScriptDir
$Gate = Join-Path $ScriptDir "perf-gate.mjs"

# --- resolve the exe --------------------------------------------------------------
# The install root is FIXED now (owner's instruction 2026-12-15: D:\ProgramData\SD,
# because the old %TEMP%\sd-install-gate.<guid> root was 66 characters and
# installer.nsh's length guard refused to install into it). Nothing is guessed
# from timestamps any more: the root is either handed in, or taken from
# SD_INSTALL_DIR (which perf-local-metrics-win.ps1 sets), or the same default
# the install gate uses.
#
# The search is RECURSIVE on purpose: NSIS appends "\ScienceDiscovery" to a root
# that does not already contain the product name (assistedInstaller.nsh:33-38
# instFilesPre), so with /D=D:\ProgramData\SD the exe lands at
# D:\ProgramData\SD\ScienceDiscovery\ScienceDiscovery.exe while a root that
# already carries the name keeps it flat. Both spellings must resolve.
function Get-DefaultInstallRoot {
  foreach ($drive in @("D:", $env:SystemDrive)) {
    if (-not $drive) { continue }
    if (Test-Path -LiteralPath ($drive + "\")) {
      return (Join-Path ($drive + "\ProgramData") "SD")
    }
  }
  return (Join-Path $env:SystemDrive "SD")
}
if (-not $ExePath) {
  $root = if ($env:SD_INSTALL_DIR) { $env:SD_INSTALL_DIR } else { Get-DefaultInstallRoot }
  if (Test-Path -LiteralPath $root) {
    $exe = Get-ChildItem -LiteralPath $root -Recurse -Filter "ScienceDiscovery.exe" -File -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($exe) { $ExePath = $exe.FullName }
  }
}
if (-not $ExePath) {
  # A stale %TEMP%\sd-install-gate.* tree is NOT consulted any more: it would
  # be an older run's install, and picking it up silently measures a build
  # nobody asked for. release\ is the only fallback, and it is reported.
  $rel = Get-ChildItem -Path (Join-Path $AppRoot "release") -Filter "ScienceDiscovery.exe" -Recurse -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($rel) { $ExePath = $rel.FullName }
}
if (-not $ExePath) {
  $rootForMsg = if ($env:SD_INSTALL_DIR) { $env:SD_INSTALL_DIR } else { Get-DefaultInstallRoot }
  Die "no ScienceDiscovery.exe found - pass -ExePath, or run the install gate first (it installs into $rootForMsg)" 2
}
if (-not (Test-Path $ExePath)) { Die "exe not found: $ExePath" 2 }
Step "smoke target: $ExePath"

# --- rail 3: single-instance preflight --------------------------------------------
# The preflight must catch a REAL running app and nothing else. A process named
# ScienceDiscovery is not by itself that: installer.nsh's customInstall launches
# install-time probes that run this very exe in ELECTRON_RUN_AS_NODE mode
# (probe 3 at :749, the W39 frozen-verify probe 5 at :816, and
# install_prewarm_sentinel.ps1:90). Those hold no Electron single-instance lock,
# so they cannot steal the smoke instance's launch - but they share the process
# name, and a name-only match reported them as "a ScienceDiscovery instance is
# already running (pid 7848)" and killed the run at the first Windows CI job
# that ever reached this step (run 48703667908, 2026-12-11). D5 times the
# installer PROCESS and exits while the detached probes live on.
#
# argv alone cannot classify them. Probe 5 carries frozen-verify-probe.cjs and
# is unmistakable, but probe 3 and the sentinel launch the BARE exe - exactly
# what a user double-clicking the app produces - so treating "bare exe" as a
# probe would let a real running instance through, and the smoke's own launch
# would then lose the single-instance lock and exit instantly. That is the
# failure rail 3 exists to prevent, so bare means real, always.
#
# What separates them is that the probes EXIT: probe 3 and the sentinel close
# stdin from NUL and die as soon as the image load completes, and probe 5 stops
# when its hash finishes. A real app does not exit. So wait out the probes
# first, and only then ask the original question.
#
# The wait is bounded and only spends time when something is actually running.
# It also keeps the probes' IO off metric 3 WHEN THE WAIT SUCCEEDS: a probe
# still hashing 839.5MB while the smoke measures a cold start is contention
# this measurement should not carry.
#
# That is a best effort, not a barrier (F26). The loop below breaks on the
# deadline with a process still running, and the smoke then launches anyway,
# so a probe that outlives the bound can still contend for the disk inside
# metric 3. Nothing about that run is wrong -- it is a slow probe, not a slow
# app -- but a metric 3 that carries the contention is indistinguishable from
# one that does not, which is why the deadline exit prints the line below
# instead of passing silently. This comment used to state the guarantee flatly,
# which claimed more than the code delivers.
if ($env:SD_SMOKE_SKIP_LOCK -ne "1") {
  $probeWaitMs = 180000
  if ($env:SD_SMOKE_PROBE_WAIT_MS) {
    $t = 0
    if ([int]::TryParse($env:SD_SMOKE_PROBE_WAIT_MS, [ref]$t) -and $t -ge 0) { $probeWaitMs = $t }
  }
  $probeDeadline = [DateTime]::UtcNow.AddMilliseconds($probeWaitMs)
  $sawProbes = $false
  $hitDeadline = $false
  while ($true) {
    $running = Get-Process -Name "ScienceDiscovery" -ErrorAction SilentlyContinue
    if (-not $running) { break }
    $sawProbes = $true
    if ([DateTime]::UtcNow -ge $probeDeadline) { $hitDeadline = $true; break }
    Start-Sleep -Seconds 2
  }
  if ($sawProbes -and -not $running) {
    Write-Host "[perf-smoke-win] waited out the install-time probes (they hold no single-instance lock)"
  }
  if ($hitDeadline) {
    # F26: the bound expired with a process still alive, so the smoke runs
    # without the guarantee the comment above describes. This is NOT a failure
    # -- the classification below still decides whether anything real is
    # running -- but it must not pass silently: a probe still hashing inside
    # metric 3 is contention this run's cold start may be carrying, and a
    # reader has no other way to tell that from the number alone.
    Write-Host "[perf-smoke-win] probe wait hit its ${probeWaitMs}ms bound with a process still running - metric 3 may carry its disk contention"
  }
  if ($running) {
    $real = @()
    foreach ($p in @($running)) {
      $cmdline = $null
      $gone = $false
      try {
        $cim = Get-CimInstance Win32_Process -Filter "ProcessId = $($p.Id)" -ErrorAction Stop
        # A query that SUCCEEDS and returns nothing means WMI no longer sees the
        # pid. Measured on this host: a filter matching no process returns $null
        # without throwing, for one pid and for several.
        #
        # $null alone is not enough to drop the process, though  --  it is the same
        # value an unreadable command line produces, and this preflight is
        # fail-closed on purpose. So the pid is only dropped when a SECOND,
        # independent read agrees it is gone: Get-Process, the very call that
        # put it in $running, no longer finds it either. Two sources agreeing is
        # what separates "exited between the two round trips" from "this one
        # query could not see it".
        if ($null -eq $cim) {
          $still = Get-Process -Id $($p.Id) -ErrorAction SilentlyContinue
          if ($null -eq $still) { $gone = $true } else { $cmdline = $null }
        } else {
          $cmdline = $cim.CommandLine
        }
      } catch { }
      if ($gone) {
        # A pid that two reads agree is gone cannot be holding the single-instance
        # lock, so failing on it would report an instance that already left (F23).
        Write-Host "[perf-smoke-win] pid $($p.Id) exited while the preflight was reading it - not a running instance, continuing"
        continue
      }
      # Unreadable command line, or anything that is not probe 5's own script:
      # assume a real app. Fail toward the check, never away from it.
      if ($null -ne $cmdline -and $cmdline -match 'frozen-verify-probe\.cjs') {
        Write-Host "[perf-smoke-win] the install's frozen-verify probe is still running (pid $($p.Id)) - not a real instance, continuing"
        continue
      }
      $real += $p
    }
    if ($real.Count -gt 0) {
      Die "a ScienceDiscovery instance is already running (pid $($real[0].Id)) - quit it first" 2
    }
  }

  # --- rail 3b: the lock file itself, which a process name cannot see ---------
  # Rail 3 above asks "is a process named ScienceDiscovery running". That
  # question has a hole, and it is not hypothetical: Electron's single-instance
  # lock is keyed on the USER DATA DIR, not on the executable. Measured on this
  # host: a throwaway Electron pointed at %APPDATA%\sd-shell got LOCK=false
  # while the owner's installed app held it, and LOCK=true on a dir of its own.
  #
  # So a shell running under a DIFFERENT process name -- the repo's own
  # electron.exe in a dev run, which shares %APPDATA%\sd-shell -- holds the very
  # lock this smoke's launch needs, and the name check above cannot see it. The
  # smoke then launches, loses the lock, exits at once, and every row reads
  # "not applicable" while the gate reports green.
  #
  # What closes the hole is asking the lock instead of the process: Chromium
  # holds <userData>\lockfile open with no sharing, so a FileShare.None open
  # fails exactly when somebody owns it. Measured here with the owner's app
  # running: "the process cannot access the file because it is being used by
  # another process". Nothing else on the machine reads this file, and the
  # installer's ELECTRON_RUN_AS_NODE probes never take it (plain Node, no
  # browser process), so a held lock means a real shell.
  #
  # Both userData names are probed because rail 1 already writes wizard state to
  # both (the packaged app uses sd-shell, older trees used ScienceDiscovery).
  $lockHeld = $null
  foreach ($name in @("sd-shell", "ScienceDiscovery")) {
    $lockPath = Join-Path (Join-Path $env:APPDATA $name) "lockfile"
    if (Test-Path $lockPath) {
      $held = $false
      try {
        $probe = [System.IO.File]::Open($lockPath, "Open", "Read", "None")
        $probe.Dispose()
      } catch { $held = $true }
      if ($held) { $lockHeld = $lockPath }
    }
  }
  if ($lockHeld) {
    Die "the single-instance lock is held ($lockHeld) - another shell owns this userData, so this smoke's launch would lose the lock and measure nothing. Quit it first (a dev run of the repo's electron.exe counts)." 2
  }
}

# --- throwaway dirs ---------------------------------------------------------------
$Keep = if ($env:SD_SMOKE_KEEP) { $env:SD_SMOKE_KEEP } else { "0" }
# The prefix is deliberately short. Everything under this dir is a copy of the
# packaged install, and the packaged install already carries paths 196
# characters deep; a long prefix here pushes the deepest one past MAX_PATH (260)
# on any host whose TEMP is not unusually short. Measured on this repo's
# Windows package: "sd-perf-smoke.<8>" + "\App" put the deepest file at 256 --
# inside the limit by 4 characters, which is not a margin, it is a coin flip on
# the next payload that ships one deeper directory. "s.<8>" + "\A" puts it at
# 242. The name is still recognisable in a process listing and in the residue
# sweep, which is all it has to do.
$SmokeDir = Join-Path $env:TEMP ("s." + [guid]::NewGuid().ToString("N").Substring(0, 8))
# SD_SMOKE_DATA_DIR: reuse an already-warmed data dir instead of the throwaway
# one. The first launch of a fresh data dir pays the JiuwenSwarm instance cold
# init (a few minutes on a cold machine); that cost is provisioning, not the
# startup path these budgets judge, and it makes every run a cold run. Point
# this at a warm dir to measure the steady-state path. Off by default so CI
# keeps the first-run shape.
if ($env:SD_SMOKE_DATA_DIR) {
  $DataDir = $env:SD_SMOKE_DATA_DIR
  New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
  # Round 0's wizard dir still needs a PARENT to live under, and it must never
  # be the override dir itself (round 0 needs an EMPTY catalog; the override is
  # deliberately warm). The parent of the override is the natural place, and it
  # is recorded so Cleanup can refuse to remove it.
  $script:DataDirParent = Split-Path -Parent $DataDir
  if (-not $script:DataDirParent) { $script:DataDirParent = $env:SystemDrive }
} else {
  # The data dir must be SHORT. A skill-snapshot path under it reaches 218
  # characters below the data root (projects\<uuid>\sessions\<uuid>\
  # skill-snapshots\<sha256>\<skill>\scripts\<file>), and Windows refuses any
  # path over 260 without LongPathsEnabled -- which a CI runner and most dev
  # boxes do not have.
  #
  # Measured on this box with the temp default: the prefix was 54 characters,
  # the full path 272, and every skill import failed with "[WinError 3] the
  # system cannot find the path specified" from shutil.copytree
  # (skills.py:236). Those failures are caught per skill (skills.py:225, "a
  # refused package must not stop the run") and retried, which cost 3084-4122 ms
  # inside metric 5 -- an artifact of this script's own path choice, not
  # anything the product does. The owner's own data dir D:\tmp has a 7
  # character prefix and the same path measures 225.
  #
  # WHERE IT LIVES NOW: under D:\tmp, on the owner's instruction (2026-12-15:
  # the default data path is D:/tmp) -- the same drive and root their hand
  # timing used.
  #
  # WHY A UNIQUE SUBDIR AND NOT D:\tmp ITSELF. Two hard reasons, both measured
  # or stated by the owner:
  #
  #   1. D:\tmp is the OWNER'S REAL data directory. They said so when a full
  #      uninstall deleted it: a complete uninstall removed the install
  #      directory AND the whole of d:/tmp. A smoke that pointed the app at
  #      D:\tmp and then wiped it would destroy their data, so the throwaway is
  #      a CHILD of D:\tmp and D:\tmp itself is never removed (see Cleanup's
  #      guard).
  #   2. Metrics 3 and 5 need a COLD dir. Metric 5's provenance reads the
  #      ordinal of this data dir's chat (ordinal 1 = first chat), and a reused
  #      dir would make every run report a FOLLOW-UP chat -- so the dir must
  #      start EMPTY. Round 0 and round 1 also cannot share one path (round 0
  #      needs an empty catalog, round 1 seeds one).
  #
  # The prefix stays SHORT: D:\tmp\s<6>d is 15 characters, so 15 + 218 = 233
  # is under 260 with the same 27 characters of headroom D:\tmp itself has.
  # SD_SMOKE_DATA_DIR still overrides; a too-long override is reported.
  $dataRoot = $null
  foreach ($drive in @("D:", $env:SystemDrive)) {
    if (-not $drive) { continue }
    if (Test-Path -LiteralPath ($drive + "\")) { $dataRoot = Join-Path ($drive + "\") "tmp"; break }
  }
  if (-not $dataRoot) { $dataRoot = Join-Path $env:SystemDrive "tmp" }
  New-Item -ItemType Directory -Force -Path $dataRoot | Out-Null
  $DataDir = Join-Path $dataRoot ("s" + [guid]::NewGuid().ToString("N").Substring(0, 6) + "d")
  New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
  $script:DataDirIsThrowaway = $true
  $script:DataDirParent = $dataRoot
}
$script:WizardDataDir = ""
# 218 = the measured depth of a skill-snapshot file below the data root. The
# check is on the PREFIX only: the suffix is identical for every data dir, so a
# prefix that keeps the total under 260 keeps every real path under it too.
if ($DataDir.Length -gt 42) {
  Write-Host "[perf-smoke-win] WARN: data dir prefix is $($DataDir.Length) characters ($DataDir) - a skill-snapshot path under it would exceed the 260-character Windows limit and every skill import would fail, costing metric 5 seconds"
}
$AppDir = Join-Path $SmokeDir "A"
New-Item -ItemType Directory -Force -Path $AppDir | Out-Null

# --- state the cleanup needs ------------------------------------------------------
$script:AppProc = $null
$script:MockProc = $null
$script:HyperbotProc = $null
$script:HyperbotEnvKeys = @()
# [SD-PERF] G7: which backend this package carries and which Hyperbot fixture
# the smoke used. Reported in the scan-targets hand-off so the report can say
# what the run measured (backend hyperbot / jiuwenswarm, fixture
# bundled-runtime / stub / external / none). Values: see $script:HyperbotFixture.
$script:HyperbotFixture = "none"
$script:AgentBackend = $null
# Round 0's delta, captured before round 1 re-seeds $LogOffset (see its launch
# site). Empty when round 0 is skipped via SD_SMOKE_NO_WIZARD_ROUND=1.
$script:W0Delta = ""
$script:Backups = @()   # @{ UserData; Backup } pairs - restore first, wipe second
$script:JudgeLogPath = $null
$script:SseLogPath = $null
# P-009: Cleanup runs from the script's finally, so it must never throw or
# exit on its own - measured on 5.1, a throw/exit in finally overrides the
# try's exit code (gate 3 -> 1) and skips the rest of the teardown. The idle
# wait records its failure here; the exit code is decided after Cleanup.
$script:IdleCleanupFailure = 0   # 0 = clean, otherwise the wait script's exit code
$script:SmokeExitCode = $null    # the gate's verdict (0/1/3), read before Cleanup runs

function Kill-AppTree {
  # taskkill /T walks the whole tree (the mac smoke's BFS descendant kill
  # translated): TERM-equivalent first, KILL after. Detached provisioners
  # (micromamba) whose argv still references the throwaway paths must not
  # outlive the smoke - the residue check would report them (F22 shape).
  param([System.Diagnostics.Process]$Proc)
  if ($Proc -and -not $Proc.HasExited) {
    cmd /c "taskkill /PID $($Proc.Id) /T /F 2>nul" | Out-Null
    Start-Sleep -Seconds 2
    try { if (-not $Proc.HasExited) { Stop-Process -Id $Proc.Id -Force -ErrorAction SilentlyContinue } } catch {}
  }
}
function Stop-JwApp {
  # The jw app is spawned DETACHED (jiuwenswarm.mjs:722 spawnDetached), so
  # taskkill /T from the shell cannot reach it: it has no parent link back to
  # the Electron tree. It also binds fixed instance ports (gateway 20001, web
  # 20000, agent 19092) that do NOT depend on this smoke's data dir.
  #
  # That combination is why this function exists. Round 0 now waits for jw
  # IS-UP before terminating (so jw-ready's pair is not cut off), which means
  # the jw app is really up when the round ends. Killing only the Electron tree
  # left it running and its port held: the next round's API could not bind, so
  # the stack never wrote <dataDir>\secrets\auth-token and the first-chat chain
  # died with "no auth token". Measured after three consecutive runs: port
  # 20000 still OPEN with no ScienceDiscovery process left on the box.
  #
  # So the detached jw is stopped explicitly, by name, and the ports are
  # checked afterwards -- a kill that does not release the port is reported
  # rather than assumed to have worked.
  $jwNames = @("sd-jw.exe", "sd-jw", "jiuwenswarm.exe")
  $killed = @()
  foreach ($n in $jwNames) {
    $procs = Get-Process -Name ($n -replace '\.exe$','') -ErrorAction SilentlyContinue
    foreach ($p in $procs) {
      try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue; $killed += "$($p.Id)" } catch {}
    }
  }
  if ($killed.Count -gt 0) {
    Write-Host "[perf-smoke-win] stopped the detached jw app (pids $($killed -join ', ')) - taskkill /T cannot reach it"
    Start-Sleep -Seconds 2
  }
  # The ports are the thing that actually matters: a lingering listener is what
  # breaks the next round, whether or not a process by that name is visible.
  #
  # But a held port is NOT proof it is jw. Measured on this box, port 20000 was
  # held by ToDesk (a remote-desktop tool) while no jw process existed at all --
  # the instance's nominal web port is simply a port some other software may
  # also use. So the owner is resolved and only jw-shaped owners are reported;
  # an unrelated listener would otherwise be printed as "jw is still up" and
  # send the next round's failure in the wrong direction.
  $held = @()
  foreach ($port in @(20000, 20001, 19092)) {
    $conn = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    foreach ($c in $conn) {
      $owner = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
      if (-not $owner) { continue }
      $isJw = $owner.ProcessName -like '*jw*' -or $owner.ProcessName -like '*jiuwenswarm*'
      if ($isJw) { $held += "$port($($owner.ProcessName))" }
    }
  }
  if ($held.Count -gt 0) {
    Write-Host "[perf-smoke-win] WARN: jw instance ports still answered by a jw process after the kill: $($held -join ', ') - the next round's stack may fail to bind"
  }
}
function Restore-Wizard {
  for ($i = $script:Backups.Count - 1; $i -ge 0; $i--) {
    $b = $script:Backups[$i]
    if (Test-Path $b.Backup) {
      Move-Item -Force -Path $b.Backup -Destination (Join-Path $b.UserData "wizard-state.json")
    } else {
      Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $b.UserData "wizard-state.json")
    }
  }
}
function Preserve-Evidence {
  # Copy failure/success evidence out of the throwaway smoke dir. Safe to call
  # more than once; missing sources are skipped.
  if ($env:SD_PERF_JSON_DIR) {
    New-Item -ItemType Directory -Force -Path $env:SD_PERF_JSON_DIR -ErrorAction SilentlyContinue | Out-Null
    if ($script:SseLogPath -and (Test-Path $script:SseLogPath)) {
      Copy-Item $script:SseLogPath (Join-Path $env:SD_PERF_JSON_DIR "first-chat-sse.log") -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath (Join-Path $InstallRoot "resources\backend\hyperbot\bin\node.exe")) {
    Write-Host "[perf-smoke-win] Using the bundled Hyperbot runtime"
    return
  }
  $hbLog = Join-Path $SmokeDir "mock-hyperbot.log"
    if (Test-Path $hbLog) {
      Copy-Item $hbLog (Join-Path $env:SD_PERF_JSON_DIR "mock-hyperbot.log") -Force -ErrorAction SilentlyContinue
    }
  }
  if ($env:SD_SMOKE_LOG_OUT -and $script:JudgeLogPath -and (Test-Path $script:JudgeLogPath)) {
    $parent = Split-Path -Parent $env:SD_SMOKE_LOG_OUT
    if ($parent -and -not (Test-Path $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    Copy-Item $script:JudgeLogPath $env:SD_SMOKE_LOG_OUT -Force -ErrorAction SilentlyContinue
  }
}

function Test-HyperbotPackage([string]$InstallRoot) {
  $manifest = Join-Path $InstallRoot "resources\version.json"
  if (-not (Test-Path $manifest)) { return $false }
  try {
    $v = Get-Content -Raw $manifest | ConvertFrom-Json
    return ($v.agentBackend -eq "hyperbot")
  } catch { return $false }
}

function Read-AgentBackend([string]$InstallRoot) {
  $manifest = Join-Path $InstallRoot "resources\version.json"
  if (-not (Test-Path $manifest)) { return $null }
  try {
    $v = Get-Content -Raw $manifest | ConvertFrom-Json
    if ($v.agentBackend) { return [string]$v.agentBackend }
    return $null
  } catch { return $null }
}

function Start-HyperbotFixture([string]$InstallRoot) {
  # [SD-PERF] G7: record WHICH fixture answers Hyperbot in this run - the
  # report must tell a measured bundled runtime from the mock stub (a stub
  # chat cannot be compared with a real-model hand timing, and the two must
  # not share a trend line). One of: bundled-runtime / stub / external / none.
  $script:AgentBackend = Read-AgentBackend $InstallRoot
  if ($env:SD_SMOKE_HYPERBOT -eq "0") {
    Write-Host "[perf-smoke-win] SD_SMOKE_HYPERBOT=0 - skipping Hyperbot stub"
    return
  }
  if ($env:SCIENCE_AGENT_HYPERBOT_URL) {
    Write-Host "[perf-smoke-win] SCIENCE_AGENT_HYPERBOT_URL already set - using the operator's Hyperbot"
    $script:HyperbotFixture = "external"
    return
  }
  if (-not (Test-HyperbotPackage $InstallRoot)) {
    Write-Host "[perf-smoke-win] package is not hyperbot - no Hyperbot stub"
    return
  }
  if (Test-Path -LiteralPath (Join-Path $InstallRoot "resources\backend\hyperbot\bin\node.exe")) {
    Write-Host "[perf-smoke-win] Using the bundled Hyperbot runtime"
    $script:HyperbotFixture = "bundled-runtime"
    return
  }
  $hbLog = Join-Path $SmokeDir "mock-hyperbot.log"
  $hbErr = Join-Path $SmokeDir "mock-hyperbot-err.log"
  $hbScript = Join-Path $ScriptDir "sd-mock-hyperbot.mjs"
  if (-not (Test-Path $hbScript)) { Die "sd-mock-hyperbot.mjs missing at $hbScript" 2 }
  $env:SD_MOCK_HYPERBOT_MODEL = "sd-mock"
  $script:HyperbotProc = Start-Process -FilePath "cmd" -ArgumentList "/c", "node `"$hbScript`" 0" `
    -PassThru -RedirectStandardOutput $hbLog -RedirectStandardError $hbErr -WindowStyle Hidden
  $hbPort = $null
  for ($w = 0; $w -lt 50; $w++) {
    if ($script:HyperbotProc.HasExited) { break }
    if (Test-Path $hbLog) {
      $txt = Get-Content -Raw $hbLog -ErrorAction SilentlyContinue
      if ($txt) {
        $m = [regex]::Match($txt, "listening on 127\.0\.0\.1:(\d+)")
        if ($m.Success) { $hbPort = $m.Groups[1].Value; break }
      }
    }
    Start-Sleep -Milliseconds 200
  }
  if (-not $hbPort -or $script:HyperbotProc.HasExited) {
    Die "Hyperbot stub failed to start (see $hbLog / $hbErr)" 7
  }
  # Token must be 24+ printable ASCII (hyperbotConfigFromEnv).
  $token = "sd-smoke-hyperbot-fixture-token"
  $pairs = @{
    SCIENCE_AGENT_HYPERBOT_URL = "http://127.0.0.1:$hbPort"
    SCIENCE_AGENT_HYPERBOT_TOKEN = $token
    SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE = "science-text"
    SCIENCE_AGENT_HYPERBOT_MODEL = "sd-mock"
  }
  foreach ($k in $pairs.Keys) {
    Set-Item -Path "Env:$k" -Value $pairs[$k]
    $script:HyperbotEnvKeys += $k
  }
  Write-Host "[perf-smoke-win] Hyperbot stub ready at 127.0.0.1:$hbPort (injected SCIENCE_AGENT_HYPERBOT_* for the app process)"
  $script:HyperbotFixture = "stub"
}

function Cleanup {
  # Evidence first (Die may already have copied; success path relies on this
  # before the throwaway wipe). Then app -> model mock -> hyperbot stub ->
  # clear injected env -> wizard restore -> wipe.
  try { Preserve-Evidence } catch {}
  if ($script:AppProc) { Kill-AppTree $script:AppProc }
  # The jw app is detached from the Electron tree (jiuwenswarm.mjs spawnDetached),
  # so the tree kill above never reaches it. It must be stopped explicitly or it
  # outlives the smoke and holds its instance ports.
  Stop-JwApp
  # Direct run only (P-009): the app was launched from the install tree, and
  # it starts detached background workers of its own - micromamba creating
  # the Python environment - that are children of neither the Electron
  # process nor anything the two kills above name. A worker that outlives
  # this smoke keeps executing out of the install tree, and the step that
  # uninstalls next cannot delete the executable it runs (Windows holds the
  # file open): Package #62 left micromamba.exe behind with four
  # "micromamba.exe package extract" processes still alive. The smoke
  # started them, so the smoke waits for them - bounded, then stops them -
  # instead of handing a busy install tree to the uninstaller. The same
  # script runs again right before that uninstaller, as the belt to this
  # braces: something started between the two would otherwise be missed.
  # The path rides the env var (never argv - the residue check sweeps
  # command lines for it, F16) and is cleared here rather than left to the
  # SD_* sweep below, so a failure in between cannot leak it. A failure of
  # the wait is remembered, NOT thrown: cleanup runs from the script's
  # finally, where a throw would skip every step below (mock/hyperbot
  # stop, wizard restore, throwaway wipe) and overwrite the smoke's own
  # verdict (measured on 5.1: the gate's exit 3 became 1). Record it here
  # and let the exit code decided after Cleanup carry it: a green gate
  # becomes the wait's failure code, a non-zero verdict keeps its own.
  if ($directRun -and $targetRoot) {
    $idle = Join-Path $ScriptDir "perf-wait-install-idle-win.ps1"
    if (Test-Path -LiteralPath $idle) {
      $env:SD_INSTALL_DIR_RESIDUE = $targetRoot
      $idleRc = 1
      try {
        & powershell -NoProfile -ExecutionPolicy Bypass -File $idle
        $idleRc = $LASTEXITCODE
      } catch {
        Write-Host "[perf-smoke-win] the idle wait could not be run: $($_.Exception.Message)" -ForegroundColor Red
      } finally {
        Remove-Item Env:\SD_INSTALL_DIR_RESIDUE -ErrorAction SilentlyContinue
      }
      if ($idleRc -ne 0) {
        $script:IdleCleanupFailure = $idleRc
        Write-Host "[perf-smoke-win] FAIL: perf-wait-install-idle-win exited $idleRc - a process would not stop; the rest of Cleanup still runs and the exit code is decided after it" -ForegroundColor Red
      }
    } else {
      $script:IdleCleanupFailure = 2
      Write-Host "[perf-smoke-win] FAIL: $idle is missing - cannot wait out the background workers (P-009)" -ForegroundColor Red
    }
  }
  if ($script:MockProc -and -not $script:MockProc.HasExited) {
    cmd /c "taskkill /PID $($script:MockProc.Id) /T /F 2>nul" | Out-Null
    Start-Sleep -Seconds 1
    try { if (-not $script:MockProc.HasExited) { Stop-Process -Id $script:MockProc.Id -Force -ErrorAction SilentlyContinue } } catch {}
  }
  if ($script:HyperbotProc -and -not $script:HyperbotProc.HasExited) {
    cmd /c "taskkill /PID $($script:HyperbotProc.Id) /T /F 2>nul" | Out-Null
    Start-Sleep -Seconds 1
    try { if (-not $script:HyperbotProc.HasExited) { Stop-Process -Id $script:HyperbotProc.Id -Force -ErrorAction SilentlyContinue } } catch {}
  }
  foreach ($k in $script:HyperbotEnvKeys) {
    Remove-Item -Path "Env:$k" -ErrorAction SilentlyContinue
  }
  Remove-Item -Path "Env:SD_MOCK_HYPERBOT_MODEL" -ErrorAction SilentlyContinue
  Restore-Wizard
  # DIRECT RUN ONLY (F17): this smoke wrote its log INTO the install tree
  # (<install>\logs\shell.log, where a packaged shell keeps it - see
  # main.ts shellLogDir). The install tree is otherwise never cleaned, and
  # that is still true: the uninstaller removes what IT installed. But the
  # shell.log this run appended is not something the uninstaller installed,
  # so it survives the uninstall, and D7's residue check then reads it as
  # "the uninstaller left data behind" (Package 50040858093: "install dir
  # still holds 2 entries (1 files, 61 bytes)" - the 61 bytes were this
  # log). The measurement is real and the residue is not: remove the log
  # this smoke wrote, and ONLY that. The judge's copy was already taken by
  # Preserve-Evidence above (SD_SMOKE_LOG_OUT), so no evidence is lost.
  # Copy mode writes its log into the throwaway tree, which is wiped below,
  # so this is scoped to the direct run. KEEP=1 keeps it for debugging.
  # .1 is the shell's own rotation backup (main.ts ensureShellLog).
  if ($directRun -and $Keep -ne "1") {
    foreach ($logName in @("shell.log", "shell.log.1")) {
      $smokeLog = Join-Path (Join-Path $installRoot "logs") $logName
      if (Test-Path -LiteralPath $smokeLog) {
        Remove-Item -LiteralPath $smokeLog -Force -ErrorAction SilentlyContinue
        Write-Host "[perf-smoke-win] removed the smoke's own log from the install tree: $smokeLog"
      }
    }
  }
  if ($Keep -eq "1") {
    Write-Host "[perf-smoke-win] KEEP=1 - kept for debugging: $SmokeDir"
    if ($script:DataDirIsThrowaway) { Write-Host "[perf-smoke-win] KEEP=1 - kept data dir: $DataDir" }
    if ($script:WizardDataDir) { Write-Host "[perf-smoke-win] KEEP=1 - kept wizard data dir: $($script:WizardDataDir)" }
  } else {
    Remove-Item -Recurse -Force $SmokeDir -ErrorAction SilentlyContinue
    # The data dirs live OUTSIDE $SmokeDir (under the data root, short prefix --
    # see their sites), so they are removed by name. SD_SMOKE_DATA_DIR is the
    # owner's own dir: never touched.
    #
    # THE GUARD BELOW IS THE ONE THAT MATTERS. D:\tmp is the OWNER'S REAL data
    # directory, and a full uninstall already deleted it once (the owner
    # reported that a complete uninstall removed the install directory AND the
    # whole of d:/tmp). The throwaway dirs are CHILDREN of that root, so a
    # typo, a future edit, or an SD_SMOKE_DATA_DIR pointing at the root itself
    # would otherwise delete the owner's data. So a path is only removed when it
    # is NOT the data root and NOT a drive root, and the refuse is printed
    # rather than silent.
    foreach ($victim in @($DataDir, $script:WizardDataDir)) {
      if (-not $victim) { continue }
      if (-not (Test-Path -LiteralPath $victim)) { continue }
      $full = $null
      try { $full = [IO.Path]::GetFullPath($victim).TrimEnd('\') } catch { $full = $null }
      if (-not $full) {
        Write-Host "[perf-smoke-win] NOT removing data dir (path could not be resolved): $victim" -ForegroundColor Yellow
        continue
      }
      # A drive root ("D:" / "D:\") is never a throwaway dir.
      if ($full -match '^[A-Za-z]:$') {
        Write-Host "[perf-smoke-win] NOT removing data dir (it is a drive root): $full" -ForegroundColor Yellow
        continue
      }
      # The data root itself (D:\tmp) holds the owner's own data.
      $rootFull = $null
      if ($script:DataDirParent) {
        try { $rootFull = [IO.Path]::GetFullPath($script:DataDirParent).TrimEnd('\') } catch { $rootFull = $null }
      }
      if ($rootFull -and $full -ieq $rootFull) {
        Write-Host "[perf-smoke-win] NOT removing data dir (it IS the data root $rootFull, which holds the owner's own data): $full" -ForegroundColor Yellow
        continue
      }
      # And the smoke only ever creates its own throwaways -- anything else is
      # not ours to delete.
      if ($full -notmatch '\\s[0-9a-f]{6}[dw]$') {
        Write-Host "[perf-smoke-win] NOT removing data dir (name is not one of this script's throwaways): $full" -ForegroundColor Yellow
        continue
      }
      # The override dir belongs to the owner even if it happens to match.
      if (-not $script:DataDirIsThrowaway -and $victim -eq $DataDir) { continue }
      Remove-Item -LiteralPath $victim -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}
# trap / try-finally: PowerShell has no bash-style EXIT trap - the try
# below opens BEFORE the wizard seeding (the first line that mutates real
# user state) so every failure path restores it. Signal handling (Ctrl-C)
# lands in the finally too (PS runs it on pipeline stop).

try {
  # --- rail 1: wizard state (real %APPDATA%\<name>) - backup, seed, restore-on-exit --
  # PS 5.1 compat: Set-Content -Encoding utf8 writes a BOM the app's Node
  # JSON.parse chokes on - write the seed BOM-less via UTF8Encoding($false).
  $script:utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  $names = @("sd-shell", "ScienceDiscovery")
  foreach ($name in $names) {
    $ud = Join-Path $env:APPDATA $name
    New-Item -ItemType Directory -Force -Path $ud | Out-Null
    $bak = Join-Path $SmokeDir "wizard-state-backup-$name.json"
    $existing = Join-Path $ud "wizard-state.json"
    if (Test-Path $existing) { Copy-Item $existing $bak }
    $script:Backups += @{ UserData = $ud; Backup = $bak }
  }

  # --- seed helpers: the two shapes the two cold starts need ---------------
  # The app decides which screen it lands on from TWO independent things, and
  # the smoke has to set BOTH to get a specific measurement:
  #
  #   wizard-state.json absent  -> the shell wizard opens (the data-dir page)
  #   catalog has no model      -> the SPA lands on model configuration (setup)
  #   catalog has a model       -> the SPA lands on the workspace (ready)
  #
  # So the no-user-data cold start needs BOTH absent, and the with-data cold
  # start needs wizard-state seeded AND a catalog that already lists a model.
  # Seeding only the wizard state (what this script used to do) produced the
  # setup screen with no click stamp: the row that measures the no-data launch
  # read "not applicable" and the row that measures the with-data launch
  # measured a different span entirely.
  function Seed-WizardDone {
    param([Parameter(Mandatory=$true)][string]$DataDirPath)
    foreach ($name in $names) {
      $ud = Join-Path $env:APPDATA $name
      $seed = @{
        step = "done"
        dataDir = $DataDirPath
        completedAt = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
      } | ConvertTo-Json -Compress
      [System.IO.File]::WriteAllText((Join-Path $ud "wizard-state.json"), $seed, $script:utf8NoBom)
    }
  }

  function Clear-WizardState {
    foreach ($name in $names) {
      Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path (Join-Path $env:APPDATA $name) "wizard-state.json")
    }
  }

  # The with-data cold start's other half: a data dir that already lists a
  # model, so the SPA's resolveCatalog finds profiles[0] and boots "ready"
  # (apps/desktop/src/app/bootstrap.ts:39 returns { boot: "setup" } only when
  # the catalog is EMPTY).
  #
  # Written as the legacy catalog.json the store imports when its sqlite
  # catalog_state row is absent (services/api/src/store.ts:1132-1138), because
  # that is the one shape reachable without an API call -- the API is not
  # listening yet at this point in a first launch, and registering through it
  # would mean measuring a launch that already had a model configured by a
  # different code path.
  #
  # hasApiToken is false on purpose: the token is stored encrypted in a separate
  # table, so the profile exists (which is all the boot decision reads) while no
  # credential is invented. The first chat registers its own mock model and
  # points the session at it, so this placeholder never has to answer a request.
  function Seed-Catalog {
    param([Parameter(Mandatory=$true)][string]$DataDirPath)
    New-Item -ItemType Directory -Force -Path $DataDirPath | Out-Null
    $now = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
    $catalog = @{
      models = @(
        @{
          id = "sd-smoke-seeded"
          name = "sd-smoke-seeded"
          model = "sd-smoke-seeded"
          baseUrl = "http://127.0.0.1:1/v1"
          apiProtocol = "openai-chat-completions"
          apiVariant = "openai"
          thinkingMode = "auto"
          thinkingEffort = "high"
          vision = $false
          createdAt = $now
          updatedAt = $now
        }
      )
      providers = @()
    } | ConvertTo-Json -Depth 6 -Compress
    [System.IO.File]::WriteAllText((Join-Path $DataDirPath "catalog.json"), $catalog, $script:utf8NoBom)
  }


  # --- fresh copy of the install (first-launch shape) ----------------------------------
  Step "copying install -> $AppDir"
  $installRoot = Split-Path -Parent $ExePath   # exe sits at the NSIS root
  # MAX_PATH: the tree is copied under a temp prefix, so every path in it grows
  # by (target root - source root) characters. The deepest file in the packaged
  # install measures 196 characters below the install root, and Windows refuses
  # any path over 260 unless LongPathsEnabled is set -- which a CI runner and
  # most dev boxes do not have. Two things keep this under the limit:
  #   - the copy is placed AT $AppDir, not at $AppDir\<source leaf>. Reusing the
  #     source directory's own name ("sd-install-gate.<guid>", 25 characters)
  #     under the temp prefix bought nothing and cost 25 characters on every
  #     path in the tree.
  #   - robocopy, not Copy-Item. Copy-Item aborts the whole copy on the first
  #     path it cannot create; robocopy reports the count and keeps going, and
  #     it is the tool that ships with every Windows runner this script targets.
  # Measured before this change: source root 37 -> deepest 233; the old target
  # root 85 -> deepest 281, over the limit, and the smoke died mid-copy with
  # DirectoryNotFoundException on the deepest .xsd. After: target root 49 ->
  # deepest 245, all 29639 files copied.
  $targetRoot = $AppDir
  # --- let the install-time frozen-verify probe settle BEFORE copying -----------
  # installer.nsh's probe 5 runs detached and writes <resources>\.frozen-verified
  # when it finishes; while it runs, <resources>\.frozen-verified.inflight is
  # there instead. Which one exists at copy time decides what metric 3 measures,
  # so the copy must not race it.
  #
  # WHAT THE OWNER'S HAND TIMING CONTAINS, AND WHY THIS WAITS INSTEAD OF DELETING.
  # This block used to DELETE both markers from the copy, on the argument that a
  # first-install shape must pay the full hash and that macOS has no probes so
  # its metric 3 always does. Measured 2026-12-15 against the v3 installer, that
  # argument does not survive the owner's own number:
  #
  #   full hash (stamp absent)   30579 ms   <- what deleting forces
  #   stat+size fast tier        219 ms     <- what a real first launch gets
  #   owner's metric-3 no-data cold start  18 s
  #
  # 18 s is LESS than the 30.5 s hash alone, so the owner's span cannot contain
  # it: the stamp was present when they timed. On Windows the probe writes it
  # during the install (measured: SD5's stamp landed 29 s after the install
  # section finished), so a real user's first launch takes the fast tier too.
  # Deleting the stamp therefore measured a launch no Windows user has -- the
  # exact "CI's number is not my number" complaint metric 3 exists to prevent.
  #
  # So the copy keeps the install's stamps, and the race is removed by WAITING
  # for the probe to settle rather than by forcing a shape. Bounded and
  # fail-open: a probe that never settles is reported, and the copy proceeds
  # with whatever marker is there (that state is also reachable by a real user
  # who launches while the probe still runs).
  $stampWaitMs = 120000
  if ($env:SD_SMOKE_STAMP_WAIT_MS) {
    $t = 0
    if ([int]::TryParse($env:SD_SMOKE_STAMP_WAIT_MS, [ref]$t) -and $t -ge 0) { $stampWaitMs = $t }
  }
  $stampSrc = Join-Path $installRoot "resources"
  $stampDeadline = [DateTime]::UtcNow.AddMilliseconds($stampWaitMs)
  $stampSettled = $false
  while ([DateTime]::UtcNow -lt $stampDeadline) {
    $done = Test-Path -LiteralPath (Join-Path $stampSrc ".frozen-verified")
    $busy = Test-Path -LiteralPath (Join-Path $stampSrc ".frozen-verified.inflight")
    if ($done -and -not $busy) { $stampSettled = $true; break }
    if (-not $done -and -not $busy) { break }   # no probe ever ran: nothing to wait for
    Start-Sleep -Seconds 2
  }
  if ($stampSettled) {
    Write-Host "[perf-smoke-win] install probe settled (`.frozen-verified` present) - metric 3 gets the same fast tier a real first launch gets"
  } else {
    $have = @()
    foreach ($s in @(".frozen-verified", ".frozen-verified.inflight")) {
      if (Test-Path -LiteralPath (Join-Path $stampSrc $s)) { $have += $s }
    }
    if ($have.Count -eq 0) {
      Write-Host "[perf-smoke-win] no install probe marker in the source tree - metric 3 will pay the full first-install hash (30579 ms measured), which the owner's 18 s span cannot contain"
    } else {
      Write-Host "[perf-smoke-win] install probe did not settle within ${stampWaitMs}ms (present: $($have -join ', ')) - metric 3 may carry its L4 gate wait"
    }
  }
  # SD_SMOKE_FORCE_FULL_HASH=1 restores the pre-2026-12-15 shape (markers deleted
  # from the copy, full hash inside metric 3). Kept because the mac smoke has
  # always measured that shape and a cross-platform comparison against it is
  # still meaningful; the default is the one that matches the owner's timing.
  $forceFullHash = $env:SD_SMOKE_FORCE_FULL_HASH -eq "1"
  # --- run the INSTALLED tree directly, the way metric 2 does --------------------
  # Metric 2 (perf-2-install-duration-win.ps1) drives the REAL installer: it
  # launches the real setup.exe, finds the real wizard window, clicks it with a
  # real mouse message, and reads the duration line the installer itself wrote.
  # No copy, no pre-warming, no compensation -- and it lined up with the owner's
  # hand timing at 54078 ms vs 58.35 s.
  #
  # Metrics 3/4/5 used to do the opposite: robocopy the install tree to a temp
  # dir and launch the COPY. That measures a tree no user has. Measured on this
  # box, the control API's own bind took 32.3 s on a cold copy, 5.1 s on the
  # same copy's second launch, 3.6 s on its third, and 8.05 s in the owner's own
  # log -- because the installed tree had already been read end to end by the
  # installer's probe 5 during the INSTALL, and a fresh copy had not. A warm
  # pass was then added to compensate for the copy, which is a correction to a
  # shape that should never have been built: the owner's number was taken by
  # double-clicking the installed exe, so that is what this launches.
  #
  # Isolation is kept where it does not change what is measured: the DATA dir is
  # still the throwaway one (a real user's data dir must not be provisioned by a
  # throwaway smoke) and the wizard state is still backed up and restored. What
  # is gone is the copy of the install tree.
  #
  # The install tree is never cleaned: Cleanup removes only $SmokeDir, and
  # $targetRoot now points outside it.
  $directRun = $env:SD_SMOKE_DIRECT_RUN -ne "0"
  if ($directRun) {
    $targetRoot = $installRoot
    $Bin = $ExePath
    if (-not (Test-Path $Bin)) { Die "direct run: exe not found at $Bin" 2 }
    Write-Host "[perf-smoke-win] DIRECT RUN: launching the installed exe at $Bin (no copy, no warm pass) - this is the launch the owner double-clicked"
    Write-Host "[perf-smoke-win] direct run: this smoke writes its own log into $installRoot\logs\shell.log; the install tree is never deleted"
  } else {
    $copyTimer = [System.Diagnostics.Stopwatch]::StartNew()
    & {
      $PSNativeCommandUseErrorActionPreference = $false
      $rc = robocopy $installRoot $targetRoot /E /COPY:DAT /DCOPY:DA /SL /SJ /MT:8 /R:1 /W:1 /NFL /NDL /NJH /NJS /NP
      # Robocopy exit codes 0-7 are successful.
      if ($LASTEXITCODE -ge 8) { Die "copying the install tree failed (robocopy exit $LASTEXITCODE): $installRoot -> $targetRoot" 2 }
    }
    Step "install copy completed in $($copyTimer.ElapsedMilliseconds) ms"
    $Bin = Join-Path $targetRoot "ScienceDiscovery.exe"
    if (-not (Test-Path $Bin)) { Die "copied install lost its exe at $Bin" 2 }

    # --- optionally drop the install-time probe's stamps from the COPY ------------
    # OFF by default -- see the wait above for why a real first launch does not
    # pay the hash. Only the COPY is ever cleaned, never the D5 install tree:
    # that tree is the install this job just measured, and the probe's own stamp
    # is legitimate there (it is what a real user's first launch would find).
    if ($forceFullHash) {
      foreach ($stamp in @(".frozen-verified", ".frozen-verified.inflight", ".frozen-verified.tmp")) {
        $stampPath = Join-Path $targetRoot "resources\$stamp"
        if (Test-Path -LiteralPath $stampPath) {
          Remove-Item -LiteralPath $stampPath -Force -ErrorAction SilentlyContinue
          Write-Host "[perf-smoke-win] SD_SMOKE_FORCE_FULL_HASH=1 - removed the install probe's $stamp from the copy; metric 3 pays the full first-install hash"
        }
      }
    }
  }
  # --- the launch must not inherit this shell's Node/Electron session state ---
  # A user double-clicking the exe has none of these, and each one changes what
  # the launch does. ELECTRON_RUN_AS_NODE=1 in particular turns the packaged
  # Electron into plain Node: no window is ever created, app is undefined, and
  # Node parses argv itself -- measured here, --remote-debugging-port was
  # rejected as a bad option and the process exited within 6 s, which is why an
  # earlier round produced no log delta at all. NODE_OPTIONS carries a
  # --require shim that every node process and every child it spawns pays to
  # load. Both were set by the surrounding tooling session, not by this
  # product, so they are removed before anything is launched -- and reported,
  # so a run that needed them is visible rather than silently different.
  $clearedEnv = @()
  foreach ($name in @("ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "CODEBUDDY_NODE_BIN", "WORKBUDDY_NODE_ENV")) {
    if (Test-Path "Env:\$name") {
      Remove-Item "Env:\$name" -ErrorAction SilentlyContinue
      $clearedEnv += $name
    }
  }
  if ($clearedEnv.Count -gt 0) {
    Write-Host "[perf-smoke-win] cleared inherited session environment: $($clearedEnv -join ', ') - a double-clicked launch has none of these"
  }

  # Use the installed Hyperbot runtime when it is present. No-op for a
  # jiuwenswarm package (Test-HyperbotPackage reads resources\version.json's
  # agentBackend), so the repository default is untouched and a jiuwen run
  # never starts the stub. In a direct run $targetRoot IS the install tree.
  Start-HyperbotFixture $targetRoot

  # rail 2: the smoke's copied install logs to <copy>\logs\shell.log
  $LogPath = Join-Path $targetRoot "logs\shell.log"
  $LogDir = Join-Path $targetRoot "logs"
  New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
  $LogOffset = 0
  if (Test-Path $LogPath) { $LogOffset = (Get-Item $LogPath).Length }
  Step "log: $LogPath (offset $LogOffset; judging only the appended delta)"

  # rail 2b: api.log offset - <dataDir>\logs\api.log
  $ApiLog = Join-Path $DataDir "logs\api.log"
  $ApiLogOffset = 0
  if (Test-Path $ApiLog) { $ApiLogOffset = (Get-Item $ApiLog).Length }

  # --- the judge log (delta accumulates here; api folds in) ----------------------------
  $JudgeLog = Join-Path $SmokeDir "smoke-shell.log"
  $script:JudgeLogPath = $JudgeLog
  function Get-LogDelta {
    param([string]$Path, [long]$Offset)
    if (-not (Test-Path $Path)) { return "" }
    $size = (Get-Item $Path).Length
    if ($size -lt $Offset) { return Get-Content -Raw $Path }  # rotated: whole file
    if ($size -eq $Offset) { return "" }
    $fs = [System.IO.File]::Open($Path, "Open", "Read", "ReadWrite")
    try {
      $fs.Seek($Offset, "Begin") | Out-Null
      $sr = New-Object System.IO.StreamReader($fs)
      $sr.ReadToEnd()
    } finally { $fs.Dispose() }
  }
  function Fold-ApiDelta {
    param([long]$From)
    if (-not (Test-Path $ApiLog)) { return }
    $delta = Get-LogDelta $ApiLog $From
    if ($delta) { Add-Content -Path $JudgeLog -Value $delta }
  }

  # Settle-Sidecars: wait for each optional sidecar's terminal marker before
  # the round kill. memory-graph and evolve are optional, so their evidence
  # is either *-healthy or *-skipped; a genuinely missing healthy marker must
  # still reach the gate as HANG rather than be hidden here.
  #
  # The wait is bounded per component by that component's OWN hang budget
  # (sessions.<first|warm>["<component>"].hangMs in perf-budget.json), read
  # through read-perf-budget.cjs so no fixed literal replaces the budget.
  # Each component gets an INDEPENDENT deadline started at the same instant:
  # one stalled sidecar must not add a second full budget serially. A *-spawn
  # marker is deliberately NOT required first -- the peer-stagger gate can
  # emit it after warmup starts -- and an absent sidecar is still bounded by
  # its deadline. A dead app breaks the wait immediately.
  #
  # Defined before round 0 because PowerShell needs the definition before the
  # call, and called before Kill-AppTree in rounds 0, 1 and 2: the same race
  # exists in every launch round (round 1 only escaped it when the chat tail
  # covered the probes; SD_SMOKE_NO_CHAT=1 removes that tail).
  function Settle-Sidecars {
    param(
      [Parameter(Mandatory=$true)][string]$Label,
      [Parameter(Mandatory=$true)][string]$SessionKind,
      [Parameter(Mandatory=$true)][long]$Offset
    )
    $budgetPath = Join-Path $ScriptDir "perf-budget.json"
    $budgetReader = Join-Path $ScriptDir "read-perf-budget.cjs"
    $sidecars = @(
      @{ Component = "memory-graph-ready"; Pattern = "\[SD-PERF\] stack (memory-graph-healthy|memory-graph-skipped)" },
      @{ Component = "evolve-ready"; Pattern = "\[SD-PERF\] stack (evolve-healthy|evolve-skipped)" }
    )
    $startedAt = [DateTime]::UtcNow
    $deadlines = @{}
    $settled = @{}
    foreach ($s in $sidecars) {
      $component = $s.Component
      $raw = & node $budgetReader "sidecar-ready" $SessionKind $component $budgetPath
      $budget = -1
      $null = [int]::TryParse([string]$raw, [ref]$budget)
      if ($budget -le 0) {
        Write-Host "[perf-smoke-win] WARN: cannot read the $component budget ($budgetPath) - settling by the 20s floor"
        $budget = 20000
      }
      if ($budget -lt 20000) { $budget = 20000 }
      $deadlines[$component] = $startedAt.AddMilliseconds($budget)
      $settled[$component] = $false
    }
    Step "$Label`: settling (sidecar window: memory-graph-ready/evolve-ready)"
    $appExited = $false
    while ($true) {
      $delta = Get-LogDelta $LogPath $Offset
      $pending = @()
      foreach ($s in $sidecars) {
        $component = $s.Component
        if ($settled[$component]) { continue }
        if ($delta -match $s.Pattern) {
          $settled[$component] = $true
          continue
        }
        if ($script:AppProc.HasExited) { continue }
        if ([DateTime]::UtcNow -lt $deadlines[$component]) { $pending += $component }
      }
      if ($script:AppProc.HasExited) { $appExited = $true; break }
      if ($pending.Count -eq 0) { break }
      Start-Sleep -Seconds 1
    }
    $allSettled = $true
    $outcomes = @()
    foreach ($s in $sidecars) {
      $component = $s.Component
      if ($settled[$component]) {
        $outcomes += "${component}: settled"
      } else {
        $allSettled = $false
        if ($appExited) {
          $outcomes += "${component}: app exited before terminal marker"
        } else {
          $outcomes += "${component}: no terminal marker within budget"
        }
      }
    }
    Write-Host "[perf-smoke-win] $Label`: sidecar settle ended ($($outcomes -join '; '))"
    return $allSettled
  }

  $timeoutMs = 300000
  if ($env:SD_SMOKE_TIMEOUT_MS) {
    $t = 0
    if ([int]::TryParse($env:SD_SMOKE_TIMEOUT_MS, [ref]$t) -and $t -gt 0) { $timeoutMs = $t }
  }

  # --- round 0: the no-user-data cold start (the wizard launch) ---------------
  # SD-PERF-3. Measured from the click on the wizard's Next button to the
  # model-configuration page appearing -- the owner's own 18s hand timing on
  # the 2026-12-14 install.
  #
  # This round exists because the other two cannot produce that span at all:
  # with wizard-state seeded the wizard never opens, so there is no click to
  # time; and with a seeded catalog the launch lands on the workspace, which is
  # the OTHER cold start's end point. Both halves are absent here: no
  # wizard-state.json and no catalog, which is exactly a machine's first run.
  #
  # The click itself is produced by scripts/click-wizard-next.mjs over CDP. See
  # that file for why keyboard Enter, SendMessage(BM_CLICK) and a direct IPC
  # call were each refused -- every one of them would measure a span a person
  # could not have timed.
  $wizardRound = $env:SD_SMOKE_NO_WIZARD_ROUND -ne "1"
  if ($wizardRound) {
    Step "round 0: no-user-data cold start (full wizard, click Next -> model-config page)"
    Clear-WizardState
    # A data dir of its own: this round must see an EMPTY catalog (that is what
    # makes the SPA land on the model-config page), while round 1's dir is
    # seeded. Sharing one dir would make the two rounds disagree about which
    # screen they are supposed to reach.
    # Same rule as the round-1 data dir (see its site): a child of the data
    # root, never the root itself -- the root is the owner's real data dir.
    $wizardDataDir = Join-Path $script:DataDirParent ("s" + [guid]::NewGuid().ToString("N").Substring(0, 6) + "w")
    New-Item -ItemType Directory -Force -Path $wizardDataDir | Out-Null
    $script:WizardDataDir = $wizardDataDir
    $script:PriorDataDirEnv = $env:SCIENCE_DISCOVERY_DATA_DIR
    $wizardPort = 39471
    $wizardStdout = Join-Path $SmokeDir "app-stdout-wizard.log"
    # The data dir rides the environment, the same way a user picks it in the
    # wizard: `defaultDataDir` (wizard-data-dir.ts:25-33) reads
    # SCIENCE_DISCOVERY_DATA_DIR first, so the page PREFILLS this path and the
    # click confirms it. Without it the page would prefill %LOCALAPPDATA%\
    # ScienceDiscovery -- the REAL user's dir -- and this run's click would
    # point a first-run launch at it, provisioning the user's own data dir
    # from a throwaway smoke. That is the same class of damage the F11
    # registry guard exists to prevent on the uninstall side.
    $env:SCIENCE_DISCOVERY_DATA_DIR = $wizardDataDir
    $script:AppProc = Start-Process -FilePath $Bin -PassThru `
      -ArgumentList "--remote-debugging-port=$wizardPort" `
      -RedirectStandardOutput $wizardStdout -RedirectStandardError (Join-Path $SmokeDir "app-stderr-wizard.log") `
      -WorkingDirectory $targetRoot
    Write-Host "[perf-smoke-win] wizard app pid $($script:AppProc.Id) (cdp port $wizardPort)"

    # The wizard round writes to the SAME shell.log as the other rounds (the
    # copied tree's own log), so its delta has to be read from an offset taken
    # BEFORE this launch or everything it wrote would be lost. $LogOffset is not
    # re-seeded afterwards: the later rounds each re-seed their own from where
    # the log stands at their own launch, and the judge log is assembled from
    # the whole span at the end.
    $w0Offset = 0
    if (Test-Path $LogPath) { $w0Offset = (Get-Item $LogPath).Length }

    # The click. A failure here is NOT fatal: the wizard row would then read
    # "the wizard opened and no click was recorded", which is a true statement
    # about this run and is reported as skipped rather than as a hang. Dying
    # would throw away the two launches that do measure.
    $clicker = Join-Path $ScriptDir "click-wizard-next.mjs"
    $clicked = $false
    try {
      $null = & node $clicker $wizardPort $timeoutMs 2>&1
      $clicked = ($LASTEXITCODE -eq 0)
    } catch { $clicked = $false }
    if (-not $clicked) {
      Write-Host "[perf-smoke-win] round 0: the Next click was not delivered - this row will read skipped, not hang"
    }

    # Wait for the far end: UI-PAINTED. The click handler returns immediately
    # and startupFlow runs in the background, so this can take a full cold
    # start (measured 18.4s) plus first-run provisioning on a slower machine.
    $w0Deadline = [DateTime]::UtcNow.AddMilliseconds($timeoutMs)
    $w0State = "timeout"
    while ([DateTime]::UtcNow -lt $w0Deadline) {
      $d0 = Get-LogDelta $LogPath $w0Offset
      if ($d0 -match "UI-PAINTED") { $w0State = "painted"; break }
      if ($script:AppProc.HasExited) { $w0State = "exited"; break }
      Start-Sleep -Seconds 1
    }
    Assert-NotLockLoss (Get-LogDelta $LogPath $w0Offset) "round 0"
    Write-Host "[perf-smoke-win] round 0: $w0State"
    # Round 0 ends on UI-PAINTED, but the gate also judges jw-ready, and the jw
    # IS-UP pair lands AFTER the paint. Measured on this box: IS-UP came 4.4 s
    # after UI-PAINTED in session 2 and 4.1 s after it in session 3. Killing at
    # the paint therefore cut the pair off every time and the row read HANG --
    # a timeout this script created, not one the product hit. Wait for the pair
    # here, bounded by jw-ready's own hang budget, and report which way it went.
    #
    # Settle-Jw is defined further down (rounds 1 and 2 use it), and PowerShell
    # needs a function defined before the call, so this round carries its own
    # inline wait rather than reaching for a function that does not exist yet.
    $w0JwRaw = & node (Join-Path $ScriptDir "read-perf-budget.cjs") "jw-ready" "first" (Join-Path $ScriptDir "perf-budget.json")
    $w0JwBudget = -1
    $null = [int]::TryParse([string]$w0JwRaw, [ref]$w0JwBudget)
    if ($w0JwBudget -le 0) {
      Write-Host "[perf-smoke-win] WARN: cannot read the jw-ready budget - settling by the 20s floor"
      $w0JwBudget = 20000
    }
    if ($w0JwBudget -lt 20000) { $w0JwBudget = 20000 }
    Step "round 0: settling (jw-ready window ${w0JwBudget}ms)"
    $w0JwSeen = $false
    $w0JwDeadline = [DateTime]::UtcNow.AddMilliseconds($w0JwBudget)
    while ([DateTime]::UtcNow -lt $w0JwDeadline) {
      $dJw = Get-LogDelta $LogPath $w0Offset
      if ($dJw -match "\[SD-PERF\] jw IS-UP") { $w0JwSeen = $true; break }
      # Nothing spawned means nothing to wait for (same rule Settle-Jw uses).
      if ($dJw -notmatch "\[SD-PERF\] jw spawn-jw-app") { break }
      if ($script:AppProc.HasExited) { break }
      Start-Sleep -Seconds 1
    }
    # WHY the exit is named: the sentence used to be printed unconditionally
    # whenever IS-UP was not seen, so on a package with no jiuwen runtime at
    # all (the default backend's) it read "the row will read hang, and that is
    # a real one" over a round that had exited in 3 s by the rule directly
    # above. That sentence sent the reader after a jw-ready hang that the
    # gate had not reported (fork package run 49762948616: the jw-ready row
    # was `skipped`, the only hang was warmup-done).
    $w0JwWhy = if ($script:AppProc.HasExited) { "the app exited" }
      elseif (-not ($dJw -match "\[SD-PERF\] jw spawn-jw-app")) { "this package spawned no jw app - nothing to wait for" }
      else { "no IS-UP within ${w0JwBudget}ms - the jw-ready row will read hang" }
    if ($w0JwSeen) {
      Write-Host "[perf-smoke-win] round 0: jw IS-UP seen - terminating"
    } else {
      Write-Host "[perf-smoke-win] round 0: jw wait ended without IS-UP ($w0JwWhy)"
    }
    # The warmup pair the gate judges for THIS round (warmup-done:
    # AGENT-READY -> "[warmup] first-chat ... -> 200") is still in flight at the
    # paint. Rounds 1 and 2 call Settle-Warmup before going on; this round
    # could not (the function is defined further down, and PowerShell needs a
    # definition before the call), so it killed the app about 5 s after the
    # request went out and the "-> 200" line never reached the log. The gate
    # then read warmup-done as a 60 s hang on a request the other two rounds
    # closed in 2.5 s -- a hang the script created (fork package run
    # 49762948616, the default-backend package). Same wait, same budget, read
    # from this round's own offset.
    $w0WarmRaw = & node (Join-Path $ScriptDir "read-perf-budget.cjs") "warmup-done" (Join-Path $ScriptDir "perf-budget.json")
    $w0WarmBudget = -1
    $null = [int]::TryParse([string]$w0WarmRaw, [ref]$w0WarmBudget)
    if ($w0WarmBudget -le 0) {
      Write-Host "[perf-smoke-win] WARN: cannot read the warmup budget - settling by the 20s floor"
      $w0WarmBudget = 20000
    }
    if ($w0WarmBudget -lt 20000) { $w0WarmBudget = 20000 }
    Step "round 0: settling (warmup window ${w0WarmBudget}ms)"
    $w0WarmSeen = $false
    $w0WarmDeadline = [DateTime]::UtcNow.AddMilliseconds($w0WarmBudget)
    while ([DateTime]::UtcNow -lt $w0WarmDeadline) {
      $dW = Get-LogDelta $LogPath $w0Offset
      if ($dW -match "\[warmup\] first-chat .*-> 200") { $w0WarmSeen = $true; break }
      if ($script:AppProc.HasExited) { break }
      Start-Sleep -Seconds 1
    }
    if ($w0WarmSeen) {
      Write-Host "[perf-smoke-win] round 0: warmup -> 200 seen - terminating"
    } elseif ($script:AppProc.HasExited) {
      Write-Host "[perf-smoke-win] round 0: the app exited before the warmup answered - the warmup-done row will read what the log holds"
    } else {
      Write-Host "[perf-smoke-win] round 0: no warmup -> 200 within ${w0WarmBudget}ms - the warmup-done row will read hang, and that is a real one"
    }
    # Optional sidecars can still be probing after warmup answered; kill at
    # the same instant and their *-healthy markers never reach the logged
    # delta, which the gate reads as a HANG. Settle them before the kill.
    $null = Settle-Sidecars "round 0" "first" $w0Offset
    Kill-AppTree $script:AppProc
    # The jw app is detached and now really running (this round waited for it),
    # so the Electron tree kill above does NOT take it with it. Stop it here or
    # it holds port 20000 into round 1 and the stack never writes the auth token.
    Stop-JwApp
    # Round 0's delta is the ONLY record of the no-user-data cold start, and the
    # final judgement reads from $LogOffset, which round 1 re-seeds to the end of
    # round 0. Without capturing it here the whole round vanishes from the judged
    # log: measured after the re-seed was added, both runs' logs held only
    # screen=ready paints and wizard-ui-ready was gone. Captured before the
    # re-seed, so nothing is lost and nothing is read twice.
    $script:W0Delta = Get-LogDelta $LogPath $w0Offset
    if ($script:W0Delta) {
      Write-Host "[perf-smoke-win] round 0: captured $(($script:W0Delta -split "`n").Count) lines of delta for the no-user-data cold start"
    }
    # The env seed belongs to THIS launch only. Rounds 1 and 2 must resolve
    # their data dir from the seeded wizard-state.json (effectiveDataDir prefers
    # state, so the env would lose anyway) -- but leaving a throwaway path in
    # the environment for the rest of the run would make any later code that
    # reads it directly see a dir that is about to be deleted.
    if ($script:PriorDataDirEnv -eq $null) {
      Remove-Item Env:\SCIENCE_DISCOVERY_DATA_DIR -ErrorAction SilentlyContinue
    } else {
      $env:SCIENCE_DISCOVERY_DATA_DIR = $script:PriorDataDirEnv
    }
  }

  # Round 1+ measure the WITH-data cold start and the warm start, so they need
  # the wizard skipped and a catalog that already lists a model. Seeding the
  # catalog is what makes round 1 land on the workspace: without it a fresh
  # data dir boots to the model-config page and round 1's ui-ready row reads
  # "not applicable" -- i.e. CI would report neither cold start at all.
  Seed-WizardDone $DataDir
  Seed-Catalog $DataDir
  Step "wizard state seeded (step=done, dataDir=$DataDir, real APPDATA, backups taken); catalog seeded so round 1 lands on the workspace"

  # Round 1 must judge ONLY what ITS launch appended. $LogOffset was taken
  # before round 0, and round 0 now runs long enough to emit AGENT-READY itself
  # (it waits for jw IS-UP), so a delta read from the old offset contains round
  # 0's AGENT-READY and round 1 reports "AGENT-READY seen" the instant it
  # launches -- while its own backend has not started at all.
  #
  # That is not hypothetical: three consecutive runs all ended with "no auth
  # token at <dataDir>\secrets\auth-token", and the kept run's app-stdout.log
  # stopped at startupFlow-enter with an EMPTY stderr, while round 0's own data
  # dir was fully populated. Round 1 had been declared ready off round 0's line.
  # Round 2 already re-seeds its offset (see its launch site); round 1 did not.
  $LogOffset = 0
  if (Test-Path $LogPath) { $LogOffset = (Get-Item $LogPath).Length }
  Step "round 1: log offset re-seeded to $LogOffset (this round judges only its own delta)"


  # --- launch + wait for AGENT-READY ----------------------------------------------
  Step "launching ($timeoutMs ms budget for AGENT-READY)"
  # the copied exe: minimal env. ELECTRON_NO_ATTACH_CONSOLE keeps the GUI
  # process from holding our console. Start-Process gives us the pid for
  # the tree-kill; stdout goes to a file for post-mortem.
  $stdoutLog = Join-Path $SmokeDir "app-stdout.log"
  $script:AppProc = Start-Process -FilePath $Bin -PassThru `
    -RedirectStandardOutput $stdoutLog -RedirectStandardError (Join-Path $SmokeDir "app-stderr.log") `
    -WorkingDirectory $targetRoot
  Write-Host "[perf-smoke-win] app pid $($script:AppProc.Id)"

  $deadline = [DateTime]::UtcNow.AddMilliseconds($timeoutMs)
  $state = "timeout"    # ready | exited | timeout
  while ([DateTime]::UtcNow -lt $deadline) {
    $delta = Get-LogDelta $LogPath $LogOffset
    if ($delta -match "AGENT-READY") { $state = "ready"; break }
    if ($script:AppProc.HasExited) { $state = "exited"; break }
    # The shell stays up on its error page when the backend stack dies, so
    # HasExited never trips; the shell's own "backend stack exited early" line
    # is the evidence. Stop waiting and let the gate judge the log.
    if ($delta -match "backend stack exited early") { $state = "stack-exited"; break }
    Start-Sleep -Seconds 2
  }

  Assert-NotLockLoss (Get-LogDelta $LogPath $LogOffset) "round 1"

  # --- chat fixture helpers (the (5) measurement) ------------------------------------
  function Read-HealthOrigin {
    # the API origin from the run's own HEALTH-200 evidence line.
    #
    # Take the LAST match, not the first. A relaunched or reconnecting app
    # emits a second HEALTH line on a new port, and the first one is then a
    # dead address - addressing it would send the fixture's first chat to a
    # socket nobody is listening on and read as a hang rather than the wiring
    # bug it is. The macOS twin has always taken the last match (`tail -1`);
    # this is the same choice, so the two predicates cannot disagree.
    $delta = Get-LogDelta $LogPath $LogOffset
    # NOT `$matches`: PowerShell owns that name for the automatic match
    # variable, and assigning to it is a silent global side effect.
    $hits = [regex]::Matches($delta, "url=http://127\.0\.0\.1:\d+/api/health")
    if ($hits.Count -eq 0) { return $null }
    $u = $hits[$hits.Count - 1].Value.Substring(4)   # strip 'url='
    $u.Substring(0, $u.Length - "/api/health".Length)
  }

  # Send ONE chat message on an already-prepared session and wait for the run
  # to reach a terminal status. Shared by the first chat and the later chat so
  # the two can never differ in how they wait or in how they read the outcome.
  #   $ChatLabel              "first-chat" | "later-chat" - names the SSE file and the log lines
  #   $ChatText               the message body
  #   $Origin/$Token/$SessionId/$BudgetS  the fixture Send-FirstChat prepared
  # Returns $true only on a terminal COMPLETED status (F34/F40: the drain's
  # exit is not a verdict).
  function Send-ChatMessage {
    param(
      [Parameter(Mandatory=$true)][string]$ChatLabel,
      [Parameter(Mandatory=$true)][string]$ChatText,
      [Parameter(Mandatory=$true)][string]$Origin,
      [Parameter(Mandatory=$true)][string]$Token,
      [Parameter(Mandatory=$true)][string]$SessionId,
      [Parameter(Mandatory=$true)][int]$BudgetS
    )
    $sseLog = Join-Path $SmokeDir "$ChatLabel-sse.log"
    # SSE streaming: Invoke-WebRequest buffers by default - use a raw
    # HttpClient with ReadAsStream + StreamReader to drain as it arrives
    # (the terminal status event is the done signal; the mock closes fast,
    # but a stalled stream must still hit the budget and fall through).
    # PS 5.1: HttpClient.Timeout does NOT cut a stalled ReadAsStream under
    #    ResponseHeadersRead - a CancellationTokenSource is the real bound.
    Add-Type -AssemblyName System.Net.Http
    $client = New-Object System.Net.Http.HttpClient
    $cts = New-Object System.Threading.CancellationTokenSource
    $null = $cts.CancelAfter([TimeSpan]::FromSeconds($BudgetS))
    $req = New-Object System.Net.Http.HttpRequestMessage("POST", "$Origin/api/sessions/$SessionId/messages")
    $req.Headers.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", $Token)
    $req.Content = New-Object System.Net.Http.StringContent((@{ content = $ChatText } | ConvertTo-Json -Compress), [Text.Encoding]::UTF8, "application/json")
    try {
      $resp = $client.SendAsync($req, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead, $cts.Token).GetAwaiter().GetResult()
      $stream = $resp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
      $sr = New-Object System.IO.StreamReader($stream)
      $sb = New-Object System.Text.StringBuilder
      $deadline2 = [DateTime]::UtcNow.AddSeconds($BudgetS)
      while (-not $sr.EndOfStream -and [DateTime]::UtcNow -lt $deadline2) {
        $line = $sr.ReadLine()
        if ($null -ne $line) {
          [void]$sb.AppendLine($line)
          if ($line -match '"status":"(completed|failed|cancelled|interrupted)"' -or $line -match "run\.(completed|failed|cancelled|interrupted)") { break }
        }
      }
      # F71: BOM-less like the judged log. This file is read with -match only,
      # so a BOM would not change the verdict - but it ships as evidence, and
      # an EF BB BF prefix in a captured artifact is the same defect as the one
      # the judged log had. One writer shape for every file this script emits.
      [System.IO.File]::WriteAllText($sseLog, $sb.ToString(), $script:utf8NoBom)
    } catch {
      [System.IO.File]::WriteAllText($sseLog, "SSE error: $($_.Exception.Message)", $script:utf8NoBom)
    } finally {
      $cts.Dispose()
      $client.Dispose()
    }
    # [SD-PERF-5b] The mock is NOT killed here. This used to taskkill it at
    # the end of EVERY call, which was correct when the function was
    # Send-FirstChat (one message, then done) and wrong the moment a second
    # message was sent through the same path: the later chat then hit
    # ECONNREFUSED 127.0.0.1:<port>, the run failed with [181001], and 5b
    # reported "not answered" on every real run. Measured on 2026-12-16:
    # first-chat drained, later-chat dead 2s later. Stop-MockModel (the
    # caller's finally) owns the mock's lifetime for the whole round.
    # F34/F40: the drain's exit is NOT a verdict - consult the terminal status
    $sse = if (Test-Path $sseLog) { Get-Content -Raw $sseLog } else { "" }
    # F12 (win twin): the old test was a bare `-match '"status":"completed"'`
    # over the WHOLE file, so any frame that merely carried that value - a
    # tool's own completed status, a nested artefact - satisfied it. -Raw makes
    # it worse: one string, so any two halves anywhere in the log would match
    # an ordered pattern too. Split into frames first (each SSE event is one
    # `data: {json}` line) and require each half on the SAME line. Key order is
    # not pinned by the schema, so both orders are accepted rather than
    # assuming one. `run.completed` is a real terminal EVENT TYPE here (not a
    # status value; see services/api/src/runs/index.ts), so it stays a valid
    # signal on its own - but R-C19 anchored it to the serialised key
    # `"type":"run..."`. The bare substring it used to be was satisfied by any
    # frame mentioning the name in its text, e.g. a tool trace quoting it,
    # which read a still-running chat as drained. JSON.stringify escapes a
    # nested copy as \"type\":\"run.completed\", so anchoring costs nothing and
    # removes the false green.
    $sseFrames = @($sse -split "`r?`n")
    $doneFrame = @($sseFrames | Where-Object {
      ($_ -match '"type":"run\.status"' -and $_ -match '"status":"completed"') -or $_ -match '"type":"run\.completed"'
    })
    $deadFrame = @($sseFrames | Where-Object {
      ($_ -match '"type":"run\.status"' -and $_ -match '"status":"(failed|cancelled|interrupted)"') -or
      $_ -match '"type":"run\.(failed|cancelled|interrupted)"'
    })
    if ($deadFrame.Count -gt 0) {
      Write-Host "[perf-smoke-win] $ChatLabel run reached a FAILED/CANCELLED/INTERRUPTED terminal status (sse log: $sseLog) - the 5 chain broke mid-run, not a segment hang"
      return $false
    }
    if ($doneFrame.Count -eq 0) {
      Write-Host "[perf-smoke-win] $ChatLabel run never reached a terminal status within the budget (${BudgetS}s, sse log: $sseLog) - the run stalled"
      return $false
    }
    Write-Host "[perf-smoke-win] $ChatLabel drained (budget ${BudgetS}s, sse log: $sseLog)"
    return $true
  }

  function Send-FirstChat {
    # 1. API origin (from evidence, not guesses)
    $origin = Read-HealthOrigin
    if (-not $origin) { Write-Host "[perf-smoke-win] no HEALTH-200 in the delta - cannot address the API"; return $false }
    # 2. the Bearer token the app itself issued for this data dir
    $tokenFile = Join-Path $DataDir "secrets\auth-token"
    if (-not (Test-Path $tokenFile)) { Write-Host "[perf-smoke-win] no auth token at $tokenFile"; return $false }
    # PS 5.1: Get-Content -Raw on an EMPTY file returns $null, and $null.Trim()
    # is a terminating error - guard before trimming.
    $token = ""
    if ((Get-Item $tokenFile).Length -gt 0) { $token = (Get-Content -Raw $tokenFile).Trim() }
    if (-not $token) { Write-Host "[perf-smoke-win] auth token is empty"; return $false }
    # 3. the mock model - port 0 lets the kernel bind atomically (F34); the
    #    mock prints the port it actually bound; bounded wait for the line.
    #    node on PATH may be a .cmd shim - Start-Process -RedirectStandardOutput
    #    (CreateProcess) cannot run .cmd shims; run through cmd /c so both
    #    node.exe and the nvm shim work, with the script path quoted. The
    #    mock's CHILD node runs under that cmd - kill the whole cmd /T tree
    #    (Stop-Process on the cmd pid would orphan the node listener, F22).
    $mockLog = Join-Path $SmokeDir "mock-model.log"
    $mockScript = Join-Path $ScriptDir "sd-mock-model.mjs"
    $script:MockProc = Start-Process -FilePath "cmd" -ArgumentList "/c", "node `"$mockScript`" 0" `
      -PassThru -RedirectStandardOutput $mockLog -RedirectStandardError (Join-Path $SmokeDir "mock-model-err.log") `
      -WindowStyle Hidden
    $mockPort = $null
    for ($w = 0; $w -lt 50; $w++) {
      if ($script:MockProc.HasExited) { break }
      if (Test-Path $mockLog) {
        # PS 5.1: Get-Content -Raw on an empty file returns $null and
        # [regex]::Match($null, ...) throws ArgumentNullException - a mock
        # that died before writing must reach the graceful failure below,
        # not crash the step (F56).
        $txt = Get-Content -Raw $mockLog -ErrorAction SilentlyContinue
        if ($txt) {
          $m = [regex]::Match($txt, "listening on 127\.0\.0\.1:(\d+)")
          if ($m.Success) { $mockPort = $m.Groups[1].Value; break }
        }
      }
      Start-Sleep -Milliseconds 200
    }
    if (-not $mockPort -or $script:MockProc.HasExited) {
      Write-Host "[perf-smoke-win] mock model failed to start (see $mockLog)"
      return $false
    }
    # 4. register the mock; find the inbox project + session; point the
    #    session at the mock with round-trip verification (F34)
    $headers = @{ Authorization = "Bearer $token"; "content-type" = "application/json" }
    $regBody = @{
      name = "sd-smoke-mock"
      baseUrl = "http://127.0.0.1:$mockPort/v1"
      model = "sd-mock"
      apiProtocol = "openai-chat-completions"
      apiToken = "sd-smoke-mock-token"
    } | ConvertTo-Json -Compress
    try { $model = Invoke-RestMethod -Method Post -Uri "$origin/api/models" -Headers $headers -Body $regBody -TimeoutSec 10 }
    catch { Write-Host "[perf-smoke-win] mock model registration failed: $($_.Exception.Message)"; return $false }
    try { $project = Invoke-RestMethod -Method Post -Uri "$origin/api/inbox" -Headers $headers -Body "{}" -TimeoutSec 10 }
    catch { Write-Host "[perf-smoke-win] inbox project creation failed: $($_.Exception.Message)"; return $false }
    $sessionId = $null
    try {
      $sessions = Invoke-RestMethod -Method Get -Uri "$origin/api/projects/$($project.id)/sessions?state=all" -Headers $headers -TimeoutSec 10
      if ($sessions -is [array] -and $sessions.Count -gt 0) { $sessionId = $sessions[0].id }
    } catch {}
    if (-not $sessionId) {
      try { $s = Invoke-RestMethod -Method Post -Uri "$origin/api/projects/$($project.id)/sessions" -Headers $headers -Body "{}" -TimeoutSec 10; $sessionId = $s.id }
      catch { Write-Host "[perf-smoke-win] inbox session lookup failed: $($_.Exception.Message)"; return $false }
    }
    try {
      $settings = Invoke-RestMethod -Method Put -Uri "$origin/api/sessions/$sessionId/settings" -Headers $headers -Body (@{ modelId = $model.id } | ConvertTo-Json -Compress) -TimeoutSec 10
      if ($settings.effective.modelId -ne $model.id) {
        Write-Host "[perf-smoke-win] session settings PUT did not take effect (effective=$($settings.effective.modelId), expected $($model.id)) - a fixture fault, not a 5 hang"
        return $false
      }
    } catch {
      Write-Host "[perf-smoke-win] session settings PUT failed: $($_.Exception.Message)"
      return $false
    }
    # 5. open the SSE run and drain it - bounded by the first-chat END-TO-END
    #    window budget (F39: one number for the wait and the read).
    # F55: the budget file path must ride ARGV, not the JS source - in
    #    PowerShell "\\\\" is a TWO-character literal (the .Replace never
    #    matches Join-Path's single backslashes), so an embedded path
    #    reaches node as `require("C:\Users\...")` where \U \p \t are escapes
    #    and the require throws into the silent fallback.
    # F54: the one-liner prints MILLISECONDS; divide to seconds once and
    #    use the seconds everywhere (a raw ms value in FromSeconds() bounds
    #    a stalled stream at ~50 hours, not 180 s). A budget file that
    #    cannot be read fails LOUDLY - a silent fallback would silently
    #    shorten the F14-class settle windows (the mac twin derives the
    #    same number from the same file).
    # F71b: the JS moved to a script file. PowerShell 5.1 does NOT preserve an
    #    inline `node -e '<js>'` as one argument - the quotes are stripped
    #    before the native call, so node receives mangled source and dies with
    #    "Unexpected token ','" (parsed as ESM) or "warmup is not defined".
    #    Measured on 5.1.26100.9818: the smoke then reported "cannot read the
    #    budget file" and never measured the chat, which reads like a broken
    #    chain. A file takes argument quoting out of the picture entirely.
    #    That file takes the budget path from argv (require(process.argv[1])
    #    semantics), never from the JS source (F55).
    $budgetPath = Join-Path $ScriptDir "perf-budget.json"
    # (a) WHAT is read. The chat bound is the END-TO-END first-chat window
    #     budget, not a sum of the eight segment budgets. Summing them was
    #     wrong on its own terms: the segments are nested (agent-build wraps
    #     skills-list and skills-import, first-byte contains model-dispatch,
    #     recording-done sits in the tail), so the total counted the same
    #     milliseconds several times and bounded nothing real. The window
    #     budget is the figure the gate actually enforces (see
    #     scripts/lib/parse-perf-timeline.mjs firstChatAccounting), and the
    #     mac twin reads the same key.
    # (b) HOW it is read. F71b moved the read out of an inline `node -e` into
    #     scripts/read-perf-budget.cjs, because PowerShell 5.1 strips the
    #     single quotes before the native call and node then dies on the
    #     mangled source. The reader already carries a "first-chat-bound"
    #     mode, so both facts hold at once: the reader stays, and it is asked
    #     the window question.
    $budgetReader = Join-Path $ScriptDir "read-perf-budget.cjs"
    $budgetMs = & node $budgetReader "first-chat-bound" $budgetPath
    if ($LASTEXITCODE -eq 0 -and ([string]$budgetMs -match '^\s*0\s*$')) {
      # The reader returns 0 when the window key is absent (a budget file that
      # predates the window marker). 180000 is the window budget the file
      # carried before it grew the key - NOT a silent guess at a different
      # number, and not the old eight-segment sum.
      $budgetMs = 180000
    }
    if ($LASTEXITCODE -ne 0 -or -not $budgetMs) {
      Write-Host "[perf-smoke-win] FAIL: cannot read the budget file ($budgetPath) - the chat bound MUST come from perf-budget.json, refusing the fallback"
      return $false
    }
    $budgetMsVal = 0
    if (-not ([int]::TryParse([string]$budgetMs, [ref]$budgetMsVal)) -or $budgetMsVal -lt 1) {
      Write-Host "[perf-smoke-win] FAIL: budget file returned a non-numeric window bound ('$budgetMs') - refusing the fallback"
      return $false
    }
    $budgetS = [int]($budgetMsVal / 1000)
    Step "first chat: session=$sessionId model=$($model.id) mock=127.0.0.1:$mockPort (budget ${budgetS}s)"
    # Preserve-Evidence ships the FIRST chat's SSE log as evidence, so the
    # path it looks at is pinned here and is not overwritten by the later chat.
    $script:SseLogPath = Join-Path $SmokeDir "first-chat-sse.log"
    $ok = Send-ChatMessage -ChatLabel "first-chat" -ChatText "smoke first chat" -Origin $origin -Token $token -SessionId $sessionId -BudgetS $budgetS
    if (-not $ok) {
      Stop-MockModel
      return $false
    }
    # --- the LATER chat (SD-PERF-5b) -------------------------------------------
    # The owner asked for a duration case for a later chat next to the first
    # one (12-16: "add a duration case for a later chat next to the first
    # chat?"). It is the same session and
    # the same mock, sent right after the first chat has COMPLETED - never
    # concurrently, or the two runs would interleave in api.log and neither
    # window could be cut cleanly.
    #
    # Its failure does NOT fail the smoke: the first chat is the measurement the
    # gate has always judged, and a later-chat fault must not take it down. The
    # gate judges the later chat from whatever reached the log, and a missing
    # window reports "not measured" - never a number.
    $script:LaterChatSent = $false
    if ($env:SD_SMOKE_NO_LATER_CHAT -ne "1") {
      Step "later chat: same session $sessionId (the data dir's 2nd chat)"
      $script:LaterChatSent = Send-ChatMessage -ChatLabel "later-chat" -ChatText "smoke later chat" -Origin $origin -Token $token -SessionId $sessionId -BudgetS $budgetS
      if (-not $script:LaterChatSent) {
        Write-Host "[perf-smoke-win] WARN: the later chat did not complete - the later-chat rows will report not measured (the first chat above is unaffected)" -ForegroundColor Yellow
      }
    }
    Stop-MockModel
    return $true
  }

  # The mock model runs under a cmd host whose child is the node listener;
  # stopping the host alone would orphan the listener (F22), so the whole tree
  # is killed. Used when a chat fails and when both chats are done.
  function Stop-MockModel {
    if ($script:MockProc -and -not $script:MockProc.HasExited) {
      cmd /c "taskkill /PID $($script:MockProc.Id) /T /F 2>nul" | Out-Null
      Start-Sleep -Seconds 1
      try { if (-not $script:MockProc.HasExited) { Stop-Process -Id $script:MockProc.Id -Force -ErrorAction SilentlyContinue } } catch {}
    }
  }

  # Settle-Warmup: wait for the `[warmup] first-chat ... -> 200` line that
  # completes the warmup-done pair, bounded by the SAME budget the gate judges
  # by (sessions.*.warm["warmup-done"].hangMs), with a 20s floor.
  #
  # Both rounds need it: warmup is fire-and-forget, started in the very branch
  # that emits AGENT-READY, so killing on the first AGENT-READY chops the pair
  # off and the gate reads it missing. Round 1 had this (F14); round 2 did not,
  # which made the warm round's warmup-done a guaranteed HANG. A fast machine
  # sometimes wins the race (real warm runs measured 614-863ms); a cold catalog
  # (~48s) never does - the bug therefore looked like "warmup never fires".
  #
  # F55: the path rides argv (an embedded path loses to PowerShell's
  # two-character "\\" literal); a read that fails or yields nothing readable
  # falls to the floor LOUDLY (the floor exists for a broken number, not for a
  # broken read - and the mac twin behaves the same way: it prints the 20 s
  # floor and continues rather than failing the run, so both platforms judge
  # a missing budget identically).
  function Settle-Warmup {
    param([Parameter(Mandatory=$true)][string]$Label)
    $budgetPath = Join-Path $ScriptDir "perf-budget.json"
    $budgetReader = Join-Path $ScriptDir "read-perf-budget.cjs"
    # F71b: script file, not inline -e (PS 5.1 strips the quotes and node then
    # parses the remains as ESM; see the chat-bound site's note). The window is
    # still the budget's own sessions.warm["warmup-done"].hangMs.
    $warmupRaw = & node $budgetReader "warmup-done" $budgetPath
    # `-le 0`, NOT `-lt 0`: [int]::TryParse writes 0 to the out parameter when
    # parsing fails (measured on PS 5.1: a failed TryParse leaves 0, not the
    # seed), so the old `-lt 0` guard could never be true -- the WARN line was
    # unreachable and a broken read silently fell through to the 20s floor with
    # no diagnostic. Every value the reader can legitimately return is > 0, so
    # 0 is unambiguous.
    $warmupBudget = -1
    $null = [int]::TryParse([string]$warmupRaw, [ref]$warmupBudget)
    if ($warmupBudget -le 0) {
      Write-Host "[perf-smoke-win] WARN: cannot read the warmup budget ($budgetPath) - settling by the 20s floor"
      $warmupBudget = 20000
    }
    if ($warmupBudget -lt 20000) { $warmupBudget = 20000 }
    Step "$Label`: settling (warmup window ${warmupBudget}ms)"
    $settleRounds = [int]($warmupBudget / 1000)
    for ($i = 0; $i -lt $settleRounds; $i++) {
      $delta = Get-LogDelta $LogPath $LogOffset
      if ($delta -match "\[warmup\] first-chat .*-> 200") { return $true }
      if ($script:AppProc.HasExited) { return $false }
      Start-Sleep -Seconds 1
    }
    return $false
  }

  # Settle-Jw: wait for the jw background start to finish writing its timeline.
  #
  # WHY THIS IS NEEDED (and why warmup alone is not enough): the gate derives
  # jw-ready from the pair spawn-jw-app -> IS-UP
  # (lib/parse-perf-timeline.mjs:238). IS-UP is emitted by start-stack.mjs's
  # detached background task, which only reaches `jw-bg-start-settled` AFTER
  # the TCP probe loop succeeds. AGENT-READY and the warmup pair do NOT depend
  # on that task: the app reports ready off its own api/health path, so a
  # settle window keyed on warmup alone can return while jw is still probing.
  # Killing the tree there truncates the pair and the gate reads jw-ready as a
  # HANG that never happened.
  #
  # Measured on the first Windows run that reached round 2 (run 48502664299,
  # 2026-12-10): round 2 logged AGENT-READY at 08:52:42.758, warmup-done at
  # 08:52:42.774 (settle returned), and gateway-first-tcp at 08:52:43.815 --
  # jw finished probing 1.04s AFTER the warmup settle had already returned, so
  # IS-UP never reached the judged log. Round 1 escaped the same race only
  # because its first chat takes tens of seconds, which incidentally covers
  # the probe loop; round 2 is a pure launch smoke with no such tail.
  #
  # The window is jw-ready's OWN hang budget (sessions.<kind>["jw-ready"].
  # hangMs), i.e. the same number the gate would judge a genuine hang by, so a
  # real jw failure is still reported as a HANG rather than being waited out
  # here. A read that fails falls to a 20s floor LOUDLY, mirroring
  # Settle-Warmup's contract (F55/F61): the floor exists for a broken number,
  # not for a broken read.
  function Settle-Jw {
    param([Parameter(Mandatory=$true)][string]$Label, [Parameter(Mandatory=$true)][string]$SessionKind)
    $budgetPath = Join-Path $ScriptDir "perf-budget.json"
    $budgetReader = Join-Path $ScriptDir "read-perf-budget.cjs"
    $jwRaw = & node $budgetReader "jw-ready" $SessionKind $budgetPath
    # `-le 0`, NOT `-lt 0`  --  see Settle-Warmup's note above: a failed TryParse
    # leaves 0 in the out parameter, so `-lt 0` made this WARN unreachable and a
    # broken read silently shortened the window from jw-ready's own 120 s to the
    # 20 s floor. The measured round-2 probe loop takes ~17 s, so that floor
    # leaves ~3 s of margin and a loaded runner would truncate the pair again  --
    # reproducing the very false HANG this function exists to remove.
    $jwBudget = -1
    $null = [int]::TryParse([string]$jwRaw, [ref]$jwBudget)
    if ($jwBudget -le 0) {
      Write-Host "[perf-smoke-win] WARN: cannot read the jw-ready budget ($budgetPath) - settling by the 20s floor"
      $jwBudget = 20000
    }
    if ($jwBudget -lt 20000) { $jwBudget = 20000 }
    Step "$Label`: settling (jw-ready window ${jwBudget}ms)"
    $settleRounds = [int]($jwBudget / 1000)
    for ($i = 0; $i -lt $settleRounds; $i++) {
      $delta = Get-LogDelta $LogPath $LogOffset
      # The pair the gate needs: IS-UP only exists once the probe loop won.
      if ($delta -match "\[SD-PERF\] jw IS-UP") { return $true }
      # Already up before this round spawned anything: nothing to wait for.
      if ($delta -notmatch "\[SD-PERF\] jw spawn-jw-app") { return $true }
      if ($script:AppProc.HasExited) { return $false }
      Start-Sleep -Seconds 1
    }
    return $false
  }

  switch ($state) {
    "ready" {
      # F14: settle while the warmup the gate judges is still in flight.
      $null = Settle-Warmup "AGENT-READY seen"
      # The jw pair (see Settle-Jw). Normally already complete by now -- the
      # first chat takes tens of seconds and covers the probe loop -- so this
      # returns at once. It matters when SD_SMOKE_NO_CHAT=1 removes that tail,
      # which otherwise leaves round 1 exposed to the same truncation.
      $null = Settle-Jw "round 1" "first"
      # --- send the real first chat (F33: mandatory unless NO_CHAT) ------
      $noChat = $env:SD_SMOKE_NO_CHAT -eq "1"
      if (-not $noChat) {
        $ok = Send-FirstChat
        if (-not $ok) {
          # Partial log so Upload the Windows perf smoke log still has a file
          # when Die runs (full hand-off below is skipped on this exit).
          $partial = Get-LogDelta $LogPath $LogOffset
          if ($partial) { [System.IO.File]::WriteAllText($JudgeLog, $partial, $script:utf8NoBom) }
          Fold-ApiDelta $ApiLogOffset
          Die "first chat failed - the 5 api segments cannot be measured (fix the chain or set SD_SMOKE_NO_CHAT=1 for a launch-only smoke)" 7
        }
      }
      # The chat tail usually covers the sidecar probes; SD_SMOKE_NO_CHAT=1
      # removes it, so settle here (before the kill) in both paths.
      $null = Settle-Sidecars "round 1" "first" $LogOffset
      Kill-AppTree $script:AppProc
      # Round 2 is a WARM START: the app closed and reopened, exactly as a user
      # relaunches it. The detached jw must go down with it or round 2 measures
      # a relaunch against a jw that never stopped.
      Stop-JwApp
    }
    "exited" {
      Step "app exited during the smoke window - judging whatever it logged"
    }
    "stack-exited" {
      Step "backend stack exited early - no AGENT-READY can follow; judging the log now instead of waiting out ${timeoutMs}ms"
      Kill-AppTree $script:AppProc
    }
    default {
      Step "no AGENT-READY within ${timeoutMs}ms - judging the log (a hang the gate should name)"
      Kill-AppTree $script:AppProc
    }
  }

  # --- extract the delta and judge --------------------------------------------------
  # Round 0's delta is prepended: the final read starts at round 1's offset (round
  # 1 re-seeds it so it cannot mistake round 0's AGENT-READY for its own), which
  # means round 0's no-user-data cold start is no longer inside this read.
  $deltaMain = Get-LogDelta $LogPath $LogOffset
  if ($script:W0Delta) { $deltaMain = $script:W0Delta + "`n" + $deltaMain }
  # F71: the judged log MUST be written BOM-less. This is the one file the gate
  # parses, and Set-Content -Encoding utf8 prepends EF BB BF on PS 5.1 - which
  # makes the FIRST line ("[perf] module-load") fail the parser's ^-anchored
  # ISO timestamp, drop that event, and leave splitSessions with no session
  # start at all. Measured: same content, BOM copy -> "perf-gate: no perf
  # sessions found", exit 2 (a USAGE error, so it reports "the tool is broken"
  # instead of "the build is slow"). WriteAllText + UTF8Encoding($false) is the
  # only BOM-less form available on PS 5.1 (-Encoding utf8NoBOM is PS 7+).
  # Appends below stay Add-Content: it does not write a BOM either.
  if ($deltaMain) { [System.IO.File]::WriteAllText($JudgeLog, $deltaMain, $script:utf8NoBom) }
  if (-not (Test-Path $JudgeLog) -or -not (Get-Content -Raw $JudgeLog -ErrorAction SilentlyContinue)) {
    Die "app produced no log delta at $LogPath (see $stdoutLog)" 6
  }

  # fold round-1 api.log delta, then re-seed the offset
  Fold-ApiDelta $ApiLogOffset
  if (Test-Path $ApiLog) { $ApiLogOffset = (Get-Item $ApiLog).Length }
  # F33 rail 2: the sent chat's pairs must have LANDED in the judged log
  $noChat2 = $env:SD_SMOKE_NO_CHAT -eq "1"
  if (-not $noChat2 -and $state -eq "ready") {
    $j = Get-Content -Raw $JudgeLog
    if ($j -notmatch "event=sd-perf component=run-enqueue phase=done") {
      Die "first chat sent but no run-enqueue done pair reached the judged log - the 5 api segments were not collected" 7
    }
  }

  # --- round 2: relaunch the same exe on the same dataDir (warm session) -------------
  $rounds = if ($env:SD_SMOKE_ROUNDS) { [int]$env:SD_SMOKE_ROUNDS } else { 2 }
  if ($rounds -ge 2 -and $state -eq "ready") {
    Step "round 2: relaunching the same exe on the same dataDir (warm session)"
    # re-seed the offset from where round 1 left the log
    if (Test-Path $LogPath) { $LogOffset = (Get-Item $LogPath).Length }
    $stdout2 = Join-Path $SmokeDir "app-stdout-round2.log"
    $script:AppProc = Start-Process -FilePath $Bin -PassThru `
      -RedirectStandardOutput $stdout2 -RedirectStandardError (Join-Path $SmokeDir "app-stderr-round2.log") `
      -WorkingDirectory $targetRoot
    Write-Host "[perf-smoke-win] round-2 app pid $($script:AppProc.Id)"
    $r2Deadline = [DateTime]::UtcNow.AddMilliseconds($timeoutMs)
    $r2State = "timeout"
    while ([DateTime]::UtcNow -lt $r2Deadline) {
      $d2 = Get-LogDelta $LogPath $LogOffset
      if ($d2 -match "AGENT-READY") { $r2State = "ready"; break }
      if ($script:AppProc.HasExited) { $r2State = "exited"; break }
      if ($d2 -match "backend stack exited early") { $r2State = "stack-exited"; break }
      Start-Sleep -Seconds 2
    }
    Assert-NotLockLoss (Get-LogDelta $LogPath $LogOffset) "round 2"
    switch ($r2State) {
      "ready" {
        # The same settle as round 1 (see Settle-Warmup): the warm session
        # emits AGENT-READY and starts its own fire-and-forget warmup, so
        # killing here truncated the pair and made the warm round's
        # warmup-done a guaranteed HANG.
        $null = Settle-Warmup "round 2: AGENT-READY seen"
        # THEN the jw pair (see Settle-Jw): warmup-done does not imply jw
        # finished probing, and round 2 has no first chat to cover the gap.
        $null = Settle-Jw "round 2" "warm"
        # AND the optional sidecars: round 2 has no chat tail either, and the
        # artifact measured healthy only ~124 ms after warmup-done.
        $null = Settle-Sidecars "round 2" "warm" $LogOffset
        Step "round 2: AGENT-READY seen - terminating"
      }
      "exited" { Step "round 2: app exited early - the delta still reaches the gate" }
      "stack-exited" { Step "round 2: backend stack exited early - the delta still reaches the gate" }
      default { Step "round 2: no AGENT-READY within ${timeoutMs}ms - judging the log" }
    }
    Kill-AppTree $script:AppProc
    Stop-JwApp
    # fold round 2's delta into the judge log (both sessions judge together)
    $d2 = Get-LogDelta $LogPath $LogOffset
    if ($d2) { Add-Content -Path $JudgeLog -Value $d2 }
    Fold-ApiDelta $ApiLogOffset
  }

  # --- evidence hand-offs ------------------------------------------------------------
  if ($env:SD_SMOKE_LOG_OUT) {
    $parent = Split-Path -Parent $env:SD_SMOKE_LOG_OUT
    if ($parent -and -not (Test-Path $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    Copy-Item $JudgeLog $env:SD_SMOKE_LOG_OUT -ErrorAction SilentlyContinue
    Write-Host "[perf-smoke-win] log copied for collection: $env:SD_SMOKE_LOG_OUT"
  }
  if ($env:SD_PERF_JSON_DIR) {
    # PS 5.1: Set-Content -Encoding utf8 writes a BOM the report's node
    # JSON.parse chokes on - WriteAllText + UTF8Encoding($false) is BOM-less.
    New-Item -ItemType Directory -Force -Path $env:SD_PERF_JSON_DIR -ErrorAction SilentlyContinue | Out-Null
    # [SD-PERF] G7: agentBackend + fixture ride the same hand-off (the report
    # reads this file today for smokeInfo; the two extra keys let it say which
    # backend was measured and whether a bundled runtime or the stub answered).
    $pathsJson = @{
      appCopy = $targetRoot; dataDir = $DataDir; smokeDir = $SmokeDir
      agentBackend = $(if ($script:AgentBackend) { $script:AgentBackend } else { $null })
      fixture = $script:HyperbotFixture
    } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText((Join-Path $env:SD_PERF_JSON_DIR "perf-6-residue-scan-targets-win.json"), $pathsJson, $script:utf8NoBom)
  }

  # --- judge -----------------------------------------------------------------------------
  Step "judging $JudgeLog (gate args: $(if ($GateArgs) { $GateArgs -join ' ' } else { 'none' }))"
  # direct invocation, array arguments - the gate's own exit code passes
  # through untouched (0/1/3 are its verdicts). A cmd /c string would need
  # quote-escaping for paths with spaces; node + args array needs none.
  $gateLog = & node $Gate $JudgeLog @GateArgs 2>&1
  $gateLog | Write-Host
  $script:SmokeExitCode = $LASTEXITCODE
} finally {
  Cleanup
}
# P-009: the exit code is decided HERE, after every cleanup step ran.
# Cleanup only records a failed idle wait ($script:IdleCleanupFailure), so
# the verdict the gate gave is still intact; a green one must not hide a
# worker that would not stop (D7 would fail on that residue), and a
# non-zero one already fails the step - it keeps its own code (3 = hang).
if ($script:IdleCleanupFailure -and -not $script:SmokeExitCode) {
  Write-Host "[perf-smoke-win] FAIL: a process was still running out of the install dir when the smoke ended (wait exit $($script:IdleCleanupFailure)) - D7 would fail on that residue" -ForegroundColor Red
  exit $script:IdleCleanupFailure
}
exit $script:SmokeExitCode

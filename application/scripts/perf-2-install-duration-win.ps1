# perf-2-install-duration-win.ps1 - Windows installer-duration measurement
# (D5, six-metric CI guard, metric 2 - the Windows twin of
# perf-2-install-duration-mac.sh).
#
# WHAT THIS MEASURES: the span a person with a stopwatch measures - the click
# on the "Next" button in the directory page to the finish page appearing. That
# is metric 2 by definition (owner hand-timed 58.35 s on the 2026-12-14
# install), and the gate's job is to report THAT span and no other.
#
# WHY THIS IS NO LONGER A SILENT /S INSTALL. The previous version ran
# `setup.exe /S` and timed the wall clock to the process's exit, and the
# header used to argue that excluding the GUI was deliberate. A probe against
# the real wizard settled it the other way (probe-wizard-ticks.nsi):
#
#   - under /S NOT ONE page callback fires. Measured: oninit, section-begin
#     and section-tail ticks appeared; guard-creator, guard-leave,
#     finish-pre, finish-show and finish-leave were all absent.
#   - so the "Next" click and the finish page, which ARE the two ends of the
#     owner's span, do not exist in a silent run at all.
#
# A /S run therefore cannot measure metric 2 - it measures a third span
# (process start to process exit) that no user ever experiences, and
# reporting it under this metric's name is precisely the "CI's number is not
# my number" complaint. What is measured here instead is the installer's OWN
# two ticks, read back out of the log it writes - not a second stopwatch in
# this script. A stopwatch started here would begin when the installer process
# starts, which folds in wizard dwell and lands back on the old wrong span.
#
# WHAT IS READ. installer.nsh writes both spans into
# logs\install-diagnostics.log under $INSTDIR:
#   wizard duration: N ms (next-click to finish page)   <- metric 2
#   install duration: N ms (onInit to section tail)     <- NOT metric 2
# The wizard line is preferred; the .onInit line is reported as a fallback
# and LABELLED as a different span, never passed off as metric 2.
#
# OUTPUT: a [perf] timeline line (the ISO wall-clock contract) plus the D3
# JSON row shape, both on stdout - CI concatenates the JSON into the
# perf-metrics artifact and the timeline line into the judged log:
#   <ISO8601> [perf] install-wizard elapsed=<N>ms
#
# VERDICT LAYERS (L-C3): hang over the absolute line (hang 300s absorbs runner
# variance); regression over baseline x 1.4 - warn / two-strike in CI.
#
# NO BASELINE IS SET. The regression line needs n>=5 samples of THIS span, and
# the previous baseline (71000 ms) was measured on the /S span, which is a
# different quantity - reusing it would judge metric 2 against a number that
# was never this metric. Until samples exist the row is reported `not-judged`
# and the hang line still fires; SD_INSTALL_BASELINE_MS supplies a baseline
# once one has been measured.
#
# Exit codes: 0 pass, 1 hang, 2 usage/environment error.
#
# Usage:
#   powershell -NoProfile -File scripts/perf-2-install-duration-win.ps1 [-Installer <setup.exe>] [-InstallDir <dir>] [-Silent]
# Installer defaults to the release dir's newest setup*.exe (electron-builder
# output). CI passes the artifact path explicitly.
#
# Environment: SD_PERF_MACHINE (machine tag), SD_INSTALL_BUDGET (hang ms,
# default 300000), SD_INSTALL_BASELINE_MS (regression baseline, default none),
# SD_INSTALL_MODE (wizard | silent, default wizard). The WIZARD is the default
# for every package regardless of agent backend (Q3): `-Silent` or
# SD_INSTALL_MODE=silent is the explicit opt-in for upstream's /S stopwatch.
#
# ASCII-only on purpose: PowerShell 5.1 reads a BOM-less .ps1 as ANSI, so
# non-ASCII text here is mangled AT PARSE TIME (a string literal loses its
# terminator and the script never runs). This file carries a BOM, but the
# rule is kept so a re-save without one cannot silently break it.
param(
  [string]$Installer = "",
  [string]$InstallDir = "",
  [switch]$Silent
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

# HOW this gate installs (Q3, 2026-12-16 owner-confirmed).
#
# The owner's metric 2 is the span a person with a stopwatch measures: the
# click on "Next" at the directory page to the finish page appearing. That
# span only exists when the WIZARD runs, so the WIZARD is now the default for
# EVERY package - hyperbot (the repository default) and jiuwenswarm alike.
# The package's agent backend no longer selects the branch; the installer's
# own page ticks (wizard duration line, see the header) are metric 2.
#
# Upstream's SILENT install (/S, timed to the installer process's exit) is
# kept as a SECOND, explicitly opted-in span: -Silent or
# SD_INSTALL_MODE=silent. It is a different quantity and is never mixed into
# the wizard trend (component install-nsis vs install-wizard).
$installMode = "wizard"
if ($env:SD_INSTALL_MODE) { $installMode = $env:SD_INSTALL_MODE.ToLower() }
if ($Silent) { $installMode = "silent" }
if ($installMode -ne "wizard" -and $installMode -ne "silent") {
  Die "unknown SD_INSTALL_MODE '$installMode' (expected wizard or silent)"
}
$wizardMode = ($installMode -eq "wizard")

# The regression line belongs to the span being measured, and the two spans
# are different quantities: the silent-install baseline was measured on the
# process-exit span, and the wizard span has no frozen baseline yet (it needs
# n>=5 samples of itself). A regression line computed from another span's
# baseline judges metric 2 against a number that was never metric 2. So the
# wizard span sets no default; the hang line still fires; and
# SD_INSTALL_BASELINE_MS supplies a baseline when one is wanted.
if ($wizardMode) {
  $baselineMs = if ($env:SD_INSTALL_BASELINE_MS) { [int]$env:SD_INSTALL_BASELINE_MS } else { 0 }
  $tolerance = if ($env:SD_INSTALL_TOLERANCE) { [double]$env:SD_INSTALL_TOLERANCE } else { 1.4 }
} else {
  # The upstream silent-install baseline is 71 s. Hyperbot's shared CI runner
  # baseline comes from perf-budget.json, which records the measured package.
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
  $defaultBaselineMs = 71000
  $defaultTolerance = 1.4
  $baselineMs = if ($env:SD_INSTALL_BASELINE_MS) { [int]$env:SD_INSTALL_BASELINE_MS }
    elseif ($installBudget -and $installBudget.baselineMs) { [int]$installBudget.baselineMs }
    else { $defaultBaselineMs }
  $tolerance = if ($env:SD_INSTALL_TOLERANCE) { [double]$env:SD_INSTALL_TOLERANCE }
    elseif ($installBudget -and $installBudget.toleranceRatio) { [double]$installBudget.toleranceRatio }
    elseif ($globalTolerance) { $globalTolerance }
    else { $defaultTolerance }
}

# --- the install root -----------------------------------------------------------
# SHORT AND FIXED, on the owner's instruction (2026-12-15: the default install
# root is D:\ProgramData\SD). The previous default was a throwaway under %TEMP%:
#
#   C:\Users\jiang\AppData\Local\Temp\sd-install-gate.f59f38a4   = 66 chars
#
# installer.nsh's SD_INSTALL_ROOT_MAX is 66 and it measures the FINAL root,
# i.e. after instFilesPre appends "\ScienceDiscovery" (1 + 16 = 17 chars)
# whenever the root does not already contain the product name. 66 + 17 = 83,
# so the guard fired, the installer popped its "install directory too long"
# dialog and refused to install - the run measured nothing at all.
# D:\ProgramData\SD is 17 chars, 17 + 17 = 34, with 32 chars of headroom.
#
# A FIXED root also removes the prefix-scan hand-off the rest of the chain
# used to re-discover this run's tree by; perf-local-metrics-win.ps1,
# perf-smoke-win.ps1 and ci.yml all resolve the same default now.
#
# D: first because the owner asked for it; the system drive is the fallback so
# a runner without a D: (or a locked-down box) still gets a SHORT root rather
# than falling back to the 66-char %TEMP% shape that cannot install at all.
function Get-DefaultInstallRoot {
  foreach ($drive in @("D:", $env:SystemDrive)) {
    if (-not $drive) { continue }
    if (Test-Path -LiteralPath ($drive + "\")) {
      return (Join-Path ($drive + "\ProgramData") "SD")
    }
  }
  # No usable drive probe at all: last resort, still short.
  return (Join-Path $env:SystemDrive "SD")
}

if (-not $InstallDir) {
  if ($env:SD_INSTALL_DIR) { $InstallDir = $env:SD_INSTALL_DIR }
  else { $InstallDir = Get-DefaultInstallRoot }
}
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

# A root that already holds a payload means this run would install OVER an
# existing tree. NSIS silently uninstalls the old copy first, so this is not
# fatal - but it IS the shape where a developer's own installation can be
# replaced by a gate run, so it is said out loud rather than left to the log.
#
# The pre-existing exe's fingerprint is REMEMBERED for the payload check
# below. With a fixed install root (D:\ProgramData\SD, reused between local
# runs) an installer that did nothing would otherwise find the PREVIOUS run's
# ScienceDiscovery.exe and read as "payload landed". A payload check must be
# about what THIS install wrote, so an exe that is byte-for-byte the
# pre-existing one (same path, length and last-write time) does not count.
# A reinstalled exe differs in last-write time whether the installer stamps
# the archive's build time or the write time: both move when the build does.
$existingExe = Get-ChildItem -LiteralPath $InstallDir -Recurse -Filter "ScienceDiscovery.exe" -ErrorAction SilentlyContinue |
  Select-Object -First 1
if ($existingExe) {
  Write-Host "perf-2-install-duration-win: WARNING - $InstallDir already holds an installation ($($existingExe.FullName)); NSIS will uninstall it first and this run replaces it"
}
function Get-ExeFingerprint($f) {
  if (-not $f) { return "" }
  return "$($f.FullName)|$($f.Length)|$($f.LastWriteTimeUtc.Ticks)"
}
$existingExeFingerprint = Get-ExeFingerprint $existingExe

Write-Host "perf-2-install-duration-win: installer $Installer"
Write-Host "perf-2-install-duration-win: target $InstallDir"

# --- window automation: drive the wizard --------------------------------------
# FindWindow("#32770", $null) does NOT work from PowerShell: $null marshals to
# an empty string, so it searches for a window titled "" and returns nothing
# while the real wizard is on screen. Enumerate by pid instead, which also
# cannot pick up another installer's window. Both facts were measured with
# find-wizard.ps1 against the probe installer.
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class SdWiz {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr h, int id);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  public struct RECT { public int L, T, R, B; }
  public const uint WM_LBUTTONDOWN = 0x0201;
  public const uint WM_LBUTTONUP = 0x0202;

  public static IntPtr TopDialog(uint wantPid) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      if (found != IntPtr.Zero) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid != wantPid) return true;
      if (!IsWindowVisible(h)) return true;
      var s = new StringBuilder(256); GetClassName(h, s, 256);
      if (s.ToString() != "#32770") return true;
      found = h; return false;
    }, IntPtr.Zero);
    return found;
  }

  // The SAME enumeration, but only a dialog that actually carries the ID=1
  // button -- i.e. a wizard page the driver can click, not a splash.
  //
  // WHY THIS EXISTS (measured 2026-12-15 against the v3 installer): the
  // installer opens a `#32770` titled "verifying installer: 90%" BEFORE the
  // license page, and that window has NO id=1 control at all (GetDlgItem
  // returns 0). Sampling every 250ms from launch:
  //
  //   t=1250ms  title='verifying installer: 90%'  id1=0              <- splash
  //   t=1750ms  title='ScienceDiscovery <install>' id1='I agree (&I)'  <- license page
  //             (the real titles are localized zh-CN; spelled out here in
  //             ASCII because this file must stay ASCII-only for PS 5.1)
  //
  // TopDialog returns the FIRST visible #32770, which during the first ~1.5s
  // is the splash. The old code then called GetDlgItem(hwnd, 1), got 0, and
  // broke out with "no ID=1 button on the wizard (step 1)" -- a message that
  // reads like the wizard has no Next button, when in fact the wizard had not
  // appeared yet. Every run failed this way and reported `hang`, so metric 2
  // could never be measured on a real install.
  public static IntPtr TopDialogWithNext(uint wantPid) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      if (found != IntPtr.Zero) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid != wantPid) return true;
      if (!IsWindowVisible(h)) return true;
      var s = new StringBuilder(256); GetClassName(h, s, 256);
      if (s.ToString() != "#32770") return true;
      if (GetDlgItem(h, 1) == IntPtr.Zero) return true;   // splash / progress, not a page
      found = h; return false;
    }, IntPtr.Zero);
    return found;
  }

  // A REAL mouse click on the button, not BM_CLICK.
  //
  // Measured 2026-12-15 against the v3 installer on the install-mode page
  // (id=1201 "all users" disabled, id=1202 "just me" enabled). Four click
  // strategies were tried and the full control fingerprint of the page was
  // compared after each one:
  //
  //   SetFocus(id=1) + BM_CLICK     no change
  //   BM_CLICK on id=1202, then id=1  no change
  //   WM_KEYDOWN/UP VK_RETURN        no change
  //   WM_LBUTTONDOWN + WM_LBUTTONUP  page changed, install started
  //                                  (files 1 -> 576 -> 14448, 695 MB)
  //
  // So BM_CLICK is delivered and the button IS enabled, but the wizard does
  // not treat BN_CLICKED as a page advance -- its navigation hangs off real
  // mouse messages. That is why the driver sat on a page whose Next button
  // read enabled=True for the full 12-click loop and then reported `hang`
  // with "no duration line at all": the install never ran.
  //
  // The coordinates are the client centre of the button itself, so this does
  // not depend on the screen position of the window or on the resolution.
  public static bool ClickButton(IntPtr btn) {
    if (btn == IntPtr.Zero) return false;
    RECT cr;
    if (!GetClientRect(btn, out cr)) return false;
    int cx = (cr.R - cr.L) / 2;
    int cy = (cr.B - cr.T) / 2;
    IntPtr lp = (IntPtr)((cy << 16) | (cx & 0xFFFF));
    PostMessage(btn, WM_LBUTTONDOWN, (IntPtr)1, lp);
    System.Threading.Thread.Sleep(120);
    PostMessage(btn, WM_LBUTTONUP, (IntPtr)0, lp);
    return true;
  }
}
"@

$BM_CLICK = 0x00F5

# A leftover installer from an earlier run stays alive and its window is
# indistinguishable by class, so every run kills strays by exe path first.
Get-CimInstance Win32_Process -Filter "Name = '$([System.IO.Path]::GetFileName($Installer))'" -ErrorAction SilentlyContinue |
  ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch { } }
Start-Sleep -Milliseconds 500

$sw = [System.Diagnostics.Stopwatch]::StartNew()
$swStartUtc = [DateTime]::UtcNow   # anchor for the timeout tree-kill filter
if ($wizardMode) {
  # /D=<dir> must be LAST and unquoted even with spaces - NSIS syntax. No /S:
  # a silent run fires no page callback, so neither end of the measured span
  # would exist.
  $proc = Start-Process -FilePath $Installer -ArgumentList "/D=$InstallDir" -PassThru
} else {
  # Upstream silent install: /S plus /D, timed to the installer process's exit.
  # Start-Process -Wait is not used: it has no deadline, so a hung installer
  # would block the job until timeout-minutes killed it and the hang verdict
  # could never fire.
  $proc = Start-Process -FilePath $Installer -ArgumentList "/S /D=$InstallDir" -PassThru
}

$timedOut = $false
$wizardError = $null
$hwnd = [IntPtr]::Zero
if ($wizardMode) {
# Page order measured on the real wizard: license/mode page -> directory page
# (the "Next" click that STARTS the measured span) -> install -> finish
# page. `Page custom SdCheckInstallDirLength` never displays (its leave
# callback never fired on the probe), so it adds no click.
for ($click = 1; $click -le 12; $click++) {
  if ($proc.HasExited) { break }
  if ($sw.ElapsedMilliseconds -ge $hangMs) { $timedOut = $true; break }

  # Re-resolve the dialog every step: the finish page is a NEW dialog on some
  # builds, and a stale hwnd makes every later GetDlgItem return zero.
  #
  # TopDialogWithNext, not TopDialog: the installer shows a "verifying
  # installer" splash that is also a #32770 but carries no id=1 control. Taking
  # the first #32770 meant the driver mistook that splash for a wizard page and
  # gave up before the license page appeared (see the method's comment).
  $hwnd = [IntPtr]::Zero
  for ($try = 0; $try -lt 60; $try++) {
    $hwnd = [SdWiz]::TopDialogWithNext([uint32]$proc.Id)
    if ($hwnd -ne [IntPtr]::Zero) { break }
    Start-Sleep -Milliseconds 250
  }
  if ($hwnd -eq [IntPtr]::Zero) {
    $wizardError = "wizard window not found (step $click)"
    break
  }

  $next = [SdWiz]::GetDlgItem($hwnd, 1)
  if ($next -eq [IntPtr]::Zero) {
    $wizardError = "no ID=1 button on the wizard (step $click)"
    break
  }
  if (-not [SdWiz]::IsWindowEnabled($next)) {
    # The install is running and the button is disabled: that is the span in
    # progress, not a failure. Wait for it rather than clicking through it.
    Start-Sleep -Milliseconds 500
    continue
  }
  [void][SdWiz]::SetForegroundWindow($hwnd)
  Start-Sleep -Milliseconds 200
  # A REAL mouse click (WM_LBUTTONDOWN + WM_LBUTTONUP at the button's own
  # client centre), posted asynchronously.
  #
  # Why not SendMessage: it is synchronous -- it does not return until the
  # button's handler finishes, and a wizard page handler that opens a modal
  # (the license page's "I agree" does) never finishes while the caller is
  # still inside the call. Measured 2026-12-15: SendMessage on the license
  # page hung the driver for the full 300000ms hang budget, so the run died
  # with the installer killed and only "install start" in the log.
  #
  # Why not BM_CLICK: on the license page a posted BM_CLICK DID advance the
  # wizard (id=1 went from "I agree" to "Next"), but on the install-mode page
  # it did not. See ClickButton's comment for the measured comparison -- the
  # driver sat on a page whose Next read enabled=True for all 12 clicks and
  # then reported `hang` with "no duration line at all", because the install
  # never started. A real mouse pair is what a person produces, so it is the
  # only shape that works on every page.
  if (-not [SdWiz]::ClickButton($next)) {
    $wizardError = "could not click the ID=1 button (step $click)"
    break
  }
  Start-Sleep -Milliseconds 1200
}

# Wait for the finish page's SHOW callback to write its line. The installer
# process does NOT exit at that point (runAfterFinish launches the app), so
# polling for exit would wait for the wrong thing; the log line is the signal.
#
# THE PARENT does not relaunch, AND ITS EXIT IS NOT THE END OF THE WORK. The
# stop condition used to be the parent's exit, which a measurement then
# contradicted: the parent exited with 29637 files in place, no same-named
# child survived, and the tail was two zero-byte files. So the clock does NOT
# stop at the parent's exit. The parent's exit IS the end of the work only
# in the sense that the copying is already done by then, and this script waits
# for the wizard tick instead of for the process.
#
# What defends the number, since no wait on a relaunched process exists: the
# payload check below (an installer that finished and wrote nothing measured
# nothing), plus the next nightly's `elapsed=` read against the regression
# line once a baseline exists. A relaunch would not be caught by an exit-code
# read either way - the run would stop at the parent's exit, the target would
# already hold files, the payload check would pass, and the sample would read
# ok with a duration that excludes the child's copying.
# WHERE THE LOG ACTUALLY IS. installer.nsh writes both spans into
# "$INSTDIR\logs\install-diagnostics.log" (customInit :235 and
# SdFinishPageShown :741), and SdFinishPageShown runs AFTER instFilesPre, so
# $INSTDIR there is the FINAL root: with a /D= root that does not contain the
# product name, that is <root>\ScienceDiscovery\logs, not <root>\logs.
#
# The old code read only <root>\logs, which is where customInit's "install
# start" line lands (customInit runs BEFORE the directory page, so $INSTDIR is
# still the un-appended root). A run whose root needed the append therefore
# found a log with no "wizard duration" in it and judged `hang` for a
# measurement that had in fact succeeded.
#
# Both are probed, and the one carrying "wizard duration" wins; the flat root
# is still read when it has the line (a root that already contains the product
# name needs no append). Nothing is guessed: a path only counts if the file
# exists there.
$logCandidates = @(
  (Join-Path $InstallDir "logs\install-diagnostics.log"),
  (Join-Path (Join-Path $InstallDir "ScienceDiscovery") "logs\install-diagnostics.log")
)
# The wait is on the wizard line, wherever it lands. The candidate that carries
# it becomes $logPath; with no line yet the flat root stays the default so the
# "no duration line at all" verdict below still names a real path.
$logPath = $logCandidates[0]
$deadlineMs = $hangMs - [int]$sw.ElapsedMilliseconds
if ($deadlineMs -lt 30000) { $deadlineMs = 30000 }
$deadline = (Get-Date).AddMilliseconds($deadlineMs)
while ((Get-Date) -lt $deadline) {
  $found = $null
  foreach ($cand in $logCandidates) {
    if (-not (Test-Path -LiteralPath $cand)) { continue }
    $tail = Get-Content -LiteralPath $cand -Tail 40 -ErrorAction SilentlyContinue
    if ($tail -and ($tail -join "`n") -match "wizard duration:") { $found = $cand; break }
  }
  if ($found) { $logPath = $found; break }
  if ($sw.ElapsedMilliseconds -ge $hangMs) { $timedOut = $true; break }
  Start-Sleep -Milliseconds 500
}
} else {
  # Upstream silent install: the clock ends when the installer process exits.
  # Measured (upstream): a /S install does not relaunch - the parent exited
  # with the payload in place and no same-named child survived.
  while ($sw.ElapsedMilliseconds -lt $hangMs) {
    $alive = $false
    try { $alive = -not $proc.HasExited } catch { }
    if (-not $alive) { break }
    Start-Sleep -Milliseconds 200
  }
  if ($sw.ElapsedMilliseconds -ge $hangMs) {
    # deadline: kill the whole TREE, not just the NSIS parent - the child
    # doing the copy survives a parent-only kill and races the D7 residue
    # step (files re-appearing inside the dir being swept).
    $timedOut = $true
    Write-Host "perf-2-install-duration-win: install not complete within ${hangMs}ms - killing the process tree and judging hang"
    try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
    Get-CimInstance Win32_Process -Filter "Name = '$([System.IO.Path]::GetFileName($Installer))'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CreationDate -and ($_.CreationDate.ToUniversalTime()) -gt $swStartUtc } |
      ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch { } }
  }
}

$sw.Stop()

# --- read the installer's OWN measurement ----------------------------------------
# WIZARD mode: this script's stopwatch is a DEADLINE GUARD only. The number
# reported is the one the installer wrote between its two page ticks, because
# that is the span a person measures and a stopwatch started here would fold
# in wizard dwell.
# SILENT mode (upstream): the number reported IS this script's stopwatch, from
# launch to the installer process's exit.
$wizardMs = $null
$onInitMs = $null
$silentMs = $null
if ($wizardMode) {
if (Test-Path -LiteralPath $logPath) {
  $text = Get-Content -LiteralPath $logPath -Raw -ErrorAction SilentlyContinue
  if ($text) {
    $starts = [regex]::Matches($text, "install start:")
    $section = if ($starts.Count -gt 0) { $text.Substring($starts[$starts.Count - 1].Index) } else { $text }
    $w = [regex]::Matches($section, "wizard duration:\s*(-?\d+)\s*ms")
    if ($w.Count -gt 0) { $wizardMs = [int]$w[$w.Count - 1].Groups[1].Value }
    $o = [regex]::Matches($section, "install duration:\s*(-?\d+)\s*ms")
    if ($o.Count -gt 0) { $onInitMs = [int]$o[$o.Count - 1].Groups[1].Value }
  }
}
} else {
  $silentMs = [int]$sw.ElapsedMilliseconds
}

# --- kill the tree: the finish page launches the app, which must not linger -----
try { if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } } catch { }
# A stray installer must be this RUN's, and only this run's. The name filter
# alone is not enough: a second CI job on the same runner, or a developer
# running the same build by hand, has the same file name and would be killed
# here. CreationDate narrows it to processes started after this script began,
# and the executable path narrows it further to the very file we launched --
# both are needed, because either one alone still matches an unrelated run.
Get-CimInstance Win32_Process -Filter "Name = '$([System.IO.Path]::GetFileName($Installer))'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CreationDate -and ($_.CreationDate.ToUniversalTime()) -gt $swStartUtc -and $_.ExecutablePath -and ($_.ExecutablePath -ieq $Installer) } |
  ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch { } }

# --- verify the payload landed ---------------------------------------------------
# An installer that "finished" but wrote NOTHING into the target measured
# nothing - a small elapsedMs must not read as green (the F1 shape: a gate
# that measured nothing must not report ok).
#
# "Any file at all" was the old test, and it is not a test: customInit creates
# <root>\logs\install-diagnostics.log BEFORE the install section runs, so a
# run that died at the directory page (the over-long-root MessageBox, a
# cancelled install) still leaves a file behind and read as "payload landed".
# What has to be on disk is the APPLICATION, so the exe is what is looked for,
# at either root spelling (the flat one, or under the appended product name).
$payloadOk = $false
$payloadExe = $null
if (Test-Path -LiteralPath $InstallDir) {
  # The FIRST exe that is not the pre-existing one (see $existingExeFingerprint):
  # with a reused fixed root the old tree's exe is still on disk after an
  # installer that wrote nothing, and it must not vouch for this run.
  $payloadExe = Get-ChildItem -LiteralPath $InstallDir -Recurse -Filter "ScienceDiscovery.exe" -File -ErrorAction SilentlyContinue |
    Where-Object { (Get-ExeFingerprint $_) -ne $existingExeFingerprint } |
    Select-Object -First 1
  if ($payloadExe) { $payloadOk = $true }
}
if (-not $payloadOk) {
  if ($existingExe) {
    Write-Host "perf-2-install-duration-win: the only ScienceDiscovery.exe under $InstallDir is the one that was there BEFORE this install - the install wrote no application (a reused install root must not vouch for a no-op install)"
  } else {
    Write-Host "perf-2-install-duration-win: no ScienceDiscovery.exe under $InstallDir - the install wrote no application (an installer log alone is not a payload)"
  }
}

# --- verdict ----------------------------------------------------------------------
$span = $null
$elapsedMs = $null
if ($wizardMode) {
if ($wizardMs -ne $null -and $wizardMs -gt 0) {
  $span = "wizard"
  $elapsedMs = $wizardMs
} elseif ($onInitMs -ne $null -and $onInitMs -gt 0) {
  # An install that predates the wizard ticks. Reported, and LABELLED: this is
  # the wizard-start -> extraction span, which folds in wizard dwell and stops
  # before the finish page. It is not metric 2 and must never be presented as it.
  $span = "onInit"
  $elapsedMs = $onInitMs
  Write-Host "perf-2-install-duration-win: this build wrote NO wizard duration line - reporting the .onInit span instead, which is a DIFFERENT quantity (it folds in wizard dwell and stops before the finish page)"
}
} else {
  $span = "silent"
  $elapsedMs = $silentMs
}

$exitCode = $null
try { $exitCode = $proc.ExitCode } catch { }
if ($timedOut) {
  Write-Host "perf-2-install-duration-win: install not complete within ${hangMs}ms - judging hang"
  $verdict = "hang"; $code = 1
} elseif ($wizardMode -and $wizardError) {
  Write-Host "perf-2-install-duration-win: $wizardError - the wizard was never driven, so nothing was measured; judging as hang"
  $verdict = "hang"; $code = 1
} elseif (-not $payloadOk) {
  Write-Host "perf-2-install-duration-win: install dir holds no payload ($InstallDir) - the install did nothing; judging as hang"
  $verdict = "hang"; $code = 1
} elseif (-not $wizardMode -and $exitCode -ne $null -and $exitCode -ne 0) {
  # Upstream silent install: a nonzero exit that still left a (partial) payload
  # is a failed install, not a duration sample.
  Write-Host "perf-2-install-duration-win: installer exited $exitCode - judging as hang (the install FAILED)"
  $verdict = "hang"; $code = 1
} elseif ($elapsedMs -eq $null) {
  Write-Host "perf-2-install-duration-win: the installer wrote no duration line at all - nothing was measured; judging as hang"
  $verdict = "hang"; $code = 1
} elseif ($span -eq "onInit") {
  # Measured, but not metric 2. A gate that judges a different span would fail
  # the build on a quantity nobody watches, so this is reported and not judged.
  $verdict = "not-judged"; $code = 0
} elseif ($elapsedMs -ge $hangMs) {
  $verdict = "hang"; $code = 1
} elseif ($baselineMs -gt 0 -and $elapsedMs -gt [int]($baselineMs * $tolerance)) {
  $verdict = "regression"; $code = 0
} else {
  # With no baseline this is the honest verdict: measured, within the hang
  # line, and not compared against anything.
  $verdict = "ok"; $code = 0
}

# --- emit the timeline line + JSON ------------------------------------------------
$iso = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
if (-not $wizardMode) {
  # Upstream's marker name, so the reader keeps parsing the silent sample.
  Write-Output "$iso [perf] install-nsis elapsed=${elapsedMs}ms"
} elseif ($elapsedMs -eq $null) {
  Write-Output "$iso [perf] install-wizard elapsed=none span=none"
} else {
  Write-Output "$iso [perf] install-wizard elapsed=${elapsedMs}ms span=$span"
}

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
      # The component names the quantity that was timed, so the report and the
      # install-duration trend never put two different spans on one axis. The
      # wizard branch drives the installer's own page ticks (the DEFAULT for
      # every package, Q3); the silent branch (/S, explicit opt-in via -Silent
      # or SD_INSTALL_MODE=silent) is upstream's stopwatch, which upstream
      # already names `install-nsis` on the timeline line above.
      component   = if ($wizardMode) { "install-wizard" } else { "install-nsis" }
      durationMs  = $elapsedMs
      verdict     = $verdict
      budget      = $hangMs
      sessionKind = "install"
      # The span rides in the row so the report can say which quantity it read
      # instead of printing a number whose meaning depends on which build
      # wrote it.
      span        = $span
      baselineMs  = $baselineMs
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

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
# ROUNDS: round 1 = first session (fresh copy + fresh dataDir + one real
# chat). Round 2 relaunches the same exe on the same dataDir (warm
# session, bootstrap short-circuits) with NO chat - the no-chat exemption
# covers its (5) rows. SD_SMOKE_ROUNDS=1 keeps single-round behaviour.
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
#   SD_SMOKE_SKIP_LOCK=1  bypass the single-instance preflight (mock runs)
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
function Step([string]$Message) { Write-Host "`n[perf-smoke-win] $Message" -ForegroundColor Cyan }

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$AppRoot = Split-Path -Parent $ScriptDir
$Gate = Join-Path $ScriptDir "perf-gate.mjs"

# --- resolve the exe --------------------------------------------------------------
if (-not $ExePath) {
  # the install gate's throwaway (newest %TEMP%\sd-install-gate.*) first -
  # the one-click chain calls the smoke right after installing
  $gates = Get-ChildItem -Path $env:TEMP -Directory -Filter "sd-install-gate.*" -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending
  if ($gates) {
    $exe = Get-ChildItem -Path $gates[0].FullName -Recurse -Filter "ScienceDiscovery.exe" -ErrorAction SilentlyContinue |
      Select-Object -First 1
    if ($exe) { $ExePath = $exe.FullName }
  }
}
if (-not $ExePath) {
  $rel = Get-ChildItem -Path (Join-Path $AppRoot "release") -Filter "ScienceDiscovery.exe" -Recurse -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($rel) { $ExePath = $rel.FullName }
}
if (-not $ExePath) { Die "no ScienceDiscovery.exe found - pass -ExePath (or run the install gate first)" 2 }
if (-not (Test-Path $ExePath)) { Die "exe not found: $ExePath" 2 }
Step "smoke target: $ExePath"

# --- rail 3: single-instance preflight --------------------------------------------
if ($env:SD_SMOKE_SKIP_LOCK -ne "1") {
  $running = Get-Process -Name "ScienceDiscovery" -ErrorAction SilentlyContinue
  if ($running) {
    Die "a ScienceDiscovery instance is already running (pid $($running[0].Id)) - quit it first" 2
  }
}

# --- throwaway dirs ---------------------------------------------------------------
$Keep = if ($env:SD_SMOKE_KEEP) { $env:SD_SMOKE_KEEP } else { "0" }
$SmokeDir = Join-Path $env:TEMP ("sd-perf-smoke." + [guid]::NewGuid().ToString("N").Substring(0, 8))
# SD_SMOKE_DATA_DIR: reuse an already-warmed data dir instead of the throwaway
# one. The first launch of a fresh data dir pays the JiuwenSwarm instance cold
# init (a few minutes on a cold machine); that cost is provisioning, not the
# startup path these budgets judge, and it makes every run a cold run. Point
# this at a warm dir to measure the steady-state path. Off by default so CI
# keeps the first-run shape.
if ($env:SD_SMOKE_DATA_DIR) {
  $DataDir = $env:SD_SMOKE_DATA_DIR
  New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
} else {
  $DataDir = Join-Path $SmokeDir "data"
}
$AppDir = Join-Path $SmokeDir "App"
New-Item -ItemType Directory -Force -Path $AppDir | Out-Null

# --- state the cleanup needs ------------------------------------------------------
$script:AppProc = $null
$script:MockProc = $null
$script:HyperbotProc = $null
$script:HyperbotEnvKeys = @()
$script:Backups = @()   # @{ UserData; Backup } pairs - restore first, wipe second
$script:JudgeLogPath = $null
$script:SseLogPath = $null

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

function Start-HyperbotFixture([string]$InstallRoot) {
  if ($env:SD_SMOKE_HYPERBOT -eq "0") {
    Write-Host "[perf-smoke-win] SD_SMOKE_HYPERBOT=0 - skipping Hyperbot stub"
    return
  }
  if ($env:SCIENCE_AGENT_HYPERBOT_URL) {
    Write-Host "[perf-smoke-win] SCIENCE_AGENT_HYPERBOT_URL already set - using the operator's Hyperbot"
    return
  }
  if (-not (Test-HyperbotPackage $InstallRoot)) {
    Write-Host "[perf-smoke-win] package is not hyperbot - no Hyperbot stub"
    return
  }
  if (Test-Path -LiteralPath (Join-Path $InstallRoot "resources\backend\hyperbot\bin\node.exe")) {
    Write-Host "[perf-smoke-win] Using the bundled Hyperbot runtime"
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
}

function Cleanup {
  # Evidence first (Die may already have copied; success path relies on this
  # before the throwaway wipe). Then app -> model mock -> hyperbot stub ->
  # clear injected env -> wizard restore -> wipe.
  try { Preserve-Evidence } catch {}
  if ($script:AppProc) { Kill-AppTree $script:AppProc }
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
  if ($Keep -eq "1") {
    Write-Host "[perf-smoke-win] KEEP=1 - kept for debugging: $SmokeDir"
  } else {
    Remove-Item -Recurse -Force $SmokeDir -ErrorAction SilentlyContinue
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
    $seed = @{
      step = "done"
      dataDir = $DataDir
      completedAt = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
    } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($existing, $seed, $script:utf8NoBom)
  }
  Step "wizard state seeded (step=done, dataDir=$DataDir, real APPDATA, backups taken)"

  # --- fresh copy of the install (first-launch shape) ----------------------------------
  Step "copying install -> $AppDir"
  $installRoot = Split-Path -Parent $ExePath   # exe sits at the NSIS root
  $targetRoot = Join-Path $AppDir (Split-Path -Leaf $installRoot)
  $copyTimer = [System.Diagnostics.Stopwatch]::StartNew()
  if ($env:GITHUB_ACTIONS -eq "true") {
    # Keep the fresh install clone, including empty directories and links.
    # Robocopy returns 1 for a successful initial copy, even under pwsh 7.
    $copyExit = & {
      $PSNativeCommandUseErrorActionPreference = $false
      & "$env:SystemRoot\System32\robocopy.exe" $installRoot $targetRoot /E /COPY:DAT /DCOPY:DA /SL /SJ /MT:8 /R:0 /W:0 /NFL /NDL /NJH /NJS /NP | Out-Host
      $LASTEXITCODE
    }
    if ($copyExit -ge 8) { Die "could not clone the install for startup smoke (robocopy exit $copyExit)" 2 }
  } else {
    Copy-Item -Recurse -Force $installRoot $targetRoot
  }
  Step "install copy completed in $($copyTimer.ElapsedMilliseconds) ms"
  $Bin = Join-Path $targetRoot "ScienceDiscovery.exe"
  if (-not (Test-Path $Bin)) { Die "copied install lost its exe at $Bin" 2 }

  # Hyperbot packages need an external headless service before the stack
  # starts - inject SCIENCE_AGENT_HYPERBOT_* into this process so Start-Process
  # inherits them into Electron -> spawnStack -> API.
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

  $timeoutMs = 300000
  if ($env:SD_SMOKE_TIMEOUT_MS) {
    $t = 0
    if ([int]::TryParse($env:SD_SMOKE_TIMEOUT_MS, [ref]$t) -and $t -gt 0) { $timeoutMs = $t }
  }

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
    $sseLog = Join-Path $SmokeDir "first-chat-sse.log"
    $script:SseLogPath = $sseLog
    # SSE streaming: Invoke-WebRequest buffers by default - use a raw
    # HttpClient with ReadAsStream + StreamReader to drain as it arrives
    # (the terminal status event is the done signal; the mock closes fast,
    # but a stalled stream must still hit the budget and fall through).
    # PS 5.1: HttpClient.Timeout does NOT cut a stalled ReadAsStream under
    #    ResponseHeadersRead - a CancellationTokenSource is the real bound.
    Add-Type -AssemblyName System.Net.Http
    $client = New-Object System.Net.Http.HttpClient
    $cts = New-Object System.Threading.CancellationTokenSource
    $null = $cts.CancelAfter([TimeSpan]::FromSeconds($budgetS))
    $req = New-Object System.Net.Http.HttpRequestMessage("POST", "$origin/api/sessions/$sessionId/messages")
    $req.Headers.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", $token)
    $req.Content = New-Object System.Net.Http.StringContent('{"content":"smoke first chat"}', [Text.Encoding]::UTF8, "application/json")
    try {
      $resp = $client.SendAsync($req, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead, $cts.Token).GetAwaiter().GetResult()
      $stream = $resp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
      $sr = New-Object System.IO.StreamReader($stream)
      $sb = New-Object System.Text.StringBuilder
      $deadline2 = [DateTime]::UtcNow.AddSeconds($budgetS)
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
    if ($script:MockProc -and -not $script:MockProc.HasExited) {
      cmd /c "taskkill /PID $($script:MockProc.Id) /T /F 2>nul" | Out-Null
      Start-Sleep -Seconds 1
      try { if (-not $script:MockProc.HasExited) { Stop-Process -Id $script:MockProc.Id -Force -ErrorAction SilentlyContinue } } catch {}
    }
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
      Write-Host "[perf-smoke-win] first chat run reached a FAILED/CANCELLED/INTERRUPTED terminal status (sse log: $sseLog) - the 5 chain broke mid-run, not a segment hang"
      return $false
    }
    if ($doneFrame.Count -eq 0) {
      Write-Host "[perf-smoke-win] first chat run never reached a terminal status within the chat budget (${budgetS}s, sse log: $sseLog) - the run stalled"
      return $false
    }
    Write-Host "[perf-smoke-win] first chat drained (budget ${budgetS}s, sse log: $sseLog)"
    return $true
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
    $warmupBudget = -1
    $null = [int]::TryParse([string]$warmupRaw, [ref]$warmupBudget)
    if ($warmupBudget -lt 0) {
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

  switch ($state) {
    "ready" {
      # F14: settle while the warmup the gate judges is still in flight.
      $null = Settle-Warmup "AGENT-READY seen"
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
      Kill-AppTree $script:AppProc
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
  $deltaMain = Get-LogDelta $LogPath $LogOffset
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
    switch ($r2State) {
      "ready" {
        # The same settle as round 1 (see Settle-Warmup): the warm session
        # emits AGENT-READY and starts its own fire-and-forget warmup, so
        # killing here truncated the pair and made the warm round's
        # warmup-done a guaranteed HANG.
        $null = Settle-Warmup "round 2: AGENT-READY seen"
        Step "round 2: AGENT-READY seen - terminating"
      }
      "exited" { Step "round 2: app exited early - the delta still reaches the gate" }
      "stack-exited" { Step "round 2: backend stack exited early - the delta still reaches the gate" }
      default { Step "round 2: no AGENT-READY within ${timeoutMs}ms - judging the log" }
    }
    Kill-AppTree $script:AppProc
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
    $pathsJson = @{ appCopy = $targetRoot; dataDir = $DataDir; smokeDir = $SmokeDir } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText((Join-Path $env:SD_PERF_JSON_DIR "smoke-paths.json"), $pathsJson, $script:utf8NoBom)
  }

  # --- judge -----------------------------------------------------------------------------
  Step "judging $JudgeLog (gate args: $(if ($GateArgs) { $GateArgs -join ' ' } else { 'none' }))"
  # direct invocation, array arguments - the gate's own exit code passes
  # through untouched (0/1/3 are its verdicts). A cmd /c string would need
  # quote-escaping for paths with spaces; node + args array needs none.
  $gateLog = & node $Gate $JudgeLog @GateArgs 2>&1
  $gateLog | Write-Host
  exit $LASTEXITCODE
} finally {
  Cleanup
}

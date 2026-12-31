; Installer presentation: plain release form —
; stock welcome page (no MUI_WELCOMEPAGE_TEXT essay), stock InstFiles page
; (stock localized "installing" text), details view collapsed, no closing
; banner. The single visible progress run is the ② main extraction (0→100%,
; Nnis7z-driven — see patches/app-builder-lib@26.15.3.patch).
;
; Clean-uninstall options:
;   (a) uninstall-time dialog offers "also delete user data" — silent (/S)
;       uninstalls KEEP everything (/SD IDNO) so automation can never wipe it;
;   (b) the three data locations are removed long-path-safe (robocopy /MIR
;       from an empty dir) because NSIS RMDir cannot delete >260-char trees
;       (deep document trees once broke the uninstaller);
;   (c) desktop/start-menu shortcuts are always taken down (the stock
;       cleanup once left them behind);
;   (d) install time self-heals a ghost uninstall registry key (uninstaller
;       file missing) — electron-builder's built-in old-version handshake
;       once hung the installer for 15 minutes on exactly that;
;   (e) the shell mirrors the wizard's chosen data dir into
;       %APPDATA%\sd-shell\data-dir.txt (wizard-state.ts) so the uninstaller
;       can offer to remove custom locations. Keep "sd-shell" here in sync
;       with package.json name (Electron userData) and the
;       $LOCALAPPDATA\ScienceDiscovery fallback with the packaged default.
;
; NSIS constraint (learned the hard way, EB_EXIT=1): this file is included at
; the TOP LEVEL of the generated script — runtime instructions (ReadRegStr,
; MessageBox, DetailPrint) are only valid inside Section/Function, so ALL
; logic must live inside macros that electron-builder expands inside
; .onInit (customInit) or the install section (customInstall).
; customUnInstall is expanded inside the uninstall section.
;
; Syntax-check this file in seconds (not a 20-minute full package build):
;   wrap it in a minimal .nsi stub that !includes this file, then run
;   makensis /INPUTCHARSET UTF8 on that stub

!include "LogicLib.nsh"
!include "FileFunc.nsh"

!ifndef BUILD_UNINSTALLER
  Var sdArchiveWriteStart
  Var sdArchiveExtractStart
  Var sdArchiveExtractEnd
  Var sdArchiveExtractFallback

  !macro sdRecordInstallTick TARGET
    System::Call 'kernel32::GetTickCount64() l .s'
    Pop ${TARGET}
  !macroend
!endif

; MUI_WELCOMEPAGE_TEXT removed — the MUI2 language-file default welcome
; text is the release form.

; Custom uninstaller welcome
; text — kept even though the installer-side welcome essay is gone: it
; explains the "keep user data by default" semantics for the
; checkbox page that follows.
!define MUI_UNWELCOMEPAGE_TEXT "将从您的计算机移除 ScienceDiscovery。$\r$\n$\r$\n默认保留用户数据（界面设置、运行环境与密钥、智能体实例数据）；若在前一页勾选了「同时删除用户数据」，则会一并删除。$\r$\n$\r$\n单击 [下一步(N)] 继续。"

!macro preInit
  ; Keep SetDetailsView show — it changes the
  ; InstFiles page layout so the NSIS runtime does NOT re-inflate the
  ; zero-sized progress bar during File instructions; without it the bar
  ; leaks in phase ① (proven in the field). The details list is
  ; harmless because SetDetailsPrint listonly only emits phase headers, and
  ; those are kept collapsed.
  SetDetailsView show
!macroend

!macro customInit
  ; ---------------------------------------------------------------------------
  ; [Issue #2546 ④] Per-machine UPDATE keeps its scope without a wizard page.
  ;
  ; The stock flow elevates per-machine installs in two places only:
  ;   - the install-mode page's Leave callback (multiUserUi.nsh), which is
  ;     now SKIPPED on ${isUpdated} (patched assistedInstaller.nsh), and
  ;   - the silent section path in installer.nsi (${Silent} && per-machine).
  ; A visible update of a per-machine install (electron-updater passes
  ; --updated --force-run, no /S) runs neither, so extracting to Program
  ; Files would fail with access denied. Elevate here, in .onInit, before
  ; any page or section runs, with the same UAC::_ call the stock flow uses.
  ; The elevated child re-runs .onInit as an inner admin instance: it passes
  ; initMultiUser's UAC_IsInnerInstance guard, resolves the same per-machine
  ; scope from HKLM, and skips this block (${UAC_IsAdmin} is true there).
  ; Per-user updates never enter (installMode is CurrentUser) and never see
  ; an elevation prompt.
  ; ---------------------------------------------------------------------------
  ${If} ${isUpdated}
  ${AndIf} $installMode == "all"
  ${AndIfNot} ${UAC_IsAdmin}
    DetailPrint "update: per-machine install without admin rights — elevating"
    !insertmacro UAC_RunElevated
    ${If} $0 == 0
      ${If} $1 == 1
        ; outer wrapper: the elevated child did the install (exit code $2)
        DetailPrint "update: elevated installer finished (exit $2)"
        Quit
      ${ElseIf} $1 == 3
        MessageBox mb_IconStop|mb_TopMost|mb_SetForeground "Unable to elevate this update, error $0"
        SetErrorLevel 1
        Quit
      ${ElseIf} $1 == 2
        ; already running elevated — continue below
      ${Else}
        ; $1 == 0: UAC not supported on this OS — cannot write Program Files
        MessageBox mb_IconStop|mb_TopMost|mb_SetForeground "Unable to elevate this update, error $0"
        SetErrorLevel 1
        Quit
      ${EndIf}
    ${ElseIf} $0 == 1223
      DetailPrint "update: elevation was cancelled by the user"
      SetErrorLevel 1
      Quit
    ${Else}
      MessageBox mb_IconStop|mb_TopMost|mb_SetForeground "Unable to elevate this update, error $0"
      SetErrorLevel 1
      Quit
    ${EndIf}
  ${EndIf}

  !ifndef BUILD_UNINSTALLER
    ; Default-initialize archive timing globals so standalone syntax checks
    ; (without app-builder-lib's installSection.nsh) see them as set and
    ; avoid NSIS warning 6001.
    StrCpy $sdArchiveWriteStart ""
    StrCpy $sdArchiveExtractStart ""
    StrCpy $sdArchiveExtractEnd ""
    StrCpy $sdArchiveExtractFallback "0"
  !endif

  ; ---------------------------------------------------------------------------
  ; [SD-PERF-②] Install wall clock — the START tick.
  ;
  ; The six watched metrics include the silent install's duration, and until
  ; now nothing in a real install could measure it. Two attempts failed, both
  ; for reasons worth keeping on record:
  ;
  ;   - The GetTime stamps in the two marker lines are SECOND-resolution, and
  ;     the tail's probes make the "end" stamp drift by tens of seconds
  ;     (install-diagnostics.log mtime ran 50s ahead of its own stamps in the
  ;     15th package). A second-resolution difference of a ~60s install is a
  ;     coin flip.
  ;   - Deriving it from the log file's birthtime→mtime does not work either.
  ;     Measured: an install into a fresh directory took 65.7s but its log's
  ;     birth→mtime read 0.5s, because an OVERWRITE install appends to the
  ;     PREVIOUS install's file and inherits its birthtime. Printing a number
  ;     that is wrong by 60s is worse than printing nothing.
  ;
  ; So the installer times itself, in milliseconds, with GetTickCount64.
  ;
  ; WHY THE TICK RIDES A $PLUGINSDIR FILE INSTEAD OF A VARIABLE. The obvious
  ; carrier is a `Var`, and it does not compile: installer.nsi puts .onInit at
  ; line 49 and includes this file at line 122 (inside the install Section), so
  ; a variable declared here is declared AFTER the code that would read it —
  ; makensis rejects the reference with `StrCpy $(user_var: output)`. Registers
  ; do survive .onInit→section, but ~10 template macros in between rewrite
  ; $R0-$R5, so a register would need its own proof of survival. A side file
  ; under $PLUGINSDIR needs no such proof: the sentinel and both warmup PS1s
  ; already rely on $PLUGINSDIR surviving from .onInit to the section, and a
  ; read-back across BOTH InitPluginsDir calls was measured to return the exact
  ; tick (start=151434906, end=151436109, delta=1203 against a Sleep 1200).
  ;
  ; THE FILE CARRIES NO TRAILING NEWLINE: FileRead is what reads it back, and a
  ; newline would have to be stripped before IntOp.
  ;
  ; THE `.r0` REGISTER IS THE ONLY OUTPUT FORM THAT WORKS (measured: `q .r0`
  ; and `i .r6` both return an empty string), so this block deliberately sits
  ; at the TOP of customInit, before the first ReadRegStr into $0 — anywhere
  ; later and it would silently clobber a register the code below still needs.
  ;
  ; InitPluginsDir IS REQUIRED HERE, and it is called at the top rather than
  ; reusing the W34 block's call below: measured, $PLUGINSDIR is EMPTY until
  ; InitPluginsDir runs (before=[] vs after=[C:\...\nsz7FB4.tmp]), so a FileOpen
  ; issued before it writes to the bare path "\sd-install-tick.txt". The call is
  ; idempotent — two calls return the same directory — so adding one here does
  ; not disturb the W34 staging below or installSection.nsh:3's own call.
  InitPluginsDir
  System::Call 'kernel32::GetTickCount64() i .r0'
  ClearErrors
  FileOpen $9 "$PLUGINSDIR\sd-install-tick.txt" w
  ${IfNot} ${Errors}
    FileWrite $9 "$0"
    FileClose $9
  ${EndIf}

  ; ---------------------------------------------------------------------------
  ; SIZEOPT W6 / design D11 S1' — shorten the default install root
  ; (owner decision, 2026-11-04).
  ;
  ; electron-builder's default per-user root is %LOCALAPPDATA%\Programs\<productName>
  ; (verified: app-builder-lib templates/nsis/multiUser.nsh:21-47, macro
  ;   setInstallModePerUser → StrCpy $0 "$LocalAppData\Programs").
  ; With the payload's measured maxRel=192 (assemble-backend A5) that root is
  ; 69 chars at a 20-char username → maxAbs = 69+1+192 = 262 > 259, i.e. it
  ; BREACHES MAX_PATH for any long username (problems W6). Dropping the
  ; intermediate "Programs" level is what buys the margin back.
  ;
  ; The root name carries an "App" suffix on purpose (problems W16). The bare
  ; %LOCALAPPDATA%\ScienceDiscovery is ALREADY the default data directory
  ; (wizard-data-dir.ts:22 defaultDataDir), and the uninstall tail deletes
  ; $INSTDIR unconditionally (customUnInstall below) — a user who accepted the
  ; wizard default would have had dataDir == $INSTDIR, so uninstalling without
  ; ticking "also delete user data" would still have taken envs/, secrets/
  ; (model keys) and every session with it, contradicting the promise this
  ; file makes at MUI_UNWELCOMEPAGE_TEXT. Measured budget for the two names:
  ;   ScienceDiscovery      rootLen 60  maxAbs 253  margin 6  == dataDir  ← W16
  ;   ScienceDiscoveryApp   rootLen 63  maxAbs 256  margin 3  distinct    ← this
  ; (node:path, maxRel=192 from A5, 20-char username = the Windows cap;
  ;  SD_INSTALL_ROOT_MAX=66 below; assemble-backend DEFAULT_ROOT_LEN must stay
  ;  in step with this rootLen.)
  ;
  ; The name must CONTAIN "ScienceDiscovery": assistedInstaller.nsh:33-38
  ; (instFilesPre) appends "\<APP_FILENAME>" whenever $INSTDIR does not
  ; already contain it, so a short name like "SD" would be re-expanded to
  ; SD\ScienceDiscovery and the budget above would be measuring the wrong
  ; string.
  ;
  ; Why not C:\ProgramData (owner proposed it): measured ACLs are
  ;   C:\ProgramData           BUILTIN\Users:(CI)(WD,AD,WEA,WA)  ← create only
  ;     └ <new subdir>          <creator>:(I)(F)                  ← creator owner full
  ;                             BUILTIN\Users:(I)(OI)(CI)(RX)     ← other users read+exec
  ; This product MUST write inside the install directory at runtime
  ; (CreateDirectory "$INSTDIR\logs" below this macro, main.ts:64 shell.log into
  ; <install>\logs, bootstrap.ts:407 fixVenvHome rewriting the payload's
  ; pyvenv.cfg) → after user A installs, user B logging in is functionally
  ; broken for lack of write permission. A per-user root is one copy per user
  ; with the creator as owner, so the problem does not arise.
  ;
  ; Reinstall does not migrate — and this is the part that has to be true in
  ; the code, not only in the comment (problems W17).
  ;
  ; Read the key electron-builder WRITES. InstallLocation is written exactly
  ; once in app-builder-lib 26.15.3, at templates/nsis/include/installer.nsh:104,
  ; and it goes to ${INSTALL_REGISTRY_KEY}; ${UNINSTALL_REGISTRY_KEY} carries
  ; DisplayName / UninstallString / DisplayVersion / DisplayIcon / Publisher and
  ; never InstallLocation (same file, :119-153). Reading the uninstall key
  ; therefore always yielded "", the ${If} always took the fallback, and every
  ; upgrade silently moved the user to the new default root — the opposite of
  ; what the comment above it claimed. multiUser.nsh:26 reads the install key
  ; too, which is the tell.
  ;
  ; Two guards, because "no prior install" is not the same as "the user did not
  ; pick a directory". initMultiUser runs first (installer.nsi:77, before
  ; customInit at :79-80) and leaves one of three things in $INSTDIR:
  ;   a. an existing InstallLocation from HKCU          → keep it (upgrade)
  ;   b. a /D= target, applied last at multiUser.nsh:50-54 → keep it (silent
  ;      install / enterprise deployment; /D= is NOT written to the registry,
  ;      so guard (a) alone still clobbers it)
  ;   c. the electron-builder default, whose "Programs" level is what breaches
  ;      MAX_PATH → this is the only case the override exists for.
  ;
  ; Register: $R3. customInit already uses $0-$9 and $R0/$R1/$R2/$R4/$R5/$R9.
  ; $R8/$R9 are additionally unusable as GetDParameter's outVar: that macro
  ; writes the result and only THEN pops its five saved registers back over it
  ; (multiUser.nsh:105-137), so an outVar of $R9 is overwritten by its own
  ; cleanup. GetDParameter is safe to insert here because initMultiUser already
  ; inserts it two lines earlier in this same .onInit.
  ReadRegStr $R3 SHCTX "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ${If} $R3 == ""
    !insertmacro GetDParameter $R3
    ${If} $R3 == ""
      StrCpy $INSTDIR "$LOCALAPPDATA\ScienceDiscoveryApp"
      DetailPrint "install root: no prior install and no /D= — using $INSTDIR"
    ${Else}
      DetailPrint "install root: keeping $INSTDIR from the /D= switch"
    ${EndIf}
  ${Else}
    DetailPrint "install root: keeping $INSTDIR from the previous install ($R3)"
  ${EndIf}

  ; Update install over an existing one: electron-builder silently uninstalls
  ; the old copy first. A pre-removal announcement MessageBox
  ; existed here but was removed — in the field
  ; it caused more confusion than it solved (multiple installer instances /
  ; stacked dialogs led users to misread which build they were looking at).
  ; The welcome-page text + the unified progress bar + the per-phase window
  ; titles already carry the "this is an update, data is preserved" story.
  ; The registry read below stays: it feeds the install-diagnostics marker.
  ReadRegStr $0 SHCTX "${UNINSTALL_REGISTRY_KEY}" "UninstallString"

  ; Installer diagnostics — the first-run chain has
  ; startup-diagnostics.log; the installer had NOTHING (two field installs
  ; once stuck with no way to tell which phase died). "start" is written at
  ; .onInit and records whether the risky built-in old-version removal is
  ; about to run; "end" is written at the install-section tail. A stuck
  ; install self-reports its last completed phase.
  ;
  ; Install-time markers moved from
  ; %APPDATA%\sd-shell to $INSTDIR\logs — the same folder the shell writes
  ; shell.log into (main.ts shellLogDir), so one folder answers "where are the
  ; install logs". Known edges, accepted as-is:
  ;   - .onInit runs BEFORE the directory page, so $INSTDIR here is the
  ;     default location; a user who changes the folder in the wizard
  ;     leaves the "start" line in the default location and the "end" line in
  ;     the final one (both still exist, just in two files).
  ;   - an update install runs the old uninstaller first, which deletes the
  ;     old $INSTDIR\logs — install diagnostics reset on every update.
  ; Uninstall-time markers (below) STAY in %APPDATA\sd-shell: the uninstall
  ; flow deletes $INSTDIR itself (customUnInstall sweep + the main section's
  ; fastRemoveDir), so a marker written there would not survive the very
  ; uninstall it is diagnosing.
  StrCpy $8 "no"
  ${If} $0 != ""
    StrCpy $8 "yes"
  ${EndIf}
  CreateDirectory "$INSTDIR\logs"
  ; [W38-3] Bounded rotation for install-diagnostics.log. The stock flow
  ; wiped $INSTDIR\logs on every update (the old-version uninstaller ran
  ; first), which was an implicit reset. With the W38 same-root inplace
  ; upgrade the logs dir SURVIVES upgrades (W38 pre-cleans only
  ; $INSTDIR\resources — logs is a sibling), so the file would grow
  ; unboundedly across versions. Rotate before opening: keep exactly one
  ; previous generation (.1). Rename on a missing target is a no-op error
  ; we swallow (ClearErrors right after), same fail-open discipline as the
  ; log writes themselves.
  IfFileExists "$INSTDIR\logs\install-diagnostics.log" 0 +3
    Delete "$INSTDIR\logs\install-diagnostics.log.1"
    Rename "$INSTDIR\logs\install-diagnostics.log" "$INSTDIR\logs\install-diagnostics.log.1"
  ClearErrors
  FileOpen $9 "$INSTDIR\logs\install-diagnostics.log" a
  FileSeek $9 0 END
  ${IfNot} ${Errors}
    ${GetTime} "" "L" $1 $2 $3 $4 $5 $6 $7
    FileWrite $9 "[$3-$2-$1 $5:$6:$7] install start: old-install-present=$8$\r$\n"
    FileClose $9
  ${EndIf}

  ; Self-heal a ghost uninstall registry key. When the recorded
  ; uninstaller no longer exists on disk (install dir moved or wiped —
  ; seen in the field with a ghost D:\ProgramData install), drop the key so
  ; electron-builder's built-in old-version handshake cannot stall on it.
  ReadRegStr $R0 SHCTX "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
  ${If} $R0 != ""
    ; Extract the uninstaller path: quoted form "C:\...\Uninstall.exe" /flags
    ; (stop at the closing quote), unquoted form stops at the first space.
    StrCpy $R1 ""
    StrCpy $R2 0
    StrCpy $R5 " "
    StrCpy $R4 $R0 1
    ${If} $R4 == '"'
      StrCpy $R2 1
      StrCpy $R5 '"'
    ${EndIf}
    scan_data_dir:
      StrCpy $R4 $R0 1 $R2
      StrCmp $R4 "" scan_done
      StrCmp $R4 $R5 scan_done
      StrCpy $R1 "$R1$R4"
      IntOp $R2 $R2 + 1
      Goto scan_data_dir
    scan_done:
    ${If} $R1 != ""
    ${AndIfNot} ${FileExists} "$R1"
      DeleteRegKey SHCTX "${UNINSTALL_REGISTRY_KEY}"
      DetailPrint "ghost uninstall registry key removed (uninstaller missing: $R1)"
    ${EndIf}
  ${EndIf}

  ; -------------------------------------------------------------------------
  ; [W34-③] Stage the Defender prewarm sentinel PS1 to $PLUGINSDIR and start
  ; it detached — here, in .onInit, BEFORE extraction begins.
  ;
  ; The 14th package's real-user first start measured 27s between
  ; Start-Process and the Electron main process's creation: Defender's
  ; synchronous image scan of the freshly-installed 195MB ScienceDiscovery.exe
  ; inside CreateProcess — app code never ran during it, so no in-app splash
  ; can cover it. The sentinel watches the install directory via %TEMP%
  ; markers (.onVerifyInstDir writes dir.txt the moment the directory page
  ; has a usable $INSTDIR); the moment the main exe is fully written it fires
  ; the exe in ELECTRON_RUN_AS_NODE mode with stdin from NUL, paying the scan
  ; inside the remaining extraction window (the exe is written early in the
  ; solid archive's unpack order). customInstall's tail keeps its own
  ; background probes as the fail-open fallback when the sentinel could not
  ; run (no PowerShell, marker lost, machine too slow).
  ;
  ; WHY STAGING USES A `File` INSTRUCTION: the PS1 is a build input, not an
  ; extraction product. $INSTDIR\resources\ does not exist yet at .onInit
  ; (extraction creates it), so the first version of this block pointed the
  ; sentinel at $INSTDIR\resources\install_prewarm_sentinel.ps1 — a file that
  ; did not exist at launch time, making the sentinel fail silently on every
  ; install. $PLUGINSDIR is created by .onInit's own InitPluginsDir
  ; (installer.nsi:84) and survives until the installer exits; staging to it
  ; from ${BUILD_RESOURCES_DIR} is the addLicenseFiles pattern
  ; (installer.nsi:83-86 does exactly this dance for license files).
  ; The File path is RELATIVE to the build resources dir that NsisTarget.js
  ; passes as -DBUILD_RESOURCES_DIR (out/targets/nsis/NsisTarget.js:170).
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File "${BUILD_RESOURCES_DIR}\extra\install_prewarm_sentinel.ps1"
  SetOutPath "$INSTDIR"
  ;
  ; Detached via cmd `start /b` — Exec would make the installer WAIT on the
  ; sentinel (it sleeps in a poll loop for up to 180s), which is exactly the
  ; serial "installer babysits the probe" antipattern W34 removes. The
  ; sentinel itself exits immediately after firing the one probe; a hung or
  ; missing sentinel costs nothing (customInstall's probes still cover it).
  ; Starting here rather than in customPageAfterChangeDir covers silent
  ; installs too (no directory page shown), and the sentinel's own 60s
  ; marker wait absorbs the wizard's page-navigation delay; .onVerifyInstDir
  ; fires even on the initial default directory.
  ;
  ; [W34R] TWO fixes learned from the 15th package's interactive-install
  ; field report ("tail frozen for tens of seconds") + the X-battery
  ; experiments (2026-11-30, D:\CodeFile\sd-build-9\tmp-x\x6-pipe-eof.py):
  ;
  ; (1) DETACHMENT WAS AN ILLUSION for interactive installs. nsExec::ExecToLog
  ;     waits on its output pipe's EOF, and a `start /b` grandchild INHERITS
  ;     the pipe's WRITE handle — so "detached" probes kept the pipe open for
  ;     their whole lifetime (X6 form A: 56s EOF hold; form B: 23s). In /S
  ;     mode the Pop returns fast (no UI message pump), which is why the
  ;     15th package's SILENT acceptance looked "zero-hang" while the
  ;     INTERACTIVE install froze ~50s+ at the tail (probe 1's Pop blocked
  ;     the section; install-diagnostics.log's mtime ran 50s ahead of its
  ;     stale GetTime stamps). THE FIX: put the redirection on the INNERMOST
  ;     cmd — the probe's stdout/stderr then go to NUL and nothing downstream
  ;     ever touches the nsExec pipe (X6 forms E/F: 1.4s EOF).
  ; (2) STALE MARKER SWEEP. A previous install's dir.txt/fired.txt survive
  ;     in %TEMP%\sd-sentinel; dir.txt sentry-locks the sentinel onto the
  ;     PREVIOUS install's directory before .onVerifyInstDir rewrites it,
  ;     and a stale fired.txt makes customInstall skip the main-exe probe
  ;     on a fresh install that never got warmed. Delete both before launch.
  Delete "$TEMP\sd-sentinel\dir.txt"
  Delete "$TEMP\sd-sentinel\fired.txt"
  nsExec::ExecToLog 'cmd /c start /b "" cmd /c "powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "$PLUGINSDIR\install_prewarm_sentinel.ps1" < nul > nul 2>&1"'
  Pop $R0
!macroend

; -----------------------------------------------------------------------------
; SIZEOPT W9 / D11 S4' — install-directory length guard (owner request, 2026-11-04).
;
; The gap: the data-dir wizard already had length gates (wizard-data-dir.ts
; warns at 180, blocks at 240) while the INSTALL directory had none — two
; standards inside one product. allowToChangeInstallationDirectory:true lets a
; user pick an arbitrarily deep directory, and the payload's deepest relative
; path is fixed, so every extra root character eats MAX_PATH headroom.
;
; Budget (problems W6): maxAbs = rootLen + 1 + maxRel, must be <= 259
;   maxRel = 192 ← MEASURED by assemble-backend.mjs's A5 gate (backend\jw layout)
;   → max rootLen = 259 - 1 - 192 = **66**
; ⚠️ 192 is a build-time constant: change the payload layout → maxRel moves →
;    this value must move with it. A5 prints maxRel on every build precisely so
;    that coupling stays visible (that is the point of the W9 guard).
;
; ⚠️⚠️ This value was first written as 70 (derived from a PREDICTED maxRel=188).
;    The first real A5 build measured **192**, so 70 was 4 chars too loose and
;    would let roots 67..70 pass the guard while actually breaching. The 4 chars
;    came from `check_method_figure_spec.cpython-312.pyc`(40) versus the
;    `render_method_figure.cpython-312.pyc`(36) the prediction was based on: the
;    W6 installed-tree walk CANNOT see the former, because under the old layout
;    its absolute path was 34+1+228 = **263 > 259**, so NSIS never wrote it during
;    extraction (measured: that __pycache__ holds 6 .pyc in the installed tree
;    versus 7 in the payload). So "margin 0" was an illusion — files were already
;    silently not installing. Lesson: **maxRel may only come from the build-time
;    A5 measurement, never be back-derived from an installed tree** (the tree is
;    truncated by MAX_PATH itself and thus self-conceals the breach).
;    See problems W15 / lessons L46.
;
; Why not hook MUI_PAGE_DIRECTORY's leave: electron-builder's
; assistedInstaller.nsh:28 states outright "pageDirectory leave doesn't work"
; ($INSTDIR only gets the product name appended AFTER leave). So this uses
; customPageAfterChangeDir — the location the template's own comment designates
; ("after change installation directory and before install start, you can show
; custom page here").
;
; ⚠️ But when customPageAfterChangeDir shows, $INSTDIR does NOT yet carry the
;    product name: that happens in the INSTFILES page pre callback
;    (assistedInstaller.nsh:32 instFilesPre, StrCpy $INSTDIR
;    "$INSTDIR\${APP_FILENAME}"), later than this page. So the length check here
;    must REPLICATE that append decision before measuring, otherwise it
;    systematically under-counts 1+16 = 17 chars and a 66 threshold effectively
;    becomes 83 — a guard in name only.
;
; ⚠️ The Function must be defined INSIDE the macro body: StrContains.nsh is
;    included by assistedInstaller.nsh only within its
;    `!ifdef allowToChangeInstallationDirectory` branch, and electron-builder
;    injects this file BEFORE the templates, so a top-level Function would
;    compile while ${StrContains} does not exist yet. Inside a macro it expands
;    at the insertmacro point (already within assistedInstaller.nsh).
;
; Why "warn + allow to continue" rather than a hard block: legitimate edges exist
; where the default root itself exceeds the limit (enterprise group policy
; redirecting FOLDERID_UserProgramFiles somewhere deep). A hard block would trap
; such users inside the installer with nowhere to go; offering an "install
; anyway" exit means the worst case is a first-run ImportError that
; <install>\logs\shell.log pinpoints — recoverable, which beats not installing.
;
; ⚠️⚠️ "No" means CANCEL, not "go back and re-pick". These two guards live in a
;    custom page's CREATOR function, and there Abort means "skip this page":
;    the wizard then advances to InstFiles and installs into the very root the
;    user just rejected. The first version did exactly that while its MessageBox
;    said 「选「否」可返回重选目录」 and its DetailPrint said "returning to the
;    directory page" — a guard in name only, reported by agent-ci-infra-bot F9
;    against eb99ee2e. There is no documented way to jump backwards from a
;    custom page creator (electron-builder's own comment at
;    assistedInstaller.nsh:28 says pageDirectory's leave "doesn't work", which is
;    why it moved this logic to a page at all), so Quit is used: it is the only
;    outcome whose semantics cannot be misread. Users who decline re-run the
;    installer and pick a shorter directory; the MessageBox text says so.
;
;    [D3 P3-2] Derivation: 259 (MAX_PATH usable) - 1 - maxRel = this value;
;    maxRel comes from assemble-backend's A5 walk, printed EVERY build.
;    Dual-rail era (2026-11-23): the venv trees still own maxRel=192 → 66
;    stays. After P3-3 retires the venv rails the payload max becomes the
;    FROZEN face (A5 frozen-faces line: jw=185 / services=148, win32 first
;    measurement) → the value moves to 259-1-185 = 73 IF the jw onedir
;    stays at backend\jw\frozen\sd-jw\ (or ~82 after the backend\f\sd-jw\
;    squeeze noted in assemble-backend). Update BOTH sides in the same
;    commit; a stale value here fails in the UNSAFE direction (letting
;    roots the payload cannot fit pass the guard).
!define SD_INSTALL_ROOT_MAX 66

!macro customPageAfterChangeDir
  Page custom SdCheckInstallDirLength ""

  Function SdCheckInstallDirLength
    ; [Issue #2546 ④] A ${isUpdated} run (the app's update card) keeps the
    ; install directory of the previous install (initMultiUser + customInit
    ; resolved it) and shows no interactive page: this custom page is skipped
    ; like the stock pages are via skipPageIfUpdated. Abort in a page CREATOR
    ; skips just this page; the two directory guards below still cancel with
    ; Quit (a declined guard must never advance to InstFiles).
    ${If} ${isUpdated}
      DetailPrint "install-dir checks: update keeps the existing install dir — skipping the directory check page"
      Abort
    ${EndIf}

    ; -------------------------------------------------------------------------
    ; [SD-PERF-② wizard] The user-口径 START tick — 「点下一步」.
    ;
    ; WHY THIS FUNCTION IS THE START, AND NOT instFilesPre / customInstall.
    ; ② is the install duration, and the owner's stopwatch runs from the click
    ; on 下一步 to the finish page appearing (58.35 s on the 2026-12-14
    ; install). The installer already timed a DIFFERENT span — customInit's
    ; tick to the install section's tail — which folds in however long the
    ; wizard sat on screen and stops before the finish page, so it reads
    ; 76.7 s against the owner's 58.35 s for the same install. Two numbers for
    ; one install is not a rounding difference, it is two different questions,
    ; and CI could only ever answer the wrong one.
    ;
    ; The click that starts the work is the one that leaves the DIRECTORY page.
    ; A probe installer (出包记录/probe-wizard-ticks.nsi, driven by
    ; out-probe/drive-probe.ps1) measured the real page order and where each
    ; callback lands:
    ;
    ;   click 1 (安装模式页 → 目录页)      no tick
    ;   click 2 (目录页 → 安装)            guard-creator, then section-begin
    ;                                      16 ms later
    ;   完成页                              finish-pre, finish-show
    ;
    ; So this creator fires at the user's click and the section starts 16 ms
    ; later — the tick is the click, not the work. That is the point: a tick
    ; taken inside customInstall would start the clock after the click, and the
    ; span would silently be shorter than the one a person measures.
    ;
    ; WHY THE PAGE ITSELF IS NOT A PROBLEM. `Page custom SdCheckInstallDirLength
    ; ""` has no leave callback and its creator never calls nsDialogs::Show, so
    ; the page never becomes visible — the same probe measured guard-leave
    ; NEVER firing, and the wizard advanced straight to InstFiles. This page
    ; therefore costs the user no extra click, and its creator is exactly
    ; "the moment the directory page was left".
    ;
    ; SILENT INSTALLS DO NOT REACH THIS. The same probe ran the installer with
    ; /S and recorded only oninit / section-begin / section-tail: every page
    ; callback is skipped, this one included. A /S install has no 下一步 and no
    ; 完成页, so it has no user-口径 duration to report — the finish-page end
    ; tick simply never fires and no number is written. Absent is correct;
    ; wrong is not. That is also why perf-2-install-duration-win.ps1 has to
    ; DRIVE the wizard instead of running /S.
    ;
    ; CARRIER: the same $PLUGINSDIR side file the .onInit tick uses, for the
    ; same reason (installer.nsh:78-88 — a Var declared here is declared after
    ; the code that reads it; $R0-$R5 are rewritten by template macros between
    ; pages). $PLUGINSDIR is already initialised by customInit's own
    ; InitPluginsDir (":104") and by installer.nsi:84 long before this page, so
    ; this block deliberately does NOT call InitPluginsDir again: the call is
    ; idempotent, but re-issuing it here would make the sentinel's own
    ; $PLUGINSDIR a dependency of this file's page ordering for no benefit.
    ;
    ; THE FILE CARRIES NO TRAILING NEWLINE — FileRead reads it back as a bare
    ; integer, exactly like sd-install-tick.txt.
    ;
    ; REGISTERS: $9 is the file handle. It is free here for the reason
    ; .onVerifyInstDir already documents (:589-591) — NSIS is single-threaded,
    ; these callbacks never overlap, and every reader assigns before use. $0
    ; holds the tick and is consumed by the FileWrite immediately below, before
    ; the length guard's own `StrLen $0 $INSTDIR` overwrites it.
    System::Call 'kernel32::GetTickCount64() i .r0'
    ClearErrors
    FileOpen $9 "$PLUGINSDIR\sd-install-wizard-tick.txt" w
    ${IfNot} ${Errors}
      FileWrite $9 "$0"
      FileClose $9
    ${EndIf}
    ClearErrors

    ; Replicate instFilesPre's append: when $INSTDIR lacks the product name it
    ; will get "\<APP_FILENAME>" appended later, so count it now.
    StrLen $0 $INSTDIR
    ${StrContains} $1 "${APP_FILENAME}" $INSTDIR
    ${If} $1 == ""
      IntOp $0 $0 + 1              ; backslash
      StrLen $1 "${APP_FILENAME}"
      IntOp $0 $0 + $1             ; product name
    ${EndIf}

    ${If} $0 > ${SD_INSTALL_ROOT_MAX}
      MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 \
        "安装目录过长，可能导致安装后无法启动。$\r$\n$\r$\n当前目录：$\r$\n$INSTDIR$\r$\n（最终路径 $0 个字符，上限 ${SD_INSTALL_ROOT_MAX}）$\r$\n$\r$\n本程序的环境文件路径很深，Windows 有 260 字符路径上限；目录每多一个字符，留给内部文件的余量就少一个。$\r$\n$\r$\n建议改到更短的路径，例如：$\r$\n  C:\SD$\r$\n$\r$\n仍要安装到当前目录吗？$\r$\n（选「否」将取消本次安装，请重新运行安装程序并选择较短的目录）" \
        IDYES sd_len_proceed
      ; "No" cancels the install outright. It does NOT go back to the directory
      ; page: this runs in a custom page's CREATOR function, where Abort means
      ; "skip this page" and the wizard advances to InstFiles — so the first
      ; version of this guard let "No" install into the over-long root anyway
      ; while its own log line claimed otherwise (agent-ci-infra-bot F9).
      ; Quit is the only unambiguous "do not install" available here.
      DetailPrint "install-dir length guard: $0 chars exceeds ${SD_INSTALL_ROOT_MAX}, user declined — cancelling the install"
      ; SetErrorLevel BEFORE Quit: a bare Quit in a page creator exits 0.
      ; Measured on this machine (NSIS 3.0.4.1 from the electron-builder cache,
      ; logs/f11/probe2.nsi + probe3.nsi, marker file proves Quit took effect
      ; and the section never ran):
      ;   .onInit, bare Quit            -> 2
      ;   page creator, bare Quit       -> 0   <- where these guards live
      ;   page creator, SetErrorLevel 1 -> 1
      ; Page POSITION does not change it (a quitting creator on the first page
      ; and one on the second both give 0). So without this line an unattended
      ; run that declined would report SUCCESS to its caller, the same lie the
      ; Abort version told the user (agent-ci-infra-bot F9), aimed at automation
      ; instead (F11). 1 matches the Cancel button's own code.
      ; Note this does NOT contradict app-builder-lib's common.nsh:78-82
      ; (`# avoid exit code 2` + SetErrorLevel 0 + Quit): that macro runs on the
      ; success path, and exit 2 is what a bare Quit gives from .onInit, not
      ; from a page creator.
      SetErrorLevel 1
      Quit
      sd_len_proceed:
      DetailPrint "install-dir length guard: user accepted $0 chars (limit ${SD_INSTALL_ROOT_MAX})"
    ${Else}
      DetailPrint "install-dir length guard: $0 chars OK (limit ${SD_INSTALL_ROOT_MAX})"
    ${EndIf}
    ; --- install-dir / data-dir collision guard (problems W16) --------------
    ; The uninstall tail deletes $INSTDIR unconditionally (customUnInstall →
    ; DeleteFastThenHelper "$INSTDIR"), so an install dir that IS the data dir,
    ; or sits inside it, would take envs/, secrets/ (model keys) and every
    ; session with it on uninstall — even with "also delete user data" left
    ; unticked, contradicting MUI_UNWELCOMEPAGE_TEXT above. customInit now
    ; defaults the root to \ScienceDiscoveryApp (disjoint from the
    ; \ScienceDiscovery data dir), but allowToChangeInstallationDirectory lets a
    ; user point it back at the data dir; warn before that installs. The
    ; first-run wizard re-checks the same rule at runtime (wizard-data-dir.ts
    ; installRootCollision) — this is the earlier, install-time half.
    ;
    ; The data dir is read from the shell's mirror file first and only falls
    ; back to the default, exactly as customUnInstall does below: on a fresh
    ; install data-dir.txt does not exist yet (the wizard runs afterwards), so
    ; the default applies; on a reinstall/upgrade it carries the user's real
    ; choice, which is precisely the case where their data already sits there.
    ; Registers $2-$8: free here. This is a page callback, the length guard
    ; above already uses $0/$1, and every later reader of $1-$9 (customInstall's
    ; GetTime, customUnInstall's $R* scan) assigns before use.
    StrCpy $4 "$LOCALAPPDATA\ScienceDiscovery"
    IfFileExists "$APPDATA\sd-shell\data-dir.txt" 0 sd_col_data_ready
    ClearErrors
    FileOpen $3 "$APPDATA\sd-shell\data-dir.txt" r
    ${IfNot} ${Errors}
      FileRead $3 $6
      FileClose $3
      sd_col_trim:
        StrLen $7 $6
        IntCmp $7 0 sd_col_trim_done
        StrCpy $8 $6 1 -1
        StrCmp $8 "$\r" sd_col_chop 0
        StrCmp $8 "$\n" sd_col_chop 0
        Goto sd_col_trim_done
      sd_col_chop:
        IntOp $7 $7 - 1
        StrCpy $6 $6 $7
        Goto sd_col_trim
      sd_col_trim_done:
      ${If} $6 != ""
        StrCpy $4 $6
      ${EndIf}
    ${EndIf}
    sd_col_data_ready:

    ; Compare the FINAL root: $INSTDIR here still lacks the \${APP_FILENAME}
    ; that instFilesPre appends later (assistedInstaller.nsh:32-38), so
    ; replicate that append exactly as the length guard above does. A user who
    ; picks the data dir's PARENT ($LOCALAPPDATA) therefore resolves to
    ; $LOCALAPPDATA\ScienceDiscovery and is caught as "same", not missed.
    StrCpy $2 $INSTDIR
    ${StrContains} $3 "${APP_FILENAME}" $INSTDIR
    ${If} $3 == ""
      StrCpy $2 "$INSTDIR\${APP_FILENAME}"
    ${EndIf}

    StrCpy $5 ""                                  ; verdict: "" | same | inside
    ${If} $2 == $4
      StrCpy $5 "same"
    ${Else}
      ; Is the final install root ($2) a descendant of the data dir ($4)?
      ; Prefix match PLUS a separator at the boundary, so \ScienceDiscoveryApp
      ; is not "inside" \ScienceDiscovery (the char after the shared prefix is
      ; "A", not a backslash) — the same separator rule the TS gate uses.
      ; StrCmp/== is case-insensitive in NSIS, matching Windows path semantics.
      StrLen $6 $4
      StrCpy $7 $2 $6
      ${If} $7 == $4
        StrCpy $8 $2 1 $6
        ${If} $8 == '\'
          StrCpy $5 "inside"
        ${EndIf}
      ${EndIf}
    ${EndIf}
    ${If} $5 != ""
      MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 \
        "安装目录与数据目录重合：卸载时会连同运行环境、密钥与会话数据一并删除。$\r$\n$\r$\n安装目录：$\r$\n$2$\r$\n数据目录：$\r$\n$4$\r$\n$\r$\n建议改用其它安装目录（例如 C:\SD）。$\r$\n$\r$\n仍要安装到当前目录吗？$\r$\n（选「否」将取消本次安装，请重新运行安装程序并选择其它目录）" \
        IDYES sd_col_proceed
      DetailPrint "install-dir collision guard: root is $5 the data dir — user declined, cancelling the install"
      ; Same reason as the length guard above: bare Quit exits 0 from a page
      ; creator, so a declined run would look like a successful install to any
      ; caller that scripted it (agent-ci-infra-bot F11). Measured, not assumed.
      SetErrorLevel 1
      Quit
      sd_col_proceed:
      DetailPrint "install-dir collision guard: user accepted a root $5 the data dir"
    ${Else}
      DetailPrint "install-dir collision guard: root is clear of the data dir ($4)"
    ${EndIf}
  FunctionEnd
!macroend

; -----------------------------------------------------------------------------
; [SD-PERF-② wizard] The user-口径 END tick — 「完成页出现」.
;
; WHY THIS MACRO HAS TO EXIST AT ALL. The owner's stopwatch for ② stops when the
; finish page appears. NSIS offers no way to observe that from outside the page,
; and the only hook electron-builder leaves is assistedInstaller.nsh:47-49:
;
;   !ifmacrodef customFinishPage
;     !insertmacro customFinishPage
;   !else
;     ... StartApp + MUI_FINISHPAGE_RUN ...
;     !insertmacro MUI_PAGE_FINISH
;   !endif
;
; Defining customFinishPage therefore REPLACES the finish page wholesale, and
; the else branch above never compiles — including its StartApp function and its
; MUI_FINISHPAGE_RUN wiring. Taking the hook and not re-creating that branch
; would silently drop the 「运行」 checkbox this installer ships with
; (electron-builder.yml: runAfterFinish: true). So the block below re-creates it
; line for line, and a probe installer measured that the re-creation works:
; the finish page's run checkbox still launched its target
; (out-probe/drive-probe.ps1, "LAUNCHED" line).
;
; WHICH CALLBACK IS "THE PAGE APPEARED". Three are available and they are not
; interchangeable — the probe measured all three:
;
;   finish-pre    215391953   runs BEFORE the dialog is built
;   finish-show   215391953   runs immediately before nsDialogs::Show
;   finish-leave  215393984   runs when the user clicks 完成
;
; finish-leave is 2 s after the page appeared and depends on how long the user
; reads the page, so it is not a duration end at all. finish-pre and finish-show
; measured identical to the millisecond on the probe, but finish-show is the one
; adjacent to the actual show (Pages/Finish.nsh calls it between
; muiPageLoadFullWindow and nsDialogs::Show), so it is the one used here; the
; note below records that the choice is deliberate rather than accidental.
;
; WHAT IS WRITTEN. The wizard duration, computed as finish-show minus the
; directory-page tick, into the install diagnostics log under $INSTDIR. That
; file is the one the report reads for ② (real-install-report.mjs
; windowsInstallDuration), so no new artifact is introduced for the reader to
; discover.
;
; WHY THE LOG IS OPENED HERE AND NOT REUSED. customInstall's single $9 handle is
; closed at that macro's tail (:821) — long before any page runs — so this is a
; separate open/close pair on the same file, not a second live handle. It is
; APPEND mode for the same reason every other write to this file is: the log
; accumulates across installs and nothing ever truncates it.
;
; WHY A MISSING START TICK WRITES NOTHING. If the directory-page tick file is
; absent (a /S install never reaches that page, or the write failed), FileRead
; leaves the outVar empty and IntOp on an empty operand would print garbage.
; The same discipline customInstall already follows (:640-643): an absent number
; is correct, a wrong one is not.
;
; $INSTDIR IS FINAL HERE. instFilesPre has already appended \<APP_FILENAME> by
; the time the install section ran, so the log lands in the real install
; directory — unlike customInit's "start" marker, which lands in the default
; one (:218-222 calls that out as a known edge).
;
; REGISTERS: $R1/$R2/$R3 carry the tick, the handle and the difference. The
; Finish page's own callbacks do not run between the read and the write, but
; ${GetTime} clobbers $1-$7 (this file's stated convention), so the values that
; must survive it are $R* — the same rule customInstall's tick follows.
;
; MUI_PAGE_CUSTOMFUNCTION_* is consumed by MUI_PAGE_FUNCTION_CUSTOM, which
; `!undef`s each one after calling it (Pages.nsh). The three defines below
; therefore have to sit immediately before MUI_PAGE_FINISH, inside this macro,
; and nowhere else.
!macro customFinishPage
  ; --- re-create assistedInstaller.nsh:50-62, which this hook replaces ----------
  !ifndef HIDE_RUN_AFTER_FINISH
    Function SdStartApp
      ${if} ${isUpdated}
        StrCpy $1 "--updated"
      ${else}
        StrCpy $1 ""
      ${endif}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
    FunctionEnd

    !define MUI_FINISHPAGE_RUN
    !define MUI_FINISHPAGE_RUN_FUNCTION "SdStartApp"
  !endif

  !define MUI_PAGE_CUSTOMFUNCTION_SHOW SdFinishPageShown
  ; [Issue #2546 ④] customFinishPage replaces the default finish page branch,
  ; where the app-builder patch puts `skipPageIfUpdated`; an update must skip
  ; this page too, or the wizard ends on a 完成 button that waits for a click
  ; (the installSection.nsh updated arm has already launched the app).
  ; skipPageIfUpdated defines MUI_PAGE_CUSTOMFUNCTION_PRE; MUI_PAGE_FINISH
  ; consumes it via MUI_PAGE_FUNCTION_CUSTOM, so it sits right before the page.
  !insertmacro skipPageIfUpdated
  !insertmacro MUI_PAGE_FINISH

  Function SdFinishPageShown
    StrCpy $R1 ""
    ClearErrors
    FileOpen $R2 "$PLUGINSDIR\sd-install-wizard-tick.txt" r
    ${IfNot} ${Errors}
      FileRead $R2 $R1
      FileClose $R2
    ${EndIf}
    ClearErrors
    ${If} $R1 != ""
      System::Call 'kernel32::GetTickCount64() i .r0'
      IntOp $R3 $0 - $R1
      ; Re-stamped, not reusing a neighbour's GetTime — the W34R lesson
      ; (:654-658): a line that borrows another line's stamp is dated to that
      ; line's moment, and the 50 s gap that produced was misread as proof of
      ; something it was not.
      ${GetTime} "" "L" $1 $2 $3 $4 $5 $6 $7
      ClearErrors
      FileOpen $9 "$INSTDIR\logs\install-diagnostics.log" a
      FileSeek $9 0 END
      ${IfNot} ${Errors}
        FileWrite $9 "[$3-$2-$1 $5:$6:$7] wizard duration: $R3 ms (next-click to finish page)$\r$\n"
        FileClose $9
      ${EndIf}
      ClearErrors
    ${EndIf}
  FunctionEnd
!macroend

; [W34-③] Directory confirmation for the sentinel — a NATIVE NSIS callback,
; not a macro: electron-builder 26.15.3 has NO !macro onVerifyInstDir
; expansion point (templates/nsis/ greps clean; only .onInit / .onVerifyInstDir
; / customInstall / customPageAfterChangeDir / customHeader etc. exist), so a
; `!macro onVerifyInstDir` here is dead code that never runs — the first
; version of this block shipped exactly that and dir.txt was never written.
; NSIS itself defines the .onVerifyInstDir callback: it fires on every
; directory-page change (including the initial default), which is early
; enough — the sentinel's 60s marker wait overlaps the user's page
; navigation.
;
; The marker carries the BARE $INSTDIR, deliberately WITHOUT replicating
; assistedInstaller's \${APP_FILENAME} append: the append decision
; (StrContains at instFilesPre) runs LATER than this callback, so a faithful
; replication HERE cannot know the answer any earlier — it would only
; duplicate the guess the sentinel would have to make anyway. The sentinel
; (install_prewarm_sentinel.ps1) resolves the final directory itself by
; probing BOTH candidates (bare $INSTDIR and $INSTDIR\ScienceDiscovery.exe)
; and watching whichever exe appears — the file itself is the ground truth.
;
; Top-level runtime instructions ARE legal inside a callback Function (unlike
; macro bodies outside Functions, which expand at the page-declaration top
; level — the compile error that shipped this block's first version proved
; that too). $9 is free here: .onInit's diagnostic-log writer and this
; callback run on the SAME thread (NSIS is single-threaded), never live at
; the same time, and every reader between them assigns before use.
Function .onVerifyInstDir
  CreateDirectory "$TEMP\sd-sentinel"
  ClearErrors
  FileOpen $9 "$TEMP\sd-sentinel\dir.txt" w
  ${IfNot} ${Errors}
    FileWrite $9 "$INSTDIR"
    FileClose $9
  ${EndIf}
  ClearErrors
FunctionEnd

!macro customInstall

  ; End marker — a log with "start" but no "end" means the install
  ; died between .onInit and the section tail (W38 pre-clean, extraction,
  ; or staging move). The closing banner DetailPrint is
  ; gone (release form) — only the log write remains.
  ; Same $INSTDIR\logs as the start marker (see customInit).
  ; [W38] With the inplace upgrade this log now SURVIVES updates (the
  ; same-root path no longer runs the old uninstaller, and pre-clean
  ; targets $INSTDIR\resources only) — the start marker's bounded
  ; rotation (customInit) keeps it from growing unboundedly.
  CreateDirectory "$INSTDIR\logs"
  ClearErrors
  FileOpen $9 "$INSTDIR\logs\install-diagnostics.log" a
  FileSeek $9 0 END
  ${IfNot} ${Errors}
    ${GetTime} "" "L" $1 $2 $3 $4 $5 $6 $7
    FileWrite $9 "[$3-$2-$1 $5:$6:$7] install section end: extraction+tail done$\r$\n"
    FileWrite $9 "[$3-$2-$1 $5:$6:$7] install archive: write-start=$sdArchiveWriteStart extract-start=$sdArchiveExtractStart extract-end=$sdArchiveExtractEnd fallback=$sdArchiveExtractFallback$\r$\n"

    ; -----------------------------------------------------------------------
    ; [SD-PERF-②] Install wall clock — the END tick and the duration.
    ;
    ; The duration is written HERE, next to the "end" marker, and not back in
    ; customInit. That placement is the point: customInit runs before the
    ; directory page, so its own "start" line lands in the DEFAULT $INSTDIR
    ; while this one lands in the FINAL one (the file's own comment calls that
    ; out as a known edge). Deriving a duration from two GetTime stamps in two
    ; different files is not possible; deriving it from one tick file under
    ; $PLUGINSDIR is, and $PLUGINSDIR does not move with $INSTDIR.
    ;
    ; WHAT THIS MEASURES: .onInit to the top of the install section's tail —
    ; old-version removal, extraction, and the registry/shortcut work. It does
    ; NOT include the warm-up probes below, which are detached by design, nor
    ; the finish page, nor the app the finish page may launch. The CI gate's
    ; own number (perf-2-install-duration-win.ps1) stops at the installer
    ; PROCESS EXITING, which is later than this; the two are different
    ; quantities and the report says so rather than implying they agree.
    ;
    ; Registers: $R1/$R2/$R3 are free in this macro (its code lines use only
    ; $R0, for the nsExec exit codes). $9 stays the single log handle this
    ; macro opens and closes exactly once.
    ;
    ; Guarded on the tick being non-empty. If customInit's write failed, the
    ; file is absent, FileRead leaves $R1 empty, and NO duration line is
    ; printed — an absent number is correct, a wrong one is not. Measured
    ; absent-file shape: FileRead leaves the outVar empty rather than failing.
    StrCpy $R1 ""
    ClearErrors
    FileOpen $R2 "$PLUGINSDIR\sd-install-tick.txt" r
    ${IfNot} ${Errors}
      FileRead $R2 $R1
      FileClose $R2
    ${EndIf}
    ${If} $R1 != ""
      System::Call 'kernel32::GetTickCount64() i .r0'
      IntOp $R3 $0 - $R1
      ; Re-stamped, not reusing the "end" marker's GetTime: the 15th package's
      ; log printed three probe lines all stamped 9:10:53 while the file's
      ; mtime said 9:11:43, and that 50s gap was misread as proof of a
      ; non-blocking tail (W34R). A line that borrows another line's stamp is
      ; the same class of lie, so this one stamps itself.
      ${GetTime} "" "L" $1 $2 $3 $4 $5 $6 $7
      FileWrite $9 "[$3-$2-$1 $5:$6:$7] install duration: $R3 ms (onInit to section tail)$\r$\n"
    ${EndIf}

    ; -----------------------------------------------------------------------
    ; [W30] Install-time AV warm-up for the two frozen exes.
    ;
    ; Same-machine A/B logs (2026-11-27): the frozen rail's cold start pays
    ; a one-time Defender image scan INSIDE CreateProcess, synchronously on
    ; the stack thread — sd-services.exe +5.24s (memory-graph→evolve spawn
    ; gap, one bare spawn() between two adjacent perf marks) and sd-jw.exe
    ; +9.24s (first status run: ~7s image scan + ~2s cold import). The venv
    ; rail pays the same class of tax in CHILD threads (its python.exe is
    ; 0.1MB, CreateProcess returns instantly), which is why venv never shows
    ; these gaps. Proof it is a first-touch cost: the SECOND spawn of the
    ; same exe is 12ms (image cached by Defender).
    ;
    ; Fix: pay it HERE, at the tail of the install section, while the
    ; progress page still says "installing". The probe is a bare
    ; `<exe>` with no arguments: sd_exec_entry.py loads its full static
    ; import surface at module top (PyInstaller Analysis requires it),
    ; then dies with usage exit code 2 — so ONE probe warms three
    ; layers: the image scan, the import chain's file reads, and the
    ; OS file cache. Expected cold-start effect: spawn gap 5.24s→~50ms,
    ; status gap 9.24s→~1.3s; install grows by the same ~15s ONCE.
    ;
    ; Best-effort discipline: a missing exe skips the probe entirely
    ; (venv-rail payloads and partial installs no-op), the timeout
    ; caps locked-down machines where AV scans take minutes (kill +
    ; continue — a failed warm-up is NOT a failed install), and the
    ; exit code is LOGGED, never judged: usage probes legitimately
    ; exit 2, and quarantines/AV blocks surface at first start exactly
    ; as they did before W30. nsExec::ExecToLog eats the probe's
    ; stderr (usage line) into the collapsed details log.
    ;
    ; Registers: $9 is the log handle (open since the FileOpen above,
    ; closed once at the macro tail — one handle per file, no
    ; interleaving). ${GetTime} clobbers $1-$7; nsExec's exit code
    ; goes to $R0. Both are this file's established scratch registers.
    ${If} ${FileExists} "$INSTDIR\resources\envs-template\frozen\sd-services\sd-services\sd-services.exe"
    ; --- [W34-②] probes run DETACHED; the installer never babysits them ----
    ; The 14th package's real-user install showed the tail as a 12s
    ; "frozen" window: two serial nsExec waits with zero UI feedback
    ; (progress bar full, no text) — the classic dead-app impression.
    ; cmd `start /b` detaches each probe; the exit code is logged by the
    ; probe wrapper itself (echo to the log via cmd redirection is NOT
    ; possible for an already-open NSIS handle, so the wrapper echoes to a
    ; side file the next install reads — best-effort diagnostics, the
    ; on-the-same-handle lines below record launches instead of exits).
    ; Fail-open: a probe that never ran surfaces at first start exactly as
    ; before W30. The main-exe probe is skipped when the [W34-③] sentinel
    ; already fired it during extraction (dir marker + fired marker under
    ; %TEMP%\sd-sentinel) — avoiding a second 27s scan of the same image.
    ;
    ; --- [W34R] The detachment itself was an illusion (X6 experiment) ---
    ; nsExec::ExecToLog waits on its output pipe's EOF; a `start /b`
    ; grandchild INHERITS the pipe's write handle, so the "detached" probe
    ; kept the pipe open for its entire lifetime. In interactive installs
    ; the Pop then blocked the section ~50s (the 15th package's field
    ; report: "tail frozen tens of seconds"; install-diagnostics.log mtime
    ; ran 50s ahead of its stale GetTime stamps). /S silent installs
    ; returned instantly (no UI message pump) — which is exactly why the
    ; 15th package's SILENT acceptance showed "zero hang" while the real
    ; interactive install froze. THE FIX: the redirection goes on the
    ; INNERMOST cmd — probe stdout/stderr land in NUL and nothing
    ; downstream ever touches the nsExec pipe (X6 forms E/F: EOF 1.4s vs
    ; form A 56s / form B 23s). Each launch line also re-stamps GetTime:
    ; the 15th package's log reused one GetTime for all three lines, so
    ; the log LIED about when the probes actually started (all printed
    ; 9:10:53 while the file's mtime said 9:11:43 — that 50s gap was the
    ; Pop block itself, mis-read as "zero-babysit proof" at first).
      ${GetTime} "" "L" $1 $2 $3 $4 $5 $6 $7
      FileWrite $9 "[$3-$2-$1 $5:$6:$7] warmup sd-services: bg-start$\r$\n"
      ; Gateway imports resolve config/external-urls.json from the backend root.
      SetOutPath "$INSTDIR\resources\backend"
      nsExec::ExecToLog 'cmd /c start /b "" cmd /c ""$INSTDIR\resources\envs-template\frozen\sd-services\sd-services\sd-services.exe" < nul > nul 2>&1"'
      Pop $R0
      SetOutPath "$INSTDIR"
      ; --- probe 2: only the JiuwenSwarm installer ships sd-jw.exe ---
      ${If} ${FileExists} "$INSTDIR\resources\backend\jw\frozen\sd-jw\sd-jw\sd-jw.exe"
        ${GetTime} "" "L" $1 $2 $3 $4 $5 $6 $7
        FileWrite $9 "[$3-$2-$1 $5:$6:$7] warmup sd-jw: bg-start$\r$\n"
        nsExec::ExecToLog 'cmd /c start /b "" cmd /c ""$INSTDIR\resources\backend\jw\frozen\sd-jw\sd-jw\sd-jw.exe" < nul > nul 2>&1"'
        Pop $R0
      ${EndIf}
      ; --- probe 3: main exe in Node mode (scan warm) unless the sentinel
      ; already fired it during extraction (check the fired marker). ---
      IfFileExists "$TEMP\sd-sentinel\fired.txt" 0 w34_main_exe_probe
        ${GetTime} "" "L" $1 $2 $3 $4 $5 $6 $7
        FileWrite $9 "[$3-$2-$1 $5:$6:$7] warmup main-exe: skipped (sentinel fired during extraction)$\r$\n"
        Goto w34_main_exe_done
      w34_main_exe_probe:
        ${GetTime} "" "L" $1 $2 $3 $4 $5 $6 $7
        FileWrite $9 "[$3-$2-$1 $5:$6:$7] warmup main-exe: bg-start$\r$\n"
        nsExec::ExecToLog 'cmd /c start /b "" cmd /c "set ELECTRON_RUN_AS_NODE=1&& "$INSTDIR\ScienceDiscovery.exe" < nul > nul 2>&1"'
        Pop $R0
      w34_main_exe_done:

      ; --- [W35] probe 4: api-tree file-cache warmup ------------------------
      ; The 15th package's bill still carries api spawn→listen ~4.2s: the
      ; module graph itself is cheap (~0.9s warm, W35-lab) but its COLD read
      ; pays 24-27s of file IO + Defender per-file scanning; runner/jw warm
      ; the shared part, api pays the rest. One sequential read pass over
      ; services\api\dist + node_modules (7.2k files, ~280MB) collapses a
      ; following cold import 29x (24.2s→0.85s, measured 2026-11-30 on the
      ; r15 tree). The PS1 is staged from ${BUILD_RESOURCES_DIR}\extra (same
      ; $PLUGINSDIR pattern as the sentinel) and runs detached with the
      ; innermost redirection (W34R discipline - never touch the nsExec
      ; pipe). Fail-open: an unfinished warmup costs exactly a pre-W35
      ; first launch; never blocks the completion page.
      ;
      ; --- [W35R1] The staging pattern MUST be the full three-line dance --
      ; The 17th package shipped the File WITHOUT the SetOutPath "$PLUGINSDIR"
      ; preamble, so the PS1 landed in the CURRENT OutPath (the install dir,
      ; mid-extraction!) while the launch line still pointed at
      ; $PLUGINSDIR\install_file_warmup.ps1 — the file wasn't there, so
      ; powershell -File failed silently and the warmup NEVER RAN (field
      ; evidence 2026-11-30 15:26: no warmup-done.txt, first launch
      ; HEALTH-200 27.9s). Same three-line dance as the sentinel's
      ; customInit staging (installer.nsh:246-249): SetOutPath → File →
      ; restore SetOutPath, so the launch path and the staged file always
      ; agree. customInstall's $9 log writer holds no path expectation, but
      ; the restore line keeps the .nsi's later File instructions in the
      ; install dir as the extraction expects.
      ;
      ; --- [W35-FINAL] Thesis overturned by the 18th-package field control --
      ; r17 (probe broken, never ran) vs r18 (probe fixed, ran) measured the
      ; SAME backend chain (15.7s vs 15.6s) — the warmup changes nothing.
      ; Why: extraction ITSELF warms the tree (write-through cache), so at
      ; install time the probe reads 730MB in 1.8s (pure cache hit, 11075
      ; chunks), and a delayed first launch finds the cache evicted again —
      ; the probe helps in NO window. The ~5s api spawn→listen dark segment
      ; persists even cache-hot, so it was never file IO to begin with
      ; (W36 candidate: profile api pre-listen CPU/init, not import IO).
      ; KEPT anyway: harmless (1.8s background, fail-open, never touches the
      ; pipe), shape-locked by contract tests; remove in a cleanup pass if
      ; desired — see design/W35 §八 for the full record.
      ; [2026-12-21] The api-tree half of that thesis holds (the cache is
      ; write-through warm), but the DEFENDER half does not: scanning is
      ; per-file on first EXECUTE/read-by-a-process, and a write-through
      ; cache hit does not mark a file scanned. The 0.4.3 field box shows
      ; the gap: every probe fired, yet the first launch waited 75s for the
      ; bundled Hyperbot (770MB tree: worker\lib 636MB + bin\node.exe 94MB
      ; + server 44MB) whose files no probe had ever touched; the second
      ; launch took 21.7s. The PS1 now walks backend\hyperbot too, and the
      ; launch gate runs when EITHER rail ships: the JiuwenSwarm install
      ; (sd-jw.exe present) or the Hyperbot install (backend\hyperbot\bin
      ; present). The read pass pays Defender's per-file scan during the
      ; install window instead of inside the first launch's 75s dark segment.
      ${If} ${FileExists} "$INSTDIR\resources\backend\jw\frozen\sd-jw\sd-jw\sd-jw.exe"
      ${OrIf} ${FileExists} "$INSTDIR\resources\backend\hyperbot\bin\node.exe"
        ; [2026-12-21b] PS1 source = the INSTALLED tree, not $PLUGINSDIR.
        ; extraResources ships build/extra → $INSTDIR\resources\, so the PS1
        ; is a payload file that outlives the installer process. The old
        ; $PLUGINSDIR staging dance (SetOutPath → File → restore) was fatal
        ; for this probe: NSIS deletes $PLUGINSDIR when the installer exits,
        ; and the warmup's powershell cold-starts for ~2s after section end —
        ; on a /S silent install the installer exits 1-2s after the bg-start
        ; line, the PS1 vanished before -File could open it, and the warmup
        ; died at spawn (measured 2026-12-21: E1/E3 polls never saw a live
        ; process; no warmup-done.txt; A-side field box paid the full 75s
        ; hyperbot dark segment). Running from $INSTDIR\resources keeps the
        ; fail-open shape (a missing PS1 exits quietly) and drops the staging
        ; three-line dance entirely — the W35R1 lesson pointed the launch
        ; path and the staged file at each other; here they are the SAME
        ; file the payload already placed.
        ${GetTime} "" "L" $1 $2 $3 $4 $5 $6 $7
        FileWrite $9 "[$3-$2-$1 $5:$6:$7] warmup api-files: bg-start$\r$\n"
        nsExec::ExecToLog 'cmd /c start /b "" cmd /c "powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "$INSTDIR\resources\install_file_warmup.ps1" "$INSTDIR\resources\backend" < nul > nul 2>&1"'
        Pop $R0
      ${EndIf}

      ; --- [W39-L3/L4] probe 5: install-time frozen-verify (the stamp write) ---
      ; The first launch's frozen-verify full pass is a pure RE-hash of what
      ; extraction just wrote (the manifest IS the build-time truth); on win32
      ; the stamp rides the install tree (bootstrap.frozenVerifyStampPath,
      ; W39-L3), so hashing HERE benefits every data dir this install ever
      ; sees, and the r21 field box's 1928ms first-launch tax dies. Probe 5 is
      ; also the L4 completion gate's signal: its inflight marker + stamp is
      ; what the shell's bounded wait looks for (W39-5). Detached with the
      ; innermost redirection (W34R), fail-open, exit code diagnostics-only —
      ; same discipline as probes 1-4. Ships in the win32 payload only:
      ; darwin keeps the data-dir stamp (codesign seal, W22) and runs no
      ; probes in this block.
      ${If} ${FileExists} "$INSTDIR\resources\frozen-verify-probe.cjs"
      ${AndIf} ${FileExists} "$INSTDIR\resources\frozen-manifest.json"
        ${GetTime} "" "L" $1 $2 $3 $4 $5 $6 $7
        FileWrite $9 "[$3-$2-$1 $5:$6:$7] warmup frozen-verify: bg-start$\r$\n"
        nsExec::ExecToLog 'cmd /c start /b "" cmd /c "set ELECTRON_RUN_AS_NODE=1&& "$INSTDIR\ScienceDiscovery.exe" "$INSTDIR\resources\frozen-verify-probe.cjs" "$INSTDIR\resources" < nul > nul 2>&1"'
        Pop $R0
      ${EndIf}
    ${EndIf}

    FileClose $9
  ${EndIf}
!macroend

; Fast-delete helper: try cmd `rd /s /q` first (avoids robocopy/PowerShell
; overhead for normal paths). If it fails (long paths, locked files, read-only),
; fall back to the PowerShell long-path helper, then robocopy. The helper and
; the robocopy mirror source are staged inside $PLUGINSDIR — the uninstaller's
; own unpredictable temp directory — so a same-user process cannot pre-plant
; either one in the shared %TEMP% root.
!macro DeleteFastThenHelper target
  nsExec::ExecToLog 'cmd /c rd /s /q "${target}"'
  Pop $R0
  ${If} $R0 != 0
    ${If} ${FileExists} "$PLUGINSDIR\sd-uninstall-helper.ps1"
      nsExec::ExecToLog 'powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "$PLUGINSDIR\sd-uninstall-helper.ps1" "${target}"'
    ${Else}
      CreateDirectory "$PLUGINSDIR\sd-clean-empty"
      nsExec::ExecToLog 'robocopy "$PLUGINSDIR\sd-clean-empty" "${target}" /MIR /NFL /NDL /NJH /NJS /NP'
      RMDir /r "${target}"
      RMDir "$PLUGINSDIR\sd-clean-empty"
    ${EndIf}
  ${EndIf}
!macroend

; customUnInstall's bare-root cleanup (the start marker's orphan). A bare root
; must be longer than a drive root: "D:" (2) and "D:\" (3) are both refused,
; so the shortest accepted bare root is "D:\x" (4). An appended install dir
; directly at a drive root (D:\ScienceDiscovery) leaves its orphan in D:\logs,
; which is not this installer's to judge - refused.
!define SD_BARE_ROOT_MIN_LEN 3
; Declared for the uninstaller build only. electron-builder compiles the
; script TWICE, and both runs carry -WX (every warning is an error):
;   uninstaller pass  BUILD_UNINSTALLER is defined; installer.nsi includes
;                     uninstaller.nsh, which expands customUnInstall
;   installer pass    BUILD_UNINSTALLER is not defined; uninstaller.nsh is
;                     NOT included, so customUnInstall is never expanded and
;                     nothing references these variables - warning 6001
;                     (never referenced) aborts the build.
; The same shape electron-builder's own common.nsh uses for startAppArgs,
; with the guard the other way round (that one is installer-only).
!ifdef BUILD_UNINSTALLER
  Var /GLOBAL sdBareRoot
  Var /GLOBAL sdMarkerLen
  Var /GLOBAL sdInstLen
  Var /GLOBAL sdMarkerOff
  Var /GLOBAL sdMarkerTail
  Var /GLOBAL sdMarkerHdl
  Var /GLOBAL sdMarkerLine
  Var /GLOBAL sdMarkerHit
  Var /GLOBAL sdMarkerNeedle
  Var /GLOBAL sdMarkerPos
!endif

!macro customUnInstall
  ; Shortcuts always go — electron-builder's own cleanup once missed them
  ; (ghost installs from other locations had re-created them).
  Delete "$DESKTOP\${PRODUCT_FILENAME}.lnk"
  Delete "$SMPROGRAMS\${PRODUCT_FILENAME}.lnk"
  RMDir "$SMPROGRAMS\${PRODUCT_FILENAME}"

  ; Install-dir residue — runtime-written files with >260-char paths
  ; (deep document trees) survive NSIS's RMDir (nine ghost files seen in the
  ; field). Sweep
  ; the install dir with a PowerShell long-path helper so it goes
  ; completely (the running uninstaller exe stays locked; electron-builder's
  ; self-delete tail takes care of that one file).
  ${If} ${FileExists} "$INSTDIR"
    ; Stage the helper in the uninstaller's $PLUGINSDIR (an unpredictable
    ; per-run temp directory) before the install dir — and any helper file
    ; inside it — is deleted.
    ${If} ${FileExists} "$INSTDIR\resources\uninstall_helper.ps1"
      CopyFiles "$INSTDIR\resources\uninstall_helper.ps1" "$PLUGINSDIR\sd-uninstall-helper.ps1"
    ${EndIf}
    !insertmacro DeleteFastThenHelper "$INSTDIR"
  ${EndIf}

  ; The start marker's orphan. customInit writes "install start" into
  ; $INSTDIR\logs BEFORE instFilesPre appends \${APP_FILENAME}, so under the
  ; assisted installer that one file lands in the BARE root, one level above
  ; the real install dir - and every later write (and this uninstall) addresses
  ; only the appended dir. Nothing else ever removed it: a user who installed
  ; to the default root and uninstalled kept <root>\logs\install-diagnostics.log
  ; forever, and the CI residue check (D7, which judges the bare root) failed
  ; on it.
  ;
  ; The bare root is derived by a STRICT suffix test, not ${StrContains}: the
  ; append adds "\<APP_FILENAME>" at the END, so only an $INSTDIR that ends
  ; with exactly that is an appended one. A user folder that merely CONTAINS
  ; the name (D:\ScienceDiscovery\SD) was never appended, and truncating it
  ; would address someone else's directory.
  ; Refused outright: no suffix match, or a bare root that is empty or a drive
  ; root (D:\ScienceDiscovery is an appended dir at the drive root - the
  ; orphan would sit in D:\logs, which is not ours to judge).
  ;
  ; The path shape alone is still not proof. A SILENT install pointed at a dir
  ; that already ends with the product name (D:\Apps\ScienceDiscovery) has the
  ; same shape as an appended one, yet nothing was appended and no orphan was
  ; written - its parent's logs\ is not this installer's. So the file itself
  ; must vouch: only a log whose first line carries customInit's own
  ; "install start" marker is deleted. Anything else under that name is left
  ; exactly as it was.
  ; Only the diagnostic log files are addressed, by literal path. The rotated
  ; .1 is removed only together with a confirmed main log, never on its own
  ; name. The logs dir goes only when EMPTY (RMDir never recurses), and the
  ; bare root itself is never touched - it is the user's chosen folder, not
  ; ours.
  StrCpy $sdBareRoot ""
  StrLen $sdMarkerLen "\${APP_FILENAME}"
  StrLen $sdInstLen "$INSTDIR"
  IntOp $sdMarkerOff $sdInstLen - $sdMarkerLen
  ${If} $sdMarkerOff > ${SD_BARE_ROOT_MIN_LEN}
    StrCpy $sdMarkerTail "$INSTDIR" $sdMarkerLen $sdMarkerOff
    ${If} $sdMarkerTail == "\${APP_FILENAME}"
      StrCpy $sdBareRoot "$INSTDIR" $sdMarkerOff
    ${EndIf}
  ${EndIf}
  StrCpy $sdMarkerLine ""
  ClearErrors
  ${If} $sdBareRoot != ""
    FileOpen $sdMarkerHdl "$sdBareRoot\logs\install-diagnostics.log" r
    ${IfNot} ${Errors}
      FileRead $sdMarkerHdl $sdMarkerLine
      FileClose $sdMarkerHdl
    ${EndIf}
    ClearErrors
  ${EndIf}
  ${If} $sdMarkerLine != ""
    ; Substring search with plain instructions: ${StrContains} expands to a
    ; Call of a NON-un. function, which NSIS refuses inside the uninstall
    ; section ("Call must be used with function names starting with un.").
    ; The needle is compared at every offset of the line; the hour is not
    ; zero-padded, so the marker does not sit at a fixed column.
    StrCpy $sdMarkerNeedle "] install start: old-install-present="
    StrLen $sdMarkerLen $sdMarkerNeedle
    StrLen $sdInstLen $sdMarkerLine
    IntOp $sdMarkerOff $sdInstLen - $sdMarkerLen
    StrCpy $sdMarkerHit ""
    ${If} $sdMarkerOff >= 0
      ${For} $sdMarkerPos 0 $sdMarkerOff
        StrCpy $sdMarkerTail "$sdMarkerLine" $sdMarkerLen $sdMarkerPos
        ${If} $sdMarkerTail == $sdMarkerNeedle
          StrCpy $sdMarkerHit "yes"
          ${ExitFor}
        ${EndIf}
      ${Next}
    ${EndIf}
    ClearErrors
    ${If} $sdMarkerHit != ""
      Delete "$sdBareRoot\logs\install-diagnostics.log.1"
      Delete "$sdBareRoot\logs\install-diagnostics.log"
      RMDir "$sdBareRoot\logs"
      ClearErrors
    ${EndIf}
  ${EndIf}
  StrCpy $sdBareRoot ""
  StrCpy $sdMarkerLen ""
  StrCpy $sdInstLen ""
  StrCpy $sdMarkerOff ""
  StrCpy $sdMarkerTail ""
  StrCpy $sdMarkerLine ""
  StrCpy $sdMarkerHit ""
  StrCpy $sdMarkerNeedle ""
  StrCpy $sdMarkerPos ""

  ; Resolve the user's data dir — the shell mirrors the wizard's
  ; choice into data-dir.txt (plain text; NSIS has no JSON). Fallback is the
  ; packaged default. Keep in sync with wizard-state.ts / bootstrap defaults.
  StrCpy $R5 "$LOCALAPPDATA\ScienceDiscovery"
  IfFileExists "$APPDATA\sd-shell\data-dir.txt" 0 data_ready
  ClearErrors
  FileOpen $R0 "$APPDATA\sd-shell\data-dir.txt" r
  ${IfNot} ${Errors}
    FileRead $R0 $R1
    FileClose $R0
    trim_loop:
      StrLen $R2 $R1
      IntCmp $R2 0 trim_done
      StrCpy $R3 $R1 1 -1
      StrCmp $R3 "$\r" chop_char 0
      StrCmp $R3 "$\n" chop_char 0
      Goto trim_done
    chop_char:
      IntOp $R2 $R2 - 1
      StrCpy $R1 $R1 $R2
      Goto trim_loop
    trim_done:
    ${If} $R1 != ""
      StrCpy $R5 $R1
    ${EndIf}
  ${EndIf}
  data_ready:

  ; Uninstall marker (dataDir recorded for the optional section).
  ; Stays in %APPDATA\sd-shell on purpose — the lines above and
  ; the main uninstall section both delete $INSTDIR, so a marker written into
  ; the install dir would not survive the uninstall it is diagnosing.
  ClearErrors
  FileOpen $9 "$APPDATA\sd-shell\install-diagnostics.log" a
  FileSeek $9 0 END
  ${IfNot} ${Errors}
    ${GetTime} "" "L" $1 $2 $3 $4 $5 $6 $7
    FileWrite $9 "[$3-$2-$1 $5:$6:$7] uninstall custom tail done: dataDir=$R5$\r$\n"
    FileClose $9
  ${EndIf}
!macroend

; The native uninstaller checkbox page (replaces an interim MessageBox
; prompt). electron-builder wires this macro into
; MUI_UNPAGE_COMPONENTS (installer.nsi L13-18) — the main uninstall section
; is SectionIn RO (cannot be unchecked), this one defaults to UNCHECKED (/o),
; so silent (/S) uninstalls skip it and keep user data, same semantics as the
; old /SD IDNO default. $R5 (data dir) was resolved in customUnInstall above.
!macro customUnInstallSection
  Section /o "un.同时删除用户数据（界面设置 / 运行环境与密钥 / 智能体实例数据）" SEC_DEL_USER_DATA
  ; Bracket the optional data deletion (checked only).
  ; The begin marker moved from %APPDATA\sd-shell (where it was
  ; written and then destroyed by this very section's RMDir two lines later —
  ; the begin line could never be read) to %TEMP\sd-data-delete.log, the same
  ; file the done marker below already uses. $INSTDIR is equally unusable
  ; here: the main uninstall section has already removed it.
  ClearErrors
  FileOpen $9 "$TEMP\sd-data-delete.log" a
  FileSeek $9 0 END
  ${IfNot} ${Errors}
    ${GetTime} "" "L" $1 $2 $3 $4 $5 $6 $7
    FileWrite $9 "[$3-$2-$1 $5:$6:$7] user-data delete begin: sd-shell + $R5 + .jiuwenswarm-instances$\r$\n"
    FileClose $9
  ${EndIf}
    RMDir /r "$APPDATA\sd-shell"
    ${If} ${FileExists} "$APPDATA\sd-shell"
      !insertmacro DeleteFastThenHelper "$APPDATA\sd-shell"
    ${EndIf}
    ; [W28] Ownership guard for the mirrored data dir. data-dir.txt is a
    ; plain-text mirror the shell writes next to its wizard state; a stale
    ; or hand-edited file once named a directory that was NOT this
    ; product's data (2026-11-27: an unrelated directory was deleted while
    ; the user's real data lived elsewhere, because a test install had
    ; repointed the mirror). The uninstaller must not act on a path it
    ; cannot recognize as its own: the target has to be a real
    ; subdirectory (not a drive root, not a Windows system directory,
    ; not the install dir) AND carry at least one marker this product's
    ; backend creates (envs/, secrets/, jiuwenswarm/, catalog.sqlite,
    ; model-secrets.key). Anything else is skipped, with the reason in
    ; %TEMP%\sd-data-delete.log — a missed deletion is recoverable by
    ; hand; a wrong deletion is not. $R6 verdict / $R7 scratch / $R8
    ; unused here (GetTime below writes $1-$7; $R5 carries the dir).
    ${IfNot} ${FileExists} "$R5"
      DetailPrint "user-data delete: $R5 does not exist — nothing to remove"
    ${Else}
      StrCpy $R6 "ok"
      StrLen $R7 $R5
      ${If} $R7 <= 3
        StrCpy $R6 "refused"
      ${EndIf}
      ${If} $R5 == $WINDIR
      ${OrIf} $R5 == $PROGRAMFILES
      ${OrIf} $R5 == $PROGRAMFILES32
      ${OrIf} $R5 == $PROGRAMFILES64
      ${OrIf} $R5 == $PROFILE
      ${OrIf} $R5 == $APPDATA
      ${OrIf} $R5 == $LOCALAPPDATA
      ${OrIf} $R5 == $TEMP
      ${OrIf} $R5 == $DESKTOP
      ${OrIf} $R5 == $INSTDIR
        StrCpy $R6 "refused"
      ${EndIf}
      ${If} ${FileExists} "$R5\envs"
      ${OrIf} ${FileExists} "$R5\secrets"
      ${OrIf} ${FileExists} "$R5\jiuwenswarm"
      ${OrIf} ${FileExists} "$R5\catalog.sqlite"
      ${OrIf} ${FileExists} "$R5\model-secrets.key"
        ; recognized data dir
      ${Else}
        StrCpy $R6 "refused"
      ${EndIf}
      ${If} $R6 == "ok"
        RMDir /r "$R5"
        ${If} ${FileExists} "$R5"
          !insertmacro DeleteFastThenHelper "$R5"
        ${EndIf}
      ${Else}
        ClearErrors
        FileOpen $9 "$TEMP\sd-data-delete.log" a
        FileSeek $9 0 END
        ${IfNot} ${Errors}
          ${GetTime} "" "L" $1 $2 $3 $4 $5 $6 $7
          FileWrite $9 "[$3-$2-$1 $5:$6:$7] user-data delete SKIPPED: $R5 failed the ownership guard (not a recognized ScienceDiscovery data dir)$\r$\n"
          FileClose $9
        ${EndIf}
        DetailPrint "user-data delete: $R5 failed the ownership guard — kept (see %TEMP%\sd-data-delete.log)"
      ${EndIf}
    ${EndIf}
    RMDir /r "$PROFILE\.jiuwenswarm-instances"
    ${If} ${FileExists} "$PROFILE\.jiuwenswarm-instances"
      !insertmacro DeleteFastThenHelper "$PROFILE\.jiuwenswarm-instances"
    ${EndIf}
    ; Done marker — $APPDATA\sd-shell was just deleted by this very
    ; section, so this line lands in %TEMP% instead.
    ClearErrors
    FileOpen $9 "$TEMP\sd-data-delete.log" a
    FileSeek $9 0 END
    ${IfNot} ${Errors}
      ${GetTime} "" "L" $1 $2 $3 $4 $5 $6 $7
      FileWrite $9 "[$3-$2-$1 $5:$6:$7] user-data delete done$\r$\n"
      FileClose $9
    ${EndIf}
  SectionEnd
!macroend

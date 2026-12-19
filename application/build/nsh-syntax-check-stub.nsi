; Minimal makensis stub for syntax-checking application/build/installer.nsh
; without a 20-minute electron-builder package run (the file's own header,
; :31-33, asks for exactly this).
;
; Defines mirror what app-builder-lib's NsisTarget.js passes for this app:
;   APP_FILENAME   = getWindowsInstallationDirName(appInfo, !oneClick || isPerMachine)
;                  → oneClick:false, so the productName branch: "ScienceDiscovery"
;                  (targetUtil.js:40-41; productFilename passes /^[-_+0-9a-zA-Z .]+$/)
;   PRODUCT_FILENAME = appInfo.productFilename = "ScienceDiscovery"
;   APP_GUID       = UUID.v5(appId, ELECTRON_BUILDER_NS_UUID) → any stable GUID
;   UNINSTALL_APP_KEY = the GUID with backslashes → " - "
; INSTALL_REGISTRY_KEY / UNINSTALL_REGISTRY_KEY come from multiUser.nsh:8-9
; (!define /ifndef) once APP_GUID and UNINSTALL_APP_KEY exist.
;
; Why the ABSOLUTE includes below: NSIS resolves !include against the script's
; own directory first and only then the include dirs, and Windows is
; case-insensitive — so a bare `!include "multiUser.nsh"` from this stub picks
; up NSIS's built-in Include\MultiUser.nsh instead of app-builder-lib's
; templates/nsis/multiUser.nsh, and the build then fails on GetDParameter and
; INSTALL_REGISTRY_KEY, neither of which the built-in file defines. The real
; electron-builder run does not hit this because it copies the templates next to
; the generated installer.nsi, so the script-dir lookup finds the right file.
;
; Run from application/ (SD_NSI_OUT is REQUIRED — see the note below):
;   makensis -INPUTCHARSET UTF8 \
;     -DSD_NSI_TEMPLATES="<abs>\app-builder-lib\templates\nsis" \
;     -DSD_NSI_PLUGINS="<abs>\nsis-resources-3.4.1\plugins\x86-unicode" \
;     -DSD_NSI_OUT="<abs>\throwaway.exe" \
;     build/nsh-syntax-check-stub.nsi
; Both paths come from the electron-builder cache; see
; scripts/nsh-syntax-check.mjs, which discovers and passes them.

!ifndef SD_NSI_TEMPLATES
  !error "pass -DSD_NSI_TEMPLATES=<abs path to app-builder-lib/templates/nsis>"
!endif
!ifndef SD_NSI_PLUGINS
  !error "pass -DSD_NSI_PLUGINS=<abs path to nsis-resources plugins/x86-unicode> (StdUtils.dll)"
!endif
; The compile output is throwaway. SD_NSI_OUT must be an ABSOLUTE literal: NSIS
; does not expand its own $TEMP/$EXEPATH inside a !define'd string the way it
; does in instructions, so `OutFile "$TEMP\x.exe"` became <script dir>\$TEMP\...
; and the compile died on "Can't open output file" — AFTER printing all six
; warnings, so a script that only read the warnings would have called it a pass.
; scripts/nsh-syntax-check.mjs always passes it and asserts on the exit code.
!ifndef SD_NSI_OUT
  !error "pass -DSD_NSI_OUT=<absolute path>; or run: node scripts/nsh-syntax-check.mjs"
!endif

Unicode true
; StdUtils.dll (used by multiUser.nsh's GetDParameter) and the app-builder-lib
; headers such as UAC.nsh. Two ordering rules, both learned by failing compile:
;   - these MUST come after `Unicode true`: switching Unicode re-resolves plugin
;     dirs against each dir's x86-unicode subdir, and an !addplugindir issued
;     beforehand is dropped;
;   - NSIS 3.0 requires the architecture target (/x86-unicode) and a path to the
;     arch SUBDIR. Without it the directive errors out ("Target parameter must
;     be one of: /x86-ansi, /x86-unicode, ...") and the plugin is never found,
;     which surfaces as "Plugin not found, cannot call
;     StdUtils::GetAllParameters" from inside GetDParameter.
!addplugindir /x86-unicode "${SD_NSI_PLUGINS}"
!addincludedir "${SD_NSI_TEMPLATES}"
!addincludedir "${SD_NSI_TEMPLATES}\include"

SetCompressor /SOLID lzma
RequestExecutionLevel user
Name "installer.nsh syntax check"
OutFile "${SD_NSI_OUT}"
InstallDir "$LOCALAPPDATA\Programs"

!define APP_GUID "c4c5a1a2-6a4e-5b8f-9c3d-0e1f2a3b4c5d"
!define UNINSTALL_APP_KEY "c4c5a1a2-6a4e-5b8f-9c3d-0e1f2a3b4c5d"
!define APP_FILENAME "ScienceDiscovery"
!define PRODUCT_FILENAME "ScienceDiscovery"
!define PRODUCT_NAME "ScienceDiscovery"
!define APP_PACKAGE_NAME "sd-shell"
!define SHORTCUT_NAME "ScienceDiscovery"
!define MENU_FILENAME "ScienceDiscovery"
!define APP_ID "cn.sciencediscovery.desktop"
!define PROJECT_DIR "."
; BUILD_RESOURCES_DIR: the real run passes an ABSOLUTE path (out/targets/nsis/
; NsisTarget.js:170). A relative "build" is wrong twice over for the stub:
; File instructions resolve relative paths against the SCRIPT's own dir
; (application\build\), so "build\extra\..." would look for
; application\build\build\extra\... — the first stub version's
; "no files found" compile error proved that. "./" makes NSIS resolve
; against CWD instead, which scripts/nsh-syntax-check.mjs sets to
; application/ — where build/extra/install_prewarm_sentinel.ps1 lives.
!define BUILD_RESOURCES_DIR "./"
; electron-builder sets this for nsis.allowToChangeInstallationDirectory:true,
; which is what makes assistedInstaller.nsh:23 include StrContains.nsh and :42
; expand customPageAfterChangeDir — the two things installer.nsh depends on.
!define allowToChangeInstallationDirectory

; The two things installer.nsi provides BEFORE it includes assistedInstaller.nsh,
; and that installer.nsh's customFinishPage now needs. Both are absent from this
; stub, so the macro under test would not compile the way the real build does:
;
;   Var launchLink — installer.nsi:34, declared under `!ifndef BUILD_UNINSTALLER`,
;                    i.e. before the assistedInstaller.nsh include at :37-40.
;                    installer.nsh's customFinishPage re-creates the finish page's
;                    run-after-finish branch, and that branch reads $launchLink.
;   ${isUpdated}  — NOT a template define: NsisTarget.js:581 asks
;                    scriptGenerator.flags([... "updated" ...]) to GENERATE it
;                    into the shared header (nsisScriptGenerator.js:29-38). The
;                    shape is reproduced verbatim below; a hand-rolled variant
;                    would compile while proving nothing about the real one.
; Installer pass only, exactly as installer.nsi:30-33 declares it inside the
; !else of !ifdef BUILD_UNINSTALLER: only the install section assigns it.
!ifndef BUILD_UNINSTALLER
Var launchLink
!endif

!macro _isUpdated _a _b _t _f
  ${StdUtils.TestParameter} $R9 "updated"
  StrCmp "$R9" "true" `${_t}` `${_f}`
!macroend
!define isUpdated `"" isUpdated ""`

!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "${SD_NSI_TEMPLATES}\multiUser.nsh"
!include "${SD_NSI_TEMPLATES}\include\StdUtils.nsh"
; Installer pass only, like the real build: assistedInstaller.nsh:24 includes
; StrContains.nsh, and that whole file sits inside !ifndef BUILD_UNINSTALLER
; (:7). In the uninstaller pass nothing references it, and an included-but-
; unreferenced function is warning 6010 under -WX.
!ifndef BUILD_UNINSTALLER
!include "${SD_NSI_TEMPLATES}\include\StrContains.nsh"
!endif

; The second flag the patched templates test: electron-builder's NsisTarget.js
; emits it via scriptGenerator.flags([...]) for every real build, before the
; templates are included. The stub has no generator, so it mirrors the shape
; here — otherwise ${isForceRun} references an undefined symbol in the stub
; only (a false syntax failure).
; Keep in sync with NsisTarget.js: `scriptGenerator.flags([...])`.
!macro _isForceRun _a _b _t _f
  ${StdUtils.TestParameter} $R9 "force-run"
  StrCmp "$R9" "true" `${_t}` `${_f}`
!macroend
!define isForceRun `"" isForceRun ""`

; common.nsh (app-builder-lib templates, included by installer.nsi BEFORE
; assistedInstaller.nsh) defines skipPageIfUpdated. installer.nsh's
; customFinishPage expands it, so the stub mirrors its shape here; the stub
; does not include common.nsh (it pulls in the whole stock script header).
; Keep in sync with app-builder-lib templates/nsis/common.nsh: skipPageIfUpdated.
!macro skipPageIfUpdated
  !define UniqueID ${__LINE__}

  Function skipPageIfUpdated_${UniqueID}
    ${if} ${isUpdated}
      Abort
    ${endif}
  FunctionEnd

  !define MUI_PAGE_CUSTOMFUNCTION_PRE skipPageIfUpdated_${UniqueID}
  !undef UniqueID
!macroend

; The file under test — next to this stub, so the script-dir lookup finds it.
!include "installer.nsh"

; TWO PASSES, like the real build. electron-builder compiles the script twice
; (NsisTarget.js computeScriptAndSignUninstaller + the main build), and both
; runs pass -WX, so every warning is an error:
;   uninstaller pass  -DBUILD_UNINSTALLER: installer.nsi includes
;                     uninstaller.nsh, which expands customUnInstall. The
;                     installer section and the wizard pages do not exist
;                     (assistedInstaller.nsh:7 !ifndef BUILD_UNINSTALLER).
;   installer pass    no define: uninstaller.nsh is NOT included, so
;                     customUnInstall is never expanded.
; A stub that expands every macro in ONE compile cannot see a variable that is
; declared at top level and referenced only by a macro one pass leaves out:
; that is warning 6001 under -WX in the other pass, and it shipped - the
; package build failed on `Variable "sdBareRoot" not referenced` while this
; check reported PASS. scripts/nsh-syntax-check.mjs runs this stub twice, once
; per pass, and judges both.
!ifdef BUILD_UNINSTALLER
  ; installer.nsi:13-18. The real uninstaller pass declares its own pages: with
  ; a customUnInstallSection macro defined (installer.nsh has one) it inserts
  ; MUI_UNPAGE_COMPONENTS. Without any page MUI2.nsh's mui.* variables are
  ; never referenced (6001), which the real pass never reports.
  !define MUI_COMPONENTSPAGE_NODESC
  !insertmacro MUI_UNPAGE_COMPONENTS
  ; installer.nsi:43 !insertmacro addLangs runs in both passes.
  !insertmacro MUI_LANGUAGE "SimpChinese"
  ; installer.nsi:63-66. A lone un. section is not a valid script ("no sections
  ; specified"): the uninstaller is written from an installer section, which is
  ; the one installer section this pass has.
  Section "install"
    WriteUninstaller "${SD_NSI_OUT}"
  SectionEnd
  Section "un.install"
    !insertmacro customUnInstall
  SectionEnd
!else
; Page directives must precede any Section, so expand the page macros here (they
; also define their callback Functions).
!insertmacro customPageAfterChangeDir
!insertmacro customFinishPage

; MUI_LANGUAGE goes AFTER the page macros, which is where the real script puts it
; (installer.nsi:43, `!insertmacro addLangs`, after the assistedInstaller.nsh
; include at :37-40). It used to sit above them here, and that only escaped
; notice because every page this stub expanded was a NATIVE `Page custom`, which
; does not run MUI_PAGE_INIT. customFinishPage expands MUI_PAGE_FINISH, which
; does — and MUI_PAGE_INIT warns "MUI_PAGE_* inserted after MUI_LANGUAGE" when
; the language macro came first. Moving the line models the real build instead
; of whitelisting a deviation from it.
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  !insertmacro customInit
FunctionEnd

Section "install"
  SetOutPath $INSTDIR
  ; installSection.nsh:166-170 assigns $launchLink before customInstall runs. The
  ; stub has to do the same or makensis reports it as "not referenced or never
  ; set" (6001) — installer.nsh's customFinishPage now reads it through
  ; SdStartApp, so the stub must carry the real build's assignment rather than
  ; have the warning whitelisted away. A whitelisted 6001 would also hide a
  ; genuine "this macro stopped using launchLink" regression.
  StrCpy $launchLink "$INSTDIR\ScienceDiscovery.exe"
  !insertmacro customInstall
SectionEnd
!endif

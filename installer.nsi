!ifndef APP_VERSION
  !define APP_VERSION "0.3.0"
!endif
!ifndef APP_VERSION_QUAD
  !define APP_VERSION_QUAD "0.3.0.0"
!endif
!ifndef STAGE_DIR
  !error "STAGE_DIR must point to the verified win-unpacked payload"
!endif
!ifndef OUTFILE
  !error "OUTFILE must point to the release installer path"
!endif
!ifndef UNINSTALL_LIST
  !error "UNINSTALL_LIST must point to the generated exact uninstall include"
!endif
!ifndef ICON_FILE
  !error "ICON_FILE must point to the verified Burmalda multi-size ICO"
!endif

; Upgrade note: the previous lab-only candidate installed electron.exe. This revision
; never deletes legacy electron.exe blindly (it may be user-owned) and never removes
; files recursively; it installs Burmalda.exe alongside and the generated exact
; uninstall list covers only this revision's files. The prior package was not distributed.
!define APP_NAME "Burmalda Desktop"
; Electron 45.4.1 App::IsPackaged is basename-based; electron.exe means unpackaged.
!define APP_EXE "Burmalda.exe"
!define APP_PUBLISHER "Burmalda"
!define REG_ROOT "Software\BurmaldaDesktop"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\BurmaldaDesktop"

Unicode true
Target amd64-unicode
Name "${APP_NAME}"
Caption "${APP_NAME} ${APP_VERSION}"
BrandingText "${APP_NAME} ${APP_VERSION}"
OutFile "${OUTFILE}"
; Fixed per-user directory. There is no directory page and /D= is overridden in
; .onInit below, so the uninstaller can never be pointed at an arbitrary folder.
InstallDir "$LOCALAPPDATA\Programs\Burmalda Desktop"
RequestExecutionLevel user
SetCompressor /SOLID lzma
; Do not embed per-build source file mtimes; keeps packaging inputs reproducible.
SetDateSave off
ShowInstDetails show
ShowUninstDetails show

VIProductVersion "${APP_VERSION_QUAD}"
VIAddVersionKey /LANG=1033 "ProductName" "${APP_NAME}"
VIAddVersionKey /LANG=1033 "FileDescription" "${APP_NAME} Setup"
VIAddVersionKey /LANG=1033 "FileVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=1033 "ProductVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=1033 "CompanyName" "${APP_PUBLISHER}"
VIAddVersionKey /LANG=1033 "LegalCopyright" ""

!include "MUI2.nsh"
; Genuine Burmalda icon for the installer executable and the generated uninstaller.
!define MUI_ICON "${ICON_FILE}"
!define MUI_UNICON "${ICON_FILE}"
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
; No MUI_PAGE_DIRECTORY: the per-user install path is fixed.
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "Russian"
!insertmacro MUI_LANGUAGE "English"

Function .onInit
  ; NSIS applies /D= before .onInit; resetting here keeps the path fixed per user.
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\Burmalda Desktop"
FunctionEnd

Section "Install" SecInstall
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  File /r "${STAGE_DIR}\*"

  WriteUninstaller "$INSTDIR\Uninstall.exe"

  WriteRegStr HKCU "${REG_ROOT}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "${REG_ROOT}" "Version" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "${APP_PUBLISHER}"
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\${APP_EXE}"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1

  CreateDirectory "$SMPROGRAMS\${APP_NAME}"
  CreateShortcut "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}"
  CreateShortcut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}"
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  Delete "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk"
  RMDir "$SMPROGRAMS\${APP_NAME}"
  Delete "$DESKTOP\${APP_NAME}.lnk"
  ; Exact known installed files + non-recursive RMDir are generated from the staged
  ; payload. Electron userData under %APPDATA%\Burmalda Desktop (DPAPI session vault)
  ; and any unrelated files the user placed in the install directory are retained.
  !include "${UNINSTALL_LIST}"
  DeleteRegKey HKCU "${UNINST_KEY}"
  DeleteRegKey HKCU "${REG_ROOT}"
SectionEnd

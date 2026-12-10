Unicode True
RequestExecutionLevel user
!include "MUI2.nsh"
!ifndef APP_EXE
  !error "APP_EXE must point to the built application"
!endif
!ifndef OUTPUT_EXE
  !error "OUTPUT_EXE must point to the installer output"
!endif
!ifndef PRODUCT_KEY
  !define PRODUCT_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\PaperNotes"
!endif
!ifndef SHORTCUT_NAME
  !define SHORTCUT_NAME "纸间"
!endif
Name "纸间"
OutFile "${OUTPUT_EXE}"
InstallDir "$LOCALAPPDATA\Programs\PaperNotes"
InstallDirRegKey HKCU "${PRODUCT_KEY}" "InstallLocation"
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
Section "安装"
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  File /oname=PaperNotes.exe "${APP_EXE}"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\${SHORTCUT_NAME}.lnk" "$INSTDIR\PaperNotes.exe"
  WriteRegStr HKCU "${PRODUCT_KEY}" "DisplayName" "纸间"
  WriteRegStr HKCU "${PRODUCT_KEY}" "DisplayVersion" "1.0.10"
  WriteRegStr HKCU "${PRODUCT_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${PRODUCT_KEY}" "DisplayIcon" "$INSTDIR\PaperNotes.exe"
  WriteRegStr HKCU "${PRODUCT_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${PRODUCT_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${PRODUCT_KEY}" "NoRepair" 1
SectionEnd
Section "Uninstall"
  SetShellVarContext current
  Delete "$SMPROGRAMS\${SHORTCUT_NAME}.lnk"
  Delete "$INSTDIR\PaperNotes.exe"
  Delete "$INSTDIR\Uninstall.exe"
  DeleteRegKey HKCU "${PRODUCT_KEY}"
  RMDir "$INSTDIR"
SectionEnd

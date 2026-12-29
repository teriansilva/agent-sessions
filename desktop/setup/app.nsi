Unicode True
RequestExecutionLevel user
Name "BattleLab"
OutFile "../build/BattleLabApp.exe"
InstallDir "$LOCALAPPDATA\BattleLab\App"
SetCompressor /SOLID lzma
Icon "../app/icons/icon.ico"
!define ARP "Software\Microsoft\Windows\CurrentVersion\Uninstall\BattleLab"
!include "LogicLib.nsh"
!macro CheckRunning
  System::Call 'kernel32::OpenMutexW(i 0x100000, i 0, w "Local\BattleLabDesktop") p .r0'
  IntCmp $0 0 closed
    System::Call 'kernel32::CloseHandle(p r0)'
    MessageBox MB_OK|MB_ICONEXCLAMATION "Exit BattleLab from the tray first." /SD IDOK
    SetErrorLevel 12
    Abort
  closed:
!macroend
Function .onInit
  !insertmacro CheckRunning
FunctionEnd
Function un.onInit
  !insertmacro CheckRunning
FunctionEnd
Section
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  SetOverwrite on
  ClearErrors
  File /oname=BattleLab.new "..\build\battlelab.exe"
  IfErrors failed
  WriteUninstaller "$INSTDIR\Uninstall.new.exe"
  IfErrors failed
  System::Call 'kernel32::MoveFileExW(w "$INSTDIR\BattleLab.new", w "$INSTDIR\BattleLab.exe", i 9) i .r0'
  IntCmp $0 0 failed
  System::Call 'kernel32::MoveFileExW(w "$INSTDIR\Uninstall.new.exe", w "$INSTDIR\Uninstall.exe", i 9) i .r0'
  IntCmp $0 0 failed
  CreateShortcut "$SMPROGRAMS\BattleLab.lnk" "$INSTDIR\BattleLab.exe"
  WriteRegStr HKCU "${ARP}" "DisplayName" "BattleLab"
  WriteRegStr HKCU "${ARP}" "DisplayIcon" "$INSTDIR\BattleLab.exe"
  WriteRegStr HKCU "${ARP}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${ARP}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${ARP}" "NoRepair" 1
  WriteRegDWORD HKCU "${ARP}" "NoModify" 1
  Goto done
  failed:
    Delete "$INSTDIR\BattleLab.new"
    Delete "$INSTDIR\Uninstall.new.exe"
    SetErrorLevel 10
    Abort
  done:
SectionEnd
Section "Uninstall"
  SetShellVarContext current
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Uninstall the BattleLab Windows app? You can choose whether to keep its Linux data next." IDYES proceed
    Abort
  proceed:
  ClearErrors
  ExecWait '"$INSTDIR\BattleLab.exe" --uninstall-runtime' $0
  IfErrors failed
  IntCmp $0 0 remove
  failed:
    MessageBox MB_OK "Setup could not confirm the runtime choice. Your installation was kept."
    Abort
  remove:
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "BattleLab"
  DeleteRegKey HKCU "${ARP}"
  Delete "$SMPROGRAMS\BattleLab.lnk"
  Delete "$DESKTOP\BattleLab.lnk"
  Delete "$INSTDIR\BattleLab.exe"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  ; Only when empty: a kept runtime lives beside the app, and WSL owns what is in its folder.
  RMDir "$LOCALAPPDATA\BattleLab"
  RMDir "$SMPROGRAMS\BattleLab"
SectionEnd

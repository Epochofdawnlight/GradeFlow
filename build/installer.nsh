; GradeFlow (阅流) NSIS customizations.

; 检测到本机已安装旧版「阅流」时：自动复用原安装路径并提示为“更新现有程序”，
; 避免重复安装到新目录；同时保留 %APPDATA% 中的全部阅卷项目、配置与模型密钥。
!macro customInit
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${UNINSTALL_APP_KEY}" "InstallLocation"
  ${if} $0 == ""
    ReadRegStr $0 HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${UNINSTALL_APP_KEY}" "InstallLocation"
  ${endif}
  ${if} $0 != ""
    StrCpy $INSTDIR $0
    ${ifNot} ${Silent}
      MessageBox MB_OKCANCEL|MB_ICONINFORMATION "检测到本机已安装「阅流」：$\r$\n$0$\r$\n$\r$\n点击「确定」将直接更新现有程序（您的所有阅卷项目、评分细则与 API 配置都会完整保留）。" IDOK +2
      Quit
    ${endif}
  ${endif}
!macroend

; electron-builder's default running-app check scans every process whose path
; starts with $INSTDIR through PowerShell. Stop only the app executable itself instead.
!macro customCheckAppRunning
  nsExec::Exec `"$SYSDIR\taskkill.exe" /F /IM "${APP_EXECUTABLE_FILENAME}"`
  Pop $0
  Sleep 300
!macroend

; An old uninstaller may return exit code 2 when its files are already gone.
; Do not abort the upgrade for that case: the new installer overwrites the directory.
!macro customUnInstallCheck
  ${if} $R0 == 2
    DetailPrint "Previous uninstaller returned 2; continuing with overwrite install."
  ${elseif} $R0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"
    SetErrorLevel 2
    Quit
  ${endif}
!macroend

!macro customUnInstallCheckCurrentUser
  ${if} $R0 == 2
    DetailPrint "Previous uninstaller returned 2; continuing with overwrite install."
  ${elseif} $R0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"
    SetErrorLevel 2
    Quit
  ${endif}
!macroend

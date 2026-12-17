; NeuroMark NSIS customizations.

; electron-builder's default running-app check scans every process whose path
; starts with $INSTDIR through PowerShell. On machines where unrelated tools
; live under the same parent (or where the old install path is reused), that
; check can false-positive and abort a silent upgrade with "app cannot be
; closed". Stop only the app executable itself instead.
!macro customCheckAppRunning
  nsExec::Exec `"$SYSDIR\taskkill.exe" /F /IM "${APP_EXECUTABLE_FILENAME}"`
  Pop $0
  Sleep 300
!macroend

; An old uninstaller may return exit code 2 when its files are already gone
; (for example after a failed or partial uninstall). Do not abort the upgrade
; for that case: the new installer overwrites the installation directory.
; Any other non-zero uninstall error is still reported.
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

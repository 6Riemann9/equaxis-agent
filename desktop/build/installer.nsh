; Custom NSIS uninstaller script for Equaxis Desktop
; Cleans up per-user AppUserModelId registry keys registered for Windows toast notifications.
!macro customUnInstall
  DeleteRegKey HKCU "Software\Classes\AppUserModelId\dev.equaxis.desktop"
  DeleteRegKey HKCU "Software\Classes\AppUserModelId\dev.equaxis.desktop.dev"
  DeleteRegKey HKCU "Software\Classes\AppUserModelId\dev.equaxis.desktop.live"
!macroend

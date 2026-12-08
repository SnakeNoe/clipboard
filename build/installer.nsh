; Extra steps for the Clipboard Pro installer (electron-builder picks this file
; up automatically; package.json points at it as well).
;
; electron-builder already runs the previous version's uninstaller before it
; installs a new one, so what is left here is only what it cannot know about:
; the desktop shortcut older versions created, the "start with Windows" entry
; the app writes at runtime, and the log folder.
;
; No variables are used on purpose: the product name is spelled out, so the
; script cannot fail over a define that changed name between builder versions.

!macro customInstall
  ; Versions up to 1.2.0 put a shortcut on the desktop. This one does not want
  ; one, and a new install does not remove a shortcut it did not create.
  Delete "$DESKTOP\Clipboard Pro.lnk"
  Delete "$DESKTOP\Clipboard Pro.url"
!macroend

!macro customUnInstall
  Delete "$DESKTOP\Clipboard Pro.lnk"
  Delete "$DESKTOP\Clipboard Pro.url"

  ; Stop it starting with Windows once it is gone. The first name is the one
  ; the app writes now; the others are what older versions may have left.
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Clipboard Pro"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "clipboard-pro"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "com.noe.clipboard"

  ; Logs are disposable, so they go. settings.json stays: an upgrade runs this
  ; same uninstaller, and wiping it would reset the bubble's position and the
  ; hotkey on every update.
  RMDir /r "$APPDATA\Clipboard Pro\logs"
!macroend

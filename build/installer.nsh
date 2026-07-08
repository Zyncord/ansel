; ansel NSIS include
; Runs after install: open the download page, no auto-update, no telemetry.

!macro customInstall
  ; No-op: we don't want to open anything on install. The user starts the
  ; app manually and chooses their own relay.
!macroend

!macro customUnInstall
  ; Wipe user data on uninstall so a shared machine doesn't leak the vault.
  ; The vault is encrypted with a key the user controls (their seed), but
  ; we still remove the file because the user has chosen to remove the app.
  RMDir /r "$APPDATA\ansel"
  RMDir /r "$LOCALAPPDATA\ansel"
!macroend

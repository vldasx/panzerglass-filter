; PanzerGlas Filter – Windows installer (NSIS 3, Unicode). Built by installer/build.sh.
; Installs the helper "PanzerGlas Filter Dienst", both extension folders and the instructions into
; C:\Program Files\PanzerGlas Filter, downloads the model there, and registers the helper as a
; Native Messaging host for Chrome/Opera, Edge and Firefox (DECISIONS E18).

Unicode true
ManifestDPIAware true
!include MUI2.nsh
!include LogicLib.nsh
!include x64.nsh

!ifndef CHROME_ID
  !define CHROME_ID ""
!endif
!ifndef EDGE_ID
  !define EDGE_ID ""
!endif
!ifndef VERSION
  !define VERSION "0.0.0"
!endif
!define APP "PanzerGlas Filter"
!define PUBLISHER "InteliGNZ Lab"
!define HOST "com.intelignz.panzerglas_filter"
; host name up to 2.2.1 (publisher ZGN Software): removed on install
!define OLD_HOST "com.zgnsoftware.panzerglas_filter"
!define UNINST "Software\Microsoft\Windows\CurrentVersion\Uninstall\PanzerGlas Filter"

Name "${APP} ${VERSION}"
OutFile "${OUTFILE}"
InstallDir "$PROGRAMFILES64\${APP}"
RequestExecutionLevel admin
SetCompressor /SOLID lzma
BrandingText "${PUBLISHER}"
ShowInstDetails show

VIProductVersion "${VERSION}.0"
VIAddVersionKey /LANG=1031 "ProductName" "${APP}"
VIAddVersionKey /LANG=1031 "CompanyName" "${PUBLISHER}"
VIAddVersionKey /LANG=1031 "FileDescription" "${APP} – Installation"
VIAddVersionKey /LANG=1031 "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=1031 "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=1031 "LegalCopyright" "${PUBLISHER} · PolyForm Strict 1.0.0"

!define MUI_ICON "${STAGE}\app\panzerglas.ico"
!define MUI_UNICON "${STAGE}\app\panzerglas.ico"
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "${APP} ${VERSION}"
!define MUI_WELCOMEPAGE_TEXT "PanzerGlas Filter anonymisiert Text lokal, bevor er ein Eingabefeld im Web erreicht.$\r$\n$\r$\nDie Installation legt das Programm und das Erkennungsmodell (ca. 300 MB, wird jetzt von Hugging Face geladen) in$\r$\n$\r$\n    C:\Program Files\PanzerGlas Filter$\r$\n$\r$\nAlle Browser (Chrome, Edge, Opera, Firefox) nutzen dieses eine Modell. Danach läuft alles offline."
!define MUI_FINISHPAGE_TITLE "Fast fertig"
!define MUI_FINISHPAGE_TEXT "PanzerGlas Filter ist installiert.$\r$\n$\r$\nJetzt noch die Erweiterung im Browser einschalten. Die Anleitung zeigt die wenigen Klicks für Chrome, Edge, Opera und Firefox."
!define MUI_FINISHPAGE_SHOWREADME "$INSTDIR\Anleitung.html"
!define MUI_FINISHPAGE_SHOWREADME_TEXT "Anleitung öffnen"
!define MUI_FINISHPAGE_SHOWREADME_CHECKED

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "${STAGE}\app\LIZENZ.txt"
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "German"

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "PanzerGlas Filter braucht ein 64-Bit-Windows."
    Abort
  ${EndIf}
  SetRegView 64
FunctionEnd

; A running helper (one per open browser) locks its files: stop only our own process.
!macro StopHelper
  nsExec::Exec 'taskkill /F /IM panzerglas-dienst.exe'
  Pop $0
  Sleep 300
!macroend

!macro HostKeys VIEW
  SetRegView ${VIEW}
  DeleteRegKey HKLM "Software\Google\Chrome\NativeMessagingHosts\${OLD_HOST}"
  DeleteRegKey HKLM "Software\Microsoft\Edge\NativeMessagingHosts\${OLD_HOST}"
  DeleteRegKey HKLM "Software\Mozilla\NativeMessagingHosts\${OLD_HOST}"
  WriteRegStr HKLM "Software\Google\Chrome\NativeMessagingHosts\${HOST}" "" "$INSTDIR\dienst\host-chrome.json"
  WriteRegStr HKLM "Software\Microsoft\Edge\NativeMessagingHosts\${HOST}" "" "$INSTDIR\dienst\host-chrome.json"
  WriteRegStr HKLM "Software\Mozilla\NativeMessagingHosts\${HOST}" "" "$INSTDIR\dienst\host-firefox.json"
!macroend

; Store versions: Chrome/Edge offer the extension at their next start ("Neue Erweiterung hinzugefügt").
!macro StoreKeys VIEW
  SetRegView ${VIEW}
  !if "${CHROME_ID}" != ""
    WriteRegStr HKLM "Software\Google\Chrome\Extensions\${CHROME_ID}" "update_url" "https://clients2.google.com/service/update2/crx"
  !endif
  !if "${EDGE_ID}" != ""
    WriteRegStr HKLM "Software\Microsoft\Edge\Extensions\${EDGE_ID}" "update_url" "https://edge.microsoft.com/extensionwebstorebase/v1/crx"
  !endif
!macroend

!macro DeleteStoreKeys VIEW
  SetRegView ${VIEW}
  !if "${CHROME_ID}" != ""
    DeleteRegKey HKLM "Software\Google\Chrome\Extensions\${CHROME_ID}"
  !endif
  !if "${EDGE_ID}" != ""
    DeleteRegKey HKLM "Software\Microsoft\Edge\Extensions\${EDGE_ID}"
  !endif
!macroend

!macro DeleteHostKeys VIEW
  SetRegView ${VIEW}
  DeleteRegKey HKLM "Software\Google\Chrome\NativeMessagingHosts\${HOST}"
  DeleteRegKey HKLM "Software\Microsoft\Edge\NativeMessagingHosts\${HOST}"
  DeleteRegKey HKLM "Software\Mozilla\NativeMessagingHosts\${HOST}"
!macroend

Section "Programm" SecApp
  SectionIn RO
  !insertmacro StopHelper
  SetOutPath "$INSTDIR"
  ; old program files go, the model stays (it is large and unchanged between versions)
  RMDir /r "$INSTDIR\dienst"
  RMDir /r "$INSTDIR\erweiterung"
  File /r "${STAGE}\app\*"

  ; shared lists of all browsers (allowed words, own terms, own placeholders): every user may write there
  CreateDirectory "$INSTDIR\daten"
  nsExec::ExecToLog '"$SYSDIR\icacls.exe" "$INSTDIR\daten" /grant *S-1-5-32-545:(OI)(CI)M /T /Q'
  Pop $0

  ; Native Messaging: Chrome and Opera read Google's key, Edge its own, Firefox Mozilla's. Both registry views.
  !insertmacro HostKeys 64
  !insertmacro HostKeys 32
  !insertmacro StoreKeys 64
  !insertmacro StoreKeys 32
  SetRegView 64

  SetShellVarContext all
  CreateDirectory "$SMPROGRAMS\${APP}"
  CreateShortcut "$SMPROGRAMS\${APP}\Anleitung.lnk" "$INSTDIR\Anleitung.html" "" "$INSTDIR\panzerglas.ico"
  CreateShortcut "$SMPROGRAMS\${APP}\Modell herunterladen.lnk" "$INSTDIR\dienst\modell-herunterladen.bat" "" "$INSTDIR\panzerglas.ico"
  CreateShortcut "$SMPROGRAMS\${APP}\Erweiterungsordner.lnk" "$INSTDIR\erweiterung"
  CreateShortcut "$SMPROGRAMS\${APP}\PanzerGlas Filter deinstallieren.lnk" "$INSTDIR\Deinstallieren.exe"

  WriteUninstaller "$INSTDIR\Deinstallieren.exe"
  WriteRegStr HKLM "${UNINST}" "DisplayName" "${APP}"
  WriteRegStr HKLM "${UNINST}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKLM "${UNINST}" "Publisher" "${PUBLISHER}"
  WriteRegStr HKLM "${UNINST}" "HelpLink" "mailto:PanzerglasFilter@gmail.com"
  WriteRegStr HKLM "${UNINST}" "DisplayIcon" "$INSTDIR\panzerglas.ico"
  WriteRegStr HKLM "${UNINST}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${UNINST}" "UninstallString" '"$INSTDIR\Deinstallieren.exe"'
  WriteRegStr HKLM "${UNINST}" "QuietUninstallString" '"$INSTDIR\Deinstallieren.exe" /S'
  WriteRegDWORD HKLM "${UNINST}" "NoModify" 1
  WriteRegDWORD HKLM "${UNINST}" "NoRepair" 1
  WriteRegDWORD HKLM "${UNINST}" "EstimatedSize" 420000
SectionEnd

Var Line
Var Stall
Var Last

Section "Modell" SecModel
  SectionIn RO
  nsExec::Exec '"$INSTDIR\dienst\panzerglas-dienst.exe" --no-warnings "$INSTDIR\dienst\main.mjs" --check'
  Pop $0
  ${If} $0 == 0
    DetailPrint "Modell ist bereits vorhanden."
    Return
  ${EndIf}

  DetailPrint "Modell wird von Hugging Face geladen (ca. 300 MB) …"
  InitPluginsDir
  StrCpy $R9 "$PLUGINSDIR\modell-fortschritt.txt"
  Delete $R9
  ; non-blocking and hidden; progress comes back through the small text file
  ExecShell "open" "$INSTDIR\dienst\panzerglas-dienst.exe" '--no-warnings "$INSTDIR\dienst\main.mjs" --download-model --progress "$R9"' SW_HIDE

  FindWindow $R1 "#32770" "" $HWNDPARENT
  GetDlgItem $R2 $R1 1004
  StrCpy $Stall 0
  StrCpy $Last ""
  ${Do}
    Sleep 400
    StrCpy $Line ""
    ClearErrors
    FileOpen $R3 $R9 r
    ${IfNot} ${Errors}
      FileReadUTF16LE $R3 $Line
      FileClose $R3
    ${EndIf}
    ${If} $Line == $Last
      IntOp $Stall $Stall + 1
      ${If} $Stall > 450 ; ~3 minutes without news
        StrCpy $Line "ERR 1000 Keine Antwort beim Herunterladen."
      ${Else}
        ${Continue}
      ${EndIf}
    ${EndIf}
    StrCpy $Stall 0
    StrCpy $Last $Line
    StrCpy $R4 $Line 3
    StrCpy $R5 $Line 4 4
    StrCpy $R6 $Line "" 9
    ${If} $R5 != ""
      IntOp $R5 $R5 - 1000
      IntOp $R5 $R5 * 300
      SendMessage $R2 ${PBM_SETPOS} $R5 0
    ${EndIf}
    ${If} $R4 == "RUN"
      SetDetailsPrint textonly
      DetailPrint $R6
      SetDetailsPrint both
    ${ElseIf} $R4 == "END"
      DetailPrint $R6
      ${Break}
    ${ElseIf} $R4 == "ERR"
      DetailPrint "Fehler: $R6"
      !insertmacro StopHelper
      MessageBox MB_ICONEXCLAMATION|MB_OK "Das Modell konnte nicht geladen werden:$\r$\n$R6$\r$\n$\r$\nPanzerGlas Filter ist trotzdem installiert. Das Modell später laden:$\r$\nStartmenü → PanzerGlas Filter → Modell herunterladen." /SD IDOK
      ${Break}
    ${EndIf}
  ${Loop}
SectionEnd

Section "Uninstall"
  SetRegView 64
  !insertmacro StopHelper
  !insertmacro DeleteHostKeys 64
  !insertmacro DeleteHostKeys 32
  !insertmacro DeleteStoreKeys 64
  !insertmacro DeleteStoreKeys 32
  SetRegView 64
  DeleteRegKey HKLM "${UNINST}"
  SetShellVarContext all
  RMDir /r "$SMPROGRAMS\${APP}"
  RMDir /r "$INSTDIR\dienst"
  RMDir /r "$INSTDIR\erweiterung"
  RMDir /r "$INSTDIR\model"
  Delete "$INSTDIR\Anleitung.html"
  Delete "$INSTDIR\LIZENZ.txt"
  Delete "$INSTDIR\panzerglas.ico"
  Delete "$INSTDIR\Deinstallieren.exe"
  IfFileExists "$INSTDIR\daten\*.*" 0 nolists
    MessageBox MB_YESNO|MB_ICONQUESTION "Auch Ihre gemeinsamen Listen löschen (erlaubte Wörter, eigene Begriffe und Platzhalter)?" /SD IDNO IDNO nolists
    RMDir /r "$INSTDIR\daten"
  nolists:
  RMDir "$INSTDIR"
  SetShellVarContext current
  RMDir /r "$APPDATA\${APP}"
SectionEnd

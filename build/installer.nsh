!include "LogicLib.nsh"
!include "nsDialogs.nsh"
!include "MUI2.nsh"

!ifndef BUILD_UNINSTALLER

Var PKDataDir
Var PKDataInput
Var PKDataBrowse

!macro customInit
  StrCpy $PKDataDir "$DOCUMENTS\项目文件管家数据"
  ReadRegStr $0 HKCU "Software\ProjectFileKeeper" "DataRoot"
  ${If} $0 != ""
    StrCpy $PKDataDir $0
  ${EndIf}
!macroend

!macro customPageAfterChangeDir
  Page custom PKDataPage PKDataLeave
!macroend

Function PKDataPage
  !insertmacro MUI_HEADER_TEXT "选择数据保存位置" "项目文件、历史版本和回收站都会保存在这个目录。"
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 0 100% 26u "请选择“项目文件管家”的数据根目录。以后可以直接在这里找到每个项目的真实文件夹。"
  Pop $0
  ${NSD_CreateText} 0 35u -86u 14u "$PKDataDir"
  Pop $PKDataInput
  ${NSD_CreateButton} -78u 33u 78u 17u "浏览…"
  Pop $PKDataBrowse
  ${NSD_OnClick} $PKDataBrowse PKDataBrowseClick

  ${NSD_CreateLabel} 0 61u 100% 38u "数据目录会包含：项目库、版本库、回收站和系统数据。升级或卸载程序时，这里的内容默认保留。"
  Pop $0
  ${NSD_CreateLabel} 0 103u 100% 26u "目录需要可写。若选择了已有其他资料的目录，安装器会在其下建立“项目文件管家数据”子目录。"
  Pop $0
  nsDialogs::Show
FunctionEnd

Function PKDataBrowseClick
  nsDialogs::SelectFolderDialog "选择项目文件管家数据目录" "$PKDataDir"
  Pop $0
  ${If} $0 != "error"
  ${AndIf} $0 != ""
    ${NSD_SetText} $PKDataInput "$0"
  ${EndIf}
FunctionEnd

Function PKDataLeave
  ${NSD_GetText} $PKDataInput $PKDataDir
  StrCpy $PKDataDir $PKDataDir ""
  ${If} $PKDataDir == ""
    MessageBox MB_OK|MB_ICONEXCLAMATION "请选择数据保存位置。"
    Abort
  ${EndIf}

  CreateDirectory "$PKDataDir"
  ClearErrors
  FileOpen $0 "$PKDataDir\.project-file-keeper-write-test" w
  ${If} $0 == ""
    MessageBox MB_OK|MB_ICONSTOP "无法写入所选目录。请选择当前用户有写入权限的位置。"
    Abort
  ${EndIf}
  FileClose $0
  Delete "$PKDataDir\.project-file-keeper-write-test"

  StrCpy $1 "0"
  FindFirst $2 $3 "$PKDataDir\*"
  ${If} $2 != ""
    ${Do}
      ${If} $3 != "."
      ${AndIf} $3 != ".."
      ${AndIf} $3 != ""
        StrCpy $1 "1"
      ${EndIf}
      FindNext $2 $3
      ${If} $3 == ""
        ${ExitDo}
      ${EndIf}
    ${Loop}
    FindClose $2
  ${EndIf}

  ${If} $1 == "1"
    ClearErrors
    IfFileExists "$PKDataDir\系统数据\*.*" PKDataManaged 0
    StrCpy $PKDataDir "$PKDataDir\项目文件管家数据"
    CreateDirectory "$PKDataDir"
    ClearErrors
    FileOpen $0 "$PKDataDir\.project-file-keeper-write-test" w
    ${If} $0 == ""
      MessageBox MB_OK|MB_ICONSTOP "无法在所选目录下建立可写的数据子目录，请另选位置。"
      Abort
    ${EndIf}
    FileClose $0
    Delete "$PKDataDir\.project-file-keeper-write-test"
    MessageBox MB_OK|MB_ICONINFORMATION "所选目录已经包含其他资料。为保护这些文件，数据将保存在：$PKDataDir"
  ${EndIf}
  PKDataManaged:
FunctionEnd

!macro customInstall
  CreateDirectory "$PKDataDir"
  WriteRegStr HKCU "Software\ProjectFileKeeper" "DataRoot" "$PKDataDir"
  FileOpen $0 "$INSTDIR\data-root.txt" w
  FileWriteUTF16LE /BOM $0 "$PKDataDir"
  FileClose $0
!macroend

!endif

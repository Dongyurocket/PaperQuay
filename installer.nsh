; PaperQuay 自定义 NSIS 安装脚本
;
; 覆盖 electron-builder 默认的 CHECK_APP_RUNNING 检测逻辑。
; 默认实现（templates/nsis/include/allowOnlyOneInstallerInstance.nsh）在检测到
; 安装目录下存在进程时会弹窗要求用户手动关闭，杀不掉则死循环提示，导致
; "窗口早已关闭但安装器仍报正在运行"（残留的无窗口 Electron 子进程，
; 如 renderer / gpu / utility / crashpad-handler，进程名都是 PaperQuay.exe）。
;
; 这里改为：自动结束安装目录下的残留进程并等待重试，仅多次强杀失败后才提示用户。
;
; 说明：
; - $PowerShellPath / $CmdPath 由外层 CHECK_APP_RUNNING 宏在插入本宏前定义。
; - nsProcess.nsh 无论是否定义 customCheckAppRunning 都会被包含，可直接使用。
; - 本宏同时作用于安装段和卸载段（两处都会插入 CHECK_APP_RUNNING）。

!macro customCheckAppRunning
  Var /GLOBAL pqRetry
  StrCpy $pqRetry 0

  ; 通过环境变量传递 $INSTDIR，避免路径含单引号（如 C:\Users\O'Brien\...）时破坏 PowerShell 单引号字符串或引发注入。
  Push $0
  StrCpy $0 "$INSTDIR"
  System::Call 'kernel32::SetEnvironmentVariable(t "PAPERQUAY_INSTDIR", t r0)'
  Pop $0

  pq_check_running:
    ; 只按可执行文件路径匹配本安装目录，不能按进程名兜底：
    ; 同一台机器可能同时装有正式版或 MCP server（进程名同样是 PaperQuay.exe），
    ; 按名 Kill 会误杀其它安装目录的进程，也会让临时目录安装被无关进程阻断。
    ; 用父目录 -ieq $$env:PAPERQUAY_INSTDIR 做边界匹配：StartsWith 会把 PaperQuay Beta 当成 PaperQuay。
    nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -C "if ((Get-CimInstance -ClassName Win32_Process | ? {$$_.Path -and [IO.Path]::GetDirectoryName($$_.Path) -ieq $$env:PAPERQUAY_INSTDIR}).Count -gt 0) { exit 0 } else { exit 1 }"`
    Pop $R0
    ${if} $R0 == 0
      Goto pq_found
    ${endIf}
    ; PowerShell 不可用时无法安全判断进程归属，直接按未运行处理。
    Goto pq_not_running

  pq_found:
    IntOp $pqRetry $pqRetry + 1
    ${if} $pqRetry > 4
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "PaperQuay 的残留进程无法自动关闭。$\n请打开任务管理器，结束安装目录 $INSTDIR 下的 PaperQuay.exe 后点击“重试”。" IDRETRY pq_retry_reset
      System::Call 'kernel32::SetEnvironmentVariable(t "PAPERQUAY_INSTDIR", i 0)'
      Quit
      pq_retry_reset:
        StrCpy $pqRetry 0
        Goto pq_check_running
    ${endIf}

    DetailPrint "正在关闭残留的 PaperQuay 进程..."
    ; 按路径精确结束，避免误杀其他目录下的同名进程
    nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -C "Get-CimInstance -ClassName Win32_Process | ? {$$_.Path -and [IO.Path]::GetDirectoryName($$_.Path) -ieq $$env:PAPERQUAY_INSTDIR} | % { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }"`
    Pop $R0
    ; 不再按进程名兜底 Kill：那会误杀其它安装目录的 PaperQuay/MCP 进程。
    ; 给进程退出和文件句柄释放留出时间
    Sleep 1500
    Goto pq_check_running

  pq_not_running:
    System::Call 'kernel32::SetEnvironmentVariable(t "PAPERQUAY_INSTDIR", i 0)'
!macroend

; ============================================================================
; PaperQuay `pq` CLI Opt-In HKCU PATH Integration (D7)
; ============================================================================
; - 严格 opt-in：默认不勾选；仅在用户主动勾选（或静默参数 /ADD_PQ_TO_PATH / 升级保留）时生效。
; - 仅读写当前用户 HKCU\Environment\Path（绝不触碰 HKLM machine-wide Path）。
; - 读取时保留未展开的 REG_EXPAND_SZ 变量（DoNotExpandEnvironmentNames），
;   追加时去重且不覆盖已有条目，卸载时仅精确移除自身添加的路径片段，绝不破坏用户后来新增的 PATH。
; - 变更后广播 WM_SETTINGCHANGE 通知新终端生效。

!macro customHeader
  !include "nsDialogs.nsh"
  !include "WinMessages.nsh"
!macroend

!macro customPageAfterChangeDir
  Var /GLOBAL pqCliPathDialog
  Var /GLOBAL pqCliPathCheckbox
  Var /GLOBAL pqAddCliToPath

  Page custom pqCliPathPageCreate pqCliPathPageLeave

  Function pqCliPathPageCreate
    StrCpy $pqAddCliToPath "0"

    ; 升级安装不打断用户：若此前已 opt-in 写入过 HKCU PATH，则保留启用状态并跳过交互页。
    ${if} ${isUpdated}
      ReadRegStr $0 HKCU "Software\PaperQuay" "CliPathEntry"
      ${if} $0 != ""
        StrCpy $pqAddCliToPath "1"
      ${endIf}
      Abort
    ${endIf}

    ; 支持静默/自动化参数 /ADD_PQ_TO_PATH 显式 opt-in。
    ClearErrors
    ${GetParameters} $0
    ${GetOptions} $0 "/ADD_PQ_TO_PATH" $1
    ${ifNot} ${Errors}
      StrCpy $pqAddCliToPath "1"
    ${endIf}

    !insertmacro MUI_HEADER_TEXT "PaperQuay CLI (pq) 选项" "选择是否将 pq 命令行工具加入当前用户 PATH（可选）"
    nsDialogs::Create 1018
    Pop $pqCliPathDialog
    ${if} $pqCliPathDialog == error
      Abort
    ${endIf}

    ${NSD_CreateCheckbox} 0 12u 100% 14u "将 pq CLI 加入当前用户 PATH（仅 HKCU，不修改系统环境变量）"
    Pop $pqCliPathCheckbox
    ${if} $pqAddCliToPath == "1"
      ${NSD_Check} $pqCliPathCheckbox
    ${else}
      ${NSD_Uncheck} $pqCliPathCheckbox
    ${endIf}

    ${NSD_CreateLabel} 12u 32u 92% 54u "勾选后可在新打开的终端中直接运行 pq 命令（仅修改当前用户 HKCU\Environment\Path，并广播 WM_SETTINGCHANGE）。安装后也可随时在桌面端「设置 -> MCP 服务与 CLI」中一键开关 PATH 或修复双垫片，或在终端运行 pq doctor env 排查 PATH 遮蔽。卸载 PaperQuay 时仅精确移除本安装器添加的路径片段，绝不覆盖您后来新增的 PATH 条目。"
    Pop $0

    nsDialogs::Show
  FunctionEnd

  Function pqCliPathPageLeave
    ${NSD_GetState} $pqCliPathCheckbox $0
    ${if} $0 == ${BST_CHECKED}
      StrCpy $pqAddCliToPath "1"
    ${else}
      StrCpy $pqAddCliToPath "0"
    ${endIf}
  FunctionEnd
!macroend

!macro customInstall
  ; 若资源包内包含 pq.cmd，则同步放置到安装根目录与 PaperQuay.exe 同级。
  ${if} ${FileExists} "$INSTDIR\resources\paperquay-mcp\pq.cmd"
    CopyFiles /SILENT "$INSTDIR\resources\paperquay-mcp\pq.cmd" "$INSTDIR\pq.cmd"
  ${endIf}

  ; 静默安装或升级路径兜底检查：允许 /ADD_PQ_TO_PATH 或沿用已记录的 HKCU opt-in。
  ${if} $pqAddCliToPath != "1"
    ClearErrors
    ${GetParameters} $0
    ${GetOptions} $0 "/ADD_PQ_TO_PATH" $1
    ${ifNot} ${Errors}
      StrCpy $pqAddCliToPath "1"
    ${elseIf} ${isUpdated}
      ReadRegStr $2 HKCU "Software\PaperQuay" "CliPathEntry"
      ${if} $2 != ""
        StrCpy $pqAddCliToPath "1"
      ${endIf}
    ${endIf}
  ${endIf}

  ${if} $pqAddCliToPath == "1"
    Push $0
    Push $1
    StrCpy $0 "$INSTDIR"
    System::Call 'kernel32::SetEnvironmentVariable(t "PAPERQUAY_CLI_PATH_DIR", t r0)'

    StrCpy $1 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
    ${ifNot} ${FileExists} "$1"
      StrCpy $1 "powershell.exe"
    ${endIf}

    ; 仅修改 HKCU\Environment\Path（REG_EXPAND_SZ），绝不碰 HKLM。
    nsExec::Exec `"$1" -NoProfile -NonInteractive -C "$$target = ($$env:PAPERQUAY_CLI_PATH_DIR).Trim().TrimEnd('\'); if (-not $$target) { exit 0 }; $$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $$true); if (-not $$k) { exit 1 }; try { $$cur = [string]$$k.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $$parts = @($$cur -split ';' | ? { $$_.Trim() -ne '' }); $$exists = $$false; foreach ($$p in $$parts) { if ($$p.Trim().TrimEnd('\') -ieq $$target) { $$exists = $$true; break } }; if (-not $$exists) { $$parts += $$env:PAPERQUAY_CLI_PATH_DIR.Trim(); $$k.SetValue('Path', ($$parts -join ';'), [Microsoft.Win32.RegistryValueKind]::ExpandString) } } finally { $$k.Close() }"`
    Pop $R0
    ${if} $R0 == 0
      WriteRegStr HKCU "Software\PaperQuay" "CliPathEntry" "$INSTDIR"
      ; 广播 WM_SETTINGCHANGE，通知资源管理器与新终端刷新当前用户环境变量。
      SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=5000
      DetailPrint "已将 PaperQuay CLI (pq) 路径写入当前用户 PATH。"
    ${else}
      DetailPrint "警告：写入当前用户 HKCU PATH 失败（PowerShell 退出码 $R0）。安装完成后可在「设置 -> MCP 服务与 CLI」中一键开启，或运行 pq doctor env 检查环境。"
    ${endIf}

    System::Call 'kernel32::SetEnvironmentVariable(t "PAPERQUAY_CLI_PATH_DIR", i 0)'
    Pop $1
    Pop $0
  ${endIf}
!macroend

!macro customUnInstall
  ; 升级期间保留 HKCU PATH 条目；仅在正式卸载时精确移除本安装器写入的路径片段。
  ${ifNot} ${isUpdated}
    Push $0
    Push $1
    ReadRegStr $0 HKCU "Software\PaperQuay" "CliPathEntry"
    ${if} $0 != ""
      System::Call 'kernel32::SetEnvironmentVariable(t "PAPERQUAY_CLI_PATH_DIR", t r0)'

      StrCpy $1 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
      ${ifNot} ${FileExists} "$1"
        StrCpy $1 "powershell.exe"
      ${endIf}

      ; 仅从 HKCU\Environment\Path 精确删除自身片段，绝不覆盖用户后来新增的 PATH 条目。
      nsExec::Exec `"$1" -NoProfile -NonInteractive -C "$$target = ($$env:PAPERQUAY_CLI_PATH_DIR).Trim().TrimEnd('\'); if (-not $$target) { exit 0 }; $$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $$true); if (-not $$k) { exit 0 }; try { $$cur = [string]$$k.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $$kept = @($$cur -split ';' | ? { $$s = $$_.Trim(); $$s -ne '' -and ($$s.TrimEnd('\') -ine $$target) }); $$k.SetValue('Path', ($$kept -join ';'), [Microsoft.Win32.RegistryValueKind]::ExpandString) } finally { $$k.Close() }"`
      Pop $R0
      ${if} $R0 != 0
        DetailPrint "警告：从当前用户 HKCU PATH 移除 PaperQuay 路径失败（PowerShell 退出码 $R0）。"
      ${endIf}

      DeleteRegValue HKCU "Software\PaperQuay" "CliPathEntry"
      SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=5000
      System::Call 'kernel32::SetEnvironmentVariable(t "PAPERQUAY_CLI_PATH_DIR", i 0)'
    ${endIf}
    Pop $1
    Pop $0
  ${endIf}
!macroend

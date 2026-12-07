; VideoWorkbench NSIS 护栏（electron-builder nsis.include 挂载）
;
; 这份文件被 NsisTarget.computeCommonInstallerScriptHeader 拼在 installer.nsi 之前，
; 所以它只放 !macro 定义，不放立即执行的语句 —— 宏体到 !insertmacro 那一刻才展开，
; 那时 common.nsh 已定义 APP_EXECUTABLE_FILENAME。
;
; 两件事，都在这一份里：
;   1) customInit：VideoWorkbench.exe / VideoWorkbenchSidecar.exe 还在跑就拦下安装，
;      中文提示先关掉再重来。electron-builder 自带的 CHECK_APP_RUNNING 只认
;      VideoWorkbench.exe（文案是英文 appRunning），不认 sidecar；这里补 sidecar 并
;      把话说清楚。自带那个仍然保留当兜底，不覆盖、不替换。
;   2) customUnInstall：显式声明 %USERPROFILE%\.video-workbench 活过卸载。
;
; 实现选择：nsExec::Exec + tasklist/findstr，不用 nsProcess 插件。
;   - nsExec 是 NSIS 自带插件，electron-builder 模板（allowOnlyOneInstallerInstance.nsh）
;     本来就在用，构建链一定有；
;   - nsProcess 属于 nsis-resources 附加插件，不保证在缓存里；而且 executeMakensis
;     固定带 -WX（warnings as errors），缺插件会直接把构建判失败。
;   - 这条 tasklist 管道与模板 FIND_PROCESS 的 fallback 分支逐字同形，返回值语义也同：
;     nsExec 推出被调用程序的退出码，findstr 命中（进程在）为 0。
;
; 只判 IfSilent，不判 isUpdated：自动更新 / 静默升级一律带 --updated 且同时是 silent，
; IfSilent 已经把它们全兜住，而 isUpdated 那个 flag 宏要 LogicLib 的 ${if} 才用得上，
; 这里不引入 LogicLib 依赖。IfSilent 是 NSIS 原生指令。
;
; 编码：UTF-8 无 BOM、LF。executeMakensis 固定传 -INPUTCHARSET UTF8，中文直接写。
;
; 语法注意：不用反斜杠续行（NSIS 的续行在 -WX 下不可靠），每条语句一行；
; 会被展开两次的 WB_CHECK_PROCESS_NOT_RUNNING 里不留具名标签，跳转一律用相对偏移。

; --- 1) 安装前：进程占用检查 ------------------------------------------------
; customInit 由 installer.nsi 的 .onInit 只 insert 一次，所以这里的具名标签安全。
!macro customInit
  IfSilent wbSkipProcessCheck
  !insertmacro WB_CHECK_PROCESS_NOT_RUNNING "${APP_EXECUTABLE_FILENAME}" "Sublate 正在运行。$\r$\n$\r$\n请先完全退出程序（含托盘图标），再重新运行安装程序。"
  !insertmacro WB_CHECK_PROCESS_NOT_RUNNING "VideoWorkbenchSidecar.exe" "Sublate 的后台进程 VideoWorkbenchSidecar.exe 仍在运行。$\r$\n$\r$\n请在任务管理器中结束它，再重新运行安装程序。"
  wbSkipProcessCheck:
!macroend

; 进程在跑就弹中文提示并 Quit（中止安装）。
; StrCmp $R0 0 0 +3：相等（=0，进程在）跳 0 即落下去执行 MessageBox；
; 不相等跳 +3，正好越过 MessageBox 与 Quit 两条，落到宏末尾。
; 这个宏会被 insert 两次，所以绝不能用具名标签。
!macro WB_CHECK_PROCESS_NOT_RUNNING _FILE _MESSAGE
  nsExec::Exec `"$SYSDIR\cmd.exe" /C tasklist /FI "IMAGENAME eq ${_FILE}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${_FILE}\""`
  Pop $R0
  StrCmp $R0 0 0 +3
  MessageBox MB_OK|MB_ICONEXCLAMATION "${_MESSAGE}"
  Quit
!macroend

; --- 2) 安装后：清理旧品牌快捷方式并刷新图标缓存 ----------------------------
; 旧版 VideoWorkbench.lnk 与 Sublate.lnk 共享同一 AppUserModelID（com.videoworkbench.desktop），
; 若残留旧快捷方式，Windows 任务栏会沿用旧程序图标；安装完成后清理并通知 Shell 刷新。
!macro customInstall
  Delete "$SMPROGRAMS\VideoWorkbench.lnk"
  System::Call 'shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
!macroend

; --- 3) 卸载：保留用户数据 --------------------------------------------------
; electron-builder 的 RMDir 只受 DELETE_APP_DATA_ON_UNINSTALL 控制，本仓库
; electron-builder.yml 里 deleteAppDataOnUninstall: false，那条腿本来就没开；
; 但它兜的是 %APPDATA%\VideoWorkbench（Electron userData），并不认识
; %USERPROFILE%\.video-workbench（配置 / 缓存 / 项目库）。这里把「不删」写成
; 显式行为 + 现场日志，并给以后想加 --delete-app-data 的人留一句边界说明。
!macro customUnInstall
  DetailPrint "保留用户数据目录：%USERPROFILE%\.video-workbench（配置 / 缓存 / 项目库）"
  DetailPrint "卸载不会删除该目录；如需彻底清理，请手动删除。"
!macroend

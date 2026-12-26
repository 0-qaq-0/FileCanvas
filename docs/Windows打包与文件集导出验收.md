# Windows 打包与文件集导出验收

## 启动慢的技术依据（非实测性能报告）

0.6.0 的 package:win 只有 electron-builder 的 portable 目标，既不是已经展开的应用目录，也不是一次性安装包。锁定的 app-builder-lib 使用了 templates/nsis/portable.nsi：设定 $INSTDIR 到插件临时目录的 app（或指定的 TEMP 路径），展开应用，等待程序退出后清理。其 templates/nsis/include/extractAppPackage.nsh 在默认 7z 路径先将内容解到 $PLUGINSDIR\7z-out，再 CopyFiles 到 $OUTDIR。该版本的 NsisTarget 默认未启用 portable 的 useZip 参数，所以这是源码可见的自解压加复制行为。

这能解释重复解包及额外写入的反馈，但不是对某台 Windows 或 600 MB 数字的实测。目录版不需要在每次启动时运行单文件压缩启动器；Electron 常规缓存和用户数据写入仍可能发生在 C 盘，不承诺零写入。

## 构建及文件布局

执行 npm ci、npm run package:win -- --out-dir release-trial。两个同版本目标及一份清单：

| 文件                            | 使用方法                                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------------------- |
| FileCanvas-版本-Windows-x64.exe | 原版单文件 EXE，临时试用                                                                    |
| FileCanvas-版本-Windows-x64.zip | 完整解压到用户选择的目录，直接双击其中的 FileCanvas.exe，保留所有 DLL、resources 等伴随文件 |
| SHA256SUMS-版本.txt             | 核对两份包的 SHA256                                                                         |

程序已明确使用当前用户 %APPDATA%\FileCanvas，开发版另用 %APPDATA%\FileCanvas-Development。两种发行方式使用相同的正式用户数据；不得同时启动。请把 ZIP 解压到专用应用目录，不要将真实文件混放其中。本次不包含安装器，待安全安装及卸载流程独立验证后再考虑。未签名的 Windows 包可能被 SmartScreen 提示，请在正式发布前验证签名与来源，不建议绕过安全软件。

新的手动 GitHub Actions Windows 打包流程只上传工作流产物，不创建 GitHub Release；不需要触发远端工作流才能本地构建。

## Windows 实机验证（发布前）

建议在专用 Windows 测试机或独立测试用户中执行，勿使用已有真实项目。以普通用户和虚构临时文件检查解压/启动/退出。

1. 验证两个文件 SHA256：Get-FileHash -Algorithm SHA256 -LiteralPath <文件>；用解压器核验 ZIP 中存在 FileCanvas.exe、resources/app.asar 及 Electron 依赖。不要把含资料的目录作为解压目标。
2. ZIP 解压到一个空的测试目录（例如其他盘的实验目录），两次分别直接运行 FileCanvas.exe；记录冷启动及第二次启动到主窗口出现的时间。以原版单文件 EXE 重复对照。每轮都完全退出，控制设备状态与文件集规模，不将一次测试推广为通用速度。
3. 可用 Process Monitor 记录 FileCanvas.exe 当前进程及其子进程的 WriteFile、CreateFile、SetEndOfFile 等事件；按应用启动时间与 C 盘临时目录筛选，分别统计实际 I/O 字节和临时目录峰值占用，截图并记录路径。区分解包和 Chromium 缓存、日志、项目数据。单文件版应观察到解包和清理；目录版不应再次展开整套程序。
4. 用不同来源的同名文件、已加入画布文件夹、重复选择同一文件、外部改名或删除的文件试 ZIP：只应打包画布中已导入且合法的原件，一次只收录一个源路径，同名项添加编号，缺失报告可见。已有目标 ZIP（即便它本身是源文件）必须拒绝覆盖，符号链接/目录联接及根外路径不得打包。检查源目录路径和文件 SHA256 在导出前后完全一致。
5. 跑 npm test、npm run test:sets、npm run build、node tests/smoke/smoke-package.mjs --demo 和 tests/smoke/smoke-portable.ps1；打包输出目录非默认时，设置 FILECANVAS_RELEASE_DIR 指向实际测试构建目录。

在 Linux 中通过的单元/构建测试无法替代 Windows 上的运行时验证；只有在真实 Windows 中确认测试结果后才能宣布启动性能表现。

## 安全验证边界

Windows 实际移动与撤销删除源或恢复链接时，必须使用源码构建的 Win32 安全组件；它保持恢复链接的读锁，拒绝共享写入和删除，按已记录的卷序号、文件ID及大小/时间或旧日志SHA256核验两个句柄，并通过 SetFileInformationByHandle 操作已验证的待删除句柄。授权根目录及祖先目录逐级打开、核验实际路径并在本次组件会话内保持禁止重命名/删除的句柄锁，但允许正常新增子项；每次实际删除再逐级取得禁止写入/删除的严格目录锁，并与会话祖先的身份比较。拒绝符号链接、目录联接、启用大小写敏感属性的目录及无法确认该属性的文件系统。新计划与恢复记录保存根目录卷序号及文件ID；再次启动组件时核对旧身份，防止预览后或恢复前根目录被替换。旧日志没有历史根目录身份，只能绑定当前授权根并严格校验原有文件身份和内容。组件只支持已验证的本机 NTFS，缺失、断开、权限不够或核验失败会停止操作并保留恢复记录，不退回 Node 路径删除。虚拟文件集和 ZIP 导出不依赖该组件。

预览和实际应用前都会对所有涉及的源目录和已有目标祖先执行原生目录预检，不要求预先创建目标目录；实际删除时仍会重新获取严格句柄并核验，预检不是对未来并发变化的保证。如果一项文件因后续变化阻断正常批量恢复，程序独立核对其他文件，并尽可能用已有安全链接补回缺失的原路径；不覆盖占用的原位置、不清理其他恢复或目标链接。恢复记录逐项保存可确认、已补回及仍阻断的文件，继续提示恢复未完成，待排除原因后再执行完整恢复。

构建使用 Windows 自带 .NET Framework 4.x 的 Framework64 csc.exe 编译 app/electron/native/GuardedRemove.cs；无需管理员、无需另下载二进制。npm run build 和 npm run dev 均从同一源码构建 dist/native/guarded-removal.exe，打包将它放进 resources/native，不从 ASAR 内运行。Windows 以外的开发环境可构建界面、运行模型单测，但实际移动功能拒绝执行；Windows 打包须在 Windows 完成。缺少编译器时明确报错。发布前仍应独立核验并发变化、锁失败、程序意外退出恢复、真实发行包运行及文件系统兼容性；临时 ZIP 和探针清理的 Node 路径操作不属于这个句柄级移动保护范围。

ZIP 生成失败保留原始错误；若发布后发现目标身份与持有的暂存对象不符，则报错并保留无法确认归属的目标，不会把它当作成功导出的 ZIP，也不自动删除未知文件。

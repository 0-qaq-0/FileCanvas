# Windows 打包与文件集导出验收

## 启动慢的技术依据（非实测性能报告）

0.6.0 的 package:win 只有 electron-builder 的 portable 目标，既不是已经展开的应用目录，也不是一次性安装包。锁定的 app-builder-lib 使用了 templates/nsis/portable.nsi：设定 $INSTDIR 到插件临时目录的 app（或指定的 TEMP 路径），展开应用，等待程序退出后清理。其 templates/nsis/include/extractAppPackage.nsh 在默认 7z 路径先将内容解到 $PLUGINSDIR\7z-out，再 CopyFiles 到 $OUTDIR。该版本的 NsisTarget 默认未启用 portable 的 useZip 参数，所以这是源码可见的自解压加复制行为。

这能解释重复解包及额外写入的反馈，但不是对某台 Windows 或 600 MB 数字的实测。目录版和安装版不需要在每次启动时运行单文件压缩启动器；Electron 常规缓存和用户数据写入仍可能发生在 C 盘，不承诺零写入。

## 构建及文件布局

执行 npm ci、npm run package:win -- --out-dir release-trial。三个同版本目标及一份清单：

| 文件                                  | 使用方法                                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------------------------- |
| FileCanvas-版本-Windows-x64.exe       | 原版单文件 EXE，临时试用                                                                    |
| FileCanvas-版本-Windows-x64.zip       | 完整解压到用户选择的目录，直接双击其中的 FileCanvas.exe，保留所有 DLL、resources 等伴随文件 |
| FileCanvas-版本-Windows-x64-Setup.exe | 当前用户安装为默认选择，可选安装目录；卸载默认保留 %APPDATA%\FileCanvas                     |
| SHA256SUMS-版本.txt                   | 核对三份包的 SHA256                                                                         |

程序已明确使用当前用户 %APPDATA%\FileCanvas，开发版另用 %APPDATA%\FileCanvas-Development。三种发行方式使用相同的正式用户数据；不得同时启动。安装与卸载不应选择用户已保存真实资料的目录。不要运行含 --delete-app-data 的卸载命令。未签名的 Windows 包可能被 SmartScreen 提示，请在正式发布前验证签名与来源，不建议绕过安全软件。

新的手动 GitHub Actions Windows 打包流程只上传工作流产物，不创建 GitHub Release；不需要触发远端工作流才能本地构建。

## Windows 实机验证（发布前）

建议在专用 Windows 测试机或独立测试用户中执行，勿使用已有真实项目。以普通用户和虚构临时文件检查安装/启动/卸载。

1. 验证三个文件 SHA256：Get-FileHash -Algorithm SHA256 -LiteralPath <文件>；用解压器核验 ZIP 中存在 FileCanvas.exe、resources/app.asar 及 Electron 依赖。不要把含资料的目录作为安装目标。
2. ZIP 解压到一个空的测试目录（例如其他盘的实验目录），两次分别直接运行 FileCanvas.exe；记录冷启动及第二次启动到主窗口出现的时间。以原版单文件 EXE、Setup 安装后的应用重复对照。每轮都完全退出，控制设备状态与文件集规模，不将一次测试推广为通用速度。
3. 可用 Process Monitor 记录 FileCanvas.exe 当前进程及其子进程的 WriteFile、CreateFile、SetEndOfFile 等事件；按应用启动时间与 C 盘临时目录筛选，分别统计实际 I/O 字节和临时目录峰值占用，截图并记录路径。区分解包和 Chromium 缓存、日志、项目数据。单文件版应观察到解包和清理；目录版与安装版不应再次展开整套程序。
4. 安装时选择当前用户和空的自定义目录，验证无需管理员许可的正常用户安装路径。关闭、重开、升级同目录、卸载（不选删除数据），验证程序及 %APPDATA%\FileCanvas 的项目 JSON、原文件测试目录及内容哈希。在专用测试用户里进行；原真实项目不参与。
5. 用不同来源的同名文件、已加入画布文件夹、重复选择同一文件、外部改名或删除的文件试 ZIP：只应打包画布中已导入且合法的原件，一次只收录一个源路径，同名项添加编号，缺失报告可见。已有目标 ZIP（即便它本身是源文件）必须拒绝覆盖，符号链接/目录联接及根外路径不得打包。检查源目录路径和文件 SHA256 在导出前后完全一致。
6. 跑 npm test、npm run test:sets、npm run build、node tests/smoke/smoke-package.mjs --demo 和 tests/smoke/smoke-portable.ps1；打包输出目录非默认时，设置 FILECANVAS_RELEASE_DIR 指向实际测试构建目录。

在 Linux 中通过的单元/构建测试无法替代 Windows 上的运行时验证；只有在真实 Windows 中确认测试结果后才能宣布安装、升级、卸载与启动性能表现。

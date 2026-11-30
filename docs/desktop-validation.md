# 桌面首版验收记录

日期：2026-11-27（Asia/Shanghai）。实现规格见 `docs/superpowers/specs/2026-11-27-desktop-implementation.md`。

## 2026-11-30 发布修复复验

- 发布位置改为 `ImagineWorkbench-builds/ImagineWorkbench-win32-x64/ImagineWorkbench.exe`。在项目旁的同盘临时目录生成完整文件，再整体移动到发布目录，避免继承工作区的 Low 完整性标签与受限目录权限；不修改工作区权限。
- 原包在此目录中启动时退出 `0x80000003`，仅替换 EXE 后仍无法读取界面文件；按新流程生成完整包后可正常启动。
- `npm test`：39 项通过、0 失败。打包 EXE 的 `--smoke-test`：退出码 0，42 项界面交互检查通过，包含关闭后立即重新打开编辑框的回归检查。
- 正常启动可见窗口、进程响应、正常关闭退出码 0；该次运行没有新增 ImagineWorkbench 的 Application 1000 崩溃事件。
- 最新本机证据位于 `ImagineWorkbench-builds/diagnostics/final-smoke-1796008412231/`；已查看 `desktop.png`，主要界面正常显示。检查使用隔离数据及假凭证，未发送真实计费请求。
- 完整 ZIP 在普通临时目录解压后运行 `--smoke-test`：退出码 0，42 项界面检查通过；证据位于 `ImagineWorkbench-builds/diagnostics/zip-smoke-1796008866890/`。
- Electron 同步 safeStorage 的弃用提示仍存在；真实供应商验收仍待完成。

## 验证范围（2026-11-27 原始记录）

本轮建立 Electron 桌面应用及本地数据闭环。供应商适配器面向真实 HTTPS API；自动化验证通过注入明确的固定响应测试协议与状态，不会调用计费接口。

| 检查 | 本轮结果 |
| --- | --- |
| `npm test` | 39 项通过、0 失败。覆盖路由、流式解析、网络限制、持久化、重复提交、重启恢复、部分图片保存和密钥保护。 |
| `npm run check` | 文档链接、迁移清单及桌面 JavaScript 语法通过。 |
| `npm run smoke` | 实际 Electron 隐藏窗口与 SQLite、IPC、系统加密存储运行通过；41 项界面交互检查通过。 |
| 图片解码 | 实际 Chromium WebP 解码通过；PNG/JPEG 使用原生解码校验。 |
| `npm run package` | 已生成 Windows x64 便携目录及 `ImagineWorkbench.exe`。 |
| 打包程序 `--smoke-test` | 退出码 0；41 项界面交互检查、隔离 preload、IPC、SQLite 和 WebP 解码通过。 |
| 真实供应商对话 / 生图 | 未执行：没有授权测试密钥；仍是首版完整验收的待完成项。 |

界面检查涵盖供应商与模型增删改、实际系统加密保存、密钥不回显、同名模型分组、停用后要求重新选择、草稿保留、图片参数、历史搜索、图库、收藏和设置。剪贴板只查询写入权限，不读取或改动用户剪贴板。测试目录使用假凭证，检查结束确认未创建任何供应商任务。

本机证据（不提交自动生成目录）：`test-results/desktop-smoke.json`、`test-results/desktop.png`、`test-results/packaged/desktop-smoke.json`、`test-results/packaged/desktop.png`。已查看工作台截图，未发现布局遮挡。

## 可复现命令

```sh
npm install
npm test
npm run check
npm run smoke
npm run package
```

`npm run smoke` 使用隐藏的实际 Electron 窗口及独立的 `test-results/smoke-data`，不会读取正常应用的数据。`npm run package` 生成 `ImagineWorkbench-builds/ImagineWorkbench-win32-x64/ImagineWorkbench.exe`，保留同目录运行时文件；不要只复制 exe。重复打包前将上一次发布目录移动归档。

打包后的检查可在 PowerShell 中设置 `$env:WORKBENCH_SMOKE_DIR` 为本项目 `test-results/packaged` 的绝对路径，再使用 `--smoke-test` 参数启动可执行程序。测试目录与发布目录分开，发布产物不携带测试记录或测试密钥。

## 尚待执行的真实供应商验收

本轮没有用户提供的授权 API 密钥，因此以下事项保留为待验收，不由模拟测试代替：

1. 在应用内添加 OpenAI 或已确认支持所需接口的供应商地址和密钥。
2. 手动填写账户可用的实际文字模型及图片模型 ID、尺寸、张数与参考图能力。
3. 测试连接，记录接口是否支持模型列表；该结果不能替代生成验证。
4. 发送文字消息并确认模型回复，再继续一次对话。
5. 发送一张图的真实生成请求，确认任务成功、图片可打开、收藏与导出可用。
6. 若模型支持参考图，通过 Images edits 接口执行一次编辑请求。
7. 退出并重新启动，确认历史、提示词、模型、参数和图片仍然可用；更改供应商名称后旧记录保持原始名称。
8. 复用参数，确认只填入草稿；需要再次付费时由用户明确发送。出现状态待确认时先检查供应商记录。

记录供应商、模型 ID、日期、输入类型和参数；不记录密钥。完成上述真实生图后，才可将设计中的“至少一个真实生图供应商闭环”标为通过。

## 已知范围

- 图片适配仅涵盖同步 OpenAI Images 响应；异步任务轮询及其他原生协议尚未实现。
- 文本工具调用、多模态文字问答、云同步、多用户注册、Agent 预设后置。
- 本地网络和 HTTP 模型服务不在当前允许的供应商地址范围内；尚无自定义代理设置。
- 生成失败、超时和中断不会自动重试；用户主动重新发送会创建新任务。
- 本地数据长期保留；本版不提供自动清理和跨机器密钥迁移。删除对话保留已生成图片及作品快照。
- Windows 便携版本尚未进行安装器、代码签名或跨平台发布验收。
- 本版锁定 Electron 45.5.0；同步 safeStorage 调用在该版本仍可用并提示弃用，升级 Electron 前应迁移为异步凭证接口并重新验证。

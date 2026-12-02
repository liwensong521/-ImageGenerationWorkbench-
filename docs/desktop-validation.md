# 桌面首版验收记录

更新：2026-11-30（Asia/Shanghai）。首版规格见 `docs/superpowers/specs/2026-11-27-desktop-implementation.md`；本轮设计与账本见 `docs/superpowers/specs/2026-11-30-desktop-completion-design.md`、`docs/superpowers/plans/2026-11-30-desktop-completion.md`。

## 2026-11-30 桌面功能完善复验

- 完整回归：`node --test --test-isolation=none tests/*.test.cjs`，142 项通过、0 失败、0 跳过。覆盖 61 项备份恢复、23 项 service、21 项 renderer、14 项适配器，以及网络、导出、native 目录选择与 SQLite／凭证测试。
- 回归使用真实临时 SQLite 和磁盘，外部供应商／系统目录选择边界使用明确固定响应；没有读取正式密钥、修改正式用户数据或发送计费请求。
- 覆盖排队取消不发送、运行取消保留部分结果并标为待确认、usage 的 0 与缺失、画质与流式用量显式配置、已受理但刷新失败、未知提交结果沿用幂等 ID、全文检索、素材删除和批量导出、维护互斥、恢复后清理旧草稿与过期刷新。
- 备份覆盖完整往返、原图缺失、损坏／重算哈希恶意数据、路径穿越／链接／硬链接、超限数据、复制期间变更、恢复点创建失败及文件／数据库切换失败回滚。备份不含明文密钥，保留原系统加密文件；SHA256 仅检错，不证明来源可信。
- 独立只读审查发现 1 项 Important：不完整的活动任务备份会在数据库替换后触发恢复错误并阻断启动。新增 5 项测试确认 RED 后，已以前置引用校验和启动孤儿任务容错修复；完整 142 项转绿，审查者再次使用真实 SQLite 探针确认原数据未变且可重启。未发现未解决的 Critical／Important。
- 新版便携目录：`ImagineWorkbench-builds/ImagineWorkbench-win32-x64-completion-20261130/`，原发布目录未覆盖。实际 EXE 的 `--smoke-test` 退出码 0；48 项界面交互检查通过，包含画质默认省略与刷新保留、流式用量能力、素材筛选及空选择保护、备份恢复说明。
- 完整包 `ImagineWorkbench-builds/ImagineWorkbench-completion-20261130-win32-x64.zip` 共 158516723 字节、88 个文件条目，CRC 校验通过，不含 `.sqlite` 或 `.enc` 用户数据。普通临时目录解压后 EXE 再次通过 48 项界面检查、退出码 0；证据位于 `tmp/desktop-completion/smoke-zip/`。ZIP SHA256：`2eba3e8b039ea3254b05d315729abb49cca3f4e01fdd98721ae67757c6aae7cb`。
- 本机证据：`tmp/desktop-completion/smoke-package/desktop-smoke.json` 与 `desktop.png`。已查看 1360 × 900 截图，工作台主要布局可见，无明显遮挡；PNG／WebP 原生解码、隔离 preload、IPC、SQLite、系统加密存储通过；任务提交计数为 0。
- 环境说明：本会话最初的沙箱不支持测试子进程管道，并拒绝部分旧文件写入；无子进程测试用于相同业务断言。桌面测试需清除测试命令继承的 `ELECTRON_RUN_AS_NODE`。工作区的旧 Electron 运行时存在早前记录的启动标签问题，因此以同盘普通临时目录构建的新便携程序做实际验收；未改文件权限或正式配置。

## 2026-11-30 早先发布修复复验（历史记录）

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

## 真实供应商复核建议（按模型）

使用者已确认一家供应商 API 可用。本轮没有读取正式密钥或新增真实计费调用，因此不以模拟测试代替各模型的实际兼容性；可按所用模型复核以下项目，已完成的无需重复付费测试：

1. 在应用内添加 OpenAI 或已确认支持所需接口的供应商地址和密钥。
2. 手动填写账户可用的实际文字模型及图片模型 ID、尺寸、张数与参考图能力。
3. 测试连接，记录接口是否支持模型列表；该结果不能替代生成验证。
4. 发送文字消息并确认模型回复，再继续一次对话。
5. 发送一张图的真实生成请求，确认任务成功、图片可打开、收藏与导出可用。
6. 若模型支持参考图，通过 Images edits 接口执行一次编辑请求。
7. 退出并重新启动，确认历史、提示词、模型、参数和图片仍然可用；更改供应商名称后旧记录保持原始名称。
8. 复用参数，确认只填入草稿；需要再次付费时由用户明确发送。出现状态待确认时先检查供应商记录。

记录供应商、模型 ID、日期、输入类型和参数；不记录密钥。完成上述真实生图后，才可将设计中的“至少一个真实生图供应商闭环”标为通过。

## 后续批量创作验收

本页保留 D3 桌面完善版的历史证据。后续对话式批量创作的 A01–A13、目录授权与保存故障、桌面界面和独立发布包验证记录在 [批量创作验收记录](batch-validation.md)，两版的测试数量与产物应按各自记录核对。

## 已知范围

- 图片适配仅涵盖同步 OpenAI Images 响应；异步任务轮询及其他原生协议尚未实现。
- 文本工具调用、多模态文字问答、云同步、多用户注册、Agent 预设后置。
- 本地网络和 HTTP 模型服务不在当前允许的供应商地址范围内；尚无自定义代理设置。
- 生成失败、超时和中断不会自动重试；用户主动重新发送会创建新任务。
- 本地数据长期保留；可手动删除素材和创建完整备份，但没有自动清理计划或跨机器密钥迁移。删除对话仍保留图片及作品快照；删除素材后旧快照保留并提示缺失引用。
- 运行中取消仅停止本地等待，上游可能继续执行或计费。备份恢复中的持续磁盘故障、断电或进程强杀不保证自动回滚；应保留整个可信备份文件夹和恢复点。
- Windows 便携版本尚未进行安装器、代码签名或跨平台发布验收。
- 本版锁定 Electron 45.5.0；同步 safeStorage 调用在该版本仍可用并提示弃用，升级 Electron 前应迁移为异步凭证接口并重新验证。

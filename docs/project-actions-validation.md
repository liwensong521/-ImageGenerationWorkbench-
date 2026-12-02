# 项目删除与聊天重试验收

日期：2026-12-01。范围：聊天策划项目删除、可编辑重试、失败原因显示。

## 使用

- 项目右上角“删除项目”：确认后永久删除项目及专属聊天、任务、指令文档版本、批次记录。图库图片、导入的图片和文档资料、磁盘导出文件保留。活动请求或结果保存期间拒绝删除。
- 聊天消息旁“重试／编辑后重新发送”：恢复原文字、截图与文档，可编辑、移除附件并选择当前可用模型。点击“重新发送”才创建新请求；原记录和已生成成果保留。
- Ctrl／Cmd + Enter 提交，Esc 取消；输入法组合输入不会误触。编辑期间暂时收起主输入框，结束后恢复其文字和附件草稿。小窗口中重试内容可滚动，发送操作始终可见。
- 重试追加到当前对话，可能产生新请求费用。对于状态不明的请求，界面保留供应商计费核对提示。仅打开编辑器、取消或刷新均不调用模型。
- 失败消息显示已脱敏的具体错误，例如供应商鉴权失败。该功能不会修改 API 密钥或供应商账户权限。

## 验证结果

| 检查 | 结果 | 证据 |
|---|---|---|
| 最终完整回归 `npm test` | 360 通过，0 失败，0 跳过 | [完整测试日志](../.superpowers/sdd/2026-12-01-project-actions/final-tests.log) |
| `npm run check` | 44 个 JavaScript 文件语法通过；23 个相对链接、12 项迁移文件校验通过 | 本轮最终源执行，退出码 0 |
| 真实发布包 Electron 检查 | 146 项通过，隔离 IPC 正常，WebP 解码正常 | [桌面结果](../test-results/project-actions-release/desktop-smoke.json) |
| 删除专项 | 12 个真实 SQLite 用例通过；服务／批次／备份专项共 146 通过 | [后端报告](../.superpowers/sdd/2026-12-01-project-actions/core-report.md) |
| 最终界面专项 | 101 通过，0 失败 | [界面报告](../.superpowers/sdd/2026-12-01-project-actions/ui-report.md) |
| 独立审查 | 115 项检查通过；发现的延迟受理丢失新草稿问题已修复 | [独立界面探针](../.superpowers/sdd/2026-12-01-project-actions/review-ui-probe.cjs)、[后端并发探针](../.superpowers/sdd/2026-12-01-project-actions/review-core-probe.cjs) |
| 发布包内容 | 源文件逐个 SHA256 比对；ZIP 逐项数量、大小和解压内容 SHA256 检查；排除用户数据库、凭证及测试数据 | [发布核验结果](../test-results/project-actions-release/release-verification.json) |

测试使用隔离数据库、临时文件和受控供应商响应，未修改用户实际项目、密钥或发送真实计费请求。

## 关键行为证据

- 原请求鉴权失败，携带两张图片和一份文档；打开重试不调用模型，修改文字与模型后只创建一次新任务，原失败任务和全部附件 ID 保留。
- 连续点击、响应丢失和刷新失败不会重复受理同一次发送；旧请求受理结果迟到时，新编辑的草稿继续保留。
- 删除采用事务；失败会回滚。队列、运行任务、暂停中的保存及等待目录授权的重做受到保护；其他项目不受影响。
- 删除后共享图片／文档与导出文件仍存在；备份恢复可通过。目录选择结果在删除后返回，也不会重建已删除记录。
- 真实桌面检查覆盖删除确认取消／执行、附件预览和移除、具体错误转义、输入法快捷键、主输入草稿恢复，以及 1360×900 和 900×680 窗口。

## 界面

[桌面重试编辑区](../test-results/project-actions-release/chat-retry-editor.png) · [900px 小窗口重试编辑区](../test-results/project-actions-release/chat-retry-editor-900.png) · [删除确认框](../test-results/project-actions-release/project-delete-confirmation.png)

## 发布

- [启动新版 ImagineWorkbench.exe](../ImagineWorkbench-builds/ImagineWorkbench-win32-x64-project-actions-20261201/ImagineWorkbench.exe)
- [完整 Windows x64 便携包](../ImagineWorkbench-builds/ImagineWorkbench-win32-x64-project-actions-20261201.zip)

退出旧版后运行新版。ZIP 必须完整解压，不能只复制 EXE。既有发布目录保留；本轮没有提交或重置工作区的既有改动。

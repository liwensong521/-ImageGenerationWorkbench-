# 文档附件验收记录

日期：2026-12-01（Asia/Shanghai）。范围：在聊天策划中添加文档附件，保持既有截图、素材清单、图片指令文档和批量生成流程。

## 使用

点击输入框旁的“＋ 文档”，多选 TXT、MD、DOCX 或文字型 PDF。卡片显示文件名、格式、字符数；点击卡片可预览提取正文，发送前可移除。只传文档也能发送，不需要图片理解能力。截图与文档可以同时发送。

文档先在本地提取，点击发送后才将正文交给所选模型。发送后卡片保存在历史中；后续讨论和生成图片指令文档继续携带文档。请求失败或状态不明后，用户明确发起的后续讨论仍能读取之前上传的文档；不会自动重试计费请求。

限制：每条消息 6 份、每份 10 MB／100000 字符，项目累计文档正文 200000 字符；PDF 最多 300 页。超过限制会报错，不静默截断。TXT／MD 支持 UTF-8 和带 BOM 的 UTF-16。DOCX／PDF 仅提取文字；嵌图、复杂版式和扫描内容不会自动识别。扫描 PDF 需要先 OCR，密码保护文件、旧 DOC 和损坏文件不支持。

## 核心验证

- `npm test`：最终 335 项通过、0 失败。
- 真实中文 DOCX、嵌入 ToUnicode 和使用预定义 UniGB CMap 的中文 PDF、文本编码与损坏／加密／页数／解压膨胀／字符限制验证。
- 导入原子性、普通文字模型读取、12 条历史窗口之外的正文保留与去重、生成指令上下文、重启、幂等与失败后的明确追问。
- SQLite schema 1／2 升级至 3，原项目保留；旧备份无 documents 表可恢复，新备份保留正文及引用，并拒绝非法文件名、正文长度和缺失文档引用。
- 独立审查已复核修复，未发现剩余阻断项。

## 桌面与发布验证

- `npm run check`：迁移校验、23 个相对链接与 43 个 JavaScript 文件语法通过。
- 新便携版真实 Electron：113 项检查通过，含本地文档卡片、真正跨 IPC 的正文预览、XSS 文本转义、移除不影响历史、刷新后历史仍在、900 px 窗口没有横向溢出且发送按钮可见。
- 使用发布包自身模块，在 Electron 45.5.0／Node 24.22.3 下成功提取中文 DOCX、两类中文 PDF 和 TXT，原生选择取消返回空数组。生产依赖齐全，不含 Electron 开发依赖。
- 未新增真实模型计费调用。

证据：[桌面检查 JSON](../test-results/document-attachments-final/desktop-smoke.json)、[文档卡片截图](../test-results/document-attachments-final/chat-uploaded-documents.png)、[窄窗口预览](../test-results/document-attachments-final/uploaded-document-preview-900.png)。

新版：[Windows EXE](../ImagineWorkbench-builds/ImagineWorkbench-win32-x64-documents-20261201/ImagineWorkbench.exe)、[完整 ZIP](../ImagineWorkbench-builds/ImagineWorkbench-win32-x64-documents-20261201.zip)。退出旧版后启动新版，ZIP 需完整解压，保留全部运行时文件。

## 运行依赖

固定版本：mammoth 1.13.0、pdfjs-dist 6.5.438、yauzl 3.4.0、@napi-rs/canvas 1.0.13。生产依赖连同本平台原生模块进入便携包。DOCX／PDF 在有内存和时间限制的 worker 中提取，文档宏、脚本和外部链接不会执行。

测试使用隔离数据与固定模型响应，没有新增真实供应商计费请求；实际模型的阅读效果和上下文容量仍取决于所选模型。

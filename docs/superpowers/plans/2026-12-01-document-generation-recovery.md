# 图片指令文档请求恢复修复计划

日期：2026-12-01。用户已明确授权直接修复。

## 目标与边界

修复已复现的客户端三分钟绝对超时、结构化流式回复丢失、文档命令及重试误路由。保留现有素材确认、文档校验、引用授权、计费提示、取消及请求去重。只用本地 fake HTTPS/adapter 验证，不发送付费模型请求，不改现有用户数据，不重发历史任务。

当前工作区包含大量既有未提交功能，已有 11 个相关文件的会话前快照保存于 `tmp/document-generation-fix-20261201/baseline`。在当前工作区最小修改，不重置或提交用户已有工作，不覆盖正在使用的旧便携版。

## Task 1：网络与适配器

文件：core/network.cjs、core/openai.cjs 及其现有测试。

先补测试复现持续流仍在三分钟截止、SSE DONE 后等待 HTTP end。网络 request 增加可选 idleTimeoutMs，原 timeoutMs 仍为绝对上限；chat 使用三分钟无数据期限、三十分钟总上限。有效响应数据重置无数据计时，所有完成/失败/取消清理计时器，保留 DNS 安全和响应大小上限。允许 onChunk 返回 true 表示协议完成；仅适配器识别 DONE 后使用。图片和普通 GET 原有超时保持。没有自动重试。

验证：node --test tests/network.test.cjs tests/openai.test.cjs；覆盖 idle、持续流、总上限、abort、协议完成、缺失完成标记及错误响应。

## Task 2：结构化回复恢复

文件：core/service.cjs、新增 tests/planning-recovery.test.cjs。

先用真实 service/store + fake adapter 复现自动应用文档及素材讨论丢失流文本。结构化流增量持久化为消息 rawReply，运行时不把半截 JSON 作为对话回复。中断保留 rawReply，并保留文档 candidate.rawReply；失败不应用文档或素材。成功清理临时 rawReply，沿用现有结果验证和应用流程。重启恢复使用 rawReply，备份及恢复保留部分文本。迟到的流数据不能覆盖已取消文本。

验证：node --test tests/planning-recovery.test.cjs；含中断、取消、重启、成功及备份恢复。

## Task 3：命令与重试

文件：core/planning-chat.cjs、app/renderer/batch.js、tests/planning-chat.test.cjs、tests/chat-ui.test.cjs。

先补回归，再扩展明确文档生成措辞，覆盖默认完整请求。否定、疑问、条件句及文档图标仍为讨论。原文档任务原样重试保持 plan.generate + autoApply；明确改成讨论或添加附件沿用聊天语义。保持素材确认及本地未保存选择门禁。失败、待核对或取消的结构化回复提供转义后的折叠部分文本，不能把部分 JSON 作为成功文档。

## Task 4：整体验证与交付

审查相对本次快照的差异，执行全测试、npm run check、隔离数据目录的 Electron smoke；修复实质回归。打包为新的 `ImagineWorkbench-win32-x64-document-recovery-20261201` 目录，校验包内代码哈希并对新 exe 运行 smoke。记录可执行文件位置、测试结果和使用说明。

## 共享接口与执行裁决

- network.onChunk(chunk) 可返回 true，openai parser.push 的 done 状态向上传递；service.onDelta 仍接收累计文本。
- service 的 message.rawReply 仅为未完成结构化文本；UI 只在终态异常且存在该字段时显示。
- Ruling：保留三分钟无数据期限并增加三十分钟绝对上限，因为持续输出不应被旧固定期限截断；仍无响应超过三分钟的供应商会被停止等待。
- Ruling：在已保存快照的现有工作区修改，因为重新从 HEAD 建工作树会遗漏用户尚未提交的当前运行功能；不自动提交或发布。

## 进度

- 已保存会话前基线；基线 360/360 通过。
- 网络、路由及 service 修复完成；完整回归 380/380 通过，静态检查通过。
- 独立审查未发现实质缺陷；新便携版以默认安全参数运行隔离 smoke 成功。
- 包内 10 个关键文件与源码哈希一致；ZIP 中 EXE 及这些文件的 11 项哈希校验通过。
- 已生成新便携版及 ZIP，原运行包和真实项目数据未改动。详见 `docs/reports/2026-12-01-document-recovery-fix.md`。

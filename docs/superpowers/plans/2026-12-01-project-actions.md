# 项目删除与聊天重试实现计划

> 使用 subagent-driven-development，明确后端与界面文件边界并行，主代理集成与独立复核。不提交或重置既有工作区。

**目标：** 用户要求把“归档项目”改为删除，并在聊天增加可编辑的重试按钮。
**架构：** project.delete 原子删除项目关联记录、保护活动任务和保留作品；重新发送沿用 project.chat 新请求，编辑器独立于主输入草稿，原记录不变。
**技术栈：** 既有 Electron、CommonJS、SQLite、原生 JS，不增依赖。
**规格：** 本轮用户要求及提供的重新发送编辑框截图。自行决定：不引入分支管理界面；重新发送追加新记录并继续当前对话。删除有一次明确确认，保留图片资产、文档库及导出文件。

## 全局约束

- 不修改用户实际项目或密钥，不发真实供应商请求，不自动重试收费操作。
- 删除永久清除项目、其专属对话/消息/任务、文档版本、批次和输出记录。保留其他项目、共享资料、图片资产及磁盘输出；图片移除指向已删项目/任务的活动关联但保留生成快照。
- 存在 queued/running 任务或 running/pausing 批次拒绝删除；删除确认取消无变更。旧归档列表仍可恢复/删除。
- 重试只用于终结的非 batch 聊天任务；从原用户消息恢复 prompt、assetIds、documentIds，允许编辑、附件预览与移除、选择当前可用模型。
- 点击重试不调用模型；编辑区“重新发送”才新建请求；取消/Esc 不改变主输入草稿。Ctrl/Cmd+Enter 提交，组合输入不误触。
- 未确认受理时重发同一内容必须复用 requestId；确认受理后不得因刷新失败重复计费。真实 task.error 已经服务端脱敏，界面必须 HTML 转义并显示；uncertain 状态继续保留费用提示。

## 审查重点

- 项目删除期间异步执行不能重新写回已删项目；关联资料仍被其它项目使用时不受影响。
- 重试编辑器不覆盖用户原输入；切换项目不串草稿；完成旧请求不误清新草稿。
- 不明状态确认新请求与传输中断重发同一 requestId 语义明确。
- 带文件和截图重试保持 ID，缺失/不可用资料明确报错，不悄悄丢弃。
- 删除响应成功但刷新失败时本地列表/acceptedTasks/pending cache 不复活项目。

## 任务 1：项目删除后端

文件：core/service.cjs；tests/project-delete.test.cjs；必要时 core/backup.cjs 及相关测试（须报告）。
接口：project.delete({id, confirm:true}) -> {deleted:true,id}；不存在的合法 id 重试返回相同结果，未 confirm 或存在活动任务拒绝。
- [x] 先添加真实 SQLite 测试：正确删除全链、保留其他项目与共享图片/文档、活动阻止、确认取消、重复删除、备份完整性。
- [x] 运行观察 RED，再实现最小事务删除；运行 GREEN。

## 任务 2：界面删除与重新发送

文件：app/renderer/batch.js、styles.css；tests/chat-ui.test.cjs、tests/renderer.test.cjs；scripts/renderer-smoke.cjs。
接口：使用任务1 project.delete；重试使用现有 project.chat({projectId,modelBindingId,prompt,attachmentAssetIds,documentIds,requestId})，不调用 task.retry，也不使用原 requestId。
- [x] 先添加失败用例：确认删除/取消/活动禁用、带附件预填编辑/取消/提交、重复点击或传输错误不重复请求、uncertain费用提示、具体错误转义。
- [x] 实现删除入口和独立重试编辑器，验证 GREEN，更新真实 Electron smoke。

## 任务 3：集成及交付

文件：README.md、migration-manifest.json（只追加批准项）、docs/project-actions-validation.md。
- [x] 独立审查实际增量并处理问题；npm test、npm run check。
- [x] 新便携包真实 Electron smoke 与截图；核对发布源码、ZIP 完整性和无用户数据。
- [x] 交付新版下载与简短使用说明。

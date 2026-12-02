# 批量创作首版实施计划与账本

规格：[批量创作设计](../specs/2026-11-30-conversational-batch-creation-design.md)。参考原型：[布局原型](../../../prototype/batch-creation-20261130/index.html)。当前分支 `feature/batch-creation`，基准 `2e7773b`；保留此前存储改动，未提交或合并。

## 全局约束与实施裁决

- 保留 Electron、SQLite 和原生 JavaScript/CSS，不增加依赖，不调用真实供应商或修改正式用户数据。
- 对话、候选计划和批量图片都通过 service 的共享串行队列；内部 `purpose/projectId/runId/itemId/attemptId` 不能由普通 `task.submit` 伪造。
- `core/batch.cjs` 负责批次状态，通过注入复用 service 的提交、取消、事件和维护锁；不新增网络队列。
- 项目复用 `conversations/messages/tasks`，来源文字另存快照；项目对话不能单独删除。运行期间允许讨论与生成候选，应用/确认/引用修改需等暂停。
- 新增 `projects/planVersions/batchRuns/batchOutputs`，数据库版本 2、备份格式 1。仅真正缺失的新表可补空，显式 null 拒绝；旧版不支持新版备份。
- 输出目录使用原生选择器签发的会话内授权，不提供任意路径打开接口；重启/恢复撤销写授权。本机目录需支持硬链接（例如 NTFS），生成前检查。
- 输出文件先图库后复制；保存失败不重调模型。完成与继续判断必须核对当前有效输出，不能用历史尝试或生成核对记录代替保存成功。

## 已落地接口

| 边界 | 实际契约 | 验证 |
| --- | --- | --- |
| 项目与计划 | `project.create/list/get/rename/update/archive/restore`；`plan.generate/apply/update/confirm/get/list/exportMarkdown` | 项目快照、候选、不可变版本、上下文、数量和能力校验 |
| 计划工具 | `parsePlanReply/validatePlan/buildFinalPrompt/stripCommonPrefix/planChecksum/planToMarkdown` | 非法 JSON、重复编号、数量/尺寸/素材、公共要求边界 |
| 批量控制 | `batch.prepare/start/pause/resume/cancel/skip/resolveUncertain/redo/retrySave/get/list/pickDirectory/openOutputDirectory` | 幂等、全局串行、暂停、核对、复用、补存、重启 |
| 请求快照 | 内部 `submit(input, internal)`；任务保存 `projectId/runId/itemId/attemptId/planVersionId/planVersion` | 冻结提示词、模型/供应商配置、参考图 hash 与凭证修订 |
| 文件输出 | `sanitizeName/checkOutputDirectory/prepareRunDirectory/saveBatchAsset/writeRunDocuments` | 冲突不覆盖、链接拒绝、原子文档发布、磁盘故障/中断重试 |
| 原生桥 | `pickOutputDirectory/validateOutputDirectory/invalidateOutputAuthorizations/openOutputDirectory/exportMarkdown` | 内存授权、ID 定位历史副本根、恢复撤销 |
| 界面 | `app/renderer/batch.js` 集成项目列表及策划/文档/运行三个页签 | 草稿保持、明确计费动作、当前尝试状态、项目图库与滚动 |

## Task 1：存储与备份兼容

- [x] 先写迁移、旧快照和备份往返测试，再实现四表及数据库版本升级。
- [x] 活动批次恢复为暂停，维护期间禁止并发任务/保存；备份包含新记录与关联校验。
- [x] 修复独立审查 T1-R1：只允许缺失的可选表补空，拒绝全部十表的显式 null；复核关闭。

## Task 2：项目、对话策划与图片指令文档

- [x] 创建项目与来源快照、共享参考图、需求摘要和明确数量；删除来源不影响项目。
- [x] 候选经共享队列生成，保留原始回复与结构错误；应用、编辑、确认、导出分别执行。
- [x] 版本不可变、条目 ID 稳定；普通讨论与候选均携带来源/摘要/当前文档和近期历史，超限有明确提示。
- [x] 修复 Task2 R1/R2：普通项目聊天上下文与公共要求 CRLF/common-only 边界；原四探针复核 4/4 通过。

## Task 3：批量生成调度与保存

- [x] 已确认版本预检、逐项选择/复用、稳定 requestId、每项 1 张、默认每批 4 张、并发 1。
- [x] 暂停/继续/取消、明确失败和待核对处理、重做新尝试，既有快照与图库保留。
- [x] 输出目录保护、文件名清洗、冲突避让、Markdown/manifest、安全发布和重试保存。
- [x] 输出审查 O-R1 至 O-R4 修复并独立关闭，22 项测试通过。
- [x] 修复并复核 R3-1/R3-2：成功待保存的重启窗口、关联图片保存失败的继续门禁；当前有效输出未保存时不能完成。

## Task 4：原生桥接与界面

- [x] 项目列表、三页签、编辑/只读版本、候选应用与运行前预览、状态控制、图库和任务关联。
- [x] 原生目录会话授权、保存历史根校验、Markdown 导出；保持隔离 preload 与最小 IPC。
- [x] 修复 T4-R1/R2/R3：受理后丢响应的重复付费、当前尝试 running 展示、流式跟随和阅读位置保持；独立复核全部关闭。
- [x] renderer/native 聚焦 67/67；独立 Chromium 滚动 10/10；源码 Electron 69 项检查通过，真实任务数 0。

## Task 5：验证、记录与打包

- [x] 核心最后修复后执行全套测试、静态检查、源码及发布包验证。
- [x] 完成 A01–A13 证据、README、长期路线、迁移清单追加哈希。
- [x] 使用唯一目录名生成 Windows 便携包，比较源码 hash，完整 ZIP 解压后验证，并记录 SHA-256。

## 当前进度

截至 2026-11-30：Task1–5 完成，所有独立审查问题均修复关闭。最终全套 277/277，静态检查通过，源码、r3 EXE 和 r3 ZIP 解压版各 69 项桌面检查通过。19 份应用源码 hash 与包内一致；完整 ZIP 158563041 字节、91 文件、CRC 通过，不含用户数据。最终交付为 r3，旧发布与修复前候选保留。分支与未提交修改保留，未提交、合并或推送。

最终验收入口：[批量创作验收记录](../../batch-validation.md)。详细开发/审查账本位于 `.superpowers/sdd/2026-11-30-batch-creation/`。

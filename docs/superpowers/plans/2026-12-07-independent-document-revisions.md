# 素材、指令修订与批量生成独立管理实现计划

> **面向 AI 代理的工作者：** 使用 executing-plans 执行；独立后端实施可并行委派，最终集中审查。步骤用复选框跟踪。

**目标：** 同一功能批次中素材清单只控制当前素材，独立文档快照可跨素材清单选择，批量生成仅在明确送入时更换文档，保留旧图和历史。
**架构：** 功能批次保存文档指针及 generationVersionId；素材清单保留素材编辑和图片来源归属。文档携带 materialSnapshot，生成区从已送入文档取素材及来源清单，来源清单删除后仍可读取保留的来源记录。
**技术栈：** Electron、原生 JavaScript、Node.js node:test，无新依赖。
**规格：** 用户在本会话确认：每次生成独立修订，不自动合并；切换、修改、删除素材清单不影响已有文档、图片、历史；只有送入才更换待生成修订。

## 全局约束

- 遵循 AGENTS.md，保留全部已有未提交修改和用户数据。现有脏工作区为本轮基础，不移入缺失此前功能的 worktree，不自动提交或发布。
- 不读取真实密钥、不发起收费调用；使用隔离数据和受控模型适配器。
- 继续使用现有材料来源 ID 保留输出、执行、授权快照；不同功能批次不得越界。
- 对旧数据懒迁移，保留旧字段兼容；旧文档 materialSnapshot 从对应清单保守补齐，避免丢失。

## 审查重点（Review Focus）

- 来源清单删除或变更后，历史文档可查看、编辑、送入；已保存内容不随素材变更。
- 素材/文档条目 ID 相同的多个清单，生成区使用已送入的版本和正确来源图片。
- 切换清单时正在返回的请求，不覆盖其它功能、文档选择和已送入状态。
- 备份恢复接受新字段，恢复后功能归属、快照和送入状态有效；旧备份仍可加载。
- 删除已送入文档时，不把另一个修订自动送入；历史与输出仍保留且禁止跨功能调用。

## 接口约定

- functionBatches[].draftVersionId / confirmedVersionId 为功能批次的文档指针；generationVersionId 是已明确送入文档，仅 plan.confirm（现有送入动作）更新。
- planVersions[].materialSnapshot 包含来源清单材料、修订和名称信息；update/fork 沿用原文档快照与来源 materialBatchId，不借用当前素材。
- projectVersion 允许同功能跨清单访问。执行操作按 version.materialBatchId 取来源；来源清单可软删除，所属功能必须活跃。现有 IPC 名称和快照安全门保持。
- 前端 current draft 保留清单素材编辑状态；文档选择、编辑状态、生成设置和 history selection 按功能共享。生成区 scope/project/results 从 generationVersionId 来源取值，不从当前素材选择取值。

### 任务 1：后端归属和历史兼容

**修改：** core/material-batches.cjs、core/service.cjs、core/batch.cjs，必要时 core/material-refinement.cjs、core/backup.cjs；新增 tests/document-independence.test.cjs。

- [x] 写独立修订行为测试：V1→V2不改变文档指针；V2生成不带V1 currentPlan；V1素材变更/删除后v1可读/修改/确认/prepare；确认才更新generationVersionId；跨功能访问拒绝；重启、备份恢复保持。
- [x] 运行 node --test tests/document-independence.test.cjs，确认缺失独立归属/快照行为而失败。
- [x] 实现上述接口及懒迁移，保留删除/授权/并发与请求恢复门禁。
- [x] 运行相关 core 测试，确认新行为通过，已有不变量保持。

### 任务 2：界面独立选择及明确送入

**修改：** app/renderer/batch.js、app/renderer/batch-workspace.js，必要时 app/renderer/batch-refinement.js；测试 tests/material-batch-ui.test.cjs。

- [x] 添加 groupedFixture 行为测试：跨清单保持文档选择、编辑内容、已送入修订、选图和设置；跨功能隔离；来源清单删除后可打开文档；保存/删文档不自动更换生成版本。
- [x] 运行 node --test tests/material-batch-ui.test.cjs，确认相应测试失败。
- [x] 实现 function scope 文档状态、独立 execution scope 和已送入版本显示，文档来源只作标注。
- [x] 运行 UI 单测和 renderer smoke，确认旧无 functionBatches 数据兼容。

### 任务 3：联合验收及审查

**修改：** scripts/verify-function-batches-ui.cjs 或新增独立隔离场景，复用 Electron harness。

- [x] 在受控数据下实际验证 V1文档→送入→切V2→新文档→保存→送入→删V1，检查文档/图片/历史和刷新恢复，必要时更新旧断言。
- [x] 运行 npm test / npm run check（以 package.json 实际脚本为准）；源码跨模块变更最终完整回归一次。
- [x] 核对最终差异和独立审查，修复实际问题并针对失败补证据；记录命令/代码状态/结果。当前需求不包含新一轮发布打包。

## 进度

- 2026-12-07：已读关键模型和 UI，用户已确认整体行为，开始后端与前端联动实现。

- 2026-12-07：实施完成，前后端独立审查问题已修复并复核。最终 `npm test` 564/564、`npm run check` PASS；隔离 Electron 验收 45/45，覆盖清单切换、独立编辑与明确送入、删除来源、AI 修改及重启恢复。界面实际渲染验收覆盖 renderer smoke 目标。代码状态和命令证据见 `test-results/independence-verification-state.json`。本轮未打包或提交。

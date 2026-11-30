# 批量创作首版实施计划与账本

规格：[批量创作设计](../specs/2026-11-30-conversational-batch-creation-design.md)。参考原型：[prototype/batch-creation-20261130/index.html](../../../prototype/batch-creation-20261130/index.html)（仅参考布局，按钮与模拟进度不可复用）。起点：工作区未提交的桌面完善改动之上。

## 全局约束

保留 Electron/SQLite/原生 UI，不增加依赖，不请求真实供应商，不修改真实用户目录。已有的安全边界（公开 HTTPS、密钥不入库、取消的不确定状态、无自动重试、维护锁）在新增路径上全部继续成立。

Ruling: 批量调度的每一条请求都通过现有 `submit()` 入口 — 复用幂等 requestId、串行队列、供应商/模型校验、`saveAsset` 与取消语义 — 代价是 `submit()` 需要接受 `kind === 'image'` 的项目消息并跳过对话独占检查（设计 6：逐条派发、不预载整个项目）。
Ruling: 新增 4 张表 `projects`、`planVersions`、`batchRuns`、`batchOutputs`，数据库 `user_version` 升到 2，备份格式版本保持 1 — 旧备份缺表按空表恢复，新备份多出的表由旧版应用在 `replaceData` 处拒绝（不会静默丢数据）— 代价是旧版不能读取新备份。
Ruling: 执行批次状态机在 `core/service.cjs` 内实现而不是新建模块 — 它需要 `submit/execute/saveAsset/changed/closed` 的闭包 — 代价是 service 文件继续增长，后续可拆 `core/batch.cjs`。
Ruling: 对话策划的项目对话复用 `conversations/messages/tasks` 表并加 `projectId` 字段 — 全部历史、用量、取消、复用提示词都自动可用 — 代价是 `conversation.delete` 必须阻止删除项目对话。

## 预检接口

| 生产方 → 消费方 | 契约 | 核对 |
| --- | --- | --- |
| store → service/backup | `TABLES` 增加 4 张表；`user_version=2`；`replaceData` 接受缺表的旧快照并补空 | 旧库启动、旧备份恢复两条测试 |
| renderer → service | `project.*`、`plan.*`、`batch.*`、`native.pickDirectory/pickFile/openPath/exportMarkdown` | `tests/batch.test.cjs` 逐方法覆盖 |
| service.submit → 批量调度 | `submit({projectId, batchRunId, planItemId})` 创建带项目字段的 image task；调度器只在上一条终态后派发下一条 | 暂停/失败/不确定状态不派发 |
| plan 版本 → 请求快照 | 请求只带已保存的 `finalPrompt`；快照记录 `planVersion`、`planItemId`、`contentChecksum` | 改文档不改旧快照 |
| 输出目录 → 文件系统 | 启动前检查可写、不与 assets/credentials 重叠；文件名清洗；写入用 `wx`；复制失败不改生成状态 | 保存补偿测试 |

## Task 1：存储与备份兼容

Files: core/store.cjs, core/backup.cjs, core/service.cjs, tests/store-vault.test.cjs, tests/backup.test.cjs。

- [ ] 写测试：旧 `user_version=1` 的库打开后升级到 2 并列出 4 张新空表；缺新表的旧快照 `replaceData` 后新表为空；备份恢复旧快照成功且 `exportData` 返回 10 张表；含 `projects` 记录的新备份往返一致。观察 RED。
- [ ] store：`TABLES` 增加 `projects`、`planVersions`、`batchRuns`、`batchOutputs`；版本检查改为 `> 2` 抛错、`< 2` 时建表后设 2；`replaceData` 对缺失的新表补 `[]`。
- [ ] backup：`TABLES` 同步增加；`checkSnapshot` 允许缺新表（补空后校验）；`checkRecord` 为新表增加最小结构校验（projects 需 `name`、`updatedAt`；planVersions 需 `projectId`、`version` 整数、`items` 数组；batchRuns 需 `projectId`、`planVersion`、`status`；batchOutputs 需 `runId`、`itemId`）。`validateBackup` 的 manifest 版本仍为 1。
- [ ] service：`recoverInterruptedTasks` 同时处理 `batchRuns`（running/pausing→paused 且标记 `interruptedAt`）和 `batchOutputs`（`saving`→`saveFailed`）。`maintain()` 增加 `batchRuns` 活跃检查。
- [ ] 跑 `node --test --test-isolation=none tests/store-vault.test.cjs tests/backup.test.cjs`。
Expected: 新测试先 RED 后 GREEN；旧 142 项不回归。

## Task 2：项目、对话策划与图片指令文档

Files: core/service.cjs, core/plan.cjs（新）, tests/batch.test.cjs（新）。

- [ ] 写 `core/plan.cjs`：`parsePlanReply(text)` 剥一层 ``` 围栏、`JSON.parse`、返回候选；`validatePlan(candidate, {models, assets, expectedCount})` 输出 `{ok, errors:[{itemIndex, field, message}], questions:[], plan}`；`buildFinalPrompt(common, item)`；`planChecksum(plan)`；`planToMarkdown(plan, project)`。单元测试覆盖：非法 JSON、围栏、重复编号、数量不符、尺寸不在模型列表、参考图超过 4、空提示词。
- [ ] service 新增处理器：`project.list`（含 instructionCount、docVersion、progress）、`project.create({title, sourceConversationId})`（复制所选文本上下文快照到 `sourceSnapshot`，创建项目对话 `conversations[{projectId}]`，重复点击返回同一项目）、`project.get`、`project.rename`、`project.archive/restore`、`plan.generate`（调用 `adapter.chat`，prompt = 需求摘要 + 当前草稿 + 近 N 条，`parsePlanReply` 失败保留回复并返回错误）、`plan.apply`（`validatePlan` 通过后写 `planVersions` 新版本为草稿，`confirmedVersionId` 不变）、`plan.update`（单条编辑→新草稿版本）、`plan.confirm`（仅通过校验的草稿；写 `confirmedAt`）、`plan.get(versionId?)`、`plan.list`、`plan.exportMarkdown`。
- [ ] 对话：`conversation.create({projectId})`；`submit()` 在项目对话内允许 `kind=chat`；`conversation.delete` 拒绝删除项目对话（提示到批量创作中归档）。`state()` 增加 `projects`、`planVersions`、`batchRuns`、`batchOutputs`。
- [ ] 测试：创建项目→生成计划（假 adapter 返回 JSON）→应用→确认→编辑产生新版本且旧版本不变→未确认不能启动；非法 JSON 返回错误且不写记录；从对话创建项目复制快照且重复点击幂等。
- [ ] 跑 `node --test --test-isolation=none tests/batch.test.cjs`。
Expected: 文档状态流转正确；确认版本不可变。

## Task 3：批量生成调度与保存

Files: core/service.cjs, core/output.cjs（新）, tests/batch.test.cjs。

- [ ] 写 `core/output.cjs`：`sanitizeName(name)`（去路径分隔符、Windows 保留名、非法字符，限 80 字符）；`checkOutputDirectory(dir, {assetsDirectory, credentialsDirectory})`（存在、目录、可写、不重叠）；`planOutputPath({root, projectName, runShortId, batchIndex, itemNumber, itemName, ext})` → `项目名_run短ID/batch-001/001_名称.ext`；`writeCopy(source, target)`（`COPYFILE_EXCL`，目标存在且哈希相同视为已保存，不同则追加 attempt 短 ID）；`buildManifest(run, outputs, plan)`。单元测试：保留名、路径穿越、符号链接、哈希相同不重复写。
- [ ] service 新增：`batch.prepare({projectId, versionId, itemIds, modelBindingId, outputDirectory, batchSize, mode})` — 校验已确认版本、模型、尺寸、参考图存在、目录可用；计算可复用项（同 itemId + 同 checksum + 有成功图片）；返回预览（待生成数、可复用数、请求数）。`batch.start(requestId, ...)` 幂等创建 `batchRuns[{status:'running', config snapshot, items, pending[], cursor}]` 并调用 `pump()`。
- [ ] `pump(runId)`：取下一条 pending；批次边界且 `mode==='batch'` → 置 `paused`（reason `batch-complete`）并停止；否则 `submit({conversationId: 项目对话, kind:'image', prompt: item.finalPrompt, params:{size,n:1,quality}, referenceAssetIds, projectId, batchRunId, planItemId, planVersionId})`；监听该任务终态后更新 `batchOutputs` 并递归 `pump`。
- [ ] `execute()` 图片成功分支：若 `task.projectId` 存在 → 生成 `batchOutputs[{assetId, saveStatus:'pending'}]` 并执行复制到输出目录（`writeCopy`）；失败→`saveStatus:'failed'` 且置 run `paused` reason `save-failed`。`batch.retrySave(outputId)` 只复制。`batch.redo(itemId)` 创建新 run 仅含该条。
- [ ] `batch.pause/resume/cancel`、`batch.get`、`batch.resolveUncertain({outputId, action:'retry'|'skip'|'link', assetId?})`、`batch.skip`。暂停=停止派发，当前请求终态后才进入 paused；取消=abort 当前 + 未发送项标 skipped。
- [ ] 测试：12 条目 batch 4 串行 → 第 1 批完成后 run 为 paused，resume 只发剩余 8 条且不重复；暂停后当前条完成才暂停；失败/不确定→paused 且不自动换供应商；保存失败保留图库图片、`retrySave` 不调 adapter；重启后 running→paused 且不自动发送；`start` 重复 requestId 返回同一 run。
- [ ] 跑 batch 测试 + service 测试。
Expected: 请求次数精确等于待生成项；每个输出可追溯到 item/version/model/asset/path。

## Task 4：原生桥接与界面

Files: app/main.cjs, app/preload.cjs（不变）, app/renderer/index.html, styles.css, renderer.js, scripts/renderer-smoke.cjs, tests/renderer.test.cjs。

- [ ] main.cjs `createNative()` 增加：`pickDirectory()`（`dialog.showOpenDialog` properties `openDirectory/createDirectory`）、`pickFileSave(defaultName)`（用于 Markdown 导出）、`openPath(path)`（仅允许打开已校验的输出目录）、`exportMarkdown({markdown, defaultName})`。输出目录与导出路径经过 `output.cjs` 的检查后才能使用。
- [ ] index.html：侧栏新增 `data-view="batch"` 导航项"批量创作"（位于创作工作台之后）；新增 `#batch-view` 区块，含项目列表、三个页签（`#batch-tab-plan`、`#batch-tab-doc`、`#batch-tab-run`）、对话框 `#batch-project-dialog`。工作台新增"整理为图片指令文档"动作按钮。
- [ ] renderer.js：`showView` 增加 batch；`data` 增加 4 个集合；新增 `renderBatchList`、`openProject`、`renderPlanTab`（聊天 + 侧栏摘要 + "生成图片指令文档"按钮 + 建议面板→应用到文档）、`renderDocTab`（版本选择、通用要求、逐条编辑表单、状态徽标、确认按钮、导出 Markdown）、`renderRunTab`（配置表单、预览、开始/暂停/继续、每条生成/保存状态、重试保存、打开目录、图库入口）。`handleClick` 增加 `data-batch-tab`、`data-project`、`data-plan-edit`、`data-plan-confirm`、`data-batch-start/pause/resume` 等分支。
- [ ] 我的图片：`galleryAssets()` 支持 `?project=` 过滤与"返回项目"入口；全部历史：项目任务卡片显示项目名与条目编号。
- [ ] 测试：`tests/renderer.test.cjs` 新增 8 项（导航到批量创作、创建项目、显示文档版本、确认后启用开始按钮、未确认时禁用、建议面板应用到文档触发 `plan.apply`、运行页状态文案、图库项目过滤）；`renderer-smoke.cjs` 新增 6 项交互检查（仍断言 `tasks.length === 0`，不发送真实任务）。
- [ ] 跑 `node --test --test-isolation=none tests/renderer.test.cjs` 与 `npm run smoke`。
Expected: 旧 21 项 renderer 测试不回归；smoke 无错误控制台。

## Task 5：验证、记录与打包

Files: README.md, docs/desktop-validation.md, docs/long-term-plan.json, migration-manifest.json, index.html。

- [ ] 跑 `npm test`、`npm run check`、`npm run smoke`，记录结果。
- [ ] 按设计第 10 节 A01–A13 逐条核对，记录通过/未覆盖项。
- [ ] 更新 README（功能、文件地图、验证命令、构建路径）、desktop-validation.md、long-term-plan.json 决策与历史、migration-manifest.json `approvedChanges` 哈希（README.md、index.html、docs/long-term-plan.json）。
- [ ] `npm run package` 生成新便携目录，不覆盖旧构建；记录字节数与 SHA256。
Expected: 全部测试绿；check PASS；新 EXE 可启动且 smoke 通过。

## Review Focus

旧库升级与旧备份恢复不丢数据；确认版本与请求快照不可变；暂停/取消/不确定的派发边界与重复 requestId；保存失败与生成状态分离；输出目录越界/保留名/符号链接/覆盖；项目对话被普通对话入口删除；假数据与模拟进度混入生产。

## Progress

- 计划编写完成，等待执行方式确认。

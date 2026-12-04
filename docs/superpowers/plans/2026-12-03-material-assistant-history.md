# 素材助手清单历史与文档管理实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 subagent-driven-development 或 executing-plans 逐任务实现此计划。步骤使用复选框跟踪进度。

**目标：** 将功能批次、聊天清单版本、指令文档分离，补齐管理操作和保存状态反馈。

**架构：** 在现有功能批次 JSON 中存清单快照及活动指针，继续用 scoped merge 防止跨批次异步覆盖。文档和功能批次删除使用墓碑保持审计关系，渲染层排除墓碑并使用现有 IPC invoke。既有费用、数量、来源和过期保护继续有效。

**技术栈：** Node >=24、Electron45.5.0、原生 JS/CJS、SQLite JSON、node:test。

**规格：** docs/superpowers/specs/2026-12-03-material-assistant-history.md

## 全局约束

不增加依赖、不迁移框架；测试只用临时数据/内存，不调用真实模型，不访问/修改用户数据库、项目、图片。
保持批次隔离、异步回复目标绑定、费用确认、requestId 幂等、输出选择/复用、目录授权、备份、重启恢复。
仅修改当前隔离工作树；基线87a9aff，基线测试502/502。

## 文件职责

- core/material-batches.cjs：功能批次投影、清单历史和切换、有效输出默认选择、功能批次删除。
- core/service.cjs：混合回复原子写入、文档新建/删除、文档可执行性保护和 IPC。
- core/backup.cjs：历史/墓碑/指针/审计关系验证。
- app/renderer/batch.js（必要时 batch-workspace.js/styles.css）：清单版本、功能批次和文档管理 UI。
- tests/material-list-history.test.cjs、tests/material-history-management.test.cjs：真实 service/store 行为及备份边界。
- tests/material-batch-ui.test.cjs、tests/material-assistant-flow.test.cjs：VM UI 和服务整合测试。

## 审查重点

1. 相同回复也应新建清单版本，纯讨论不能；覆盖任务1。
2. 切旧清单后晚回复不可覆盖新活动清单，另一功能批次不受影响；覆盖任务1。
3. 已生成素材必须留在完整清单，默认不选但可手动重选；混合计划仍匹配有效选择，覆盖任务1。
4. 删除最后一批/文档，历史运行/备份仍可读，已删对象不能进入新生成路径；覆盖任务2。
5. 取消删除、未保存选择、全部未选、旧文档和自动保存草稿不得误提示/误操作；覆盖任务3。

### 任务 1：清单快照与已生成默认选择

全局约束同上。先读规格的数据与行为前四条，范围只含清单历史与默认选择；不要实施后续文档/批次删除或 UI。

**文件：** 修改 core/material-batches.cjs、core/service.cjs、core/backup.cjs；创建 tests/material-list-history.test.cjs；必要时加强 tests/material-assistant-flow.test.cjs。

**接口：** batch 增加 materialLists/activeMaterialListId，历史条目精确为 {id,number,materials,sourceTaskId,createdAt}。新增 `project.materials.selectVersion` 输入 {projectId,materialBatchId,materialListId,revision}，返回投影项目；revision 必须匹配、归档/活动任务/运行拒绝切换。plan 新增 materialListId 元数据。内部 helper 可依现有模式命名，不新增表。

- [ ] 步骤1：先读 TDD 的 writing-good-tests.md；编写真实服务测试：两次回复分别完整保存 V1/V2，第二次相同内容仍产生V3，纯讨论不产生；切V1恢复内容+单调revision，保持其他batch；手动保存选择更新当前快照而不新增；旧数据迁移幂等；有效结果项未选但完整保留，手动重选可保存；含已生成项的同回复计划仅保留未生成项；全已生成只存清单；切版本/并发冲突无部分写入；备份往返和非法active/source/id/number/materials拒绝。
- [ ] 步骤2：`node --test tests/material-list-history.test.cjs`，确认因缺少新行为失败，保存摘要到报告。
- [ ] 步骤3：实现快照/切换和混合回复提交，保存选择同步当前快照，写版本透传materialListId；迁移在ensure处理，保持旧结构兼容。保存全部生成清单的消息说明暂无选中项。完整spec含细则。
- [ ] 步骤4：运行新测试及 `node --test tests/material-batches.test.cjs tests/material-assistant-flow.test.cjs tests/backup.test.cjs`（若备份文件名不同使用实际文件），再运行 `npm test`；0失败。
- [ ] 步骤5：自审diff，提交本任务文件 `feat: preserve material list response history`，报告TDD红绿、命令结果、提交、接口及疑虑；不要派子代理。

### 任务 2：功能批次删除与文档新建删除

全局约束同上。先读规格关于删除、文档和备份的条目。消费任务1的清单字段、materialListId及投影保存机制；本任务不改UI。

**文件：** 修改 core/material-batches.cjs、core/service.cjs、core/backup.cjs；若其他 core 文件直接引用文档需增加墓碑可执行性检查。创建 tests/material-history-management.test.cjs。

**接口：** `project.batch.delete` {projectId,materialBatchId} 返回投影项目；`plan.create` {projectId,materialBatchId,requestId} 返回本地未确认草稿（requestId幂等）；`plan.delete` {projectId,materialBatchId,versionId} 返回投影项目。保留墓碑原对象，重复删除幂等，跨项目/批次拒绝，删除后重建/选择最近未删对象；plan.list排除deletedAt。新文档按当前选中项构建：itemId/name/group/description跟素材，空指令，count1，其余字段遵循既有schema默认值，绑定materialListId和当前revision。不得调用模型。全部文档列表过滤保证对当前功能批次及墓碑正确。

- [ ] 步骤1：先写测试：新文档本地创建+幂等+选中项正确；无选中/归档/活动请求或运行拒绝；删除中间/当前/最后文档，指针及confirmedRevision一致；已删文档update/confirm/export/prepare/execute拒绝但历史输出仍读；删除非当前/当前/最后批次，不串数据、不删除图片、编号不复用、晚回复不恢复；历史备份可往返、活动指针墓碑非法；旧备份兼容。
- [ ] 步骤2：运行新测试确认新行为红灯。
- [ ] 步骤3：最小实现上述接口、墓碑过滤/保护、备份校验，延用现有 transaction/changed。
- [ ] 步骤4：新测试、相关现有文档/生成/备份测试，再 `npm test`，0失败。
- [ ] 步骤5：自审、提交 `feat: manage functional batches and instruction documents`，写报告，不派子代理。

### 任务 3：清单版本与管理界面及保存反馈

全局约束同上。先读规格界面全部条目；消费前两任务IPC，确保可实际操作。

**文件：** 修改 app/renderer/batch.js，必要时 batch-workspace.js/styles.css；修改 tests/material-batch-ui.test.cjs、tests/material-assistant-flow.test.cjs；可新增聚焦UI测试；相关旧断言改为新文案但保留行为证明。

**行为与精确文案：** 顶层“功能批次”+“批次 N”+“新建功能批次”+“删除当前批次”；只显示未删批次。素材页“素材清单”+V1/V2 selector，与辅助分类分开。有效成功项注明“已生成”。文档区“新建文档”“删除文档”，空态仍提供新建；无已保存非空选择禁用创建。删除二次确认，清楚说明从列表移除但保留图片/历史记录。调用接口后刷新本地投影与列表、清除失效doc draft，保留另批次状态。清单切换有本地未保存编辑时确认放弃，取消不调用。
未编辑且已自动保存的草稿按钮显示“已自动保存”，编辑后“保存为新版本”；已确认仍只读。错误优先级：materialsDirty→“素材选择尚未保存，请先保存选择”；选中为空→“请至少选择一项素材”；revision不符→“这是历史清单对应的文档，请从当前清单新建或生成文档”。不能去掉校验来放行。正常新回复自动更新清单selector和doc，保存状态明白。

- [ ] 步骤1：先写UI测试钉住上述文案、版本切换接口及取消、两处新建删除按钮和确认取消、不选已生成项并可手动勾选、自动保存/dirty/空选/stale分别提示和禁用；真实服务整合流程两次返回→切旧→新建doc→编辑保存→删除doc→删除batch→重启数据仍一致；无真实模型。
- [ ] 步骤2：运行相应测试确认红灯。
- [ ] 步骤3：最小实现上述行为，异步操作期间遵守锁和材料revision，避免丢本地编辑；新增按钮接现有invoke，不复用有费用文字模型作本地新建。
- [ ] 步骤4：运行改动测试、`npm test`、`npm run check`，0失败；由主代理补独立整分支审查和Electron验证/打包。
- [ ] 步骤5：自审、提交 `feat: clarify material history and document controls`，报告命令结果、截图验证方法、提交和疑虑，不派子代理。

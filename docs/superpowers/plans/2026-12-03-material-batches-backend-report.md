# 素材批次后端交付报告（任务 1）

实施范围：仅 `core/`、`tests/material-batches.test.cjs` 和本报告。无新依赖、无数据库 schema/table 变更；未使用真实供应商或用户数据库。所有测试使用真实 service、SQLite、文件保存及备份流程，外部供应商和原生目录选择能力由隔离测试适配器替代。

## 接口契约

既有调用可省略 `materialBatchId`，默认当前 `activeBatchId`；前端异步操作应显式传入发起时批次 ID。

| 方法 | 返回及规则 |
|---|---|
| `project.batch.create({projectId,name?,requestId})` | 完整 project；新增空批次并选中；重复 requestId 不新增批次，不改变随后手动选择的页签。 |
| `project.batch.select({projectId,batchId})` | 完整 project；仅切换活动投影，不迁移其他批次数据。 |
| `project.chat({...,materialBatchId?,attachmentMode?})` | 任务记录；`attachmentMode` 为 `new`（默认）或 `current`。初次空批次沿用；已有素材、指令或聊天时新截图默认创建下一批次。无新截图不新建。验证失败回滚批次创建；携带原批次 ID 重放已接收请求返回同一 task。 |
| `plan.generate/apply/update/confirm/get/list/exportMarkdown` | 支持可选 materialBatchId，文档必须属于指定批次；版本号仍为项目内文档修订号，不代表素材批次编号。 |
| `project.materials.update/project.update` | 支持 materialBatchId；选择/修订/共享参考图/摘要按批次保存。 |
| `batch.prepare/start` | 支持 materialBatchId；prepare 每项含 currentOutputId、currentAssetId、selectedByDefault、reusable、settingsChanged、selected。 |
| `batch.list` | 只列指定批次（缺省活动批次）的 runs；`batch.get` 继续按 runId 获取原始执行。 |
| `batch.results({projectId,materialBatchId?})` | `{projectId,materialBatchId,items:[{itemId,name,material,instruction,currentOutputId,currentAssetId,currentOutput,source,status,missing,candidates,history}]}`；空批次返回空 items。 |
| `batch.output.choose({projectId,materialBatchId?,itemId,outputId,action:'adopt'|'keep'})` | 更新后的 batch.results。校验项目、批次、条目、成功状态及本地文件完整性。adopt 移动当前指针；keep 拒绝候选。对历史已采用结果 keep 不撤销历史采用记录，避免破坏其他批次的固定来源。 |
| `project.material.reuse({projectId,materialBatchId?,itemId,sourceOutputId})` | 更新后的 batch.results；来源须本项目、当前已采用的成功输出，文件有效，目标已有指令且尺寸一致。保存具体 outputId，之后来源采用新结果不会自动跟随。 |

`state.get.projects` 和 project 返回值包含：

```js
{
  activeBatchId,
  materialBatches: [{
    id, number, name, materials, materialsRevision, materialsConfirmedRevision,
    draftVersionId, confirmedVersionId, candidate, referenceAssetIds,
    summary, expectedCount, sourceSnapshot, resultSelections, outputChoices, createdAt,
    requestId // 显式或截图触发创建的批次
  }],
  // 顶层原字段为活动批次兼容投影
}
```

`currentOutput`、`candidates`、`history` 保留原 output 字段，并添加 `missing:boolean` 和：

```js
snapshot: {
  prompt, size, quality, referenceAssetIds, referenceHashes,
  modelBindingId, modelId, modelName, providerId, providerName, baseUrl,
  planVersionId, planVersion, materialBatchId, runId
}
```

`history[].choice` 为 `'adopt'|'keep'|null`。`source` 为 null 或 `{type:'generated'|'reuse',outputId,projectId,materialBatchId,itemId,chosenAt}`。复制输出的 snapshot 会追溯实际生成来源，不把复制时修改的新设置当作原图参数。

## 生命周期与兼容决策

- 新数据首次有效成功自动成为当前图片；已有结果时新输出只进入候选。原 output 与生成快照保持不变，采用状态独立保存在批次的 resultSelections/outputChoices 中。失败、uncertain 或缺失文件不能采用。
- 已有有效当前图片/明确复用图片始终默认不选，即使提示词或模型变化；settingsChanged 用于提醒。仅显式 forceItemIds 触发重做。显式 itemIds 选择已有图而未 force 时仅保存复用结果，不调用供应商。原 `batch.redo` 保留原执行快照语义。
- 异步 task 在提交时捕获 materialBatchId；素材回复、文档回复、生成落盘、run/output、messages 和图库资产均按原批次写回。活动任务可以切换浏览；跨批次新请求被拒绝。同批次原有串行聊天排队语义保留，生成仍受原有项目活动锁限制。
- 旧项目及旧备份统一归入 V1。旧文档 v2/v3 不拆成新素材批次。旧图片选择沿用每条素材**最近一个文件仍有效的成功输出**，跳过失败/uncertain/缺失结果；现代项目重新打开时保留用户采用/拒绝和固定引用。
- 嵌入 project 行让批次与顶层投影在同一 SQLite 事务内写入。旧兼容调用或历史夹具只更新顶层字段时，ensure 会将活动投影补回对应批次；不会覆盖非活动批次。
- 保存重试、目录授权、requestId 幂等、每 N 张暂停、uncertain 显式处理仍走既有执行器。备份/重启不重新获得输出目录授权，不自动重发请求。项目删除清除所有批次归属，同时保留图库文件。
- 未新增表，备份格式 version 1 与 SQLite schema version 3 不变。新增校验覆盖批次 ID/编号/活动批次/投影、素材修订、文档和候选归属、task/message/run/output 关联、结果指针、已采用来源和复用循环。删除图库资产可保留历史引用，结果接口通过 missing 明确提示。

## 测试证据

基线：实施前 `D:/software/nodejs/node.exe --test tests/*.test.cjs`，435 通过。

TDD 过程：首批 7 项真实服务测试先全部失败（缺失 API/批次字段），实施后通过；第二批 5 项先失败于空批次查询、截图非原子创建、旧结果选择最早图片、复制参数错标、备份篡改未拒绝，修复后通过；最后生命周期负例又发现并修复历史采用被 keep 撤销、跨批次排队、普通图片任务批次归属三个缺口。

新增 `tests/material-batches.test.cjs` 共 **19 项**，覆盖：

1. 空批次结果查询/无文档复用拒绝。
2. 截图验证失败原子性及原批次 ID 请求重放。
3. 旧图片迁移选最近有效成功。
4. 仅复制时保持真实生成快照。
5. 备份 15 种语义篡改拒绝，逐次核对 live 数据未变。
6. 历史已采用来源被其他批次固定后的稳定性。
7. 图片生成期间切换批次、阻止跨批次新请求、回写原批次。
8. 普通项目图片任务归属和删除后图库脱钩。
9. 回复期间改变选择、切换批次，过期回复不覆盖。
10. uncertain 重做不替换当前图、不允许采用/绕过核对重发。
11. 旧备份通过运行中 service 恢复，迁移后可再次备份。
12. 候选采用的跨项目/错条目/缺失文件拒绝。
13. 旧文档修订仍属于一个 V1，重复打开稳定。
14. 异步讨论/文档回写隔离，按批次素材选择和版本读取。
15. 初次空 V1、新截图默认 V2、明确补充当前与重复提交。
16. 批次间截图/聊天上下文隔离。
17. 两项 force 重做、采用/保留、模型/提示词变化不默认重发。
18. 固定复用尺寸/采用校验、来源更新须显式调用、重启持久化。
19. 批次采用/复用备份往返、删除与缺图提示。

最终后端分层回归（2026-12-03）：**339/339 通过，0 失败、0 跳过**，39.45 秒。

```text
D:/software/nodejs/node.exe --test tests/backup.test.cjs tests/batch.test.cjs tests/document-chat.test.cjs tests/documents.test.cjs tests/export.test.cjs tests/ipc.test.cjs tests/native-output.test.cjs tests/native.test.cjs tests/network.test.cjs tests/openai.test.cjs tests/output.test.cjs tests/plan.test.cjs tests/preload.test.cjs tests/project-delete.test.cjs tests/service.test.cjs tests/store-vault.test.cjs tests/planning-recovery.test.cjs tests/planning-chat.test.cjs tests/material-batches.test.cjs
```

完整共享树回归：前端并行改动前曾 **447/447 通过**；最终运行 `D:/software/nodejs/node.exe --test tests/*.test.cjs` 时任务 2 正在改动，共 **463 项，455 通过、8 失败**，36.21 秒。8 项位于前端所有权范围：chat-ui 的当前卡片/草稿恢复等 6 项、material-assistant-flow 的 `ReferenceError: createBatchWorkspace is not defined` 1 项、material-batch-ui 的来源更新提示 1 项。未改动其文件；主代理在任务 2 稳定后执行最终全套收口。

静态检查：`scripts/check-project.cjs` PASS（relativeLinks 23、decisions 12、phases 7、scriptSyntax PASS、manifestFilesVerified 12）；`scripts/check-desktop.cjs` PASS（54 files）；限定后端路径 `git diff --check` 无空白错误。

主代理独立 Electron/真实 IPC 初轮验证已完成；已读取 `test-results/material-batches-initial/report.json`：passed=true、checkCount=7、errors=[]，覆盖 V1 生成/默认不选、V2 截图/固定复用、单项改指令重做 requestId 幂等、候选采用不改变 V2，以及 renderer 启动与最小宽度。验证脚本和结果由主代理拥有，不在本次后端提交中。

## 补充交付与复核（acc8477）

- 新增 `batch.redoSelected.prepare({projectId,materialBatchId,selections:[{itemId,currentOutputId}]})` 和 `batch.redoSelected.start({...input,requestId,outputDirectory,outputAuthorizationId,batchSize,mode})`。prepare 返回逐项原始快照及兼容请求配置分组；start 只接受同组，验证当前输出仍匹配确认快照，目录授权后再次验证，按一个串行运行执行。每项保留来源文档和输出，不用当前文档参数冒充原图。
- 普通 force、旧单项重做、新多选重做和实际派发共用未解决 uncertain 门禁，不能换 requestId 绕过。
- 默认截图分批的非空判定包括来源会话快照、摘要和参考图。
- 固定复用记录接受时目标指令版本与尺寸；备份按接受时契约校验，不误伤之后修改目标指令的合法历史引用。
- 新增原图多选重做和三项审查回归后，指定测试 30/30、后端分层 350/350。独立 reviewer 复核三个 Important 全部关闭；另验证重启后只补存不重发及四类原图来源快照篡改拒绝，未发现新的 Important / Critical。
- 全部模块的最终回归与桌面证据见 `docs/material-batches-validation.md`，以下较早计数保留为历史验证过程。

## 自审与剩余注意点

- 已逐项核对任务 1、全局约束和审查重点，并阅读最终后端 diff。按用户约束未再派子代理；独立全分支审查和 Electron 真实 UI 验证由主代理执行。
- 兼容回归根因链：旧入口写顶层字段 → 内嵌活动批次未同步 → scoped 读取旧素材/候选 → 生成或历史恢复被误拒绝 → 原因是两种形态写入边界未统一。修复在项目兼容边界完成，保留旧 fixture 与旧调用，不更改前端测试迎合实现。
- 新批次的文档版本号继续项目内递增；前端应将素材批次 number 与文档 version 分开显示。
- 已固定复用结果的来源后来被删除时仍保留历史指针并报告 missing；不会默默改用另一张图。
- 当前结果状态优先表示进行中的请求，否则表示有效当前图片；失败重做的详细状态保留在 history，前端可同时显示保留的原图与最新失败。
- 未修改主代理的两个 Electron 验证脚本、已批准计划或任何 renderer 文件。临时数据库/目录由测试清理，无新增服务或模型进程。

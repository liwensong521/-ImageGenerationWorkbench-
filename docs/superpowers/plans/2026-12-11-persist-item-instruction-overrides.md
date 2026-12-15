# 单图修改指令持久化实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 subagent-driven-development（推荐）或 executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 点击“按这版指令生成”时，使用当前生图模型，将最新建议持久化为所选素材在当前指令版本中的有效提示词，并保留旧版本与历史运行快照。

**架构：** 在现有素材批次 JSON 记录中保存按 `versionId + itemId` 归属的 `instructionOverrides`，不修改校验和保护的 `planVersions` 原文。服务端校验最新修改建议后，在创建单图运行时原子保存覆盖值和运行记录；项目文档、素材详情、后续生成和 Markdown 导出读取覆盖值，旧运行仍读取各自快照。

**技术栈：** Electron renderer JavaScript、Node.js CommonJS、SQLite JSON 行存储、Node `node:test`。

**规格：** 用户在对话中确认的行为（m00605、m00629、m00634）；无独立规格文件。

## 全局约束

- 不创建新的计划文档版本；当前版本号及 `planVersions` 内容校验和保持不变。
- 只更新当前修改建议所指向的一个素材项；同批次其他项和其他版本不变。
- 图片模型使用用户点击时当前选择的生图模型；修改建议的聊天模型不得替代它。
- 在请求发出前持久化新提示词；供应商失败或结果待核对时不回滚。
- 已有图片、已完成运行和历史运行中的提示词快照不可变。
- 未解决的历史不确定请求仍阻止对同一素材创建新请求；解决后的新生成使用当前覆盖提示词。
- 旧项目记录没有 `instructionOverrides` 时按空列表处理；无需数据库表迁移或新增依赖。
- 不提交工作区原有未提交的其他修复。

## 审查重点（Review Focus）

- 修改任务过期、目标版本/素材/原图变化时，不写入覆盖值、不创建运行。
- 供应商请求失败或返回不确定时，覆盖值已保存，运行快照记录实际提示词。
- 重试旧不确定运行保留旧提示词；新建运行才读取最新覆盖值。
- 不同素材项、不同指令版本和不同素材批次间不串写覆盖值。
- 导出保留原版本号与计划校验和，同时仅在目标项显示覆盖提示词。
- 老备份可恢复；新备份往返保留覆盖值；伪造或越界覆盖记录被拒绝。

---

### 任务 1：实现覆盖值存储与单图运行落库

**文件：**
- 修改：`core/material-batches.cjs`
- 修改：`core/batch.cjs`
- 测试：`tests/material-refinement.test.cjs`
- 测试：`tests/material-batches.test.cjs`

- [ ] **步骤 1：先写失败的集成测试**

在 `tests/material-refinement.test.cjs` 添加行为用例：针对已确认 v1 的第一项成功讨论得到新提示词，点击该建议生成时，第二项不变、`planVersions` 数量及 v1 校验和不变；运行快照使用新提示词和提交的图片模型。让生图适配器在请求后抛出 `uncertain: true`，断言运行待核对但批次中的覆盖值仍为新提示词，旧图片/运行快照未变；重开服务后覆盖值仍存在。另断言同素材仍有未解决请求时，生成被拒绝且不写入覆盖值。

在 `tests/material-batches.test.cjs` 添加行为用例：同一版本后续 `batch.prepare` 与 `batch.results` 返回覆盖提示词；另一版本、另一素材项仍返回原提示词。

- [ ] **步骤 2：运行并确认预期失败**

运行：`node --test tests/material-refinement.test.cjs tests/material-batches.test.cjs`
预期：新断言因当前批次没有持久化覆盖字段、后续读取仍为计划原提示词而失败；既有测试不出现语法或 fixture 错误。

- [ ] **步骤 3：实现最小存储和运行行为**

在 `core/material-batches.cjs` 为批次增加可选 `instructionOverrides` 记录及按版本/条目读取和更新的接口；每个覆盖记录包含 `versionId`、`itemId`、`finalPrompt`、`sourceTaskId`、`updatedAt`。在结果读取和 `batch.prepare` 路径中应用当前版本对应的覆盖值，不改计划原文。在 `core/batch.cjs` 的 `start` 中，仅在最新建议、版本、条目、输出、目录、模型及未解决请求校验通过后，将覆盖值与 `batchRuns` 记录放进同一同步 store 事务；运行项继续冻结本次精确提示词和模型快照。普通生成不写覆盖值，旧请求重试不重写覆盖值。

- [ ] **步骤 4：运行测试确认通过**

运行：`node --test tests/material-refinement.test.cjs tests/material-batches.test.cjs`
预期：所有测试通过；失败路径仍保存覆盖值，计划版本和旧输出无变化。

### 任务 2：让当前文档视图、后续生成和导出读取覆盖值

**文件：**
- 修改：`core/material-batches.cjs`
- 修改：`core/batch.cjs`
- 修改：`core/service.cjs`
- 修改：`app/renderer/batch.js`
- 修改：`app/renderer/batch-workspace.js`
- 测试：`tests/batch.test.cjs`
- 测试：`tests/material-batch-ui.test.cjs`
- 测试：`tests/material-batches.test.cjs`

- [ ] **步骤 1：先写失败的可观察行为测试**

断言确认版本的文档页和素材详情显示该版本该素材的覆盖提示词，版本号不变；`plan.exportMarkdown` 导出同一版本号并仅覆盖目标项。输出历史和运行详情仍展示各自请求快照。未覆盖的其他项保持计划原文。

- [ ] **步骤 2：运行并确认预期失败**

运行：`node --test tests/batch.test.cjs tests/material-batch-ui.test.cjs tests/material-batches.test.cjs`
预期：新增断言因文档页、素材详情及 Markdown 导出仍读取计划原文而失败。

- [ ] **步骤 3：实现覆盖读取投影**

在结果服务与生成准备路径中对当前版本按条目叠加覆盖值，不改原计划记录；renderer 的确认版本展示当前有效提示词；`plan.exportMarkdown` 使用临时叠加后的文档对象导出，版本号和底层校验和保持不变。运行历史继续展示保存于 `batchRuns.items` / 输出快照的实际提示词。

- [ ] **步骤 4：运行测试确认通过**

运行：`node --test tests/batch.test.cjs tests/material-batch-ui.test.cjs tests/material-batches.test.cjs`
预期：新增断言及既有生成、查看、导出、历史快照用例通过。

### 任务 3：验证备份关系和旧记录兼容

**文件：**
- 修改：`core/backup.cjs`
- 测试：`tests/material-refinement.test.cjs`
- 测试：`tests/backup.test.cjs`

- [ ] **步骤 1：先写失败的备份回归测试**

断言含合法覆盖值的备份可创建、恢复并保留当前提示词；缺字段的旧格式项目仍可恢复；覆盖值引用其他项目/批次/版本/不存在条目或与修改任务建议不一致时，备份验证拒绝。

- [ ] **步骤 2：运行并确认预期失败**

运行：`node --test tests/material-refinement.test.cjs tests/backup.test.cjs`
预期：合法覆盖值往返或非法关联校验按新增契约失败；老格式基线通过。

- [ ] **步骤 3：实现覆盖值备份验证**

在素材批次关联校验中验证覆盖记录的类型、唯一 `(versionId,itemId)`、提示词边界、同项目/同素材批次版本与条目、成功修改任务及其匹配建议；缺少字段视为空列表。保留现有备份格式版本。

- [ ] **步骤 4：运行测试确认通过**

运行：`node --test tests/material-refinement.test.cjs tests/backup.test.cjs`
预期：覆盖值备份往返、非法关系拒绝和旧备份兼容测试通过。

## 执行说明

现有工作区包含上一轮用户尚未提交的 12 个文件修改和新增 `core/sequence-numbers.cjs`；实施时必须在当前工作区增量改动，不重置、不覆盖，也不把它们一并提交。计划本身只记录执行方案，不代表已实施或已验证。

# 素材批次与图片工作区实施计划

> **面向 AI 代理的工作者：** 使用 subagent-driven-development 逐任务实现；需求已由用户确认，直接实施并完成验证。

**目标：** 实施已确认的侧边素材/指令工作区、V1/V2批次、图片网格和局部重做比较。
**架构：** 延续 Electron + 原生 JS + SQLite JSON 行存储；项目保存素材批次，指令修订和执行记录绑定批次。首次成功结果作为当前图片，后续结果候选化并显式采用，引用固定到具体结果。
**技术栈：** Node >=24、Electron 45.5.0、node:test；无新增依赖。
**规格：** 本文件“已确认规格”，视觉参考主仓 prototype/material-sidebar-20261203/index.html 与 prototype/batch-results-20261203/index.html。

## 已确认规格

- 聊天左侧固定输入框，素材清单和指令文档放独立右侧工作区，可以切换、展开、收起；聊天只保留简短结果入口。
- 素材助手与批量生成共用 V1/V2 批次导航。新截图默认新建批次，明确“补充当前批次”可沿用。初次空批次直接使用 V1；未带新截图的讨论留在当前批次。
- 每个批次拥有自己的素材、选择、指令修订、分析截图与聊天上下文；异步回复不能写错批次。历史项目迁移为 V1；历史文档修订不变成素材批次。
- 已有图片/明确复用的素材默认不选；未生成素材默认选；改模型/提示词不会自动选择已有图片。手动选择切换页签后保留；排队/运行项不能重复发送。
- 同名并非自动复用依据；复用需用户明确选择兼容的来源图片，绑定具体输出。来源后来采用新图不自动改变复用批次，可以明确更新来源。
- 批量生成主区图片卡片、搜索/状态筛选；右侧设置或详情/编辑；底部固定操作栏；执行历史可收起；“每生成 4 张暂停检查”沿用真实执行语义。
- 重做：选择当前批次的若干已有项 → 沿用原指令或修改选中项 → 保存/审阅修订 → 显式生成 → 原图与候选并排比较 → 每项采用或保留。旧图和执行参数快照永久保留；失败不替换。
- 保存失败只重试保存，状态不明仍需明确核对，不自动重发。可以浏览其他批次，但活动请求未结束前不新开请求。
- 导出当前批次采用/复用结果或选中图片，缺图明确提示；不改其他批次、不调用模型。

## 全局约束

保持现有费用确认、requestId 幂等、输出目录能力授权、备份恢复、项目删除和重启恢复语义。不得使用真实模型作验证，不修改用户数据。无 Vue/React 迁移，无新增依赖。

## 审查重点

1. 回复期间切换批次仍写回原批次；删除或过期选择不被覆盖。
2. 旧数据库和旧备份迁移不丢失指令、运行和素材。
3. 修改模型/提示词后的已有图片不会默认重发，重复点击不会重复收费。
4. 候选失败或被拒绝不会成为当前图片；跨批次复用不随来源采用变化。
5. 输出保存失败、状态不明、暂停与重启流程仍可恢复。

### 任务 1：批次数据与生成结果生命周期

**文件：** core/material-batches.cjs（新建批次/结果辅助模块）、core/service.cjs、core/planning-chat.cjs、core/batch.cjs、core/backup.cjs、core/store.cjs（仅确需迁移时）、相关 tests/*.test.cjs。

- [ ] 先写真实 service/store 测试，覆盖 V1 兼容、新建V2、切换与异步回复隔离、材料选择与指令按批次、重做候选/采用/拒绝、固定复用、默认选择及改模型后不自动重发；运行确认因缺失行为失败。
- [ ] 实施批次持久化。优先 projects.materialBatches 内嵌批次记录及 activeBatchId，顶层旧字段为当前批次兼容投影，避免新增备份表；若选不同内部结构需文档说明并完成备份兼容。所有写回以明确 batchId 为作用域；任务、版本、run、output 都携带 materialBatchId，旧记录归V1。
- [ ] API 契约：project.batch.create({projectId,name?,requestId})、project.batch.select({projectId,batchId})；既有 project.chat/plan.generate/plan.update/plan.confirm/project.materials.update 接收可选 materialBatchId；chat 接收 attachmentMode:'new'|'current'（默认new，初次空V1不新建）。state.get 的 projects 暴露 materialBatches/activeBatchId；每批至少 id,number,name,materials,materialsRevision,draftVersionId,confirmedVersionId。
- [ ] batch.prepare/start 接收 materialBatchId；prepare每项暴露 currentOutputId/currentAssetId、selectedByDefault、reusable、settingsChanged。已有有效图片始终默认不选；明确forceItemIds才重做。复用绑定采用输出，不能使用未采用候选。
- [ ] 新增 batch.results({projectId,materialBatchId}) 返回批次项目的图片/状态/历史与来源；batch.output.choose({projectId,materialBatchId,itemId,outputId,action:'adopt'|'keep'}) 显式采用/拒绝；project.material.reuse({projectId,materialBatchId,itemId,sourceOutputId}) 显式固定复用并校验尺寸/关联。运行成功首次设置当前结果，已有结果时新输出为candidate，旧输出不可变。
- [ ] 通过batch.start+选中forceItemIds支持多项重做与编辑后重做，保留旧 batch.redo 的原快照语义。结果包含生成快照可用于比较；文档/运行/批次修订标签分开。
- [ ] 对新增持久字段完成备份验证、恢复和删除兼容测试，跑全量 node --test tests/*.test.cjs；提交本任务并写接口说明/测试证据到 docs/superpowers/plans/2026-12-03-material-batches-backend-report.md。

### 任务 2：侧栏、批次导航与图片生成工作区

**文件：** app/renderer/batch.js、app/renderer/styles.css 或实际现有样式文件、必要的专属 renderer 辅助模块与入口、tests/chat-ui.test.cjs、tests/renderer.test.cjs、新的批次 UI 行为测试。

- [ ] 阅读任务1报告，对真实renderer harness写失败测试，覆盖批次切换、上传模式、勾选记忆、按批次筛选、重做/采用payload及保存失败仅补存。
- [ ] 按原型实现共用批次导航，素材/文档移出聊天流，右侧独立滚动与固定操作；显示指令修订而非素材V标签。新截图默认新批次，补充当前有明确控件。
- [ ] 实现图片卡片、搜索/筛选、右侧生成设置/详情，保留原有暂停继续取消、失败和uncertain核对、补存控制，历史折叠。
- [ ] 实现多项原指令/修改后重做、比较对话框、逐项采用或保留，复用来源与显式更新；绑定结果导出，缺图提示。
- [ ] 核对宽屏和窄屏、固定输入/操作区与长内容滚动；执行行为测试与全量回归并提交。

### 任务 3：集成验收与交付

**文件：** 必要 scripts/ 下真实 Electron 验证工具（隔离临时数据）、docs/ 下实施说明，不改真实用户数据。

- [ ] 运行 npm test、npm run check；使用真实Electron+临时数据+受控适配器验证完整新建批次→文档→生成→修改重做→采用→切换→重启恢复链路，截图证据。
- [ ] 独立审查全分支差异，修复可验证问题；检查无真实模型调用、无残留测试进程。
- [ ] 完成主仓本地集成并制作可运行版本（按现有打包方式），保留用户原始文件；交付运行入口、截图及测试结果。

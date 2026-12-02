# 图片指令文档兼容与恢复实现计划

> 执行者使用 test-driven-development，先红后绿；一项集成交付物由一位实现者完成，再独立审查。

**目标：** 无歧义的模型输出格式差异不再阻挡草稿；用户能看到具体问题并无模型请求恢复历史完整回复。
**架构：** 在模型回复边界规范化两类值，保持 validatePlan 对手工输入/持久化内容的严格校验；在现有 plan.apply 中增加显式恢复模式，与任务、素材版本和参考图授权绑定。界面在对话与文档侧栏显示诊断、恢复按钮和待确认问题。
**技术栈：** Node >=24、Electron45、原生 JS/CJS，现有 node:test 与 Electron smoke。
**规格：** 用户在本轮同意修复：兼容编号文本与公共要求列表，把已有回复恢复成可审阅草稿，显示待澄清问题，不自动代答、不发付费请求。

## 全局约束

- 当前 feature/batch-creation 有大量未提交功能；在原地局部修改，禁止 reset、clean、提交或覆盖无关修改；本轮基线备份位于 tmp/plan-format-fix-20261201/baseline。
- 不读取凭证、不写真实项目 DB、不发模型请求；测试使用 fixture 或诊断 DB 副本。
- 仅 commonRequirements 为全字符串数组时 join('\n')；仅 item.number 为 ASCII 数字字符串且转换为正安全整数时转换。不能修补缺失 itemId/非法数量/截断 JSON/混合数组/未知字段，不放松 validatePlan。
- 待确认问题保留在草稿，阻挡 confirm/batch，用户可在聊天中回答后生成新版本。
- 不引入 provider response_format 强依赖；提示词明确字段类型即可。
- Windows sandbox Node test spawn EPERM 已遇到，使用 node --test --test-isolation=none --test-reporter=tap tests/*.test.cjs 避免捕获子进程管道。

## 审查重点

- 只恢复 succeeded plan 任务，当前候选 taskId 与 UI 传入值匹配，不能恢复 uncertain/cancelled/failed 或截断输出。
- 素材版本变化、未确认、条目不对应、未授权引用、归档或运行中项目拒绝恢复。
- 重复恢复不产生重复版本；已应用候选不能覆盖用户后来编辑的草稿，旧已确认版本保持。
- 成功收到但结构错误与有待确认问题区分，所有上游文本 HTML 转义。
- 手工 plan.apply/update 仍严格；已有合法非 autoApply 文档流程不破坏。

## 任务 1：集成修复

**文件：** core/plan.cjs、core/service.cjs、app/renderer/batch.js、tests/plan.test.cjs、tests/planning-recovery.test.cjs、tests/chat-ui.test.cjs。scripts/renderer-smoke.cjs 由主代理处理，勿改。

- [x] 测试先行：parsePlanReply JSON 数组公共要求+编号 '01'/'002' 输出可验证草稿；规范输入不变；混合数组、负数、零、小数、指数、unsafe、重复编号仍被拒绝；validatePlan 原始输入严格。
- [x] 服务测试：自动应用两类差异可生成草稿，questions 原样保留且 confirm 拒绝；提示词明示字段类型；失败回复给具体错误而非只有尚需完善。
- [x] 恢复测试：fixture 写入旧 candidate.plan=null,rawReply完整、task succeeded。plan.apply({projectId,recover:true,taskId}) 从 rawReply重新解析，不调用 adapter；生成草稿关联 materialsRevision，原始回复保留；重复返回同版本；不覆盖后续编辑；跨项目 task、过期 taskId、未确认或变化素材、itemId不匹配、非法引用、failed/uncertain/cancelled、归档、活动任务拒绝。
- [x] UI测试：无版本也展示具体 candidate.errors/questions，按钮“恢复已有回复为草稿”；已存在旧版本时仍看见新失败候选；对话中也可点恢复；成功候选/已恢复不重复显示错误恢复；点击 payload是 plan.apply 恢复模式，不是 plan.generate；本地素材选择有脏改动时阻挡恢复。草稿 questions 明文展示并说明聊天回答后重新生成；不自动清空。
- [x] 运行新增测试确认因缺失功能失败，记录命令和结果。
- [x] 实现 normalizeModelPlanReply(value) 或在 parsePlanReply 中做有限非破坏性转换；validatePlan 保持严格。
- [x] 提炼重复候选校验供 recordCandidate 和 recover 使用，保持 reference 授权与材料一致性校验；恢复幂等记录候选 appliedVersionId/版本 sourceTaskId 均可，不能自动确认。
- [x] 改善自动生成消息：有 questions 时说明已建立待完善草稿及问题数量；结构失败时说明收到回复但格式有误，提供具体诊断。
- [x] renderer 使用现有 e/renderErrors；按钮 action recover-plan，调用 plan.apply({projectId,recover:true,taskId})，在 UI 也拒绝活动任务、未确认/本地脏素材。
- [x] 运行相关测试并全量回归；报告修改文件、红绿证据、风险。不提交。

## 集成验证（主代理）

- [x] 审查本轮 diff，相对备份而非 HEAD，派独立审查者。
- [x] 真实诊断 DB 副本：已知项目997e0980-8304-402a-8dd8-b9b35b531e79候选54项、13条公共要求、10个questions。新的解析与服务恢复无请求可产草稿，确认仍被questions阻挡；不写真实库。
- [x] 扩展现有 Electron smoke fixture 验证恢复入口、草稿内容、questions、重复恢复与无网络任务。
- [x] npm run check；全量 tests；Electron smoke；生成独立名称便携包并验证包内代码与启动。

## 账本

- 决定：原地修改而非干净 worktree，因为当前功能主要在未提交/未跟踪文件，干净 worktree 会丢失本轮基准；保留精确文件备份，不触碰 git 暂存区。
- 基线受限环境曾出现 spawn EPERM；正常环境复验 380/380 通过。最终全量 413/413、相关测试独立复核 100/100、工程检查通过；实际 54 项回复在隔离库恢复并保留 10 个问题，API 调用 0。
- 工作区旧 Electron 运行时默认启动退出 3，与既有环境记录一致；按现有打包流程生成独立运行时，最终 EXE 默认安全参数 --smoke-test 通过 164 项检查。四个修改后的应用/验收文件与包内 SHA256 一致。
- 已生成独立发布目录 ImagineWorkbench-builds/ImagineWorkbench-win32-x64-plan-recovery-20261201。完整交付说明见 [修复报告](<../../reports/2026-12-01-plan-format-recovery-fix.md>)。

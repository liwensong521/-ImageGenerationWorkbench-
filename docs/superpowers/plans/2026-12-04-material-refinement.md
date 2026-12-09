# 单张素材 AI 修改与选择操作实现计划

> **面向 AI 代理的工作者：** 使用 executing-plans 逐任务实现；后端可独立委派，最终统一验收。

**目标：** 修复未生成素材选择，增加全选和全部取消，并通过右侧 AI 对话修改单张素材的指令，由用户确认后重新生成。

**架构：** 复用现有 tasks/messages、模型队列、指令修订与图片候选比较机制。修改对话以项目、素材清单、素材项绑定，自动带入当前采用图片及真实请求指令；讨论只产生建议，确认后仅更新目标项并生成一张。UI 对话组件独立于批量结果布局。

**技术栈：** Electron 45、原生 JavaScript、Node 内置测试、SQLite JSON 记录。

**规格：** 用户本轮已确认的对话方案：选中图片→和 AI 讨论修改→多轮形成完整指令→明确点击生成→保留原图并比较，不新建素材清单、不改动其他项。

## 全局约束

- 遵守根目录 AGENTS.md，复用已有验证，不打包、不提交无关修改，不使用真实用户数据或密钥。
- 保留此前已验收但未提交的功能批次改动。
- 对话自动携带原图；要求支持图片理解的聊天模型，不自动把它添加为生图参考图。
- 请求标识可恢复，迟到响应不切换当前素材，不重复付费。
- 全选按当前筛选结果选择；全部取消清除当前清单全部选中项；选择未生成涵盖没有指令的素材并显示提示。

## 文件与接口

- core/service.cjs 与新 core/material-refinement.cjs：project.material.chat({projectId,materialBatchId,itemId,outputId,versionId,modelBindingId,prompt,requestId})，返回 purpose=material-refine 的任务；模型返回 {reply,finalPrompt?}，消息持久化 refinementItemId 和 refinement 候选。
- project.material.refinement.apply({projectId,materialBatchId,taskId}) 返回仅目标项变化的草稿指令修订；按任务幂等，校验来源及版本，随后复用 plan.confirm、batch.prepare/start。
- core/backup.cjs：往返及新增关联验证；tests/material-refinement.test.cjs 验证服务不变量。
- app/renderer/batch-refinement.js：单张素材讨论、候选指令、模型选择、发送/取消与显式生成。
- app/renderer/batch-workspace.js、batch.js、batch.css、index.html：对话接入和选择操作；tests/material-batch-ui.test.cjs 验证行为。
- scripts/verify-material-batches-scenario.cjs 与新验收辅助脚本：复用隔离 Electron 验收，不新建服务器。

## 审查重点

- 相同请求的丢失回执与迟到响应不能跨素材写入、清除后续草稿或新增付费请求。
- AI 提议不能在确认前修改指令，确认也只能改目标项；拒绝过期建议和伪造归属。
- 切换图片、功能批次和重启后，对话隔离且可恢复；异常回复不能沿用旧建议生成。
- 原图缺失/模型不支持视觉/任务失败有明确反馈，旧图不丢失。
- 当前筛选与全选语义一致；无指令选项明确阻止生图并提示补齐。

## 任务

- [x] 后端：先编写并运行失败用例，覆盖上下文、多轮隔离、仅修改一项、幂等、过期、备份；实现最小服务并通过定向测试。
- [x] UI：先编写并运行失败用例，覆盖未生成选择、筛选全选/全部取消、单项聊天、显式生成、迟到响应；实现组件和接入后通过定向回归。
- [x] 验收：扩展既有 Electron 脚本，在隔离数据和确定性模型下走通两轮讨论、取消确认、仅生成一张、比较原图、重启与窄屏。
- [x] 交付：聚焦独立审查、最终差异检查、必要项目检查与回归；结果明确源码状态，不声称已更新安装包。

## 验证记录

工作区 `E:\lws\online\-ImageGenerationWorkbench-`；HEAD `87a9affeb4d5b4ff5dfc59340e97f91bdb1fdb50` 及当前未提交功能改动；Node `v25.9.0`、Electron `45.5.0`。2026-12-04：

- `npm test`（独立审查修复前的集中完整回归）：退出 0，539/539 通过，0 跳过，42.46 秒；[日志](../../../test-results/material-refinement-full.log)。
- `npm run check`：退出 0，64 个 JavaScript 文件语法、12 个清单文件、23 个相对链接通过；[日志](../../../test-results/material-refinement-check.log)。
- `env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/electron.exe --no-sandbox scripts/verify-material-batches.cjs --output=test-results/material-refinement-20261204-verified`：退出 0，37 项检查通过、errors 空；[报告](../../../test-results/material-refinement-20261204-verified/report.json)。使用隔离数据、确定性适配器，不调用真实模型；`--no-sandbox` 仅用于既有测试宿主，不代表发布包启动验收。
- 已检查 1440×960 和 900×680 截图；窄屏断言对话区至少 100px，发送和生成按钮在窗口内。已验证两轮讨论、费用确认取消、只生成目标项、原图保留、比较与重启恢复。
- `git diff --check`：退出 0。独立审查及两项修复复核通过，无遗留重要问题。
- 审查修复：从持久化的建议任务→应用版本→运行记录恢复已受理生成，重启不重复付费；修改对话采用最新未确认草稿，原图仍使用实际生成快照。3 个新增定向用例先 2 失败/1 通过，再 3/3 通过；独立真实核心探针确认图片请求数 2→2（含原图）、对应运行仅 1 条。
- 修复后 `node --test --test-isolation=none tests/material-batch-ui.test.cjs tests/chat-ui.test.cjs tests/renderer.test.cjs`：退出 0，170/170 通过；[日志](../../../test-results/material-refinement-review-regression.log)。项目检查及上述 37 项 Electron 验收在最终代码上通过。

最终已验证代码关键文件 SHA-256：

```text
app/renderer/batch-refinement.js 2124cb4f9df8d3e911b3c1d235c8302f22905e28a29e1d88f9f04e71b9c81729
app/renderer/batch-workspace.js 86dc4254d751897efa262bda2da6d43995f317425649024f908dccc3db9e6957
app/renderer/batch.js 46b0e21d34451910de9d3d7a803692fb8e792183ce8b4c97a6f69c32427109d5
app/renderer/batch.css 09011fee6eb37df663377e299301d5c2a581531a2a38f9391545d7b4c6c06fd5
core/material-refinement.cjs bef8bfd2a3cd75771861fa4f37e0469cd8bb3c3f48b7c7a8a72d86c372b0485d
core/refinement-backup.cjs 3526a70eb9fed632014caae15d7e897123ee65990df6658c860bf2a4be58e9a3
core/service.cjs 3b01a377dd24b87d0589bed37510cc9f967bf380d9b5ac0d82375c6b9af88cd2
core/backup.cjs d953c197b647a5961dc803d695ac83e0a26e89c40d9d9352ec9c9bf69063867a
```

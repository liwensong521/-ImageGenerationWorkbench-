# 功能批次与素材清单分离实施记录

**目标与规格：** 按用户本次截图要求，将功能批次置于素材助手/批量生成上方；功能批次是独立对话；同一对话新增截图创建 V2，补充截图更新 V1；支持删除所选素材清单。

**架构：** 保持 materialBatchId 为素材清单作用域；新增 functionBatches、activeFunctionBatchId 及清单 functionBatchId。消息按功能聚合展示，文档及运行按清单隔离。新清单分析继续隔离旧截图上下文。

**约束与决定：** 原生 JS/Electron，复用现有测试和隔离验收脚本；不操作真实数据、不打包。删除采用逻辑删除以保留图片引用和旧请求快照；隐藏删除项，最后清单删除后建立下一编号空清单。旧素材批次迁移为独立功能批次以保留原对话隔离。共享仓库按文件分工，后端子代理只编辑 core 与后端测试，主代理负责 renderer 与 UI 测试；不执行无关合并/提交。

- [x] 后端：功能批次 CRUD、清单编号和删除、异步作用域、迁移及备份校验。
- [x] UI：顶部功能导航，侧栏与生成页清单选择/删除，同功能共享输入草稿，跨功能独立；失去确认不删除，迟到响应不跳转。
- [x] 验证：定向红绿测试、项目检查、一次完整回归、现有 Electron 隔离验收及最终差异检查。

**审查重点与结果：** 迟到回执下切换清单原本可重复发送，已将 busy/chatRequest 归属功能会话，未知回执重试保留原请求 ID 与目标清单。独立审查者用真实 service/store 的隔离探针复核，两种场景均只发送一次模型请求；其他功能仍可独立发送。删除已复用来源、删除最后清单、历史迁移、跨功能任务、备份关系均有相关回归。

**验证记录（2026-12-04）：** 工作区为本仓库；基准 HEAD `87a9affeb4d5b4ff5dfc59340e97f91bdb1fdb50`，实现保留为未提交改动。Windows，Node v25.9.0，Electron 45.5.0。

- `npm test`：517/517，退出码 0。[全测日志](../../../test-results/function-batches-full-test.log)。随后两处局部修复按下列定向证据覆盖，不重复全测。
- `node --test --test-isolation=none tests/material-batch-ui.test.cjs tests/chat-ui.test.cjs tests/renderer.test.cjs`：159/159，退出码 0。[界面回归日志](../../../test-results/shared-chat-regression.log)。最终 renderer SHA-256 `ba362bc3440e43b48b7f31f0024dd69655c614cc12ca0206bd20ce3c36140bf2`。
- `node --test --test-isolation=none --test-name-pattern="request namespaces|list deletion|forged material batch" tests/function-batches.test.cjs tests/material-batches.test.cjs`：3/3，退出码 0。[备份定向日志](../../../test-results/function-batches-backup-final.log)。最终 backup SHA-256 `786620ecc481a676eabeeef058d865437981e0bc12fc6aadf02b6e30f8dbaf7d`。
- `npm run check`：项目结构、12 项清单与 59 个 JS 文件检查通过，退出码 0。[检查日志](../../../test-results/function-batches-check.log)。
- 清除 `ELECTRON_RUN_AS_NODE` 后运行 `electron --no-sandbox scripts/verify-material-batches.cjs --output=test-results/function-batches-20261204-verified`：25 项通过，退出码 0，[最终报告](../../../test-results/function-batches-20261204-verified/report.json)。覆盖 1440×960、900×680、新建功能、补充 V1、新建 V2、取消与确认删除、复用图片、导出和重启。仅隔离测试主机使用既有 `--no-sandbox` 方案；未进行安装包启动验收。

**执行经验：** 验收脚本每次使用独立输出目录；复用目录会把上次导出计入数量，引起测试夹具失败。后台验收服务与临时数据库均由脚本清理。

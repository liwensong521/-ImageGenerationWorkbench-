# 指令文档版本结果实现计划

**目标：** 批量生成区按文档版本展示完整条目和独立出图状态，允许明确补生成已确认旧版本，浏览不改变活动任务。

**方案：** 增加独立浏览版本，按文档 ID 隔离图片采用记录及历史；保留旧结果字段以兼容旧数据。执行使用明确选择的版本并验证确认状态、内容校验和及功能批次归属。

**约束：** 保留当前工作区已有改动，不提交、不打包；使用隔离测试数据与模拟供应商。

- [x] 核心回归：相同条目跨版本结果隔离、旧版本补生成、拒绝跨版本采用及未确认版本；重启与备份恢复保持选择。
- [x] 核心实现：版本结果指针、结果查询与采用/复用、明确版本执行；保留默认交接防竞态约束。
- [x] 界面回归和实现：文档版本选择器、各版完整条目与状态计数、每版选择保存；切换不操作活动任务。
- [x] 定向回归、项目检查及一次最终完整回归；检查差异后交付源码结果。

验证于 2026-12-08 在 `E:\lws\online\-ImageGenerationWorkbench-` 完成，基础 HEAD 为 `87a9affeb4d5b4ff5dfc59340e97f91bdb1fdb50`，保留既有未提交改动。Windows / Node v25.9.0；相关源码最终哈希见 [校验记录](../../../output/version-results-final-20261208.sha256)。

- `node --test --test-isolation=none --test-reporter=spec tests/*.test.cjs`：706 / 706 通过，退出码 0，[完整回归日志](../../../output/version-results-final-20261208.log)。
- 完整回归后仅补齐界面复用来源的版本选择；`node --test --test-isolation=none tests/material-batch-ui.test.cjs tests/version-results.test.cjs`：93 / 93 通过，退出码 0，[最终定向日志](../../../output/version-results-last-scoped-20261208.log)。
- `npm run check`：83 个 JavaScript 文件语法、23 个相对链接及项目检查通过；`git diff --check` 通过。
- 清除单次命令的 `ELECTRON_RUN_AS_NODE` 后运行 `electron --no-sandbox scripts/verify-material-batches.cjs --scenario=version-results --output=test-results/version-results-final-20261208`：实际 Electron 渲染与隔离 IPC 的 9 项检查通过，退出码 0；包含旧版补图、独立结果与选择、重启、900px 布局。[界面报告](../../../test-results/version-results-final-20261208/report.json)。使用隔离数据库和模拟模型，未发送真实付费请求；此源码界面验收不代表安装包默认沙箱启动验收，本次未打包。


# 清单历史分支整合计划

目标：把 feat/material-assistant-history 整合到 main 后重新打包。
规格：用户已确认保留 main 历史文档生成行为，补入分支清单历史、文档管理及修复。

- [x] 整合 core/material-batches.cjs、core/service.cjs、core/backup.cjs 的清单快照、选择和备份校验；保留功能批次、文档快照与按版本结果。
- [x] 整合 renderer 的清单历史及文档交互、打包路径修复；保留 main 的功能批次和独立文档 UI。
- [x] 调整分支测试到主线契约，执行 npm run check 和 npm test；独立审查整合差异。
- [x] 合入 main；独立版本目录打包，校验源码一致性、最终目录安全启动和 ZIP 解压启动。
  - 发布代码：78b0850；项目检查 PASS，758/758 测试通过，独立审查通过。
  - 产物：ImagineWorkbench-builds/v0.2.0-78b0850-20261210；36 个源码文件哈希一致，1627 个 ZIP 条目 CRC/SHA256 通过，最终目录及原地解压默认安全启动通过。

验证重点：历史文档不因当前清单变化而失效；清单历史恢复保持选择和计数；功能批次隔离；删除审计与备份兼容；已有成功结果默认不选但可手动重选。

执行记录：
- 基线 main 7b5cde3，分支 535e77d，公共基线 87a9aff。已验证 main 726/726；整合后重跑全套。
- Ruling: 以 main 的 functionBatches/materialBatches 和独立文档语义为准，兼容加入清单快照，不导入分支的过期文档禁用规则 — 用户明确选择 — 避免回退历史文档生成。

# Task 3 — 清单历史与文档管理 UI

状态：DONE。实现提交：`fda56795575db57779c96bbc832eeabf3fb28d40`（`feat: clarify material history and document controls`）。本报告和截图在后续独立文档提交落盘；交付消息中的 SHA 指向该提交。基线：`b5ef0c29bf1a07f5571fbfd141270640c850aaec`。

## 实现

- 顶层使用“功能批次”“批次 N”“新建功能批次”“删除当前批次”；删除批次不再显示或作为可复用来源，既有复用结果仍保留。
- 素材区新增独立“素材清单”V1/V2 选择器，与分类筛选分开。调用 `project.materials.selectVersion` 并携带批次、清单和 revision；未保存选择/文档修改需确认后放弃，取消不发 IPC。使用服务返回的完整投影和默认选择，已生成且图片可用的有效采用项标注“已生成”，用户仍可重勾并保存。
- 文档区含“新建文档”“删除文档”，空状态也显示。新建要求选择已保存且非空；`plan.create` 创建本地空提示词草稿，按钮说明明确不调用模型，与“生成图片指令”区分。响应丢失后复用原 requestId，防止重复草稿。
- 删除文档/批次先确认，说明从列表移除并保留图片/历史。按返回投影刷新，清除对应本地编辑、无效选择和 pending 记录；本地删除墓碑优先于迟到的刷新，阻止已删文档重新显示。
- 已持久化且未编辑的草稿显示禁用“已自动保存”；字段修改立即改为可用“保存为新版本”；确认文档保持只读。
- 送入批量生成前按顺序显示：未保存选择 → “素材选择尚未保存，请先保存选择”；空选 → “请至少选择一项素材”；历史 revision → “这是历史清单对应的文档，请从当前清单新建或生成文档”。保留无素材修订元信息的旧文档兼容路径。
- 各异步操作捕获原项目/批次/文档目标，操作期间切到其他批次不会串写其草稿或劫持其页面。活动任务、维护、归档及重复点击均受现有锁和本地 busy 保护。

产品改动仅为 renderer 两个文件，无 core、依赖、框架或 CSS 改动。测试修改覆盖 UI、现有提示兼容性、真实服务流程，以及新增隔离 Electron DOM 验证。历史冻结重做的实现未改。

## TDD 与验证证据

| 阶段 | 命令 | 结果 |
| --- | --- | --- |
| 首次红灯，产品实现前 | `node --test tests/material-batch-ui.test.cjs tests/material-assistant-flow.test.cjs` | 44 tests / 37 pass / 7 fail；失败为旧导航名、缺清单选择/管理 IPC、旧保存标签、迟到创建缺处理，以及真实服务流程仍停留新清单 |
| 首次绿灯 | 同上 | 44/44 pass |
| 补充边界红灯 | `node --test tests/material-batch-ui.test.cjs` | 45 tests / 44 pass / 1 fail；删除批次仍出现在复用候选中，随后最小修复来源过滤 |
| 针对性绿灯 | `node --test tests/material-batch-ui.test.cjs tests/material-assistant-flow.test.cjs` | 47/47 pass |
| 全量首次回归 | `npm test` | 544 tests / 542 pass / 2 fail；发现无 materialsRevision 的旧文档兼容和旧提示断言，修复前者并更新后者 |
| 全量最终回归 | `npm test` | 544 tests / 544 pass / 0 fail |
| 最终针对性回归 | `node --test tests/material-batch-ui.test.cjs tests/material-assistant-flow.test.cjs tests/chat-ui.test.cjs` | 101/101 pass |
| 静态检查 | `npm run check` | PASS；23 relative links、12 decisions、7 phases、12 manifest files；Desktop JavaScript syntax PASS（60 files） |
| 差异检查 | `git diff --check`、提交前 `git diff --cached --check` | exit 0 |
| Chromium DOM | `node tests/material-history-dom.cjs` | 12/12 checks pass，exit 0 |

新增真实服务整合测试在临时 fixture 内完成两次假回复 → 切回旧清单 → 新建本地空文档 → 编辑/另存版本 → 删除文档 → 删除最后批次 → 重启恢复；断言历史清单与墓碑保留、新空批次创建、无图片 run。测试使用临时数据库和假 adapter，不调用真实模型，不访问或修改用户数据库、项目或图片，真实模型费用为 0。

DOM 验证脚本使用独立临时 Electron profile、内存 IPC fixture 和生成 SVG 图片，加载实际 renderer 页面。曾在搭建脚本时发现并修正异步代码位置和选择器错误；最终执行结果为上述 12 项全部通过，没有修改产品去迎合 fixture。

## 截图验证方法

执行 `node tests/material-history-dom.cjs` 可复现全部截图和 DOM 断言。脚本结束会清理临时 profile；截图写在本报告同目录：

- [宽屏素材清单](task-3-ui-materials-wide.png)：1360×900，功能批次导航、V2 清单选择器、独立分组选择、已生成标记与底部操作可达。
- [宽屏文档](task-3-ui-document-wide.png)：1360×900，文档管理与“已自动保存”状态。
- [窄屏文档](task-3-ui-document-narrow.png)：900×680，本地空文档、管理按钮和保存/交付区可达，无水平溢出。
- [空批次文档](task-3-ui-empty-document.png)：900×680，空状态仍显示新建/删除控件，选择为空时禁用。

已人工查看宽屏素材和窄屏文档截图，并结合 DOM 断言确认布局、控件可达性及按钮即时状态。截图仅展示测试 fixture。

## 自审与疑虑

已审查最终产品差异与新增测试，重点核对目标绑定、取消无 IPC、清单 revision payload、requestId 重试、删除墓碑覆盖 pending、跨批次草稿保留、已生成项手动选择、历史文档拦截、无素材旧文档兼容、复用来源过滤。未改费用确认、目录授权、输出选择/复用、备份与冻结重做；现有测试全部通过。

无已知阻塞或功能疑虑。真实供应商请求/费用和安装包级 smoke 不属于本任务的验证方式，由主代理独立验收；本任务未发送真实模型请求。已有未跟踪 spec/plan 未提交；未合并或推送；未派生任何子代理。

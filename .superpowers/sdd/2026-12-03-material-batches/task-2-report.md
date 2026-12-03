# Task 2 · 生产前端改版交付

状态：前端实现完成，独立审查六项修复完成，聚焦回归 151/151，隔离 Electron DOM 检查 24/24。核心接口与完整集成验收由主代理/后台代理负责。本报告覆盖原生 JS Electron，不涉及 Vue/React。

## 实现

- 按批准原型整理双阶段布局：聊天独立滚动、composer 固定；素材/指令在独立侧栏，支持展开、收起、页签、搜索、分类、仅已选和紧凑清单。两个大文档不进入消息流。
- 两阶段共用 V1/V2 素材批次导航。草稿、素材勾选、图片勾选、附件、指令修订、运行配置、执行记录、消息均按 projectId + materialBatchId 隔离；旧无 batchId fixtures 归 V1。
- 新截图默认 attachmentMode=new，可明确切 current。新批次接受后自动跟随；用户已切批次时迟到结果不抢回导航。
- 图片网格为主，设置/详情侧栏，固定所选操作，执行历史默认折叠。已有图默认不选，切页签/改模型/重复 prepare 保留手动勾选。
- 明确区分“按当前指令生成”和“沿用原图快照”。前者 forceItemIds 显式重做；后者使用 batch.redoSelected.prepare/start 和 currentOutputId，忽略当前模型/版本。混合原配置显示分组，由用户选择一组后再次明确生成，绝不自动串行发费。
- 多选修改提示词保存新修订并确认后，只有显式生成才发送图片请求。原图与旧指令保留。
- 新旧图对比对话框逐项 adopt/keep；其他批次复用绑定已采用输出，来源产生新采用图只提示可更新，点击后才换绑。导出只使用当前采用/复用图，缺失按素材名称提示。
- 结果由 persisted resultSelections/outputChoices + batchOutputs 推导，不依赖异步 load 当前页；输出快照读取每项 source.planVersion。
- 保持 requestId 幂等、未知接受后的同 requestId 重试、接受+刷新失败防重发、费用确认、原生目录授权、暂停/继续/取消、retrySave 与 uncertain 人工核对。补存选目录期间切批次也将授权留在原运行。
- 仅打开项目时导航收为 64px 且保留可访问名称。1360 宽屏两列，900×680 单面板切换；长素材、指令和结果列表不会挤出输入/确认/所选操作。

## TDD 与验证

新增 37 个 UI 行为测试；原 114 个 chat/renderer 覆盖继续保留。原聊天流内素材位置断言改为侧栏位置，仍保留素材生成与确认行为。

| 红测证据（报告目录内） | 结果 / 目的 |
| --- | --- |
| task-2-red.log | 9/9 失败：批次隔离、侧栏、上传模式、手动勾选、网格/导出/比较/重做/复用尚未实现 |
| task-2-race-red.log | 14 项中 1 失败：迟到素材保存读取了响应 active 顶层，而不是原批次 |
| task-2-original-red.log | 17 项中 3 失败：原图多选快照接口路径尚未实现 |
| task-2-snapshot-red.log | 19 项中 1 失败：原图详情错误显示 run 公共修订，忽略 item.source |
| task-2-late-red.log | 21 项中 2 失败：参考图导入/计划摘要保存期间切批次造成归属错误 |
| task-2-save-race-red.log | 22 项中 1 失败：补存目录对话框返回后重新读取 selectedRun |
| task-2-review-red.log | 34 项中 9 失败：复现六条独立审查问题；另有无效历史采用保护测试原本通过 |

最终命令：

```text
D:/software/nodejs/node.exe --test --test-reporter=spec tests/material-batch-ui.test.cjs tests/chat-ui.test.cjs tests/renderer.test.cjs
# 151 tests, 151 pass, 0 fail; task-2-review-regression.log

D:/software/nodejs/node.exe tests/material-batch-dom.cjs
# 24 checks pass, exit 0; task-2-review-dom.log

git diff --check -- app/renderer tests/chat-ui.test.cjs tests/renderer.test.cjs tests/material-batch-ui.test.cjs tests/material-batch-dom.cjs
# 无空白错误（Git 仅提示 LF/CRLF）
```

Electron DOM 测试使用隔离 fixture bridge、40 素材/30 消息与测试图片，无真实供应商调用。覆盖实际 checkbox/input/click IPC payload、adopted export、compare keep、从历史重新采用已保留图及回退旧图、独立滚动、材料滚动位置保留、宽窄布局、固定操作、其他页面导航恢复。`--no-sandbox` 仅测试宿主 workaround，不修改生产配置。主代理另跑真实 core/Electron 集成，不将 fixture DOM 结果冒充真实后端验收。测试应用已退出；早期残留 profile 目录已清理。发现 Electron quit 回调内删除仍锁定的 Chromium profile 会导致退出阻塞，已改为 Node 父进程启动隔离 Electron 并在退出后删除 profile；最终命令 exit 0，自动清理完成。

截图均在本报告同目录：task-2-ui-materials-wide.png、task-2-ui-results-wide.png、task-2-ui-compare.png、task-2-ui-materials-narrow.png、task-2-ui-results-narrow.png、task-2-ui-document-narrow.png。部分图片为 fixture 图，仅用于布局证据。

## 文件归属

- app/renderer/batch.js：批次状态、侧栏、原有安全提交与动作。
- app/renderer/batch-workspace.js：新建结果网格/详情/比较/复用/导出/多选重做模块。
- app/renderer/batch.css：新建专用样式；styles.css 移走旧 batch 块，无重复规则堆叠。
- app/renderer/index.html：脚本顺序、样式、共用批次导航/对比 dialog、窄导航可访问名称。
- app/renderer/renderer.js：允许 summary[data-batch-action] 接收执行历史展开动作。
- tests/chat-ui.test.cjs、tests/renderer.test.cjs：辅助模块加载与新布局断言。
- tests/material-assistant-flow.test.cjs：仅按主代理额外授权增加 batch-workspace.js VM 加载一行；旧 inline 素材断言留给主代理调整。
- tests/material-batch-ui.test.cjs：37 个行为/安全/竞态测试。
- tests/material-batch-dom.cjs：24 个真实 DOM 布局/IPC 边界检查。

新增红测 task-2-gallery-red.log（缺失图库入口，23 项中 1 失败）与 task-2-default-red.log（首次默认未选新图，24 项中 2 失败，含尚未修复的图库红测）。已补回项目图库，首次结果页默认选择已确认且无图的条目；手动取消不恢复。素材侧栏勾选表示指令范围，图片网格勾选表示生成/导出选择，两者独立。

没有修改 core、scripts 或其他既有 tests；工作树这些路径的改动属于其他代理。

## 独立审查六项修复

1. 提交编辑后的图片请求时先冻结提示词、参考图与配置。plan.update 保存 A 期间输入 B，后台仍保存/执行 A，界面保留未发送 B；接受结果只清理相同指纹的草稿。
2. uncertain 阻断检查全部历史中的未解决记录，已明确 skip/link/retry 的记录保留审计但不再误阻断。较早未解决 uncertain 也不能被后续成功输出遮住。当前指令与原图快照两条生成路径均有测试。
3. 用户显式切批次、打开其他项目或离开项目时立即取消待处理的自动跟随意图。后续返回 V1 并反复 reconcile 不会被迟到的 V3 接受结果劫持。
4. 图片选择改为按 itemId 保存明确选择，已有条目的手动取消持续保留；新出现且已确认、未生成的条目默认选中。重复 prepare / 改设置不重置已有选择。
5. 素材详情新增折叠“历史图片”，保留过的新图、曾采用的旧图均可预览和明确再次采用。缺失、失败、跨条目、跨批次的输出不会发出采用 IPC。
6. 整批导出忽略 selected:false 且无指令、输出、绑定与历史的排除项；真正待制作或已绑定但缺图的条目仍明确阻止导出并提示名称。

初始交付提交：1f49cf5。此轮仅修改 batch-workspace.js、batch.js、batch.css、两份新 UI 测试与本报告；其他代理文件未暂存。

## Smoke DOM 操作契约

所有操作为 `[data-batch-action="..."]`，以下额外属性必须准确匹配：

| 场景 | action / input |
| --- | --- |
| 阶段 | tab + data-tab=plan/run |
| 批次 | select-batch + data-batch-id；new-batch |
| 侧栏 | results-tab + data-tab=materials/document；toggle-results；expand-results；mobile-results |
| 素材 | [data-batch-material="itemId"] checkbox；[data-batch-field="materialSearch"]、materialGroup；[data-batch-only-selected] checkbox；save-materials；generate / generate-new |
| 文档 | open-document + data-version-id；save-document；confirm（送入批量生成） |
| 上传发送 | import-attachments；[data-batch-field="attachmentMode"] = new/current；send |
| 图片网格 | [data-batch-select="itemId"] checkbox；result-detail + data-item-id；result-filter + data-filter=all/new/done/pending |
| 设置/详情 | toggle-run-panel；run-settings；[data-batch-field="imageModel"]、runVersionId、quality、batchSize、mode；pick-directory；prepare |
| 多选操作 | select-new；clear-selection；redo-selected（当前指令）；redo-original-selected（原图快照）；edit-selected；[data-batch-edit-prompt="itemId"]；generate-edited |
| 原图分组 | select-original-group + data-group-key，选择后再次 redo-original-selected |
| 对比 | compare + data-item-id；compare-item + data-item-id；choose-output + data-item-id + data-output-id + data-choice=adopt/keep；close-compare；#batch-compare-dialog |
| 历史图片 | result-detail + data-item-id → .batch-output-history summary → .batch-output-history [data-batch-action="choose-output"][data-output-id="目标输出"][data-choice="adopt"]；当前采用图/缺图按钮 disabled |
| 复用 | [data-batch-field="reuseOutputId"]；reuse-output + data-item-id；update-reuse + data-item-id |
| 项目图库 | gallery，返回项目后保留草稿 |
| 导出 | export-selected；export-batch |
| 历史安全操作 | toggle-history（summary）；pause/resume/cancel；pick-run-directory；retry-save/relocate-save；resolve；redo；open-folder，原参数保持 |

脚本加载顺序必须 batch-workspace.js → batch.js → renderer.js。新的专用测试已更新，主代理负责 scripts/renderer-smoke.cjs。

## 待主代理确认 / 限制

- 原图快照 UI 已按后台 prepare/start 契约接入；37 项 UI 测试包含 payload、混合分组零发请求、原生授权/费用/uncertain、未知 requestId、接受后刷新失败。真实 core 注册/端到端原图链由后台与主代理最终验收（主代理已反馈后端独立复核 acc8477 通过）；此处不声称已跑该真实链。
- 全量回归按委派边界留给主代理。tests/material-assistant-flow.test.cjs 的旧位置断言需要由主代理按新侧栏更新（仅加载行由本提交拥有）。
- 磁盘文件被外部删除而 state 尚未刷新时，由真实 export API 拒绝并展示错误；当前 state 已标记 missing 时 UI 在调用前列出缺图。

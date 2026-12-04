# 任务 3：I-1 / I-2 修复专项复核

- 复核日期：2026-12-04。
- Spec verdict：**PASS**（仅本次两个修复项）。
- Quality verdict：**PASS**（仅本次两个修复项）。
- 未解决问题：Critical **0**、Important **0**、Minor **0**。
- 产品修复提交：`d000133cce32ba1d654a4c4c01048bfd848a3a87`。
- 修复报告提交及复核时 HEAD：`4341d6d20586e88e72e641352c6cd1180740b504`。

## 范围与方法

本次按追加分派，仅复核 I-1 的 pending 自确认 / 延迟快照覆盖，以及 I-2 的隐藏旧 expectedCount 回写。不重新审查整条分支，不重跑完整测试套件，不修改产品代码，不派生子代理。核心数量逻辑及其并行工作不在本次修复评审范围内。

已读取修复实施报告，检查产品提交中的全部差异；其生产代码仅改动 renderer 的三个行为点：区分本地 reconcile 与快照 reconcile、刷新后显式传入 snapshot、共享需求保存不再携带 expectedCount。新增测试改动也已核对。此前三个原始评审输入未重复读取。

## 修复判定与证据

### I-1：已解决（原 Important）

- 位置：`E:\lws\online\-ImageGenerationWorkbench-\.worktrees\material-assistant-history\app\renderer\batch.js:107-116`、`:178-180`；`E:\lws\online\-ImageGenerationWorkbench-\.worktrees\material-assistant-history\app\renderer\renderer.js:67-77`。
- 旧缺陷：remember 将同一响应写入 data 与 pending；随后本地 submit 触发 reconcile，能够把这个本地副本当作服务端确认而删除 pending。删除最后批次后，早已发出的旧 state.get 若随后覆盖数组，旧快照不含自动补建批次；删除墓碑又会隐藏旧批次，造成项目无可见批次及重新打开异常。
- 修复：本地 submit 使用 `reconcile({ snapshot: false })`，相等或更新的本地行不再消耗 pending；实际 refresh 在 `await api('state.get')` 并替换数据数组之后使用 `reconcile({ snapshot: true })`。只在快照已包含相等或更新行时结束保护，较旧快照仍被 pending 中的较新项目行纠正。
- 调用点核对：生产 renderer 内仅发现上述两个调用点和 reconcile 定义，没有遗留的本地无参调用；无参 API 默认快照语义得到保留。
- 回归位置：`E:\lws\online\-ImageGenerationWorkbench-\.worktrees\material-assistant-history\tests\material-batch-ui.test.cjs:498-540`。
- 独立验证的链路：保存删除前 P 快照 → 删除 P 最后批次并收到 b3 替代批次 → 延迟刷新 → 切到 Q、保留输入及手工勾选并发送被拒请求 → 交付旧快照并实际替换数据数组。断言 b3 仍为 P 唯一可见批次、activeBatchId 为 b3、重新打开 P 不抛错、已删 b1 不回到批次栏；同时 Q 的项目/批次、同一草稿对象、输入和手工勾选保持原样。随后新快照仍可清理已确认 pending。
- 结论：修复阻止了本地 reconcile 提前撤销保护；原复现链路及其隔离要求均通过。

### I-2：已解决（隐藏旧数量回写）

- 位置：`E:\lws\online\-ImageGenerationWorkbench-\.worktrees\material-assistant-history\app\renderer\batch.js:167-169`。
- 旧缺陷：草稿在素材回复前打开时，隐藏的 expectedCount 仍可能为空。回复已在持久化状态中派生数量后，保存共享需求或导入参考图经过 saveSummary，会把这个旧值重新写回。
- 修复：saveSummary 的 project.update 仅发送项目/批次范围、summary、referenceAssetIds，不再发送 expectedCount。数量保持由素材清单对应的数据更新路径管理。
- 回归位置：`E:\lws\online\-ImageGenerationWorkbench-\.worktrees\material-assistant-history\tests\material-batch-ui.test.cjs:479-496`；`E:\lws\online\-ImageGenerationWorkbench-\.worktrees\material-assistant-history\tests\material-assistant-flow.test.cjs:88-113`。
- 独立验证：UI 用例断言两次 project.update 均没有 expectedCount 自有字段，且保留原批次范围、共享需求及新增参考图。两个临时服务用例从“回复前已打开草稿”起步，经假的模型回复生成 1 项素材，再分别保存共享需求或导入参考图，执行备份、恢复、重启；核对项目与批次数量仍为 1，素材版本、活动清单和素材内容保持一致，且分别保留修改后的共享需求或参考图。
- 结论：修复覆盖两个真实入口及持久化/备份恢复结果，未通过放宽数量校验绕过缺陷。

## 行为面与最小验证矩阵

| 行为面 / 来源 | 前置状态与顺序 | 本次证据及关键断言 |
| --- | --- | --- |
| I-1：pending 只有服务端快照可确认；原缺陷复现 | P 最后批次刚删、旧刷新挂起；切 Q 并提交失败；旧数组随后到达 | UI 回归：b3 可见、P 可重开、b1 隐藏、Q 输入及勾选不变 |
| I-1：保护应能正常释放；快照确认契约 | 替代行已由后续快照包含，再 reconcile | 同一 UI 回归：projects:p pending 被清理 |
| I-2：更新共享字段不能覆盖派生数量；隐藏旧草稿 | 初始草稿数量为空；状态数量已变为 1；保存需求及参考图 | UI 回归：两次 payload 均不含 expectedCount，批次/需求/参考图正确 |
| I-2：跨写入路径的数量与数据保持；持久化契约 | 先素材回复，再保存需求或导入参考图，再备份/恢复/重启 | 两条临时服务回归：数量 1、版本/清单/素材不变，修改内容保留 |

## 独立测试证据

实际执行：

```text
node --test --test-name-pattern='summary and reference saves omit the hidden count|a rejected chat in another project cannot acknowledge|real history count survives' tests/material-batch-ui.test.cjs tests/material-assistant-flow.test.cjs
```

结果：**4 tests，4 pass，0 fail，0 cancelled，0 skipped**；总耗时 **3114.2873 ms**，进程退出码 0。只选择本次修复相关四个测试，未重跑完整套件。

另外完成缺陷形态对照：通过内存 VM 运行当前两条 UI 回归，只把测试读取的 batch.js 内容替换成 `d000133cce32ba1d654a4c4c01048bfd848a3a87^` 中的源码，不写入工作树、不改坏磁盘上的实现。

- I-2 用例在旧实现下按预期失败：`ERR_ASSERTION`，payload 含 expectedCount，断言 `true !== false`。
- I-1 用例在旧实现下按预期失败：`ERR_ASSERTION`，可见批次实际为 `[]`，预期为 `['b3']`。
- 相同测试在当前修复实现上的绿色结果见上方 4/4。对照进程退出码 0，确认两个用例都能检出对应旧缺陷。

测试使用现有内存 UI harness、假的 IPC / 模型适配器及测试 helper 的临时存储和临时输出目录；没有调用真实模型，也没有访问或修改用户数据库、项目或图片。临时服务用例沿用 helper 清理。验证前后 git status 均无产品文件改动。

## CannotVerify 与边界

1. 本次没有重新运行 Electron / 浏览器完整 DOM 冒烟；交互数据行为由上述 UI harness 与临时真实服务验证，窗口渲染、整包启动和便携包交付不据此宣称通过。修复没有改动布局或样式。
2. 没有重跑完整测试套件、整体分支质量门及真实模型链路；实施报告中的 105 项通过和 npm check 结果属于实施方证据，本报告的独立执行仅为上述四项及内存旧实现对照。
3. 并行核心数量修复、其他后续提交及原审查范围内未改动功能不在此次两个 renderer 修复的 PASS 覆盖范围。

## 最终结论

本次两个修复项均满足专项复核目标；未发现需要追加修复的 Critical / Important / Minor 问题。Spec verdict：**PASS**。Quality verdict：**PASS**。本报告仅关闭这两个修复项，不扩大为整个应用或便携包的发布验收结论。

# 桌面首版完善实施计划与账本

规格：[桌面完善设计](../specs/2026-11-30-desktop-completion-design.md)。起点 e82960f。

## 全局约束

保留 Electron/SQLite/原生 UI 和旧数据兼容；不增加依赖，不请求真实供应商，不修改真实用户目录。保持已有安全边界、不可变快照和无自动重试。

Ruling: Git worktree 创建在当前环境报 cannot lock ref / unable to create directory；按允许的工作区文件写入原地完成，不再尝试 Git 元数据写入或提交 — 保留交付进度且不绕过沙箱 — 代价是改动保持未提交，依赖 diff 和测试定位。
Ruling: 备份使用文件夹而非压缩包 — 通过流式文件复制避免大量图片整体加载内存，也无需增加依赖 — 代价是用户需保留整个备份目录。

## 预检接口

| 生产方 → 消费方 | 契约 | 核对 |
| --- | --- | --- |
| 网络 → adapter → service | 可选 signal、取消的不确定状态 | 三层同步添加，旧调用兼容 |
| service → renderer | cancelled、usage、qualities、missingReferenceAssetIds | 增量字段，旧记录使用默认值 |
| store → backup → native → service | exportData / replaceData 同步事务；备份目录由 native 选择 | service 维护锁覆盖整个异步操作 |
| 任务 1 自洽 | 取消、usage、参数验证 | 先 service 和 network 行为测试 |
| 任务 2 自洽 | 删除、导出、备份恢复 | 临时磁盘往返/损坏/回滚测试 |
| 任务 3 自洽 | 提交反馈、搜索、UI | 实际 renderer 函数及 Electron 检查 |

## Task 1：请求与任务

Files: core/network.cjs, core/openai.cjs, core/service.cjs, tests/network.test.cjs, tests/openai.test.cjs, tests/service.test.cjs。

- [x] 写取消排队/运行、部分结果保留、usage 持久化和 quality 能力测试并观察 RED。
- [x] network/adapter 贯通 signal；service 增加 task.cancel 和受限 usage 保存；model.qualities 校验。
- [x] 跑 `node --test --test-isolation=none tests/network.test.cjs tests/openai.test.cjs tests/service.test.cjs tests/store-vault.test.cjs`。
Expected: 新测试先失败，随后全绿；取消排队请求不调用适配器，运行取消不伪报未计费。

## Task 2：素材与数据

Files: core/store.cjs, core/backup.cjs, core/service.cjs, app/main.cjs, tests/backup.test.cjs, tests/service.test.cjs。

- [x] 写导出/恢复往返、损坏/越界拒绝、恢复失败回滚、删除活动引用拦截测试并观察 RED。
- [x] 实现版本化快照、备份与校验、恢复点及回滚；维护锁；native 目录选择、确认和批量导出。
- [x] 跑全部 `tests/*.test.cjs`，无子进程模式。
Expected: 记录/图像/加密凭证完整往返；损坏备份不改现有数据；取消选择不写文件；历史快照不改。

## Task 3：界面与回归

Files: app/renderer/index.html, styles.css, renderer.js, scripts/renderer-smoke.cjs, tests/renderer.test.cjs, README.md, docs/desktop-validation.md。

- [x] 写提交已受理但刷新失败/提交结果未知幂等重试/搜索和参数测试并观察 RED。
- [x] 贯通取消、用量、画质、缺失引用提示、全文检索、素材选择删除导出、备份恢复状态。
- [x] 全套测试、npm run check、隔离 Electron smoke；独立审查并修复重要问题。
Expected: 旧功能与新功能可操作、无错误控制台；测试输出及审查结论记录在下方。

## Review Focus

取消与响应竞争、排队取消后删除对话、异步操作和备份恢复并发、恢复路径穿越/符号链接/损坏/磁盘失败、零 token 与缺失 usage 区分、刷新失败后重复提交、旧模型/已删除参考图复用。

## Progress

- 设计与接口核对完成。
- Task 1：service 新增 4 测试先 RED，network 取消测试先 DNS_TIMEOUT RED；实现后核心 45/45 PASS（2026-11-30）。store 快照 round-trip/拒绝脏数据测试先 exportData 缺失 RED，随后通过。
- Task 2 完成：真实临时磁盘／SQLite 覆盖完整备份恢复、缺图提示、恶意路径与校验和数据、复制变更、恢复点及回滚、删除和批量导出；service/native 已接入维护锁、目录取消和恢复确认。
- Task 3 完成：21 项真实 renderer 函数行为回归覆盖提交反馈、幂等键、刷新竞争、全文检索、画质／用量、素材和备份恢复 UI；实际 Electron 便携 EXE 与 ZIP 解压版各通过 48 项交互检查，已检查截图。
- 独立审查：1 项 Important（不完整 active task 备份导致恢复后启动失败）；新增 4 项重算哈希备份测试和 1 项孤儿任务启动测试，先 RED 5/84 失败，再以前置 assistantMessageId 校验及启动容错修复。审查者真 SQLite 二次探针确认原数据不变且可重启，无遗留 Critical／Important。
- 最终回归：`npm test` 与无子进程模式均 142/142 PASS；`npm run check` PASS（11 decisions、12 manifest files、23 JavaScript files）；`git diff --check` 无错误，仅 Windows 换行提示。未运行真实供应商请求、未改正式用户数据。
- 发布：新便携目录与完整 ZIP 保留旧版；ZIP 158516723 字节／88 文件，CRC 通过，无用户数据库／凭证，14 个运行源码文件与工作区及解压版 SHA256 一致。解压测试的临时目录已清理；证据与具体路径见 docs/desktop-validation.md。
- Ruling：原沙箱拒绝旧文档写入和 Electron 启动；先完成代码与隔离回归，经单次已授权命令及随后用户切换的完全权限完成文档与桌面验证，没有修改 Windows 权限。Harness 继承的 ELECTRON_RUN_AS_NODE 仅在测试命令中清除；源码目录旧运行时的启动标签问题按既有同盘普通暂存构建方式避开。改动保持未提交，不推送远端。

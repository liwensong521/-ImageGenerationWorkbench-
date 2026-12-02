# 对话式批量创作验收记录

更新：2026-11-30（Asia/Shanghai）。实现、277 项全套回归、源码及 r3 便携包/ZIP 桌面检查均通过；全部独立审查问题已修复并由原审查者关闭。

依据 [设计规格](superpowers/specs/2026-11-30-conversational-batch-creation-design.md) 和 [实施计划](superpowers/plans/2026-11-30-batch-creation.md)。全部自动验证使用隔离 SQLite、临时文件和固定供应商响应，没有读取正式凭证、修改正式用户数据或调用真实收费接口。模拟测试不能替代实际供应商和模型的兼容性验收。

## 验收范围

| 编号 | 关键行为 | 验证证据 |
| --- | --- | --- |
| A01 | 12 条指令、项目和公共要求持久化 | [批量测试](../tests/batch.test.cjs) 覆盖项目/候选/版本重开，以及 12 张分 4/4/4 保存。 |
| A02 | 来源对话的独立快照 | 删除来源仍保留需求；普通讨论携带来源、摘要、当前文档和显式省略数量。 |
| A03 | 非法候选不执行 | [计划测试](../tests/plan.test.cjs) 拒绝非法 JSON、重复编号、超量、缺字段；原始回复和错误保留，无自动收费修复循环。 |
| A04 | 不可变版本和精确提示词 | 新草稿不改旧版；公共要求 CRLF/common-only 边界、选定版本导出、请求快照冻结。 |
| A05 | 确认、能力、素材和目录前置 | 无确认、错版本、失效模型/素材/授权均拒绝；初始 Markdown/清单先于首个模型请求落盘。 |
| A06 | 每批 4 张、全局串行、批末暂停 | 12 张分 4/4/4，连续模式；adapter 并发最大为 1，同项目讨论和候选可排入共享队列。 |
| A07 | 暂停、取消、失败、待核对和幂等 | start/resume/redo、当前请求终态后暂停、uncertain 的 retry/skip/link；丢响应按 requestId 找回原任务，独立探针确认只有一次调用。 |
| A08 | 保存失败仅补存 | retrySave 不新增 task、adapter 调用或 usage；linked 输出也必须保存成功才可继续；换目录保留历史副本根。 |
| A09 | 恢复、重选目录、不自动重发 | queued→failed、running→uncertain、活动 run→paused；成功但 pending/saving 的当前输出先补存；restore 撤销原生授权。 |
| A10 | 复用与重做 | 读取图库校验真实内容 hash；改名、排序和目录不强制再生；redo 新 run/attempt，历史失败不阻挡已成功的当前尝试。 |
| A11 | 文件冲突与故障保护 | 输出模块 22 项、原生目录 9 项；实际文件、junction/hardlink、磁盘错误及子进程中断验证。 |
| A12 | 旧功能及新旧备份 | 旧六表兼容，显式 null 拒绝；完整批次备份往返与恶意关联校验；全套 277 项通过。 |
| A13 | 同版本 Markdown、真实 UI、无演示生成 | 旧确认版本只读、导出版本一致、无能力不能确认、模型文字安全转义；Electron smoke 的真实任务总数为 0。 |

## 源码和独立审查

- 最终 `npm test`：**277/277 通过，0 失败、0 取消、0 跳过，30259.9828 ms**。证据：[完整日志](../tmp/batch-creation/full-test-r3.log)。
- 最后核心修复增加 8 项回归：先 7 fail / 1 pass，再 8/8 pass；batch/service/output 聚焦 **92/92** 通过。覆盖成功待保存重启、复用恢复、pending/saving/failed、uncertain→link、历史失败与 skip 边界。
- 最后 UI 修复增加 9 项回归；renderer/native **67/67** 通过，独立真实 Chromium 滚动 **10/10** 通过。覆盖丢响应重复提交、当前尝试实际状态、流式跟随与历史阅读位置。
- Task1 的 null 备份问题、Task2 的项目上下文/公共前缀问题、输出 O-R1～O-R4、界面 T4-R1～T4-R3 均经原审查者复核关闭。Task3 R3-1/R3-2 也已独立关闭：8/8 定向回归、4/4 独立探针通过；补存调用数保持 1→1，当前 output/history/skip 边界无剩余阻塞。
- 最终 `npm run check` 通过：23 个相对链接、12 条决策、7 阶段、12 个清单文件、34 个 JavaScript 文件；`git diff --check` 无空白错误。见 [静态检查日志](../tmp/batch-creation/check-final.log)。

## 文件与目录授权

- 原生目录 9 项加旧备份桥 4 项 **13/13** 通过；历史副本采用其保存时的根，不因 run 换目录而越权，打开目录不恢复写授权。
- 输出模块 22 项通过；保护内部数据的真实路径和目录别名，拒绝网络路径、链接目录和重叠目录。保留名、非法字符及超长 Unicode 名称清洗；同内容重试幂等，不同内容和超大既有文件保留并避让。
- 独立子进程验证标记写入 ENOSPC、部分标记/Markdown/manifest 写入后退出、发布完成但临时链接尚未清理时退出，均能在原目录健康重试。不会递归清理输出目录；崩溃可能留下私有临时文件。
- 安全发布要求普通本机可写且支持硬链接的文件系统，例如 NTFS；FAT/exFAT 不支持。真实 FAT/exFAT 挂载未测试，使用 ENOTSUP/EPERM 注入确认在计费请求前拒绝。
- 路径组件复查不等同于操作系统目录句柄锚定，不能承诺抵御有本机写权限的恶意进程在系统调用之间交换祖先目录。

## 桌面与发布验证

| 载体 | 结果 | 证据 |
| --- | --- | --- |
| 最终工作区源码 | 69 项桌面检查，退出码 0 | [源码 smoke](../tmp/batch-creation/smoke-source-r3/desktop-smoke.json) |
| r3 包内 EXE | 69 项桌面检查，退出码 0 | [发布包 smoke](../tmp/batch-creation/smoke-package-r3/desktop-smoke.json) |
| r3 完整 ZIP 解压版 | 69 项桌面检查，退出码 0 | [ZIP smoke](../tmp/batch-creation/smoke-zip-r3/desktop-smoke.json) |

三次均使用独立数据目录，验证隔离 preload、IPC、SQLite、系统加密存储、WebP 解码与真实页面行为；没有提交模型请求。覆盖 1360×900 和 900×680、版本只读、草稿保留、三页签、实际滚动跟随/阅读保持和无水平溢出。已实际查看 [文档截图](../tmp/batch-creation/smoke-package-r3/batch-document.png) 与 [900 宽运行页](../tmp/batch-creation/smoke-package-r3/batch-run-900.png)，截图等待两帧以免捕获旧合成帧。

- 程序：[ImagineWorkbench.exe](<../ImagineWorkbench-builds/ImagineWorkbench-win32-x64-batch-creation-20261130-r3/ImagineWorkbench.exe>)。
- 完整包：[Windows x64 ZIP](<../ImagineWorkbench-builds/ImagineWorkbench-win32-x64-batch-creation-20261130-r3.zip>)，**158563041 字节、91 文件、CRC 通过**，不含用户数据库、凭证或日志。
- 包内 **19 份应用源码与工作区逐一 SHA-256 匹配**；[完整发布清单](../tmp/batch-creation/ImagineWorkbench-win32-x64-batch-creation-20261130-r3-manifest.json)。
- ZIP SHA-256：`858705337d6c1cfffe4a5b7bc55b139582db4997e59e341fa249b6da2a276cb6`。
- 打包使用唯一名称参数 `npm run package -- --name=ImagineWorkbench-win32-x64-batch-creation-20261130-r3`；保留旧发布包，不覆盖已存在目录。r1/r2 为修复前候选，使用本页的 r3。
- 工作区旧 Electron 启动退出码 3，以同盘普通临时运行时加载同份源码完成测试；未修改系统 ACL 或 Electron 隔离。打包曾遇到 Windows 临时目录移动 EPERM，加入仅针对 EPERM/EACCES/EBUSY 的有限重试后成功；小目录移动探针通过，未确认具体占用进程。

## 产品边界

- 首版直接调用所选图片模型；每项 1 张、全局并发 1，不支持 Agent/MCP 调度、异步供应商任务轮询、云同步或多用户。
- 普通讨论、候选、应用、确认、开始生成分别显式触发；无自动计费重试。
- 真实模型 JSON 质量、可用尺寸和供应商兼容性仍按用户配置核验；本轮不作真实计费验证声明。
- Windows 包未签名、没有安装器；Electron 45.5.0 同步 safeStorage 弃用提示仍属已记录升级事项。

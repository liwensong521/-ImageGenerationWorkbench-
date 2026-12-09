# 供应商与模型一体配置、多协议实施计划

目标：按已确认设计，在一个弹窗中完成供应商连接、草稿模型获取、选择与配置、原子保存；五种协议真正接通调用，兼容旧配置及历史任务。

基线：HEAD 87a9affeb4d5b4ff5dfc59340e97f91bdb1fdb50，Node v25.9.0，原有未提交改动保留。涉及旧文件已复制到 .superpowers/provider-models/baseline。

执行约束：遵循 AGENTS.md；无真实密钥或数据库；不打包；失败场景先测试；最终集中全测、项目检查及一次独立审查。Git 元数据写入被沙箱拒绝，未修改权限；以源文件基线区分本次增量。

## 接口契约

- 协议 ID：openai-chat、openai-responses、anthropic、gemini、openai-images；旧 openai/缺失协议按模型 kind 映射 chat 或 images，不受供应商后来默认值影响。
- `core/protocols.cjs`: `PROTOCOLS` 元数据数组（id,label,kinds,baseExample,help）；`normalizeProtocol(value,kind?)`；`modelProtocol(model,provider?)`；`imageOptions(protocol)` 返回 sizes/qualities/maxImages；`validateModelProtocol(protocol,kind)`。
- `core/protocol-adapter.cjs`: `createProtocolAdapter({request}={})` 返回 `testConnection({provider,apiKey,signal})`、`chat`、`generate`。沿用旧适配器输入输出；模型列表返回 `{message,models:[{modelId,name,kind?,protocol?,suggested?:boolean}],truncated?:boolean}`。OpenAI旧适配器复用；所有协议复用公开 HTTPS requester；流断必须保留部分文本并标记 uncertain；只 GET 模型列表，不调用生成。
- `provider.models` 输入 `{id?,baseUrl,protocol,apiKey?,credentialTargetConfirmed?:string}`，无持久化。留空 key 使用原有；旧 key 变更 origin 需确认值严格等于新 origin，错误码 CREDENTIAL_TARGET_CONFIRMATION_REQUIRED。返回上述模型列表。
- `provider.saveBundle` 输入供应商字段加 `models:[完整模型配置]`、`removedModelIds:[id]`；只保存传入模型及显式删除，其他保留。先验证全部，再保存配置及 key；失败回滚。旧 provider.save/model.save 保留。
- `state.get` 增加 `protocols:PROTOCOLS`，providers/models 的旧值读取规范化；新模型持久化明确 protocol；修改供应商默认值不改变已有模型协议。
- 模型配置现有字段不变，增加 protocol 和 maxOutputTokens（Anthropic必需输出上限，默认4096）；Gemini image 使用 sizes 比例（1:1等）、qualities 分辨率（1K/2K/4K），maxImages=1；不支持的 protocol/kind 拒绝。

## 任务与验证

- [x] 1. 协议路由及适配：新增协议配置/适配器测试，覆盖认证/端点/分页/正文与参考图/流完成与截断/用量/错误/原生生图。最终与配置测试一起执行 `node --test --test-isolation=none tests/provider-config.test.cjs tests/protocol-adapter.test.cjs tests/openai.test.cjs`，66/66、exit 0；`final-scoped.log` 包含最终代码指纹及真实服务落库断言。此前 `protocol-fix.log` 为上一轮 54 项协议验证。
- [x] 2. 服务草稿与原子保存：获取不落库、旧 key 跨站确认、校验失败和写入失败回滚、兼容映射、重复/跨供应商模型校验；任务和批次协议快照、备份兼容。配置最终 12 项、现有服务 25 项、兼容/批次/备份 113 项通过；旧参数预设问题已修复并独立复核。
- [x] 3. 供应商宽版编辑器：搜索/筛选/批选/手动配置/明确移除、草稿取消/失效并发结果/异常保留、独立模型编辑器协议联动。编辑器与现有渲染器行为回归 75/75；浏览器真实 renderer 加模拟 bridge 验证获取、搜索和配置展开。主代理补验 620×740 iframe：上下排列、滚动可访问模型、保存按钮可见，截图 `provider-narrow.png`。桌面壳隔离启动受环境限制，见下文。
- [x] 4. 集成检查：主程序已接入适配器，已审查本次差异；全量 `node --test --test-isolation=none tests/*.test.cjs` 执行一次，最终 `npm run check` 通过（79 文件）；最后一次适配器改动已通过相关 66 项测试与 `node --check`。配置审查缺陷及协议审查 1 High、2 Medium 均修复并由原审查者复核关闭。下述环境验证限制保留，不等同于桌面端到端全通过。

## 风险重点

凭证不能出现在状态、错误、日志、任务快照或 URL；变更目标站点不能静默沿用旧 key；批次恢复不能改变原协议；异步旧请求不能污染新草稿；删除必须显式；Gemini参数不能污染OpenAI；分页有界且安全；保持部分已付费输出。

## 进度与裁决

- 2026-12-07：设计已由用户确认，直接实施，无二次审批。仅源码交付。
- Ruling: 在主目录按基线增量修改——隔离 worktree 创建被权限边界拒绝，用户已授权实现且要求保留现有工作——风险通过原文件副本和最终增量审查控制，不进行提交/重置。
- Pre-flight: 服务与 UI 使用上述 IPC 契约，适配器与服务使用规范化协议 ID；旧模型优先 kind 推导，禁止回落到改变后的供应商默认值。
- 兼容裁决：批次配置变化会标记 `settingsChanged`，保留既有“明确采用旧图”的复用语义；同一上游模型的多个既有参数预设按 binding ID 保留，只拒绝新引入的重复身份。后者已由 RED 复现后修复，配置测试 11/11 且独立复核通过。
- 验证证据：`.superpowers/provider-models/full-tests.log` 首轮全测 619 项中 612 通过。6 项辅助子进程测试因默认管道在受限环境无法启动，改为 `stdio: 'inherit'` 后在 `output-recheck.log` 中全部通过；这不改变业务断言。另 1 项旧 `native-output` 测试在清理 junction 时 `ENOTEMPTY`，显式 unlink 诊断得到 `EPERM`，已撤回无效清理改动，不扩大权限或删除用户文件。
- 桌面限制：Electron 隔离验证在脚本执行前以 `2147483651 (0x80000003)` 退出，因此未申报桌面壳端到端通过。浏览器使用真实 renderer 与模拟 bridge 验证界面；所有上游协议验证使用注入响应，未读取真实密钥或使用用户数据库。

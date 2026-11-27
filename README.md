# ImageGenerationWorkbench
生图工作台

面向个人 AI 创作的项目，最初规划为支持多人注册、每人配置 API 的中文生图网站；目前网页开发暂时暂停，优先建设 Windows 优先、本地优先的 AI 对话与生图桌面工具。产品暂定名为“绘境”。

## 从这里开始

- [网页长期计划](index.html)：本次对话决策、现状、页面设计、P0–P6 路线、验收标准和待决策事项。
- [个人 AI 创作工具首版设计](docs/superpowers/specs/2026-11-27-personal-ai-workbench-design.md)：Windows 优先、本地优先的桌面对话与生图工具设计。
- [交互原型](prototype/prototype-20261127.html)：浏览器直接打开，体验工作台、供应商配置、模型切换及演示生成。
- [工作台预览](prototype/workbench-preview.png) · [API 管理页预览](prototype/api-preview.png)。
- [计划内容源](docs/long-term-plan.json)：长期维护的结构化内容；修改后重新生成网页。
- [迁移校验清单](migration-manifest.json)：记录原型及项目文件的路径、来源和 SHA-256。

独立工程位置：`E:\lws\online\-ImageGenerationWorkbench-`。

## 已确认的产品方向

1. 当前优先建设 Windows 优先、本地优先的个人 AI 对话与生图桌面工具。
2. 用户可以配置多个供应商和 API，在输入框中选择具体的供应商与模型。
3. 首版优先兼容 OpenAI Chat Completions 风格接口，允许手动填写模型 ID。
4. 首版必须至少跑通一个真实生图供应商，并保存对话、任务、参数和图片历史。
5. Agent 预设、多人注册、云同步和网页公开服务暂不属于首版必交；原网页原型和长期路线保留为后续参考。

## 当前能力与边界

现有网页原型支持供应商与模型配置、启用停用、参考图本地预览、模拟生成、收藏、参数复用与下载演示 SVG。数据仅保存在当前页面内存中，刷新即清空；输入的演示密钥不保存，也不发送网络请求。它现在是桌面工具的界面和交互参考，不是正式桌面程序。

**个人 AI 创作桌面工具尚未开始实现。** 真实注册登录、服务端用户隔离、真实供应商调用、任务队列、数据库、私有文件存储、云同步和生产部署均尚未实现。首版设计要求至少接通一个真实生图供应商；在真实接入前请勿输入生产凭证。

正式桌面技术栈、首批实际供应商、模型名称、密钥存储细节、图片保留策略和打包方式仍需在实现前确定。此目录不是 Unity 项目；现有 Git 仓库与技能配置保留，不迁入 Unity 的代码、资源、包或构建缓存。

## 目录

```text
index.html                       网页长期计划，离线入口
README.md                        项目说明
docs/long-term-plan.json          网页长期计划的唯一内容源
docs/superpowers/specs/           个人工具设计与后续实现规格
scripts/build-plan.cjs            无依赖网页构建脚本
scripts/check-project.cjs         链接、语法与迁移清单检查
scripts/migrate-project.ps1       本轮迁移操作的审计脚本
prototype/                       保留原始命名的原型、截图和验证器
migration-manifest.json           迁移时间、文件校验与来源
```

## 更新与验证

网页和原型可直接用浏览器打开，不需要安装依赖。维护脚本使用本机已安装的 Node.js：

```sh
node scripts/build-plan.cjs
node scripts/check-project.cjs
node prototype/verify-prototype.cjs
```

最后一条命令检查原型 JavaScript 语法并生成 `prototype/verification-20261127.html`。还需用浏览器打开该验证页，检查 `PASS` 与零失败结果；脚本退出成功不代表浏览器交互已通过。当前基线视口为 1280 × 800。

原型最初在 2026-11-27 完成 18 项浏览器交互检查、0 项失败。后续修改必须重新记录当轮验证，不继承历史全绿。

迁移清单是迁移时刻的快照；后续有意修改文件后，SHA-256 检查会提示差异。应审查变更并保留历史证据，不能为了消除报警而掩盖未知修改。

## 继续开发时

先阅读网页长期计划和[个人 AI 创作工具首版设计](docs/superpowers/specs/2026-11-27-personal-ai-workbench-design.md)，明确当前桌面工具范围及待决策事项，再编写具体实现规格、测试与任务。网页路线暂时暂停；前序对话中助手提出的视觉、账户和架构建议不应自动当作用户确认。供应商密钥、真实用户数据和生产凭证不得进入文档、代码、截图或版本库。

更新：2026-11-27（Asia/Shanghai）。

# ImageGenerationWorkbench · 绘境

Windows 优先、本地优先的个人 AI 对话与生图桌面工具。管理自己的供应商与模型，在同一个工作台完成文字对话、图片生成、参考图编辑、历史复用和图片收藏。

## 启动

本轮新版位于 `ImagineWorkbench-builds/ImagineWorkbench-win32-x64-completion-20261130/ImagineWorkbench.exe`，旧发布目录已保留。双击即可启动，请保留同目录全部运行时文件。若使用 ZIP，请完整解压后再启动 EXE；不要只复制可执行文件。更新前先退出旧版本，推荐先备份工作空间。

本轮完整包：[Windows x64 ZIP（2026-11-30 功能完善版）](ImagineWorkbench-builds/ImagineWorkbench-completion-20261130-win32-x64.zip)。本机已通过解压后的独立桌面检查，发布包不携带测试数据或用户凭证。

重新生成便携版运行 `npm run package`。打包先在项目旁的同盘临时目录生成文件，再移入上述发布目录，避免受限工作区的文件安全标签导致 Electron 启动失败；已有发布目录不会被覆盖。

开发环境需要 Node.js 24 或更新的兼容版本。首次安装会下载 Electron：

```sh
npm install
npm start
```

在“模型与供应商”添加配置：

1. 填写供应商名称和 API 基础地址。OpenAI 官方地址为 `https://api.openai.com/v1`，兼容供应商请填写其文档提供的基础地址，不能填完整 `/chat/completions` 路径。
2. 在应用内输入 API 密钥；保存后界面不回显。密钥经系统安全存储加密，普通数据库不保存密钥。
3. 手动添加模型，填写显示名称、实际上游模型 ID 和能力。文字模型可选择流式回复，以及供应商支持时的流式用量回传；图片模型可配置尺寸、张数上限、画质列表和参考图能力。画质留空时不向上游发送该参数，请按供应商的实际能力填写。
4. “测试连接”只调用模型列表接口，不生成图片。供应商不支持该接口时仍可手动填写模型后尝试请求。
5. 回到工作台，选择文字对话或图片生成，选择供应商下的具体模型并发送。请求可能产生供应商费用。

首批适配 OpenAI Chat Completions，以及独立的 Images generations / edits 接口。图片可从 base64 或临时 HTTPS URL 保存到本地。不是所有“OpenAI 兼容”供应商都同时支持这些接口；异步图片任务、其他原生协议和工具调用暂未接入。

## 已实现与验收边界

- 多供应商和模型配置，新增、编辑、启用、停用、删除；同名模型通过稳定 ID 区分路由。
- 流式及非流式文字对话，继续历史对话；图片生成及受支持模型的参考图编辑。
- SQLite 持久化对话、消息、任务和请求快照；历史全文搜索可查找提示词、回复和供应商／模型快照。
- 图片与参考素材可预览、收藏、删除；支持多选导出图片和创作快照到新文件夹。删除对话仍保留作品，删除素材后旧快照保留并提示缺失引用。
- 重复提交抑制、串行任务队列、任务取消、超时与中断的“状态待确认”、重启恢复；不自动重新提交计费请求。排队取消不会发送，运行中取消仅停止本地等待，上游可能继续执行或计费。
- 记录供应商实际返回的 token 用量；缺失用量与 0 明确区分，不推算费用。提交已受理但刷新失败时明确提示，避免误以为失败而再次付费。
- 设置中可创建完整文件夹备份、校验后恢复，含数据库记录、图片和加密凭证；恢复前自动保留当前数据的恢复点。备份恢复期间禁止并发修改和任务执行。
- 查看请求时的提示词、供应商、模型与参数；复用参数仅填回输入框，再次发送才创建新任务。
- Electron 隔离的主进程与界面、最小 IPC 接口、受控本地图片协议、公开 HTTPS 地址检查与 DNS 固定连接。

**使用者已确认一个供应商 API 可以使用。** 本轮完善与自动回归使用隔离数据和固定响应，没有读取正式密钥或新增计费调用；这不等于所有供应商、模型和参考图接口都已验收。新增能力的验证及可选真实模型复核步骤见 [验收记录](docs/desktop-validation.md)。

网页注册、多用户服务、云同步、管理后台和 Agent 预设保持后置。原型中的演示图片属于设计参考，正式应用没有演示生成分支。

## 数据与凭证

在“通用设置 → 打开数据目录”可以查看实际位置。正常运行使用 Electron 的用户数据目录：

```text
workbench.sqlite     对话、供应商和模型元数据、任务快照、收藏
assets/              参考图与生成图片
credentials/         系统加密后的 API 密钥
```

推荐使用“通用设置 → 备份工作空间”，保留整个新建备份文件夹。恢复会先校验内容，再为当前数据创建独立恢复点；失败时尝试回滚并显示恢复入口。若原图已经丢失，备份会明确提示不完整，不能还原缺失文件。备份含完整提示词、历史记录和系统加密凭证，请仅从可信来源恢复并妥善保管；SHA256 用于检错，不是来源认证。持续磁盘故障、断电或进程被强制结束不保证自动回滚。也可关闭应用后手动复制整个原始数据目录。删除对话保留作品，清理图片需在图库明确删除。跨电脑或系统账户通常需要重填密钥；系统安全存储不可用时不回落到明文。

API 地址必须是公开 HTTPS 地址，拒绝本地、私网、云元数据地址及重定向。结果图片下载不携带供应商密钥。本版暂不支持本机模型服务、HTTP 接口和自定义代理设置。

超时或应用退出时，上游可能已执行并计费。先核对供应商记录，再决定是否重新发送；重新发送始终创建新的任务。

## 开发与检查

```sh
npm test
npm run check
```

桌面启动检查、打包命令和本轮测试结果见 [验收记录](docs/desktop-validation.md)。

```text
app/main.cjs                       Electron 主进程与原生文件对话框
app/preload.cjs                    隔离的 IPC 桥
app/renderer/                     工作台、历史、图库和供应商界面
core/store.cjs                    SQLite 持久化
core/vault.cjs                    系统加密凭证
core/service.cjs                  配置、任务、历史与素材服务
core/openai.cjs                   OpenAI 兼容协议适配
core/network.cjs                  受限 HTTPS 连接及取消
core/backup.cjs                   完整快照备份、校验与恢复回滚
core/export.cjs                   多图与创作快照批量导出
tests/                          核心行为测试
docs/desktop-validation.md       当轮验证及真实接入步骤
docs/superpowers/specs/          产品设计及具体实现规格
docs/long-term-plan.json         长期路线内容源
index.html                      可离线打开的长期计划网页
prototype/                      保留的交互原型及历史证据
```

## 设计与长期路线

- [首版产品设计](docs/superpowers/specs/2026-11-27-personal-ai-workbench-design.md)
- [桌面首版实现规格](docs/superpowers/specs/2026-11-27-desktop-implementation.md)
- [桌面功能完善设计](docs/superpowers/specs/2026-11-30-desktop-completion-design.md) · [实施与验证记录](docs/superpowers/plans/2026-11-30-desktop-completion.md)
- [长期计划网页](index.html) · [内容源](docs/long-term-plan.json)
- [原交互原型](prototype/prototype-20261127.html)

修改长期计划后运行 `node scripts/build-plan.cjs`。`node scripts/check-project.cjs` 校验相对链接、脚本语法、原型边界和迁移记录，文本允许 Git Windows 检出造成的 CRLF 差异，二进制仍按原始字节校验。迁移清单保留原始哈希与有意修改的历史，不以新哈希覆盖未知差异。

更新：2026-11-30（Asia/Shanghai）。

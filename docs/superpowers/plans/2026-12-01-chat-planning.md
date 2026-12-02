# 聊天式素材策划设计与实施计划

日期：2026-12-01

## Goal / Spec
用户已批准聊天主界面 + 可收起成果栏原型。把原“对话策划”和“图片指令文档”合并为一个连续聊天流程：多张游戏截图或文字描述 → AI 分析素材 → 反复讨论 → 用户确认勾选素材 → 用户以文字或快捷按钮要求生成图片指令文档 → 预览/编辑/确认文档 → 独立批量生成。

## Architecture / Stack
保留 Electron、原生 JavaScript、SQLite、OpenAI 兼容适配器，无新依赖。core/service.cjs 负责请求/持久化；新增 core/planning-chat.cjs 负责纯协议校验；app/renderer/batch.js 负责聊天和成果侧栏。沿用 planVersions 与 batch 状态机。旧项目可打开、旧 doc 页签映射到聊天的文档面板。

## Interfaces / Constraints
- chat 模型新增 vision:boolean（默认 false）。设置页显式选择支持图片理解。多图走 chat/completions content 数组的 text + image_url data URL，存储只保留 asset IDs，不写 base64 到数据库。
- 单条最多 12 张分析截图；每图最大 20 MB，整次上下文图片累计最多 40 MB。与图片模型每条最多 4 张生成参考图独立。导入 asset.import({purpose:'analysis',limit:剩余数量})；普通导入仍最多 4 张。
- 用户消息 assetIds 保留附件；后续请求重建已完成对话的多模态上下文。图片缺失/不支持 vision 时明确拒绝，不伪装已读图。
- project.materials: [{id,name,description,group,sourceAssetIds,selected}]，materialsRevision 整数，materialsConfirmedRevision 可空。清单更新保留同 ID 的勾选；语义变化使确认失效。
- project.materials.update({projectId,selectedIds,confirm:boolean,revision}) 返回 project；乐观修订号避免过期选择覆盖。
- project.chat({projectId,modelBindingId,prompt,attachmentAssetIds,requestId}) 返回 task。模型以 {reply,materials?} 返回结构化建议，界面仅展示 reply。不能解析时保留纯文本并提示，不凭空猜素材。自然语言生成文档由保守明确命令识别路由到 plan.generate({...,autoApply:true,prompt})；模糊/否定请求继续聊天。未确认材料时回复引导先确认，不产生文档或图片任务。
- plan.generate 原路径保留；聊天 autoApply 路径由确认清单推导 expectedCount；生成有效文档后自动建草稿并在消息上附 planVersionId，保留 candidate 的解析问题。文档版本附 materialsRevision，清单变动后旧文档提示过期且不能重新确认。文档确认不开始生图。
- plan.generate 的上下文包含确认清单、可用图片模型尺寸、历史多模态消息。分析截图不自动成为生成参考图。
- UI 合并 plan/doc 两页；plan 页面有聊天、快捷命令、附件区、模型选择、可折叠成果栏 materials/document 两面板。旧 run 页面继续可用。

## Tasks
1. 增加服务行为测试：多图载荷/跨轮/重启、模型不支持/缺图/超量、材料确认/变更失效、自然语言请求不自动生图、旧数据兼容。先红后绿。
2. 实现 vision 配置、分析导入、多模态请求、规划回复协议与清单确认、文档自动草稿落地。扩展备份校验。
3. 实现聊天主界面、欢迎页、附件缩略图、清单与文档侧栏、流式等待/错误/版本状态。保持运行页操作。
4. 回归 Node 全套测试、静态检查、真实 Electron 渲染 smoke、检查截图；独立审查本次差异并修复重要问题。记录验证结果。

## Review Focus
上传限制与所有历史图片的内存边界；失败/取消不破坏附件草稿；新清单不沿用旧确认；模型内容不能触发生图；旧项目/旧版本可使用；并发回复不覆盖过期清单；不把分析截图偷偷带到生成模型；UI 流式更新不丢焦点/输入；新字段备份恢复；保留既有未提交代码。

## Execution notes
当前分支 feature/batch-creation 含既有批量功能未提交改动。创建 worktree 被沙箱阻止（无法创建 .git/refs/heads/feature/chat-planning.lock）。继续当前功能分支，不操作 Git 索引/分支；本次文件增量单独记录。

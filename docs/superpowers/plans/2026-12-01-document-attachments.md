# 文档附件实现计划

> 按 executing-plans 执行；文件解析和界面由独立子代理在明确文件边界内并行实现，主代理集成与验收。

**目标：** 在聊天策划中添加可读取、可持续追问的文档附件。
**架构：** 本地原生选文件并提取纯文本，documents 表保存不可变文本和元数据；聊天消息保存 documentIds。请求构造时去重并补齐历史文档，将其作为用户资料发送，界面一般状态只加载元数据。
**技术栈：** Electron、CommonJS、SQLite、Node test；格式解析依赖随便携版打包。
**规格：** 本轮用户“能不能加一个添加文件（文档）的功能啊”；支持 TXT/MD/DOCX/文字型 PDF，与现有截图共存。预览与移除草稿附件，历史可回看。文档本身不会触发图片生成。

## 全局约束

- 每条消息最多 6 份文档，单文件 10 MB、提取文本 100000 字符；累计文档上下文 200000 字符，不静默截断。
- 纯文档不要求图片理解模型；扫描 PDF、加密或损坏文件明确报错。
- 原文作为资料，不能覆盖系统要求；不执行宏、脚本、外部链接。
- 保持旧备份恢复、已有多图和批量生成行为；保留所有既有工作区改动，不自动提交。

## 审查重点

- 无视觉能力模型仍能读取文档，图文混合仍正确校验图片能力。
- 讨论超过最近 12 条消息后，最早文档依旧进入上下文且只发一次。
- 发送重试、取消导入、切换项目不丢草稿、不重复计费。
- 文件损坏、解压膨胀、超时不会阻塞桌面或保存半份附件。
- 备份/恢复保留文本引用，旧备份无 documents 表仍可恢复。

## 任务与文件

- [x] 解析模块：core/documents.cjs、可选 worker、app/native-documents.cjs、tests/documents.test.cjs。先测试真实文本、DOCX/PDF 样例和失败边界，再实现；依赖与 scripts/package-desktop.cjs 一并验收。
- [x] 核心连接：core/store.cjs、core/service.cjs、core/backup.cjs、app/main.cjs、tests/document-chat.test.cjs。测试导入原子性、消息持久化、超窗历史、生成文档上下文和备份往返。数据库升级到 3，documents 为可选恢复表。
- [x] 界面：app/renderer/batch.js、styles.css、renderer.js、tests/chat-ui.test.cjs。document.import({limit}) 返回元数据；document.get({id}) 返回含 text 的记录；project.chat({documentIds})；state.get.documents 为元数据数组。先失败测试再实现附件卡片与文本预览。
- [x] 验收：npm test、npm run check；新便携包实际 Electron smoke（含文档卡片、预览、窄屏）及独立审查；更新 README、验证记录与迁移清单批准项，交付新包。

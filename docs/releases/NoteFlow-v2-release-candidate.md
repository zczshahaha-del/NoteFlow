# NoteFlow v2 Release Candidate

## 1.0.2 · AI 聊天保活（2026-12-17 已发布）

等待 AI 回答时，聊天接口会立即发出一条不可见的心跳，之后每空闲 5 秒再发一次，降低首字出现前或回复暂停时断流的风险。停止生成和失败重试保持原有操作方式。

[知流正式站](https://chengspace.cn/noteflow/) 已部署 `v1.0.2`（`f95eefb`）。在 `v1.0.1`（`3de4ffe`）基础上只替换后端聊天路由，保留旧镜像、配置和备份，无数据库迁移。切换时源站曾短暂返回 502，随后恢复。公网实测等待首字 30.32 秒，36.58 秒完整结束，只保存一条回复。另一条生成中的对话主动停止后未写入回复。健康、匿名鉴权及页面资源检查通过。

## 1.0.1 · 手机版笔记与登录修复（2026-11-30 已发布）

- 笔记宽表格支持表内横滑。本文目录打开后拦截背景点击，按 Esc 收起。
- AI 模式菜单在输入区上方展开，按 Esc 只关闭菜单。手机选区工具栏把次要格式收进「更多」。
- 登录验证码状态移到验证码栏。返回密码登录时保留输入焦点，密码框支持拖选到末尾。找回密码发码失败留在当前步骤并允许重试。

完整发布检查通过 29 项，包含隔离 PostgreSQL 和 Chromium 浏览器回归。版本标签 `v1.0.1` 对应 `3de4ffe`，已部署到 [知流正式站](https://chengspace.cn/noteflow/)。本版无数据库迁移。公网入口和健康接口正常，正式资源包含四项手机端修复。发布候选已在 320px 和 390px 通过实页交互验证。

## 已具备能力

- React/Tiptap 笔记工作台、目录/文件夹、搜索、附件、版本、软删除与恢复、PWA；
- FastAPI + PostgreSQL/pgvector + Redis，Repository/Service/Provider 分层；
- LangGraph 只读 Agent、草稿子图、编辑子图、Checkpoint、SSE、取消/恢复与幂等；
- LlamaIndex RAG v2：Markdown AST、结构化节点、BM25 + Vector + RRF、可选 Reranker、引用和固定评测；
- Mem0 OSS 长期记忆适配、NoteFlow MemoryPolicy、Shadow、用户级灰度、Outbox 与安全删除；
- 结构化日志、请求/trace/run id、p50/p95、Provider 用量、限流/超时/熔断、备份与恢复演练。

## 已知限制

- 生产默认切换需要真实内部用户和逐档观察，本地验收不能代替；
- Provider 费用只有配置当前单价后才计算美元值，默认 0 只统计调用/token；
- Reranker 默认关闭，必须配置兼容 HTTP endpoint 后灰度；
- Mem0 使用 NoteFlow PostgreSQL 投影作为权限与删除真相源，不允许 Mem0 自主扩大可见范围；
- legacy adapters 在一个完整生产观察周期结束前保留。

## 维护清单

- 每日：Outbox/IndexJob backlog、hard violation、5xx、SSE 中断、Provider 费用；
- 每周：RAG/Memory 固定评测、备份可恢复性抽查、依赖安全更新；
- 每次发布：全量质量门禁、隔离 E2E、数据库备份、灰度门禁、回退演练；
- 观察期后：确认 legacy 流量为 0，归档 tag，再删除迁移适配。

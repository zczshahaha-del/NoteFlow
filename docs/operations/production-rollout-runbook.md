# 知流发布与恢复手册

本轮只在隔离环境验收。下面的正式切换步骤须另行授权。使用同一候选提交构建前后端和迁移工具，记录镜像摘要、静态资源版本、计划停写时间、数据库版本和各项回退目标。

## Compose 与代理预检

从候选提交运行 `python3 deploy/production.py check`。详见 [README](../../README.md#docker-生产部署)。如有既有数据，先核对项目名与实际卷名，确认挂载目录中已有附件可以读取，预检不能证明卷内数据正确。检查失败时保留旧服务和旧配置，勿通过切换到开发模式绕过检查。若旧安装把附件写在容器层，先停写备份并迁移、核验文件，再重建容器。

执行 `python3 scripts/check_proxy_limits.py --nginx /path/to/nginx`，在本机回环端口验证模板转发路径以及 10 MiB 附件、25 MiB 导入、1 MiB 普通请求上限。该检查不加载生产证书。上限发生变化时联动应用与内外两层代理。实际切换前再检查站点专用 TLS 配置、共享路径和代理上游。回退时恢复前一版镜像、两份环境配置及对应代理模板，保留原卷，先核对库修订和新增写入，再按下方流程处理数据库回退。

## 发布前验证

1. 核对目标库、Redis、附件卷、记忆引擎和外部调用地址。准备独立 PostgreSQL 16 加 pgvector、pg_trgm 及两个独立并发测试库。按[执行清单](../architecture/implementation-checklist-2026-12-13.md)设置测试环境，执行 `npm run test:quality` 和数据库专项测试。
2. 在**隔离开发环境**启动候选 API，使用开发验证码，确认 SMTP、邮件 webhook、真实模型和线上存储都未接入。执行 `.venv/bin/python scripts/run_release_acceptance.py --base-url http://127.0.0.1:8080 --report-name candidate`。该工具会注册并清理合成账号，清理时直连环境变量指向的数据库。禁止对正式入口运行。
3. 预演旧库升级、补建、回退和再次升级。对照[本轮验收记录](../architecture/acceptance-2026-12-13.md)补测真实模型、引擎、移动设备和目标容量。未核对外部效果前，禁止批量重试旧任务。

## 停写、备份与迁移

1. 提醒用户同步，进入维护状态，排空请求。停掉所有旧 API、内嵌任务循环、独立脚本和其他写入者。先按[灾备手册](memory-and-disaster-recovery-runbook.md)停写并完成配对备份，恢复到隔离目标，核对正文、历史、记忆、附件读回和越权拒绝。失败则保持原服务版本，排查备份。
2. 单一迁移执行者运行 `.venv/bin/python -m alembic -c server/alembic.ini current`，核对起点，运行 `.venv/bin/python -m alembic -c server/alembic.ini upgrade head`。核对 `alembic heads` 的唯一版本与数据库当前版本一致，确认 `notes.search_revision`、章节和 RAG 发布字段、`uq_note_index_jobs_active_revision`、`memory_sources.engine_document_id` 以及 `memory_write_attempts` 的执行中账号唯一约束。保留历史任务和原哈希。应用启动仍会检查迁移，先启动一个实例，不与迁移命令并行。
3. 按单账号先盘点，再按预算补建。把 `CURSOR` 放在仅维护者可读的目录，按账号和批次分开。默认盘点上限 10,000 篇。以下写入示例允许 100 篇、向量预算为零，遇到需调用向量服务的笔记会暂停。

```bash
.venv/bin/python scripts/reconcile_note_indexes.py --user-id "$OWNER"
.venv/bin/python scripts/reconcile_note_indexes.py --user-id "$OWNER" \
  --apply --batch-size 100 --max-notes 100 --max-embedding-tokens 0 \
  --cursor-file "$CURSOR"
```

续跑时再传 `--after-note-id "$(cat "$CURSOR")"`。`paused` 表示预算不足，已完成的批次仍有效。预算估算按请求文本的 UTF-8 长度加余量，不代表实际结算或整个服务的消费上限。补算前核对供应商、模型和授权额度。待后台任务排空后，从头只读复查 `missing`、`stale`、`unknown` 及向量缺失计数。历史失败行保留，单独核对是否已有当前成功版本。不得清空任务表。停写后执行 `.venv/bin/python scripts/reconcile_note_indexes.py --verify-all` 做全库只读复查。必须从头扫描，退出码 2 表示存在未发布、陈旧或仍在执行的目标。即使缺项为零也要等发布完成，再在各账号抽查关键问题的笔记 ID、引用内容与正文哈希。未通过前保持维护状态。

发布前在有 PostgreSQL 16、pgvector 和 v1.0.3 对应 Git 对象的测试机上，设置指向本机的独立测试库环境（DB_NAME 以 `_test` 结尾），执行 `NOTEFLOW_RUN_DB_TESTS=1 python scripts/rehearse_release.py`。它使用随机新库，验证两个合成账号从 0013 升级、零费用补建、空库和附件恢复、旧库重放一笔兼容修改、再次升级。生产增量不一定与旧版兼容，不能自动套用样本转换；外部记忆仍须按灾备手册做配对恢复。

## 容量与诊断

```bash
.venv/bin/python scripts/architecture_health.py --processes 1 --reserve 10 \
  --restore-receipt "$RECEIPT" --max-backup-hours 24
```

- 脚本只读。收到告警时退出非零。回执来自隔离恢复命令，要核对环境、批次和备份时间。无回执、过期和未来日期都不算可用。`failed_indexes` 和 `outdated` 是排查计数，不能只看退出码。
- 数据库连接余量按最大连接数减去系统预留、人工预留、当前客户端和各进程池上限保守估算。默认单进程池 10 加溢出 20。单独核算草稿分章锁、迁移、其他客户端及额外保留连接，避免与已计入的连接重复预算。`headroom < 0` 时先降进程数和并发，再复测。当前保持单进程，尚无后台拆分可降低保存延迟的对照证据。
- `dead`、`anomalous`、`compensation`、`delayed` 分别检查终止任务、异常领取、记忆补偿和等待超过 600 秒的任务。核实心跳与行锁，先查外部副作用。附件仍有引用时保留原对象。不要直接重置锁和尝试数。
- API 每 60 秒在内部日志写入 `runtime_metrics`。请求与领域耗时按各进程最近最多 2,000 条样本计算，计数和峰值内存从进程启动累计。先看 `database.acquire`，再看 `provider.chat`、`agent.first_response`、检索各通道和 BM25 构建。将冷启动、模型首字与常规 API 分开分析。命令行进程无法代读运行中 API 的内存缓存，缓存数量以服务日志为准。
- 核对单账号 A → B → A、首次设置并发、离线冲突、下载和历史恢复、记忆关闭、聊天停止、草稿和修改预览。索引未追上时只允许当前正文或提示重试。丢写、越权、错引、附件校验失败或已删除事实重现时立即停用受影响能力。

## 共享域名切换和回退

公网 `/noteflow/` 由宿主 Nginx 的独立静态目录提供，`/noteflow/api/` 转发到知流容器的 `/api/`。先从内部检查候选 API 健康、未登录访问和 SSE，再切换对应静态目录。保留旧目录、代理配置和镜像，检查资源版本和同域其他站点。切换后立即、15 分钟、60 分钟复查错误率、任务和容量。

尚未恢复写入时，只有验证过兼容性的版本才可接回原库。开放写入后先停写并保全增量，优先单独撤回前端、缓存或处理器，继续保留修订校验与记忆映射。必须恢复旧结构时在空库和空卷中还原同批备份、转换增量并对账。禁止用降级迁移删列、就地覆盖数据库或仅回退外部记忆库。

### AI 预算与连接

0017 后，交互请求和后台任务按账号分开。默认同时调用上限为 4 和 2，每个 UTC 日分别允许 200 万和 500 万单位。可在服务环境设 `AI_INTERACTIVE_CONCURRENCY`、`AI_BACKGROUND_CONCURRENCY` 和对应的 `*_DAILY_UNITS`。日额度为 0 时该通道暂停外部模型请求。并发名额在完成或取消时归还，异常退出最多占用 15 分钟。

每次直连对话、向量和重排服务前，按请求体紧凑 JSON 的 UTF-8 字节数加预留输出 token 扣额度，未指定生成上限按 24000 预留。命中缓存不扣，已发出的失败、取消和重试按次扣。达到 80% 留下 `ai_budget_warning`，拒绝时记录 `ai_budget_exceeded`。不记录提示词和密钥。数据库容量可读内部诊断的 `database_bytes`。

这是应用用量上限，不能替代供应商计费。上线前按实际模型价格、典型长文和账号数校准限额，在各供应商控制台另设总账单告警和可用的硬上限。独立脚本、外部记忆服务内部用量需单独核对。监测限额拒绝、未完成向量、数据库容量和队列积压，再决定是否提高额度或增加工作进程。

### 目录分页与历史

0018 在维护窗口创建三项排序索引，升级前核算临时空间和锁等待。先升级 API，再发布前端。新客户端从分类响应读 `catalogVersion`，带到笔记分页；409 时从头重读一次。老客户端仍可走原摘要游标和完整读取。回退客户端时无需删除索引或变更数据库。停写后恢复库应保留目录版本和两张表的变更触发器，不要绕过触发器写入。

## 运行模式与恢复要求

前端开发、CI 和 Docker 构建统一使用 Node 22。生产 Compose 使用生产覆盖文件，确认应用数据库卷、`/app/data/attachments` 的附件卷和实际项目名。外层代理与应用内 Nginx 均需覆盖应用前缀、API、流式转发和上传大小。先检查代理，再按[灾备手册](memory-and-disaster-recovery-runbook.md)核对下表。

| 记忆配置 | 实际存储 | 备份及恢复 |
| --- | --- | --- |
| `MEMORY_ENGINE=hindsight`（默认） | 应用库保存来源和任务，Hindsight 使用独立存储 | 停写后按同一批次备份、还原两个数据库和附件卷，核对来源及删除任务 |
| `MEMORY_ENGINE=local`，`MEMORY_INDEX_PROVIDER=none` | PostgreSQL 保存正式记忆 | 应用库和附件卷，若仍有历史 Hindsight 来源或未完成任务，仍需配对 |
| 本地模式启用 `MEMORY_INDEX_PROVIDER=mem0` 或兼容的 `MEMORY_ENGINE=mem0` | PostgreSQL 保存正式记忆，Mem0 提供检索投影 | 同上，另核对索引配置和 Mem0 历史卷，必要时按事实重建投影 |

切换配置不会自动搬迁旧数据。开发 Compose 的默认挂载不具备生产附件卷保证。不要用空目录或新卷的检查结果推断原有附件可恢复。

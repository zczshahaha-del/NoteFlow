# 知流记忆与灾备运行手册

## 先确认数据归属

- `MEMORY_ENGINE=hindsight` 时，主库存来源、可见性、删除状态和写入尝试。引擎库存事实与文档，两边必须同批恢复。新来源用 `engine_document_id` 关联，引擎中存在的文档只有在来源发布后才能展示。旧来源仍用来源 ID。
- `MEMORY_ENGINE=local` 时，事实在主库。`MEMORY_INDEX_PROVIDER=none` 可在不连接检索服务时核对已恢复的本地事实。可选 Mem0 是检索投影。恢复时先关闭投影，按仍符合条件的本地事实重新生成到独立集合，核对删除与用户边界后再切换。旧 `mem0` 模式也保留主库。不直接复用可能包含已删除事实的集合。
- 即使已切到本地，历史 Hindsight 来源、待删除文档或未完成的写入尝试仍可能要求配对。脚本检查到依赖时必须提供配对容器。不要手工修改清单绕过校验。

## 停写后创建备份

先排空请求，停止所有能修改主库、附件和引擎的 API、worker、脚本及外部任务。确认外部引擎写入已完成，记录镜像、Alembic 版本、有效卷映射、各表计数、任务状态和开始时间。手工核对宿主路径与服务的实际挂载。脚本应在能读到同一份文件的环境执行。`ATTACHMENT_STORAGE_ROOT` 已设置时必须和 `--attachment-root` 一致。

以下是 Hindsight 配对示例。先在隔离环境设置变量。`BUNDLE` 必须为附件树之外的新目录，`EMPTY_VOLUME` 为隔离空目录，`RECEIPT` 为私有回执文件。配对工具适用于本项目固定镜像的内嵌 PostgreSQL，独立托管的引擎库另行验证。

```bash
umask 077
.venv/bin/python scripts/backup_noteflow.py \
  --container "$PG_CONTAINER" --database "$DB_NAME" --user "$DB_USER" \
  --attachment-root "$ATTACHMENT_STORAGE_ROOT" --output "$BUNDLE" \
  --memory-engine hindsight --hindsight-container "$HINDSIGHT_CONTAINER"
```

清单 v2 包含批次、迁移版本、备份对象长度和 SHA-256。附件逐项对照数据库键、字节数和哈希。备份含用户数据，限制读取权限并加密保存。运行时密钥通过单独的密钥管理流程恢复。脚本复查元数据不能替代停写。

## 只恢复到隔离环境

在与线上隔离的网络和容器中操作。预先关闭邮件、真实模型、自动学习、投影及消费任务。先核对还原容器和目录，应用库及引擎库各用唯一新名称。示例后缀使用小写字母、数字和下划线。

```bash
.venv/bin/python scripts/restore_noteflow.py \
  --backup "$BUNDLE" --container "$RESTORE_PG" --user "$DB_USER" \
  --target-database "noteflow_restore_${BATCH}" --create \
  --attachment-target "$EMPTY_VOLUME" \
  --hindsight-container "$RESTORE_HINDSIGHT" \
  --hindsight-target-database "noteflow_restore_${BATCH}_memory" > "$RECEIPT"
```

无外部依赖的本地模式用 `--memory-engine local`，两条命令均去掉引擎容器参数，恢复时也去掉引擎库参数。失败后保留现场，重试换新库名和新卷。旧版备份须在隔离库从元数据重新核对附件。缺少配套数据时停止切换。

1. 记录恢复耗时。比较正文、历史、回收站、附件、记忆来源、控制状态和待办数量。全量比对附件哈希，抽查同名文件按账号可读，其他账号无法访问。
2. 明确将隔离引擎指向恢复出的库，核对事实、来源、图谱和已删除记录。仅导入内嵌库不会切换运行中的引擎。启动候选应用前确认它只连接隔离副本。
3. 核对主库与引擎的批次、版本、未决清理和用户开关。`cleanup_pending` 只能清理该次尝试的私有对象。`memory.rules.apply` 每次应用最新规则，冲突先读最新版本。失去领取权的写入不得发布。`dead` 或结果不明时先核对外部副作用，再从对应账号重试受支持任务。
4. 回执表示导入与工具校验完成。另行记录应用读写验证、恢复时间、允许的数据损失窗口和处置人。原始回执不提交 Git。

## 重复升级演练

仅在隔离环境运行。`DB_HOST`、`DB_PORT` 与凭证必须指向 `--container` 对应的同一个 PostgreSQL。脚本用当前 Python 环境执行 Alembic，分别从相同备份建立两个临时库再升级，最后清理演练库。配对模式额外指定 `--hindsight-container`。

```bash
.venv/bin/python scripts/run_steps_16_18_drill.py \
  --container "$PG_CONTAINER" --database "$DB_NAME" --user "$DB_USER" \
  --attachment-root "$ATTACHMENT_STORAGE_ROOT" --memory-engine local \
  --report-name isolated-recovery
```

[候选版升级、限额补建、监控与回退](production-rollout-runbook.md)

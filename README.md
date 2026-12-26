# 知流 · NoteFlow

知流（NoteFlow）是一款个人知识库应用，采用 React 前端、FastAPI 后端、PostgreSQL + pgvector 持久化存储和 Redis 基础设施，并集成了 DeepSeek AI 能力。

产品介绍与操作实录见 [知流官网](https://zhiliu-noteflow.dev55-wuhan.chatgpt.site/)。[官网源码](website/)

## 产品方向

知流正在统一为登录后的单一工作台：

- 左侧：知识树、文件夹、笔记、搜索，以及后续的回收站入口
- 中间：正式笔记的阅读与编辑，以及后续的 AI 草稿和修改预览模式
- 右侧：AI 助手、引用来源、任务状态，以及后续的执行轨迹
- 头像菜单：个人资料、偏好设置、记忆管理、导出和退出登录

独立的 AI 生成页和设置页仅作为迁移原型保留。新的产品功能应整合回工作台，不再新增顶层页面。

## 技术栈

- React + Vite + Tailwind 前端
- Zustand 应用状态管理
- TanStack Query 认证与会话请求
- FastAPI REST/SSE 后端
- SQLAlchemy 异步访问 PostgreSQL，并使用 pgvector 存储用户、知识库和 RAG 向量数据
- 通过 `httpx` 集成 DeepSeek 对话模型
- Redis AI 请求限流
- HttpOnly Cookie 认证、短期 JWT 访问令牌和可撤销的服务端会话
- Docker Compose 部署
- Nginx 静态资源托管和 `/api` 反向代理
- LangGraph Agent 工作流、LlamaIndex RAG，长期记忆默认使用 Hindsight。也可使用 PostgreSQL 本地存储，按需启用 Mem0 索引。详见[运行模式与恢复要求](docs/operations/production-rollout-runbook.md#运行模式与恢复要求)。

## 质量检查与发布

```bash
python3 scripts/quality_gate.py --profile full
python3 scripts/run_release_acceptance.py --base-url http://127.0.0.1:8080
```

以上命令用于验证候选发布版本。具体操作请参阅[生产发布运行手册](docs/operations/production-rollout-runbook.md)。

## 工程基线

- Python 后端通过 `cd server && python3 -m app.main` 启动。
- Alembic 负责数据库结构的初始化和升级；PostgreSQL 就绪后，应用启动流程会执行 `alembic upgrade head`。
- 用户 ID 使用字符串，新建后端数据表时应继续保持为 `String(64)`。
- 现有的 `knowledge_bases` JSON 快照仅用于迁移旧客户端数据；当前生效的数据模型是结构化笔记。

## Docker 生产部署

生产入口是 `deploy/production.py`。使用支持 `!override` 与 `!reset` 的 Docker Compose 和 Python 3。基础 Compose 仅供本机开发，端口只绑定回环地址。生产配置缺少覆盖文件时 API 拒绝启动。

1. 首次安装时在项目根目录的 `.env` 设置 `ENVIRONMENT=production` 和独立随机的 `POSTGRES_PASSWORD`。可用 `openssl rand -hex 32` 生成。保留现有实例的项目名、数据库名、用户、密码、卷和密钥，勿覆盖已有文件。子路径部署另设 `NOTEFLOW_BASE_PATH=/noteflow/`。
2. 首次安装时用 `server/.env.example` 创建 `server/.env`。设置 `ENVIRONMENT=production`、`AUTH_COOKIE_SECURE=true` 和单独随机生成的 `JWT_SECRET`。填写真实的 HTTPS 站点来源 `CORS_ORIGIN` 与包含访问路径的 `FRONTEND_BASE_URL`。按需接入邮件、模型和记忆服务，清空未使用的示例密钥。两份配置仅限维护账号读取。容器内数据库参数来自根目录配置。
3. 执行 `python3 deploy/production.py check`。只解析两份 Compose，检查内部端口、前端监听、附件卷和安全设置，不启动容器。不要把展开的 Compose 配置贴到日志或工单。
4. 按[发布与回退手册](docs/operations/production-rollout-runbook.md)完成备份和迁移演练。获得发布授权后才执行 `python3 deploy/production.py up`。该命令会再次预检，然后显式合并 `docker-compose.yml` 和 `docker-compose.prod.yml` 构建并启动。
5. 仅由 HTTPS 反向代理访问本机 `127.0.0.1:3000`。按实际站点调整 `deploy/nginx-https.conf` 的证书和域名。证书申请期间的 HTTP 模板只提供 ACME 验证。已有外层代理须同步附件和导入两条例外规则。

## 本地开发

### 用 `/noteflow/` 本地预览

开发服务仍可从根路径打开。启动后端后，在独立端口跑子路径预览，按实际后端端口设置 `VITE_API_PROXY_TARGET`：

```bash
NOTEFLOW_BASE_PATH=/noteflow/ VITE_API_PROXY_TARGET=http://127.0.0.1:8081 \
  npm run dev:vite -- --host 127.0.0.1 --port 5176 --strictPort
```

打开 `http://127.0.0.1:5176/noteflow/`。验证安装和离线缓存时，用同一组环境变量运行 `npm run build` 和 `npm run preview -- --port 5176 --strictPort`。

共享网站的路径部署使用 `NOTEFLOW_BASE_PATH=/noteflow/` 构建前端 Docker 镜像。上游只转发 `/noteflow/` 及其下的请求，保留路径前缀，不缓存 API，保留登录 Cookie 和 AI 流式响应。镜像内 Nginx 将 `/noteflow/api/` 转到 FastAPI 原有的 `/api/`，并将登录 Cookie 的发送范围限制在 `/noteflow/`。

需要 Node 22、Python 3.12 和运行中的 Docker。使用 nvm 时先执行 `nvm install`、`nvm use`，仓库的 `.nvmrc` 会选择 Node 22。现有启动脚本通过原生加载器读取 `vite.config.ts`，Node 20 无法直接运行该启动方式。

首次运行先创建虚拟环境并安装后端依赖：

```bash
python3.12 -m venv .venv
source .venv/bin/activate
python -m pip install --require-hashes -r server/requirements.lock
```

也可使用 uv 自动准备 Python：

```bash
uv venv --python 3.12 .venv
uv pip install --python .venv/bin/python --require-hashes -r server/requirements.lock
```

首次运行需要从 `server/.env.example` 创建 `server/.env`，已有文件不要覆盖。设置随机的 `JWT_SECRET` 和 `DB_PASSWORD`；在根目录的 `.env` 中设置相同的 `POSTGRES_PASSWORD`。本地使用 `ENVIRONMENT=development`、`AUTH_COOKIE_SECURE=false`。没有供应商密钥时，将 `DEEPSEEK_API_KEY`、`EMBEDDING_API_KEY`、`RERANKER_API_KEY` 留空，避免把模板占位文字当成真实密钥。

暂不接入外部 Hindsight 服务时，可在 `server/.env` 中设置 `MEMORY_ENGINE=local`、`MEMORY_INDEX_PROVIDER=none`，使用项目内置的 PostgreSQL 记忆存储。附件目录可设为绝对路径，或设为相对后端工作目录的 `data/attachments`。

先启动本地基础服务，下面的覆盖文件只把数据库和 Redis 端口绑定到本机；需要 Docker Compose 支持 `!override` 语法：

```bash
docker compose -f docker-compose.yml -f docker-compose.local.yml up -d postgres redis
docker compose -f docker-compose.yml -f docker-compose.local.yml ps postgres redis
```

两项服务健康后，再启动开发服务。数据库使用持久化卷；首次启动是空实例，原有笔记需要另行从备份恢复。未配置邮件渠道时，开发环境会自动填入验证码；AI Key 为空时，基础笔记功能可运行，AI 功能不可用。

推荐方式：使用一个脚本先启动 Python API。脚本会从 `server/.env` 中的 `PORT` 开始尝试绑定 TCP 端口，默认依次尝试 `8080`、`8081`、`8082`……直到找到可用端口。确认 API 可访问后，脚本再启动 Vite。最终选中的端口会写入 `server/.dev-api-port`，确保 `/api` 代理始终指向正确的后端端口：

```bash
npm install
npm run dev
```

若默认 npm 源返回缺包错误，可使用 `npm install --registry=https://registry.npmjs.org`。启动后访问 <http://127.0.0.1:5173/>。运行 `npm run check:dev-ports` 检查端口，访问 `/api/health` 查看基础服务是否就绪（`{"ok": true}`）。排查数据库、缓存和模型时查看后端及相关容器日志。

分别使用两个终端启动：

```bash
npm run server:dev

npm run dev:vite
```

仅启动后端：

```bash
cd server
cp .env.example .env
python3 -m app.main
```

手动检查或执行数据库迁移：

```bash
cd server
python3 -m alembic -c alembic.ini current
python3 -m alembic -c alembic.ini upgrade head
```

如果浏览器不通过 Vite 开发代理直接调用 Python API，请在仓库根目录的 `.env.local` 中配置真实端口：

```env
VITE_API_BASE_URL=http://127.0.0.1:8080
```

## 依赖安全检查

`npm run test:dependencies` 使用官方 npm 公告和固定版本 pip-audit 检查锁文件及当前项目虚拟环境；需要 uv 和网络，查询失败不算通过。升级 Python 依赖时修改 `server/requirements.txt`，再执行 `uv pip compile server/requirements.txt --universal --python-version 3.12 --generate-hashes --output-file server/requirements.lock` 并按锁文件重装和回归。Docker 也按带哈希的传递依赖锁安装。单元检查使用 `server/requirements-test.txt`。

知识库备份和恢复范围见 [备份说明](docs/knowledge-backup.md)。

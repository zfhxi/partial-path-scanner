# Partial Path Scanner

Partial Path Scanner 是一个面向 Plex、Emby 的轻量 Web 工具。它可通过 CloudDrive2 的文件变更 Webhook 与目录 `mtime` 缓存触发局部扫描，也可仅依赖目录 `mtime` 缓存定时监控（适用于 OpenList 等不支持文件变更通知的存储），只扫描发生变化的文件或子目录，避免每次触发整个媒体库扫描。

> **备注**：本项目基于先前手搓版本，使用 AI 重构而成，若心有芥蒂或使用中造成问题，概不负责！

## 核心功能

- **Webhook 实时处理**：接收 CloudDrive2 文件变更通知，按路径关键词和扩展名过滤，合并短时间内的连续变更并触发局部扫描。
- **定时目录监控**：为 CloudDrive2 / OpenList 目录设置执行间隔、随机偏移和黑名单，通过 Redis 中的 `mtime` 缓存识别发生变化的内容。
- **目录浏览与手动操作**：浏览存储中的云端目录，查看缓存状态，并直接执行扫描、添加监控或更新 / 清空 `mtime` 缓存。
- **媒体服务器支持**：支持 Plex、Emby，以及负责生成和清理 `.strm` 的 EmbyStrm 模式。
- **路径映射**：将存储侧路径映射到媒体服务器容器内路径，支持多条规则并按最长前缀匹配。

<p align="center">
  <img src="img/monitor.png" width="33%" alt="定时监控">
  <img src="img/files.png" width="33%" alt="目录浏览">
  <img src="img/webhook_log.png" width="33%" alt="运行日志">
</p>

## 工作流程

### Webhook 实时扫描（CloudDrive2）

1. CloudDrive2 向 `POST /file_notify` 发送 JSON 文件变更事件。
2. 服务根据 `allowed_path_keywords` 和 `allowed_exts` 过滤事件。
3. 创建、删除、移动和重命名事件进入防抖队列，短时间内重复的文件操作会被合并。
4. 服务根据媒体服务器配置执行局部扫描；EmbyStrm 模式会同时维护对应的 `.strm` 和元数据文件。

### 定时目录监控（CloudDrive2 / OpenList）

1. 服务遍历监控目录，将目录和文件的 `mtime` 缓存到 Redis。
2. APScheduler 按每个监控项配置的间隔与随机偏移执行周期任务。
3. 任务只处理 `mtime` 发生变化的目录或文件，并跳过黑名单中的路径。
4. 扫描成功后，服务更新对应的 `mtime` 缓存。

### 手动操作

在“定时监控”或“目录浏览”页面可以立即扫描指定路径、添加监控项，以及增量更新、全量更新或清空指定目录的 `mtime` 缓存。

## 系统组成

| 组件 | 作用 |
| --- | --- |
| Web 进程 | 提供页面与 JSON API，运行 APScheduler，并作为 Celery 任务生产者 |
| Celery Worker | 执行 `mtime` 更新、缓存清理、手动扫描和跨设备事件转发 |
| Redis | 保存 `mtime` 缓存、Celery Broker / Result 与 Webhook 限流数据 |
| SQLite | 保存管理员账号、监控目录配置，以及运行日志 |
| 存储服务 | 通过 CloudDrive2 或 OpenList 读取目录与元数据 |
| 媒体服务器 | 接收 Plex / Emby 扫描请求；EmbyStrm 模式还会读写 STRM 目录 |

## 快速开始

### 环境要求

- Docker 与 Docker Compose（推荐部署方式）
- 本地运行需要 Python 3.12、Redis 7
- CloudDrive2 或 OpenList
- Plex / Emby（可选）

使用 CloudDrive2 时，建议在完成部署后配置下文的 [CloudDrive2 Webhook](#clouddrive2-webhook)，以启用文件变更实时触发；OpenList 不支持文件变更通知，仅使用定时目录监控。

### Docker Compose

先创建配置和日志目录，并复制配置模板：

```bash
mkdir -p config log
cp template/config.yaml config/config.yaml
```

编辑 `config/config.yaml`，至少确认以下配置：

- `flask.username` / `flask.password`
- `flask.secret_key`
- `databases.redis`
- `storage_providers`
- `media_servers`
- `flask.filechangehandler`

完成初始配置并启动服务后，也可以在 Web UI 的“系统设置”页面继续修改相关配置。

然后创建 `docker-compose.yaml`：

```yaml
services:
  partial-path-scanner:
    image: zfhxi/partialpathscanner:latest
    container_name: pp-scanner
    ports:
      - 2024:2024
    restart: unless-stopped
    volumes:
      - ./config:/app/config
      - ./log:/app/log
      - /mnt/user/00Media/STRM:/mnt/user/00Media/STRM
    depends_on:
      - pps-redis

  pps-redis:
    image: redis:7.4-alpine
    container_name: pps-redis
    ports:
      - 6379:6379
    restart: unless-stopped
    command:
      - redis-server
      - --requirepass
      - helloworld
      - --appendonly
      - yes
    volumes:
      - ./redis_data:/data
```

启动服务：

```bash
docker compose up -d
```

访问 `http://你的服务器IP:2024`。首次启动后会使用配置中的管理员账号登录；若未修改模板，默认用户名和密码均为 `admin`。

注意事项：

- `config.yaml` 中的 Redis 密码必须与 Compose 中的 `--requirepass` 一致。
- 媒体服务器路径映射中的宿主机目录需要挂载到容器内。
- 保持 `restart: unless-stopped`，系统设置页的“重启服务”才能在容器环境中自动恢复。
- 生产环境建议通过反向代理启用 HTTPS，并修改默认账号、密码与 `secret_key`。

### 本地运行

```bash
python -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
mkdir -p config log
cp template/config.yaml config/config.yaml
```

编辑 `config/config.yaml` 并启动 Redis，然后分别启动 Web 进程和 Celery Worker：

```bash
# 终端 1：Web 与 APScheduler
python run.py

# 终端 2：Celery Worker
CELERY_WORKER=1 celery -A app.celery_app worker --loglevel=info
```

调试模式使用独立配置文件：

```bash
cp template/config.yaml config/config_dev.yaml
FLASK_DEBUG=1 python run.py
```

前端没有 npm 构建步骤，修改模板、CSS 或 JavaScript 后重启服务即可。

## 配置说明

完整模板见 [`template/config.yaml`](template/config.yaml)。大多数常用字段也可以在 Web 的“系统设置”页面修改。

| 配置段 | 作用 |
| --- | --- |
| `logging` | SQLite 日志级别、保留天数、最大条数与磁盘上限 |
| `flask` | 监听地址与端口、管理员账号、会话密钥、调度器时区和文件变更处理器 |
| `flask.filechangehandler` | Webhook 扩展名 / 路径过滤、防抖时间与跨设备转发 |
| `databases.redis` | `mtime` 缓存、Celery Broker / Result、限流和连接池 |
| `databases.sqlite` | 监控目录与管理员账号数据库 |
| `storage_providers` | 存储提供者，支持 `clouddrive2` 与 `openlist` |
| `media_servers.plex` | Plex 地址、Token、扫描粒度与路径映射 |
| `media_servers.emby` | Emby 地址、API Key、扫描粒度与路径映射 |
| `media_servers.embystrm` | EmbyStrm 地址、API Key、STRM 映射、生成策略与清理策略 |

### 常用环境变量

| 环境变量 | 说明 |
| --- | --- |
| `FLASK_DEBUG` | 设为 `1` 时使用 `config/config_dev.yaml` 并启用 Flask 调试服务器 |
| `CELERY_WORKER` | 设为 `1` 表示当前进程为 Celery Worker，不启动 Web 调度器 |
| `LOG_LEVEL` | 覆盖 `logging.level`，可选 `DEBUG`、`INFO`、`WARNING`、`ERROR`、`CRITICAL` |
| `LOG_RETENTION_DAYS` | 覆盖日志保留天数 |
| `LOG_MAX_ENTRIES` | 覆盖日志最大条数 |
| `LOG_MAX_DB_MB` | 覆盖日志数据库磁盘上限（MiB） |
| `UPDATE_MTIME_ON_STARTUP` | 设为 `true` 时，启动后刷新监控目录的 `mtime` 缓存 |
| `UPDATE_MTIME_OF_ALL` | 与 `UPDATE_MTIME_ON_STARTUP` 配合，设为 `true` 时刷新全部缓存，否则仅补齐缺失项 |
| `RATELIMIT_STORAGE_URI` | 覆盖限流存储，默认使用项目 Redis；测试可设为 `memory://` |

### 定时监控参数

| 参数 | 说明 |
| --- | --- |
| 目录 / 别名 | 目录为云端真实路径，也是唯一标识；别名仅用于展示 |
| 间隔 | 调度周期，支持 `30m`、`12h`、`1d` 等格式 |
| 偏移 | 随机偏移比例，用于分散同一时刻的任务 |
| 黑名单 | 不参与扫描的目录或路径，多个条目使用逗号分隔 |
| 启用状态 | 暂停后不再触发周期任务，但保留配置 |
| 扫描粒度 | `isfile_based_scanning` 控制按文件或其父目录触发扫描，还是按变更目录触发扫描 |

### 路径映射

`path_mapping.rules` 使用 `from` / `to` 将存储路径映射为媒体服务器容器内可见的路径，多条规则按最长前缀优先匹配：

```yaml
path_mapping:
  enabled: true
  rules:
    - from: /115/Public
      to: /mnt/user/CloudDrive/115/Public
    - from: /115/Public/4K
      to: /mnt/user/CloudDrive/115/4K
```

### EmbyStrm 示例

```yaml
media_servers:
  embystrm:
    enabled: true
    host: https://emby.example.com
    api_key: emby_api_key_here
    isfile_based_scanning: true
    strm:
      root_mapping:
        - src: /115/Public
          dest: /mnt/user/00Media/STRM/115
          mount: /mnt/user/CloudDrive/115
      max_workers: 4
      enable_copy_metadata: true
      enable_clean_invalid_strm: true
      enable_clean_invalid_folders: true
      enable_clean_invalid_metadata: false
    path_mapping:
      enabled: true
      rules:
        - from: /115/Public
          to: /mnt/user/00Media/STRM/115
```

对应关系：

- 云端路径：`/115/Public/电视/示例剧/Season 1/示例剧 - S01E01.mkv`
- 生成的 STRM：`/mnt/user/00Media/STRM/115/电视/示例剧/Season 1/示例剧 - S01E01.strm`
- STRM 内容：`/mnt/user/CloudDrive/115/电视/示例剧/Season 1/示例剧 - S01E01.mkv`

如果 Emby 与 EmbyStrm 使用相同地址，只启用其中一个，避免重复扫描。

## 接入说明

### CloudDrive2 Webhook

CloudDrive2 的文件变更通知可能是会员功能，可酌情通过 Webhook 引入；未接入 Webhook 时，仍可通过定时目录监控工作。

在 CloudDrive2 的 `config` 目录创建 `webhook.toml`：

```toml
[global_params]
base_url = "http://你的局域网IP:2024"
enabled = true

[global_params.default_headers]
content-type = "application/json"
user-agent = "clouddrive2/{version}"

[file_system_watcher]
url = "{base_url}/file_notify?device_name={device_name}&user_name={user_name}&type={event_name}"
method = "POST"
enabled = true
body = '''
{
  "device_name": "{device_name}",
  "user_name": "{user_name}",
  "version": "{version}",
  "event_category": "{event_category}",
  "event_name": "{event_name}",
  "event_time": "{event_time}",
  "send_time": "{send_time}",
  "data": [
    {
      "action": "{action}",
      "is_dir": "{is_dir}",
      "source_file": "{source_file}",
      "destination_file": "{destination_file}"
    }
  ]
}
'''
```

通常只需修改 `base_url`，保存后重启 CloudDrive2。

`POST /file_notify` 接受包含 `data` 数组的 JSON。每条事件可包含 `action`、`is_dir`、`source_file` 和 `destination_file`：

- 源路径或目标路径需要包含至少一个 `allowed_path_keywords`。
- 非目录事件的扩展名需要位于 `allowed_exts`。
- `create`、`delete`、`rename` 等动作会转换为扫描或缓存变更。
- 接口按来源 IP 限流，默认 `1/second`。
- 当前未内置 Webhook 签名校验，请仅在可信网络中使用，或在反向代理层增加访问控制。
- 多个实例可以开启 `sync_other_device_enabled`，将原始通知异步转发到另一实例。

更完整的字段与响应格式见 [`docs/API.md`](docs/API.md)。

### 反向代理

```nginx
location / {
    proxy_pass http://127.0.0.1:2024;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

日志页通过短轮询刷新，不需要为 SSE 或 WebSocket 单独配置代理路径。通过反向代理终止 HTTPS 时，请传递 `X-Forwarded-Proto`，以保证同源校验正确。

## 使用说明

### 定时监控

管理监控目录的别名、间隔、偏移、黑名单与启用状态；支持立即扫描，以及增量、全量和清空 `mtime` 缓存的批量操作。表格支持筛选、分页和每页数量记忆。

### 目录浏览

按层级浏览存储目录，查看每个条目的修改时间、缓存 `mtime` 与缓存状态，并直接执行扫描、添加监控、更新或清空缓存。目录页面支持面包屑导航、筛选和分页。

### 运行日志

- 应用、Celery、调度器和系统日志统一写入 `log/logs.db`。
- 默认使用 `INFO` 级别，保留 7 天、最多 20,000 条、磁盘软上限 10 MiB。
- 支持按级别、来源、模块、关键词和时间范围筛选。
- 支持 2 秒增量追踪、向前加载历史、暂停 / 恢复、未读提示、堆栈展开、复制、文本 / JSONL 下载和按来源清空。
- 日志数据库会自动环形裁剪，不需要手动轮转。

### 系统设置

系统设置分为“基础与安全”“调度与 Webhook”“存储与数据库”“媒体服务”“备份与恢复”五个分组：

- 敏感凭据不会回显已有值，仅在配置状态中标识是否已设置。
- 媒体服务、日志与部分过滤参数保存后热生效；监听地址、账号凭据、数据库、存储提供者、时区和跨设备转发等字段需要重启后生效。
- 支持测试存储、Redis、SQLite 与媒体服务连接。
- 保存和恢复默认前会自动创建配置备份，默认保留最近 20 份自动备份；手动备份不受自动淘汰影响。
- 支持脱敏导出，以及校验管理员密码后导出完整配置。
- 支持恢复默认、回滚备份和重启服务；未检测到受支持的进程托管方式时不会执行重启。

## 数据与运维

| 路径 | 内容 |
| --- | --- |
| `config/config.yaml` | 主配置文件 |
| `config/app.sqlite` | 管理员账号与监控目录数据库（路径可通过 `databases.sqlite.path` 修改） |
| `config/backups/` | 系统设置生成的配置备份 |
| `log/logs.db` | 应用与 Celery 的结构化日志数据库（含 WAL 文件） |
| `log/supervisord.log` | 容器内 Supervisor 日志 |

运维建议：

- 备份时至少保留 `config/` 与 `log/` 目录；如需保留历史日志，可一并备份 `log/logs.db`。
- 页面显示“未缓存”表示 Redis 中尚无对应目录的 `mtime`，可执行一次增量或全量缓存更新。
- 媒体服务器扫描失败时，先确认 `path_mapping` 指向媒体服务器容器内实际可见的路径。
- 导入或回滚配置前，确认 Redis、存储服务与媒体服务器地址在新环境中可访问。
- 升级镜像前先通过系统设置导出配置，或备份整个 `config/` 目录。

## 项目结构

```text
app/
├── __init__.py              # 应用工厂、扩展、Celery 与启动任务
├── config.py                # 配置加载与校验
├── database.py              # User / MonitoredFolder 模型
├── extensions.py            # Redis、SQLAlchemy、调度器、限流等扩展
├── tasks.py                 # Celery 后台任务
├── models.py                # Flask-Login 用户包装
├── views/                   # 页面与 JSON API
├── utils/                   # 扫描、调度、配置、存储、日志与校验
├── templates/               # Jinja 模板与 SVG 图标
└── static/                  # 原生 CSS / JavaScript
docs/
└── API.md                   # 页面、API、Webhook 与旧接口说明
tests/                       # Python 单元 / 集成测试与 Node 运行时测试
template/
├── config.yaml              # 配置模板
├── supervisord.conf         # 容器进程管理
└── logrotate.conf           # 文件日志轮转
Dockerfile
entrypoint
requirements.txt
run.py
```

## 开发与测试

安装依赖后运行完整测试：

```bash
python -m unittest discover -s tests -t . -v
```

测试套件包含 Python 单元 / Flask 集成测试；如果系统安装了 Node.js，也会自动运行表格、PJAX、设置页和日志页的 JavaScript 运行时测试。仅检查前端语法时可执行：

```bash
for file in app/static/js/*.js; do node --check "$file"; done
```

接口与路由约定见 [`docs/API.md`](docs/API.md)。

## 安全建议

- 修改默认管理员用户名、密码和 `secret_key`，并使用足够长的随机密钥。
- 不要将 Web UI 直接暴露在公网，建议放在 HTTPS 和访问控制之后。
- Webhook 端点当前没有签名校验，请限制来源网络，或通过反向代理设置 IP 白名单。
- 完整配置导出包含明文凭据，仅在可信设备上使用并及时清理导出文件。
- 定期备份 `config/`，并在升级前确认备份可以恢复。

## 致谢

- [HuTa0kj/flask-template](https://github.com/HuTa0kj/flask-template)
- [tanlidoushen/CloudDriveAlistEmbyScripts](https://github.com/tanlidoushen/CloudDriveAlistEmbyScripts)
- [python-clouddrive-client](https://github.com/ChenyangGao/web-mount-packs/tree/main/python-clouddrive-client)

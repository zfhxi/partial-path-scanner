# API 与路由说明

除登录接口和 `/file_notify` 外，所有页面和接口都要求已登录会话。登录使用 Flask Session Cookie，默认有效期 7 天。

JSON 接口成功时返回：

```json
{
  "status": "success",
  "message": "操作说明"
}
```

失败时返回 HTTP `4xx/5xx`，响应体为：

```json
{
  "status": "error",
  "message": "错误原因"
}
```

常见状态码：`400` 参数错误，`404` 资源不存在，`409` 目录冲突，`500` 任务或服务端异常，`502` 上游存储服务请求失败，`504` 上游存储服务响应超时。

## 页面

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/auth/login/` | 登录页 |
| `POST` | `/auth/login/` | 表单登录，字段为 `user`、`pwd` |
| `GET/POST` | `/auth/logout/` | 注销并清空会话 |
| `GET` | `/?page=monitor` | 定时监控工作台；裸 `/` 默认进入此页 |
| `GET` | `/?page=files` | 目录浏览根目录 |
| `GET` | `/?page=files&path=%2F115open` | 浏览指定云端目录；`path` 使用规范 URL 编码 |
| `GET` | `/?page=logs` | 运行日志页 |
| `GET` | `/?page=settings` | 系统设置页，默认进入 `general` 分组 |
| `GET` | `/?page=settings&section=<section>` | 系统设置的指定分组；`section` 可为 `general`、`scheduler`、`storage`、`media`、`backup`，无效分组返回 `404` |
| `GET` | `/?page=login` | 登录页的统一查询入口；保留 `/auth/login/` 兼容 |

四个工作台页面统一由 `GET /` 按 `page` 参数分发；未知 `page` 返回 `404`。`page=files` 的 `path` 参数可省略，默认 `/`，服务端会补全前导 `/`、合并多余斜杠并拒绝包含 `..` 的路径穿越请求（返回 `400`）。页面内部的面包屑和子目录链接同样使用 `/?page=files&path=...`，其中 `/` 编码为 `%2F`，中文、空格及特殊字符使用规范 URL 编码。

未登录访问工作台时，Flask-Login 仍按既有配置跳转到 `/auth/login/?next=...`；`GET /?page=login` 提供等价登录页展示入口，登录表单仍提交到 `POST /auth/login/`，登出仍使用 `/auth/logout/`。

旧页面路径 `/files/`、`/files/<path>/`、`/logs/` 返回 `302`，分别重定向到 `/?page=files`、`/?page=files&path=%2F<path>`、`/?page=logs`；旧入口 `/index/`、`/monitor/` 页面路由和重复的 `/auth/register` 代码已移除。`/monitor/list/`、`/monitor/dirs/`、`/logs/content/`、`/logs/download/` 等 JSON、轮询和附件接口仍保持原路径，不随页面 URL 变化。

兼容入口 `GET /settings/` 不渲染页面，固定以 `302` 跳转到
`/?page=settings&section=general`。设置页的五个 `section` 为 `general`、`scheduler`、
`storage`、`media`、`backup`，省略时使用 `general`。

### 目录浏览错误

`GET /?page=files` 和 `GET /?page=files&path=...` 会直接访问存储 provider。目标不存在或不是目录时返回 `404`；上游存储请求超时（包括 CloudDrive2 gRPC 超时）返回 `504`，其他上游 RPC 故障返回 `502`。错误响应沿用页面错误响应风格，不返回上游凭据或详细 RPC 元数据。

## 监控目录 API

### 查询列表

```http
GET /monitor/list/
```

返回数组，按中文拼音排序：

```json
[
  {
    "name": "/115/Public/影视",
    "alias": "影视库",
    "enabled": true,
    "blacklist": "/115/Public/临时,/115/Public/待整理",
    "interval": "1d",
    "offset": 0.1,
    "next_run_time": "01-02 08:30:00",
    "sort_index": "01"
  }
]
```

- `name`：真实监控目录路径，也是唯一标识、调度、扫描与增删改操作的依据。
- `alias`：可选展示别名；未配置或旧数据默认返回 `""`，前端在别名非空时显示别名，否则显示 `name`。

### 浏览云端目录

```http
GET /monitor/dirs/?path=/115open/Public
```

用于监控配置主弹窗打开的独立二级目录选择对话框读取云端子目录，要求已登录。`path` 可选，默认 `/`；服务端会补全前导 `/`、合并多余斜杠，并拒绝包含 `..` 的路径穿越请求。

Query 参数：

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `path` | string | 否 | `/` | 要浏览的云端绝对路径；会规范化为以 `/` 开头并合并多余斜杠，禁止包含 `..` |

成功响应：

```json
{
  "status": "success",
  "message": "目录读取成功",
  "data": {
    "path": "/115open/Public",
    "parent": "/115open",
    "breadcrumbs": [
      { "name": "根目录", "path": "/" },
      { "name": "115open", "path": "/115open" },
      { "name": "Public", "path": "/115open/Public" }
    ],
    "dirs": [
      { "name": "电视", "path": "/115open/Public/电视" },
      { "name": "短剧", "path": "/115open/Public/短剧" }
    ]
  }
}
```

响应 Schema：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `status` | string | 固定为 `success` |
| `message` | string | 操作结果说明 |
| `data.path` | string | 规范化后的当前目录绝对路径 |
| `data.parent` | string \| null | 上级目录路径；当前为 `/` 时为 `null` |
| `data.breadcrumbs` | array<object> | 从根目录到当前目录的面包屑节点 |
| `data.breadcrumbs[].name` | string | 面包屑展示名；根节点为「根目录」 |
| `data.breadcrumbs[].path` | string | 面包屑对应的绝对路径 |
| `data.dirs` | array<object> | 当前目录下的子目录，仅包含目录，不包含文件；按中文拼音/名称排序 |
| `data.dirs[].name` | string | 子目录名称 |
| `data.dirs[].path` | string | 子目录绝对路径 |

错误响应沿用 `{"status":"error","message":"..."}`：

| HTTP 状态码 | 场景 |
| --- | --- |
| `400` | `path` 非法或包含 `..` 路径穿越 |
| `404` | 路径不存在或不是目录 |
| `502` | 上游存储 RPC/存储请求失败 |
| `504` | 上游存储请求超时（包括 CloudDrive2 gRPC 15 秒超时） |

### 添加目录

```http
POST /monitor/add/
Content-Type: application/json
```

```json
{
  "folder": "/115/Public/影视",
  "alias": "影视库",
  "enabled": true,
  "interval": "1d",
  "offset": 0.1,
  "blacklist": "/115/Public/临时,/115/Public/待整理",
  "mtime_update_strategy": "partial"
}
```

- `folder`：必填，非空路径。
- `alias`：可选字符串，默认 `""`；保存前会去除首尾空白，仅用于界面展示，不影响真实目录、唯一标识、调度或扫描。
- `enabled`：布尔值，默认 `true`。
- `interval`：必填，`timeparse` 支持的间隔，例如 `30m`、`12h`、`1d`。
- `offset`：大于等于 `0` 的数字，用作调度随机延迟比例。
- `blacklist`：逗号分隔字符串或字符串数组。
- `mtime_update_strategy`：`disabled`、`partial`、`full`。

目录已存在时返回 `409`。

### 编辑目录

```http
PUT /monitor/edit/
```

请求体与添加接口相同，并增加 `new_folder` 字段用于重命名：

```json
{
  "folder": "/115/Public/影视",
  "new_folder": "/115/Public/电影",
  "alias": "",
  "enabled": true,
  "interval": "2h",
  "offset": 0.1,
  "blacklist": "",
  "mtime_update_strategy": "disabled"
}
```

编辑时传空字符串或省略 `alias` 都会清除别名，列表恢复显示真实目录路径；目录重命名、启用/暂停、删除、扫描和 mtime 任务仍以真实 `folder` 路径为准。

### 启用 / 暂停

```http
PUT /monitor/edit_status/
```

```json
{
  "folder": "/115/Public/影视",
  "enabled": false
}
```

暂停只移除定时任务，不删除目录配置和 Redis 中的 mtime 缓存。

### 删除目录

```http
DELETE /monitor/delete/
```

```json
{
  "folder": "/115/Public/影视"
}
```

### 立即扫描

```http
POST /monitor/scan/
```

```json
{
  "folder": "/115/Public/影视",
  "force": false
}
```

- `force: false` 且存在启用中的定时任务时，提前触发该调度任务。
- 没有定时任务或 `force: true` 时，直接提交 `manual_scan_bg` 后台任务。
- 目录浏览页的“立即扫描”使用 `force: true`，不要求目录已经配置为监控项。

### 更新 mtime 缓存

```http
PUT /monitor/mtime/
```

```json
{
  "folder": "/115/Public/影视",
  "mtime_update_strategy": "partial"
}
```

`mtime_update_strategy` 可选：

- `partial`：只补齐缺失的目录 mtime；
- `full`：强制刷新目录及其子目录的 mtime；
- `reset`：删除该目录及其子目录在 Redis 中的 mtime 记录。

如果目录已经配置了监控项，任务会沿用其黑名单；否则使用空黑名单。

## 日志 API

日志接口读取独立的 SQLite WAL 环形日志库（默认 `log/logs.db`），均要求已登录会话。除历史兼容的
`GET /logs/content/` 外，下述接口统一返回 `{"status", "message", "data"}` JSON 结构；参数错误返回
HTTP `400`，存储或内部故障返回 HTTP `500`，错误体的 `data` 为空对象。

日志时间以 Unix 秒级浮点时间戳存储。`entries` 数组无论首次加载、向前翻历史还是增量尾随，均按
`id` 升序（旧到新）返回。

### 查询日志

```http
GET /logs/entries/
```

查询参数均可选：

| 参数 | 说明 |
| --- | --- |
| `levels` | 逗号分隔的日志级别，可选 `DEBUG`、`INFO`、`WARNING`、`ERROR`、`CRITICAL`；省略或空值表示全部 |
| `source` | `all`（默认）、`web`、`celery`、`scheduler`、`system` |
| `module` | 对 `module` 字段做大小写不敏感子串筛选 |
| `q` | 对 `message`、`module`、`logger_name`、`exception` 做大小写不敏感关键词筛选 |
| `since` | 相对窗口 `15m`、`1h`、`6h`、`24h`、`7d`，或 Unix 秒时间戳，或 ISO-8601 时间 |
| `before_id` | 查询 `id < before_id` 的更早记录，用于向前翻页 |
| `after_id` | 查询 `id > after_id` 的新记录，用于增量尾随 |
| `limit` | `1..500` 的整数，默认 `200` |

`before_id` 与 `after_id` 不能同时传入。以 `after_id` 增量拉取时，服务返回游标之后最早的一页，
便于调用方继续用返回的 `newest_id` 推进游标；其他模式返回符合筛选条件的最新一页并升序排列。

成功响应示例：

```json
{
  "status": "success",
  "message": "日志查询成功",
  "data": {
    "entries": [
      {
        "id": 1024,
        "ts": 1798716000.123,
        "time": "26/12/31 19:20:00",
        "full_time": "2026-12-31 19:20:00.123",
        "level": "INFO",
        "source": "web",
        "logger": "app.utils.folder_monitor",
        "module": "folder_monitor.py:111",
        "pid": 13,
        "message": "目录[/115open/Public]的遍历扫描开始...",
        "exception": ""
      }
    ],
    "has_more_before": true,
    "oldest_id": 825,
    "newest_id": 1024,
    "latest_global_id": 1024,
    "matched_total": 342
  }
}
```

字段语义：

- `entries`：升序排列的日志记录；`time` 为两位年份本地时间，`full_time` 含毫秒。
- `has_more_before`：当前结果之前是否还有更早的匹配记录；`after_id` 增量模式下固定为 `false`。
- `oldest_id` / `newest_id`：本页首尾记录 ID；无记录时均为 `null`。
- `latest_global_id`：全库最新记录 ID，不受筛选条件影响；空库为 `0`。
- `matched_total`：仅按 `levels`、`source`、`module`、`q`、`since` 统计的匹配总数，不受游标和 `limit` 限制。

未登录请求按既有 Flask-Login 行为跳转到登录页。非整数、越界、未知级别/来源、非法时间、同时使用
`before_id` 与 `after_id` 等情况返回 HTTP `400`：

```json
{
  "status": "error",
  "message": "limit 不能大于 500",
  "data": {}
}
```

### 日志库元信息

```http
GET /logs/meta/
```

响应示例：

```json
{
  "status": "success",
  "message": "日志元信息获取成功",
  "data": {
    "total_entries": 4820,
    "db_size_bytes": 1245184,
    "db_size_display": "1.19 MiB",
    "retention_days": 7,
    "max_entries": 20000,
    "max_db_mb": 10,
    "counts_by_level": {
      "DEBUG": 0,
      "INFO": 4510,
      "WARNING": 240,
      "ERROR": 68,
      "CRITICAL": 2
    },
    "counts_by_source": {"web": 3100, "celery": 1720},
    "sources": ["web", "celery"],
    "modules": ["folder_monitor.py", "scanner.py"]
  }
}
```

- `total_entries`、`counts_by_level` 与 `counts_by_source` 统计全库记录。
- `db_size_bytes` 为 `logs.db` 与 `logs.db-wal` 的字节数之和，`db_size_display` 为二进制单位展示。
- `sources` 与 `modules` 仅列出当前存在的值；`modules` 会去掉 `:行号` 后缀并去重。
- `retention_days`、`max_entries`、`max_db_mb` 为当前生效配置。

### 清空日志

```http
POST /logs/clear/
Content-Type: application/json
```

请求体可省略，也可指定来源：

```json
{
  "source": "web"
}
```

`source` 可选 `all`（默认）、`web`、`celery`、`scheduler`、`system`。非法 JSON、非对象请求体或
未知来源返回 HTTP `400`。清空后服务会执行 WAL checkpoint，并通过 `VACUUM` 回收空间。

响应示例：

```json
{
  "status": "success",
  "message": "日志清空成功",
  "data": {
    "deleted": 248,
    "db_size_bytes": 24576,
    "db_size_display": "24.00 KiB"
  }
}
```

### 下载日志

支持与 `GET /logs/entries/` 相同的筛选参数 `levels`、`source`、`module`、`q`、`since`，另加：

| 参数 | 说明 |
| --- | --- |
| `format` | `text`（默认，扩展名 `.log`）或 `jsonl`（扩展名 `.jsonl`） |

服务按数据库游标分批读取，不将全部记录一次载入内存，并返回附件：

```http
GET /logs/download/?format=jsonl&levels=WARNING,ERROR&since=24h
```

- 响应头：`Content-Disposition: attachment; filename="pps-logs-<YYYYMMDD-HHMMSS>.<log|jsonl>"`；`text`
  的 `Content-Type` 为 `text/plain; charset=utf-8`，`jsonl` 为
  `application/x-ndjson; charset=utf-8`。
- `text`：每条记录一行 `[级别] [完整时间] [来源] [模块] [logger] pid=<pid> <消息>`，异常堆栈紧随其后；MIME 为 `text/plain`。
- `jsonl`：每行一个 JSON 对象，字段与 `/logs/entries/` 的 `entries` 项一致；MIME 为 `application/x-ndjson`。
- 文件内容按 `id` 升序导出，响应体由生成器分批产生，不预先把全部记录载入内存；`format`
  非法时返回 HTTP `400` JSON 错误体。
- 页面上的文本与 JSONL 下载链接同时标记 `data-no-pjax` 和 `download`，避免被 PJAX
  接管，并随当前筛选条件更新 `href`。

### 历史兼容：读取增量内容

```http
GET /logs/content/
GET /logs/content/?offset=1024
```

该接口保留旧调用方的顶层响应结构，不额外包裹 `data`：

```json
{
  "content": "[INFO] [2026-12-31 19:20:00.123] [web] [folder_monitor.py:111] [app.utils.folder_monitor] pid=13 目录扫描开始",
  "next_offset": 1024,
  "reset": false
}
```

- 不传 `offset` 时返回最新最多 200 条格式化文本，`reset` 为 `true`，`next_offset` 为新游标 ID；
  多条记录使用单个换行符连接，末尾不追加换行。
- 传入 `offset` 时将其作为 `after_id`，返回其后最多 200 条升序文本，`reset` 为 `false`。
- 后续请求使用上次的 `next_offset` 即可增量读取；没有新记录时 `content` 为空且游标保持不变。
- `offset` 非法时返回 HTTP `400` 统一错误体。该兼容接口不提供筛选参数。

## Webhook

### 文件变更通知

```http
POST /file_notify
Content-Type: application/json
```

```json
{
  "device_name": "device",
  "event_name": "create",
  "data": [
    {
      "action": "create",
      "is_dir": "false",
      "source_file": "/115/Public/demo.mkv",
      "destination_file": ""
    }
  ]
}
```

- `is_dir` 同时兼容字符串 `"true"` 和布尔值 `true`。
- 路径必须包含至少一个 `allowed_path_keywords`。
- 非目录事件的文件扩展名必须位于 `allowed_exts`。
- `create`、`delete`、`rename` 分别转换为创建、删除、移动 / 重命名处理。
- 接口按来源地址限流，默认 `1/second`，使用 Redis 作为限流存储。
- 开启 `sync_other_device_enabled` 后，原始通知会异步转发到 `sync_other_device_url`。

## 系统设置 API

系统设置页与以下全部接口都要求已登录会话。11 个 JSON / 附件接口统一使用
`{"status": "success"|"error", "message": "...", "data": {...}}` 包装；密码校验失败和
附件导出除外，具体响应见各端点。JSON 写接口为 `PUT`、`POST`、`DELETE`，浏览器携带
`Origin`（或回退到 `Referer`）时必须与当前请求同源，否则返回 HTTP `403`；缺失这两个
浏览器头时允许非浏览器客户端调用。经反向代理终止 HTTPS 时，服务接受代理写入的
`X-Forwarded-Proto` 作为外部 scheme，但仍严格校验 host 与端口。

### 敏感凭据与版本

以下 8 个 C 类字段在任何读取、保存响应和 `config_snapshot` 中始终返回 `""`，明文只在
`config.yaml` 内保存：

| 字段 |
| --- |
| `flask.password` |
| `flask.secret_key` |
| `databases.redis.password` |
| `storage_providers.clouddrive2.password` |
| `storage_providers.openlist.password` |
| `media_servers.plex.token` |
| `media_servers.emby.api_key` |
| `media_servers.embystrm.api_key` |

`secrets_status` 为上述 8 个键逐一返回布尔值，`true` 表示磁盘配置已有非空值，`false`
表示未配置。保存时 `null` 或 `""` 表示保持原值；非空字符串表示替换；在
`clear_secrets` 中显式列出的非必填凭据会清空为 `""`。`flask.password` 与
`flask.secret_key` 禁止清除，否则返回 `400`。

`loaded_version` 是进程启动时配置快照的 SHA-256 指纹，`disk_version` 是当前磁盘配置的
SHA-256 指纹。`pending_restart` 表示当前是否仍存在与启动快照不同的重启生效字段，
`pending_restart_fields` 是对应的去重有序字段路径列表。

### A 类热生效与 B 类重启生效

保存、回滚或恢复默认值后，以下字段立即在当前 Web 进程生效：

- `media_servers.*`：更新 `MEDIA_SERVERS` 并重建所有启用中的监控调度 job；
- `flask.scheduler.default_interval`：更新运行中的默认间隔；
- `flask.filechangehandler.{timer_interval,allowed_exts,allowed_path_keywords}`：
  立即刷新文件变更处理器内存属性；
- `logging.*`：立即重新配置 Web 进程日志。存在 `LOG_*` 环境变量覆写时会返回
  `env_overrides` 与警告；Celery worker 仍需重启才能同步日志设置。

以下字段写入磁盘后只在重启进程时生效，并进入 `pending_restart_fields`：
`flask.{host,port,username,password,secret_key}`、
`flask.scheduler.timezone`、`flask.filechangehandler.{sync_other_device_enabled,sync_other_device_url}`、
`databases.*`、`storage_providers.*`。若通过保存或回滚使这些字段重新与启动快照一致，
对应项会自动从待重启列表移除。

### 读取配置

```http
GET /settings/config/
```

成功响应：

```json
{
  "status": "success",
  "message": "配置读取成功",
  "data": {
    "config": {
      "flask": { "host": "0.0.0.0", "port": 2024, "password": "", "secret_key": "" },
      "logging": { "level": "INFO", "retention_days": 7, "max_entries": 20000, "max_db_mb": 10 }
    },
    "secrets_status": {
      "flask.password": true,
      "flask.secret_key": true,
      "databases.redis.password": true,
      "storage_providers.clouddrive2.password": true,
      "storage_providers.openlist.password": false,
      "media_servers.plex.token": false,
      "media_servers.emby.api_key": false,
      "media_servers.embystrm.api_key": false
    },
    "env_overrides": {
      "logging.level": { "env": "LOG_LEVEL", "value": "DEBUG" }
    },
    "env_readonly": {
      "FLASK_DEBUG": "0",
      "UPDATE_MTIME_ON_STARTUP": "False",
      "UPDATE_MTIME_OF_ALL": "False",
      "RATELIMIT_STORAGE_URI": "redis://***@127.0.0.1:6379/0"
    },
    "pending_restart": false,
    "pending_restart_fields": [],
    "config_writable": true,
    "config_path": "/config/config.yaml",
    "loaded_version": "64位SHA-256",
    "disk_version": "64位SHA-256",
    "service_status_text": "CloudDrive2·EmbyStrm"
  }
}
```

- `config` 返回默认值与磁盘配置合并后的完整映射，并包含所有未知 / 遗留键；8 个敏感字段固定为 `""`。
- `env_overrides` 只列出实际存在的 `LOG_LEVEL`、`LOG_RETENTION_DAYS`、`LOG_MAX_ENTRIES`、
  `LOG_MAX_DB_MB`。
- `env_readonly` 固定列出 `FLASK_DEBUG`、`UPDATE_MTIME_ON_STARTUP`、`UPDATE_MTIME_OF_ALL`、
  `RATELIMIT_STORAGE_URI`；URI 内的用户名和密码会脱敏。
- `service_status_text` 是侧边栏服务状态摘要，按**当前运行态**生成：存储提供者固定映射为
  `CloudDrive2` / `OpenList`，媒体服务按 `Plex`、`Emby`、`EmbyStrm` 顺序用 `&` 连接，
  再以 `·` 与存储提供者拼接，例如 `OpenList·Plex&Emby&EmbyStrm`；全部未启用时为
  `CloudDrive2·未启用媒体服务`。媒体服务保存后热生效并立即更新；`storage_providers.provider`
  属于重启生效项，重启前继续显示当前运行中的提供者。

### 测试连接与媒体服务连通性

```http
POST /settings/test-connection/
Content-Type: application/json
```

该接口要求已登录会话并校验同源 `Origin` / `Referer`。它可直接测试设置页当前尚未保存的
表单值，但不会写入配置、创建业务数据或修改目标数据库：

```json
{
  "target": "redis",
  "values": {
    "databases.redis.host": "redis.local",
    "databases.redis.port": 6379,
    "databases.redis.username": "default",
    "databases.redis.password": "",
    "databases.redis.db": 0,
    "databases.redis.socket_timeout": 10
  },
  "clear_secrets": []
}
```

`values` 可使用完整点号路径，也可使用与 `config.yaml` 相同的嵌套对象；只接受当前目标对应
的字段。各目标允许的字段与探测方式如下：

| `target` | 允许字段（省略前缀） | 探测与超时 |
| --- | --- | --- |
| `clouddrive2` | `storage_providers.clouddrive2.{host,username,password,timeout}` | 创建临时带超时 CloudDrive2 gRPC 客户端，登录后调用 `attr('/')`；超时取 `min(timeout, 8)` 秒，结束后立即 `close()` |
| `openlist` | `storage_providers.openlist.{host,username,password,timeout}` | 临时 OpenList 客户端登录并访问 `/api/me`；未填写用户名时调用公共 `ping`；HTTP 超时 `8` 秒，独立会话用完即关闭 |
| `redis` | `databases.redis.{host,port,username,password,db,socket_timeout}` | 创建临时 Redis 客户端并执行 `PING`；连接与读取超时均固定为 `5` 秒，结束后 `close()` |
| `sqlite` | `databases.sqlite.path` | 相对路径基于配置目录解析；检查目录与文件权限及 SQLite 文件头，再以 `mode=ro`、`PRAGMA query_only=ON` 执行 `SELECT 1`，不创建数据库且不改表结构或数据 |
| `plex` | `media_servers.plex.{host,token}` | `GET <host>/library/sections`，请求头携带 `X-Plex-Token` 与 `Accept: application/json`，超时 `8` 秒；成功时返回媒体库数量 |
| `emby` | `media_servers.emby.{host,api_key}` | `GET <host>/System/Info`，请求头携带 `X-Emby-Token` 与 `Accept: application/json`，超时 `8` 秒 |
| `embystrm` | `media_servers.embystrm.{host,api_key}` | 与 `emby` 相同，独立使用 EmbyStrm 配置 |

密码、Token 与 API Key 支持安全试算：

- `values` 中留空或省略敏感字段且未列入 `clear_secrets` 时，后端沿用磁盘
  `config.yaml` 中的已保存值；前端始终只拿到空值。
- 将当前目标的敏感字段写入 `clear_secrets` 后，即使请求体同时携带非空值，也按空凭据探测；
  非当前目标的字段不能出现在 `clear_secrets` 中。
- `host`、端口、Redis DB、超时、SQLite 路径或 `target` 不合法时返回 HTTP `400`：

```json
{
  "status": "error",
  "message": "配置校验失败",
  "data": {
    "errors": {
      "databases.redis.port": "databases.redis.port 必须在 1 到 65535 之间"
    }
  }
}
```

探测成功返回 HTTP `200`：

```json
{
  "status": "success",
  "message": "连接成功（12 ms）",
  "data": {
    "target": "redis",
    "ok": true,
    "latency_ms": 12,
    "detail": "Redis PING 正常"
  }
}
```

网络不可达、超时、认证失败或目标返回非成功状态属于业务探测失败，固定返回 HTTP `200`
以便前端内联展示原因，不按未处理异常处理：

```json
{
  "status": "error",
  "message": "Plex Token 无效或无权限",
  "data": {
    "target": "plex",
    "ok": false,
    "latency_ms": 18,
    "detail": "Plex Token 无效或无权限"
  }
}
```

Plex 与 Emby/EmbyStrm 的 `401` / `403` 会明确归为 Token 或 API Key 无效；其他非 `200`
只返回安全的 HTTP 状态摘要。`latency_ms` 是本次真实探测耗时，包含连接、认证与轻量查询。

脱敏规则：

- 请求中的明文凭据不会写入配置、响应或日志；日志异常只记录 `target` 与异常类型。
- 探测错误文案使用固定安全分类，不拼接底层异常原文、目标 URL 或服务端响应正文。
- 若注入的探测结果仍包含已知敏感值或 HTTP(S) URL，服务会移除敏感值并脱敏
  URL 内嵌的 `user:password@` 与敏感查询参数；响应中只会出现 `***`。

### 保存分组配置

```http
PUT /settings/config/
Content-Type: application/json
```

```json
{
  "section": "general",
  "values": {
    "flask.port": 2025,
    "flask.password": "",
    "logging.level": "DEBUG"
  },
  "clear_secrets": []
}
```

- `section` 只能是 `general`、`scheduler`、`storage`、`media`。
- `values` 可使用完整点号路径，也可使用与 `config.yaml` 相同的嵌套对象；只允许该分组的已知字段。
- 保存前会严格校验端口、正整数范围、时区、间隔格式、启用状态下的 HTTP(S) URL、扩展名和映射规则。
- `allowed_exts`、`video_exts`、`metadata_exts` 自动转小写并补前导点，`ssa` / `sup` 会规范为 `.ssa` / `.sup`。
- 保存只深度合并当前修改字段；`MONITORED_FOLDERS`、`flask.scheduler.api_enabled` 等未知键原样保留。
- 保存前在 `<配置目录>/backups/` 创建 `auto-save-YYYYMMDD-HHMMSS.yaml`，随后通过同目录临时文件、
  `fsync` 和 `os.replace` 原子写入。目录权限为 `0700`，备份文件权限为 `0600`。
- Redis 数据 DB 与 Celery DB 相同时给出警告；Emby 与 EmbyStrm 同时启用且 host 相同时给出警告。
  警告不阻止保存。

成功响应：

```json
{
  "status": "success",
  "message": "配置保存成功",
  "data": {
    "applied_hot": ["logging.level"],
    "requires_restart": true,
    "pending_restart": true,
    "pending_restart_fields": ["flask.port"],
    "backup_created": { "name": "auto-save-20261231-120000.yaml", "kind": "auto" },
    "warnings": ["日志设置在 Web 进程即时生效，但 Celery worker 需重启后才能同步。"],
    "config_snapshot": {},
    "service_status_text": "CloudDrive2·Plex&Emby&EmbyStrm"
  }
}
```

`requires_restart` 表示本次操作是否改动了 B 类字段；`pending_restart` 表示操作完成后全局是否
仍有待重启项。`config_snapshot` 是写入后的完整配置映射（含默认值、未知键，8 个敏感字段固定
为 `""`），可直接替换页面当前配置缓存；`service_status_text` 与 `config_snapshot` 同级，
表示本次操作热应用后的实际运行态摘要。

校验失败返回 HTTP `400`：

```json
{
  "status": "error",
  "message": "配置校验失败",
  "data": {
    "errors": {
      "flask.port": "flask.port 必须在 1 到 65535 之间"
    }
  }
}
```

### 分模块恢复默认

```http
POST /settings/reset-defaults/
Content-Type: application/json
```

```json
{
  "section": "scheduler",
  "preview": true
}
```

安全默认重置永不修改 8 个敏感凭据，也永不重置 `flask.username`；这些字段不会出现在
`changes` 中。`preview` 为 `true` 时仅返回：

```json
{
  "status": "success",
  "message": "默认配置预览生成成功",
  "data": {
    "changes": [
      {
        "field": "flask.scheduler.default_interval",
        "current": "2h",
        "default": "1d",
        "requires_restart": false
      }
    ]
  }
}
```

`preview: false` 会先创建 `auto-reset-defaults-*.yaml` 再应用。响应包含 `changes`，以及上节
保存响应中的 `applied_hot`、`requires_restart`、`pending_restart`、`pending_restart_fields`、
`backup_created`、`warnings`、`config_snapshot`、`service_status_text`。

### 备份列表

```http
GET /settings/backups/
```

```json
{
  "status": "success",
  "message": "备份列表读取成功",
  "data": {
    "backups": [
      {
        "name": "manual-20261231-120500.yaml",
        "kind": "manual",
        "size_bytes": 2048,
        "size_display": "2.0 KB",
        "created_at": "2026-12-31T12:05:00Z",
        "note": "升级前"
      }
    ],
    "backup_dir": "/config/backups",
    "max_auto_backups": 20
  }
}
```

列表按创建时间倒序；`kind` 为 `auto`、`manual`，其他符合文件名规则的既有 YAML
备份归为 `other`。自动备份超过 20 份时只淘汰 `auto-*.yaml` 中最旧的记录，不会删除
`manual-*.yaml`。

### 创建手动备份

```http
POST /settings/backups/
Content-Type: application/json
```

```json
{ "note": "升级前" }
```

`note` 可省略，最长 200 个字符。服务复制当前 YAML 并创建
`manual-YYYYMMDD-HHMMSS.yaml`，成功响应：

```json
{
  "status": "success",
  "message": "手动备份创建成功",
  "data": {
    "backup": { "name": "manual-20261231-120500.yaml", "kind": "manual" },
    "backups": []
  }
}
```

### 从备份恢复

```http
POST /settings/backups/<name>/restore/
```

服务严格校验文件名格式
`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}\.yaml$`，拒绝包含 `..`、路径分隔符以及符号链接的
路径，并确认解析结果仍位于 `backups/` 目录内。恢复内容会经过完整配置校验；通过后先创建
`auto-restore-*.yaml`，再原子替换当前配置并应用 A 类字段。脱敏导出中的
`<REDACTED>` 占位值不会被当作有效凭据恢复。

响应与 `PUT /settings/config/` 的 `data` 字段一致，并额外包含：

```json
{ "restored_from": "manual-20261231-120500.yaml" }
```

因此回滚响应同样包含按热应用结果计算的 `service_status_text`；若回滚修改了存储提供者，
仍需重启容器后该摘要中的提供者才会切换。

### 删除备份

```http
DELETE /settings/backups/<name>/
```

只允许删除 `backups/` 中符合上述文件名规则、且解析路径仍位于备份目录内的普通 YAML 文件。

```json
{
  "status": "success",
  "message": "备份删除成功",
  "data": {
    "deleted": "manual-20261231-120500.yaml",
    "backups": []
  }
}
```

### 导出脱敏 YAML

```http
GET /settings/export/
```

返回 `application/x-yaml` 附件，8 个敏感字段统一写为 `"<REDACTED>"`。响应头包含：

```text
Cache-Control: no-store
Content-Disposition: attachment; filename="pps-config-redacted-YYYYMMDD-HHMMSS.yaml"
```

### 校验密码后导出完整 YAML

```http
POST /settings/export/full/
Content-Type: application/json
```

```json
{ "password": "当前管理员密码" }
```

服务使用当前登录管理员账号的密码哈希校验 `password`，密码或明文 YAML 不会写入日志。
校验通过返回完整明文 YAML 附件：

```text
Cache-Control: no-store
Content-Disposition: attachment; filename="pps-config-full-YYYYMMDD-HHMMSS.yaml"
```

密码为空、类型错误或校验失败时返回 HTTP `403`，且不包含额外数据：

```json
{
  "status": "error",
  "message": "管理员密码校验失败"
}
```

### 重启服务使待重启配置生效

```http
POST /settings/restart/
```

该接口要求已登录会话并校验同源 `Origin` / `Referer`，不需要请求体。服务会先刷新
SQLite 日志队列，在返回响应后通过独立原生 OS 线程等待约 `0.8` 秒再执行重启，避免浏览器
在服务退出前收不到 HTTP 响应：

```json
{
  "status": "success",
  "message": "服务正在重启，预计数秒内恢复...",
  "data": {
    "strategy": "container_sigterm",
    "delay_seconds": 0.8,
    "previous_loaded_version": "64位SHA-256"
  }
}
```

重启策略按以下顺序选择：

1. `container_sigterm`：检测到 `/.dockerenv` 且 PID 1 为 `supervisord` 时，向 PID 1 发送
   `SIGTERM`。镜像 `entrypoint` 使用 `exec supervisord` 保证其成为 PID 1；`supervisord`
   会优雅停止 Web 与 Celery Worker 后退出容器，随后由 Docker 的 `restart: always` 或
   `restart: unless-stopped` 自动拉起全新容器，使全部 B 类配置生效。
2. `supervisorctl`：未运行在新镜像的容器 PID 1 模式下，但检测到 `supervisorctl`、
   Supervisor 配置及控制 socket 时，执行 `supervisorctl restart all`，只重启受管 Web 与
   Celery 进程而不停止容器。
3. 自定义执行器：可通过 `app.config['RESTART_EXECUTOR']` 注入无参可调用对象，并通过
   `app.config['RESTART_SCHEDULER']` 注入接收 `(executor, delay_seconds)` 的调度器（用于
   测试或特殊托管环境）；`app.config['RESTART_STRATEGY']` 可覆盖响应中的策略名。

若当前环境既不是容器内 `supervisord` PID 1，也没有可用的 Supervisor 控制通道，接口返回
HTTP `503`，不会执行任何可能使服务停机的动作：

```json
{
  "status": "error",
  "message": "当前运行环境不支持安全重启服务：未检测到容器内 supervisord 或可用的 supervisorctl 控制通道，请在宿主机或容器平台手动重启。"
}
```

调用方应预期连接短暂中断，并在请求成功后轮询 `GET /settings/config/`。前端会在约
`45` 秒后超时；修改 `flask.host` 或 `flask.port` 后原地址可能不可达，需要刷新或访问新
地址。修改管理员用户名、密码或 `flask.secret_key` 后需重新登录。

### 设置接口错误码

| HTTP 状态码 | 场景 |
| --- | --- |
| `400` | JSON 结构错误、字段校验失败、未知字段、连通性测试目标或连接参数非法、禁止清除必填凭据、备份文件名非法 |
| `403` | 跨源写请求、完整明文导出的管理员密码校验失败 |
| `404` | 备份不存在、设置页面 `section` 无效 |
| `500` | 配置文件 / 备份目录不可读写或热应用失败 |
| `503` | 当前运行环境不支持自动安全重启，或重启调度器不可用 |

## 已移除或合并的旧接口

| 旧接口 | 处理方式 |
| --- | --- |
| `GET /index/` | 移除，统一使用 `/` |
| `GET /monitor/` 页面 | 移除重复页面入口 |
| `GET /task_status/<task_id>` | 移除，未使用且不参与业务流程 |
| `POST /monitor/scan_folder_unconditionally/` | 合并到 `POST /monitor/scan/` 的 `force` 参数 |
| `PUT /files/update_mtime/` | 迁移为 `PUT /monitor/mtime/` |
| `GET /logs/get/`（SSE） | 替换为 `GET /logs/content/` JSON 增量接口 |
| 重复注册的 `GET /logs/` | 删除重复渲染视图，仅保留到 `/?page=logs` 的 `302` 兼容入口 |
| `GET /auth/logout/` 的重复重定向逻辑 | 统一清理会话并跳转登录页 |

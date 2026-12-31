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
| `GET` | `/?page=login` | 登录页的统一查询入口；保留 `/auth/login/` 兼容 |

三个工作台页面统一由 `GET /` 按 `page` 参数分发；未知 `page` 返回 `404`。`page=files` 的 `path` 参数可省略，默认 `/`，服务端会补全前导 `/`、合并多余斜杠并拒绝包含 `..` 的路径穿越请求（返回 `400`）。页面内部的面包屑和子目录链接同样使用 `/?page=files&path=...`，其中 `/` 编码为 `%2F`，中文、空格及特殊字符使用规范 URL 编码。

未登录访问工作台时，Flask-Login 仍按既有配置跳转到 `/auth/login/?next=...`；`GET /?page=login` 提供等价登录页展示入口，登录表单仍提交到 `POST /auth/login/`，登出仍使用 `/auth/logout/`。

旧页面路径 `/files/`、`/files/<path>/`、`/logs/` 返回 `302`，分别重定向到 `/?page=files`、`/?page=files&path=%2F<path>`、`/?page=logs`；旧入口 `/index/`、`/monitor/` 页面路由和重复的 `/auth/register` 代码已移除。`/monitor/list/`、`/monitor/dirs/`、`/logs/content/`、`/logs/download/` 等 JSON、轮询和附件接口仍保持原路径，不随页面 URL 变化。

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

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

### 读取增量内容

```http
GET /logs/content/
GET /logs/content/?offset=131072
```

返回：

```json
{
  "content": "纯文本日志片段",
  "next_offset": 132580,
  "reset": false
}
```

- 首次请求不传 `offset`，服务返回末尾最多 512 KB 内容，`reset` 为 `true`。
- 后续请求传上次返回的 `next_offset`，服务只返回新增字节。
- 文件被轮转或截断时，服务会自动回到末尾 512 KB，并将 `reset` 设为 `true`。
- 单次最多读取 1 MB，并在必要时截断到最后一个换行符。

页面使用 1.5 秒短轮询，不再依赖 SSE 或进程内全局游标。

### 下载日志

```http
GET /logs/download/
```

返回 `app.log` 附件；文件不存在时返回 `404`。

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

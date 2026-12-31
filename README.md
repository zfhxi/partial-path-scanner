# Partial Path Scanner

基于 CloudDrive2 / OpenList 文件变更事件与目录 `mtime` 缓存，对 Plex、Emby 媒体库执行**局部扫描**的轻量 Web 工具。

项目现已完成界面与后端重构：

- 侧边栏采用“凹槽跟随”交互，选中行白底与右侧内容区连成一体，切换时圆角凹槽平滑滑向新选项。
- 前端不再依赖 jQuery、Bootstrap、DataTables、Font Awesome，全部使用原生 HTML / CSS / JavaScript。
- 后端移除 CORS、Marshmallow、Flask-Redis、Flask-Bcrypt、PlexAPI、Requests、Flower 等冗余依赖，统一任务与接口入口。
- 运行日志改为按字节偏移增量读取，修复多客户端互相覆盖进度和日志不再继续滚动的问题。

详细变更见 [重构说明](docs/REFACTORING.md)，接口说明见 [API 文档](docs/API.md)。

## 功能特性

- **Webhook 实时处理**：接收 CloudDrive2 / OpenList 文件变更通知，过滤路径与扩展名后触发局部扫描。
- **定时目录监控**：为目录配置遍历间隔、随机偏移和黑名单，只扫描发生变化的子目录。
- **目录浏览**：查看云端目录、mtime 缓存状态，并直接提交扫描、监控或缓存任务。
- **媒体服务器支持**：Plex、Emby，以及生成 / 清理 `.strm` 的 EmbyStrm 模式。
- **路径映射**：将存储侧路径映射到媒体服务器容器内路径。
- **轻量前端**：无构建步骤、无第三方前端运行库，桌面端与窄屏均可用。
- **日志中心**：增量刷新、级别筛选、关键字筛选、自动滚动与下载。

## 工作流程

### 1. Webhook 实时监控

1. CloudDrive2 检测到文件变化，向 `/file_notify` 发送 JSON Webhook。
2. 服务按 `allowed_path_keywords` 和 `allowed_exts` 过滤事件。
3. 创建、删除、移动、重命名事件分别进入防抖队列，合并短时间内的连续变更。
4. 根据媒体服务器配置执行局部扫描；EmbyStrm 模式会先维护 `.strm` 文件。

### 2. 定时监控

1. 服务把监控目录及其子目录的 `mtime` 写入 Redis。
2. APScheduler 按配置间隔触发遍历，比较当前 `mtime` 与 Redis 缓存。
3. 只将发生变化的文件或目录交给媒体服务器扫描。
4. 扫描成功后更新对应目录的 `mtime` 缓存。

### 3. 手动操作

在“目录浏览”或“定时监控”页面，可以直接：

- 立即扫描指定路径；
- 把目录添加为监控项；
- 增量、全量或清空指定目录的 mtime 缓存。

## 快速开始

### 环境要求

- Python 3.12（Docker 镜像使用 `python:3.12-alpine`）
- Redis 7
- CloudDrive2 或 OpenList
- Plex / Emby（可选）

### Docker Compose

先复制配置文件：

```bash
mkdir -p config log
cp template/config.yaml config/config.yaml
```

按实际环境修改 `config/config.yaml`，尤其是：

- `flask.username` / `flask.password`
- `flask.secret_key`
- `databases.redis`
- `storage_providers`
- `media_servers`
- `flask.filechangehandler`

然后使用如下 `docker-compose.yaml`：

```yaml
services:
  partial-path-scanner:
    image: zfhxi/partialpathscanner:latest
    container_name: pp-scanner
    #network_mode: host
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
    #network_mode: host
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

启动后访问 `http://你的服务器IP:2024`。

> `config.yaml` 中的 Redis 密码需要与 Compose 中 `--requirepass` 保持一致。生产环境建议通过反向代理启用 HTTPS，并替换默认用户名、密码与 `secret_key`。

### 本地运行

```bash
python -m pip install -r requirements.txt
cp template/config.yaml config/config.yaml
# 编辑 config/config.yaml
python run.py
```

调试模式：

```bash
cp template/config.yaml config/config_dev.yaml
FLASK_DEBUG=1 python run.py
```

前端没有 npm 构建步骤，修改模板、CSS 或 JS 后重启服务即可。

## 配置说明

完整模板见 [`template/config.yaml`](template/config.yaml)。

| 配置段 | 作用 |
| --- | --- |
| `flask` | Web 监听地址、端口、管理员账号、会话密钥、调度器时区与默认间隔 |
| `flask.filechangehandler` | Webhook 允许的扩展名、路径关键词、防抖时间、跨设备同步 |
| `databases.redis` | mtime 缓存、Celery Broker / Result、限流存储 |
| `databases.sqlite` | 监控目录配置与管理员账号数据库 |
| `storage_providers` | 存储提供者，支持 `clouddrive2`、`openlist` |
| `media_servers.plex` | Plex 地址、Token、文件级扫描开关、路径映射 |
| `media_servers.emby` | Emby 地址、API Key、文件级扫描开关、路径映射 |
| `media_servers.embystrm` | EmbyStrm 地址、API Key、STRM 映射与清理策略 |

### 路径映射

`path_mapping.rules` 按“最长前缀优先匹配”的语义使用 `from` / `to` 将存储路径映射到媒体服务器路径。示例：

```yaml
path_mapping:
  enabled: true
  rules:
    - from: /115/Public
      to: /mnt/user/CloudDrive/115/Public
```

### EmbyStrm 示例

```yaml
root_mapping:
  - src: /115/Public
    dest: /mnt/user/00Media/STRM/115
    mount: /mnt/user/CloudDrive/115
```

对应关系：

- 云端路径：`/115/Public/电视/示例剧/Season 1/示例剧 - S01E01.mkv`
- 生成的 STRM：`/mnt/user/00Media/STRM/115/电视/示例剧/Season 1/示例剧 - S01E01.strm`
- STRM 文件内容：`/mnt/user/CloudDrive/115/电视/示例剧/Season 1/示例剧 - S01E01.mkv`

## CloudDrive2 Webhook

实时文件变更监听依赖 CloudDrive2 的 Webhook 能力。在 CloudDrive2 的 `config` 目录创建 `webhook.toml`：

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

> 115 网盘的部分跨设备操作不会产生完整变更事件，必要时仍需在 Web 界面手动扫描目录。请保持 CloudDrive2 版本不低于 V0.8.5，并在手机端开启“最近操作”记录。

## 反向代理

```nginx
location / {
    proxy_pass http://127.0.0.1:2024;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

日志接口已改为短轮询，不再需要单独代理 SSE 路径。

## 项目结构

```text
app/
├── __init__.py              # 应用工厂、扩展、Celery、启动任务
├── config.py                # YAML 配置加载
├── database.py              # User / MonitoredFolder 模型
├── extensions.py            # Redis、SQLAlchemy、调度器、限流等扩展
├── tasks.py                 # Celery 后台任务
├── models.py                # Flask-Login 用户包装
├── views/                   # 页面与 JSON API
├── utils/
│   ├── extra_extensions.py  # 存储客户端与文件变更处理器
│   ├── folder_monitor.py    # 扫描池、mtime 比较、调度任务
│   ├── scanner.py           # Plex / Emby / EmbyStrm 扫描器
│   ├── validation.py        # 请求参数校验
│   └── logger.py            # 标准库日志配置
├── templates/               # Jinja 模板与 SVG 图标
└── static/                  # 原生 CSS / JS，无第三方前端库
docs/
├── API.md                   # 接口文档
└── REFACTORING.md           # 重构说明
```

## 运维提示

- 日志文件位于 `log/app.log`，Celery 日志位于 `log/celery_task.log`，容器内由 logrotate 按大小轮转。
- 修改 `config.yaml` 后需要重启服务。
- 如果页面显示“未缓存”，表示 Redis 中还没有对应目录的 mtime 记录，可执行一次增量或全量 mtime 更新。
- 如果媒体服务器扫描失败，先检查 `path_mapping` 是否映射为媒体服务器容器内可见路径。
- 单元测试尚未在仓库内建立；当前验证方式为 Python 编译检查、JS 语法检查和 Flask 测试客户端冒烟流程。

## 安全建议

- 修改默认管理员用户名、密码和 `secret_key`。
- 不要将 Web UI 直接暴露在公网，建议放在带 HTTPS 和访问控制的反向代理后。
- Webhook 端点按来源 IP 限流；当前项目未内置 Webhook 签名校验。
- `RATELIMIT_STORAGE_URI` 默认使用项目 Redis，可在测试环境通过环境变量设为 `memory://`。

## 致谢

- [HuTa0kj/flask-template](https://github.com/HuTa0kj/flask-template)
- [tanlidoushen/CloudDriveAlistEmbyScripts](https://github.com/tanlidoushen/CloudDriveAlistEmbyScripts)
- [python-clouddrive-client](https://github.com/ChenyangGao/web-mount-packs/tree/main/python-clouddrive-client)

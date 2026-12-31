# 重构说明

## 背景与目标

本次重构围绕三个目标展开：

1. 按“凹槽跟随”视觉方案重做界面：选中行的白色背景与右侧内容区连成一体，切换导航时圆角凹槽滑向新选项。
2. 精简后端：删除重复路由、无调用接口、进程内全局状态和不再需要的依赖；修复影响可靠性、并发和扫描效率的问题。
3. 重整文档：让部署、配置、接口和重构决策都有明确入口。

重构前项目是一个基于 Bootstrap 5、jQuery、DataTables、Font Awesome 的 Flask 单体应用；后端同时承担页面渲染、JSON 接口、Webhook、APScheduler 调度和 Celery 任务投递。

## 总体结果

- 前端第三方运行库清零，页面只加载项目自己的 CSS 与 JavaScript。
- 静态资源文件内容总量从约 **4.49 MB** 降到约 **71 KB**（不含模板和图片）。
- 直接依赖从 22 项精简到 15 项：移除 10 个库，新增 `PyYAML`、`redis` 两个替代实现并显式固定 `kombu`，同时停止运行无实际任务的 Celery Beat 与 Flower 进程。
- 监控、文件浏览、日志与系统设置四个主页面统一为同一视觉和交互体系。
- 所有重复接口已合并或删除，接口行为记录在 [API.md](API.md)。
- 后端通过 Python 编译检查、JavaScript 语法检查和 Flask 测试客户端冒烟测试。

## 一、界面重构

### 1. 视觉系统

参考图的核心特征被拆解为以下元素：

- 深翡翠绿圆角侧边栏，带轻微渐变、斜向纹理和高光；
- 侧边栏中的导航项使用半透明圆角容器；
- 选中项为白色，左侧保留全胶囊圆角，右侧精确止于侧边栏边界并与内容区同底色相连；
- 选中项右侧带绿色状态圆点；
- 内容区使用暖白 / 浅灰绿表面、细边框和大圆角卡片；
- 标题、统计卡片、表格、弹窗、按钮、状态徽标保持同一套颜色和圆角语言。

颜色、阴影、圆角、字体和间距统一收敛到 `app/static/css/style.css` 顶部的 CSS 变量中。

### 2. 凹槽跟随实现

实现分为三层：

1. **HTML 结构**：`sidebar.html` 在导航列表内放置一个独立的 `.nav-notch` 指示层，它不绑定任何具体链接，只负责表现当前选中行。
2. **CSS 造型**：
   - `.nav-notch`、伪元素和 `.main-panel` 统一使用 `--content-bg`，避免选中态与内容区产生色差；
   - 左侧使用全胶囊圆角，右侧精确止于侧边栏边界，不再向内容区伸出矩形尾巴；
   - `::before` / `::after` 使用 `radial-gradient` 生成半径 `20px` 的上下内凹圆弧，圆内透明露出侧边栏渐变与斜纹，圆外填充内容区底色；
   - 侧边栏移除右边框并将阴影收敛到左下方，同时通过 1px 叠压隐藏内容面板左边框，确保选中态与右侧表面无缝衔接。
3. **JavaScript 动效**：
   - 页面加载时根据当前激活项计算 `top` 和 `height`；
   - 主菜单、目录面包屑、子目录链接和刷新按钮通过原生 PJAX 局部替换 `.main-panel`，侧边栏、凹槽、Toast 和 SVG Sprite 保持常驻；
   - 点击新导航项时，先在同一 DOM 内更新激活态，再通过 `transform` / `height` 过渡把凹槽滑到新选项，随后异步加载目标页面；
   - 使用 `AbortController` 丢弃过期的并发响应，并以 `response.url` 写入 `history.pushState`，同时支持 `popstate` 前进 / 后退和登录过期整页兜底；
   - 四个工作台页面统一使用 `/?page=monitor`、`/?page=files`、`/?page=logs`、`/?page=settings`；目录页通过 `path` 查询参数区分层级，设置页通过 `section` 区分分组。PJAX 的同页判断、历史记录、侧边栏高亮与 `popstate` 均同时比较 `pathname` 和 `search`，因此同一 `/` 路径下的不同 `page` / `path` / `section` 仍能正确局部切换并重置分页；
   - 页面脚本通过 `App.registerPage(name, { mount, unmount })` 管理轮询、请求、监听器和弹窗生命周期；
   - 支持 `prefers-reduced-motion`，减少动效偏好用户会关闭过渡动画；
   - 窗口尺寸变化时重新测量，窄屏下退化为普通白色胶囊选中态。

### 3. 页面重写

#### 定时监控

- 由服务端 DataTables 改为原生 JS 拉取 `/monitor/list/` 并渲染。
- 新增统计卡片、搜索筛选、状态开关、空状态、加载状态和错误状态。
- 添加 / 编辑共用同一个 `<dialog>` 表单，删除、扫描、启停均使用统一确认弹窗与 Toast 提示；监控目录输入框只读，点击或按 `Enter` / `Space` 后打开独立的二级云端目录选择对话框，主表单中的别名、间隔、黑名单等字段不会因二级弹窗取消或关闭而丢失；
- 表格使用固定高度的垂直滚动区、吸顶表头和固定列宽，长路径、黑名单与时间文本以省略号展示并保留 `title`；分页支持 `10 / 20 / 50 / 全部`，默认 `10`，偏好保存到 `pps.monitor.pageSize`。

#### 目录浏览

- 保留服务端首屏渲染，避免目录较大时等待额外 JSON 请求。
- 新增路径面包屑、统计卡片、客户端筛选、状态徽标与图标按钮。
- 添加监控、更新 mtime 使用统一弹窗组件。
- 修复原页面所有操作按钮依赖全局 jQuery 和 DataTables 初始化的问题。
- 表格拆分为序号、名称、修改时间、缓存 mtime、状态、操作六列，使用固定高度滚动区、吸顶表头与紧凑列宽，长名称保留完整 `title`；分页支持 `10 / 50 / 100 / 全部`，默认 `10`，偏好保存到 `pps.files.pageSize`。
- 目录筛选会基于过滤结果重置到第 1 页；PJAX 切入新目录时重置页码但保留每页数量偏好，首次挂载前通过 `data-pagination-pending` 避免全部行闪现。

#### 运行日志

- 日志持久化与查询升级为日志系统 v2：独立的 SQLite WAL 环形库、结构化筛选 API 与
  2 秒增量短轮询，不再依赖 SSE、全局行号或单个文本文件的字节偏移。
- 日志台支持级别、来源、时间范围、模块与关键词组合筛选，支持向前翻历史、暂停 / 恢复追踪、
  未读提示、按当前来源清空、异常堆栈展开、复制和文本 / JSONL 下载。
- 所有日志字段均通过 `textContent` 写入，不再由后端拼接 HTML 字符串，避免日志内容被当作
  HTML 解析。

#### 系统设置

- 侧边栏新增「系统设置」树状折叠子菜单，展开后提供基础与安全、调度与 Webhook、存储与数据库、
  媒体服务、备份与恢复五个入口；服务端首屏和 PJAX 切换都会同步展开态与当前子项高亮。
- 设置页覆盖 64 个受管字段，敏感凭据输入框永不渲染已有值；桌面端使用卡片内滚动与固定操作栏，
  窄屏改用横向分组标签并隐藏侧栏树。
- 保存支持字段级错误、未保存状态、热生效 / 待重启提示、恢复默认差异预览、版本备份和带管理员
  密码校验的明文导出。

#### 登录页

- 改为品牌说明区 + 登录卡片的分栏布局；
- 复用统一表单、按钮、消息提示与移动端响应式样式。

### 4. 前端依赖清理

| 原资源 | 处理 | 原因 |
| --- | --- | --- |
| jQuery 3.2.1 | 删除 | 页面逻辑量小，原生 Fetch / DOM API 足够 |
| Bootstrap CSS / JS | 删除 | 仅使用少量布局与弹窗能力，自定义设计系统更轻且更贴近参考图 |
| DataTables | 删除 | 监控页为单接口列表，文件页为服务端渲染，不需要表格框架 |
| Popper | 删除 | 随 Bootstrap 一起移除 |
| Font Awesome | 删除 | 改为内联 SVG Symbol，无字体下载与图标闪烁 |
| Bootstrap Icons | 删除 | 同上 |

所有图标集中在 `app/templates/icons.html`，页面按需通过 `<use href="#icon-...">` 引用。

## 二、后端重构

### 1. 扩展与依赖

| 原依赖 / 组件 | 重构后 | 说明 |
| --- | --- | --- |
| `setuptools` | 删除 | 项目没有运行时构建步骤，不再直接依赖 |
| `Flask-CORS` | 删除 | UI 与 API 同源；Webhook 是服务端到服务端请求，不需要浏览器 CORS |
| `Flask-Redis` | 直接使用 `redis-py` | 原封装长期缺少维护；`RedisStore` 只保留初始化与属性代理 |
| `Marshmallow` | 纯 Python 校验模块 | 仅 5 个小型请求体，移除 Schema / Field 抽象后更直接 |
| `Flask-Bcrypt` | Werkzeug 密码哈希 | Werkzeug 随 Flask 安装，默认使用 scrypt，减少二进制依赖 |
| `PlexAPI` | `urllib3` + `ElementTree` | 仅需读取媒体库列表和刷新路径两个 Plex HTTP 接口 |
| `Requests` | `urllib3` | Emby 与跨设备同步只做简单 JSON 请求 |
| `ruamel.yaml` | `PyYAML` | 配置写回改为结构化序列化，不保留 YAML 注释；写入前校验并通过原子替换落盘 |
| `coloredlogs` | 标准库 `logging` | 去掉第三方日志格式化依赖，并修复重复添加 Handler 的问题 |
| `Flower` | 删除 | Web 端不再提供 Flower 入口；容器内停止额外运行 Flower 进程 |
| `Celery Beat` 进程 | 删除 | 项目没有 `beat_schedule`，周期任务由 APScheduler 承担 |
| `Supervisor 4.2.5` | 升级到 `4.3.0` | `4.3.0` 在 Python 3.8+ 使用标准库 `importlib`，不再需要 `pkg_resources` / `setuptools` |
| `Kombu` | 固定到 `5.4.2` | 新版 `Kombu 5.7.0` 要求 `redis-py >= 6.1`，与 `Celery 5.4.0` 的 Redis 5.x 支持范围冲突 |

保留的核心依赖：Flask、Flask-Login、Flask-SQLAlchemy、Flask-APScheduler、Flask-Limiter、Celery、gevent、redis、urllib3、PyYAML、pypinyin、python-clouddrive2、python-openlist、supervisor。

### 2. 路由与蓝图收拢

- `monitor.py` 只保留监控目录 CRUD、扫描和 mtime 任务接口，不再重复渲染首页。
- `index.py` 负责 `GET /?page=...` 的页面分发与 `/file_notify` Webhook；未知 `page` 返回 `404`，登录页保留 `/auth/login/` 并额外支持 `/?page=login`。
- `files.py` 提供可复用的目录渲染函数，负责目录浏览与旧 `/files/...` 到查询 URL 的 `302` 兼容重定向；mtime 任务入口迁入 `monitor.py`。
- `logs.py` 保留增量读取和下载接口，旧 `/logs/` 页面入口重定向到 `/?page=logs`。
- `settings.py` 提供系统设置页面与配置、恢复默认、备份、导出 API；`/settings/` 以 `302`
  兼容跳转到 `/?page=settings&section=general`。
- 删除 `/task_status/<task_id>`、`/index/`、重复的 `/logs/` 渲染视图、`/monitor/` 页面入口和 `/monitor/scan_folder_unconditionally/`；旧 `/logs/` 仅保留到 `/?page=logs` 的 `302` 兼容入口。
- 立即扫描统一为 `POST /monitor/scan/`，通过 `force` 区分“提前触发定时任务”和“直接扫描任意路径”。

完整接口表见 [API.md](API.md)。

### 3. 性能与资源占用

#### 文件浏览：消除 N+1 网络与 Redis 调用

重构前每个目录条目都会：

1. 调用一次 `storage_client.is_dir()`；
2. 调用一次 `storage_client.get_mtime()`；
3. 调用一次 `redis_db.get()`。

重构后：

- 直接使用 `listdir_attr()` 已返回的目录类型与 `mtime` 元数据；
- 只有元数据缺失时才回退到远程查询；
- 使用一次 `redis_db.mget(paths)` 批量读取 mtime 缓存。

目录条目较多时，远程请求次数从约 `2N + N` 次降为 1 次目录查询 + 1 次 Redis 批量查询。

#### Plex / Emby 请求

- 移除 PlexAPI 的完整对象模型初始化；
- Plex 媒体库只在首次扫描时通过 XML 解析，失败时按需重载；
- 移除扫描请求后的固定 `sleep(1)`，避免多目录扫描被人为串行拖慢；
- Emby 扫描判断改为接受任意 2xx 状态。

#### 静态资源与前端运行开销

- 删除约 4.5 MB 的第三方 JS / CSS / 字体；
- 页面不再执行 jQuery、DataTables 初始化；
- 日志页面改为 2 秒一次的轻量 JSON 轮询，按数据库自增 ID 增量拉取新记录；
- 服务端启用 `gevent.monkey.patch_all()` 后再启动 WSGI，避免阻塞 I/O 拖住协程。

### 4. 可靠性与正确性修复

| 问题 | 修复 |
| --- | --- |
| 日志 SSE 使用进程内全局 `global_line_number`，多客户端互相覆盖，而且读取一次后连接不再持续输出新行 | 改为 SQLite WAL 环形库，以记录 ID 作为 `before_id` / `after_id` 游标，多客户端互不干扰 |
| 日志由后端拼接 HTML，存在转义风险 | API 只返回纯文本，前端用 `textContent` 渲染 |
| 文件变更处理器先执行回调再清空队列，回调期间的新事件会丢失 | 加锁复制并清空队列，再在锁外执行回调 |
| Webhook 回调闭包延迟读取 Flask `current_app`，定时线程中会失去应用上下文 | 在请求上下文内提前捕获媒体服务器配置 |
| 创建类 Webhook 只读取 `destination_file`，字段为空时事件会被静默丢弃 | 优先使用 CloudDrive 提供的 `source_file`，缺失时再回退到目标路径 |
| 路径映射按配置顺序返回第一个匹配，与“最长前缀优先”的文档语义不一致 | 按完整路径段匹配，并选择最长的 `source` 前缀 |
| `find_updated_folders()` 用浮点数与字符串比较根目录 mtime，可能每次都被判定为变化 | 统一转为浮点数，并单独处理首次缓存缺失 |
| `ScanningPool4DeletedPaths` 从错误层级读取 `strm` 扩展名配置 | 改为读取 `media_servers.embystrm.strm` 对应的实际配置层级 |
| StrmProcessor 强制把文件包装成 `CloudDrivePath`，不利于 OpenList 兼容 | 直接使用两个存储库 `walk_attr()` 返回的 `path` 字段 |
| StrmProcessor 删除不存在的 `.strm` 时可能抛出异常 | 删除前检查文件是否存在 |
| 文件扩展名过滤大小写不一致 | 统一转为小写比较 |
| 每次启动都删除全部用户再重新创建，数据库写入与哈希开销固定发生 | 改为同步配置管理员：只清理多余用户，密码变化时才重新哈希 |
| 旧数据库中的 bcrypt 密码哈希无法直接被 Werkzeug 验证 | `check_password()` 捕获格式不兼容并返回 `False`，启动时自动迁移为新的 scrypt 哈希 |
| `/logs/` 路由重复注册 | 删除重复渲染视图，仅保留旧入口到 `/?page=logs` 的 `302` 兼容重定向 |
| APScheduler 自带 HTTP 管理接口由配置开启但业务未使用 | 固定关闭 `SCHEDULER_API_ENABLED`，避免额外暴露面 |
| CORS 对所有接口放开 | 删除 CORS 扩展，保持同源访问 |
| 日志 Logger 每次调用都重复添加 Handler，且文本文件轮转与多进程写入难以并发 | 改为根 Logger 一次配置，`SQLiteLogHandler` 以原生后台线程批量写入并自动去重 |
| Celery mtime 清空按字符串前缀删除，可能误删相似目录 | 仅删除目录本身或以“目录/”开头的键 |

### 5. 调度与任务模型

- APScheduler 仍负责定时监控任务，任务 ID 为目录路径，创建时使用 `replace_existing=True`。
- Celery 只负责 mtime 更新、mtime 清空、手动扫描和跨设备同步。
- `Celery Beat` 没有配置任何周期任务，因此不再启动。
- Celery Worker 不再启动 APScheduler 或执行启动期扫描，避免与 Web 进程重复调度。
- 监控目录启用 / 暂停、重命名、删除时，数据库与 APScheduler Job 同步更新。
- 监控页“立即扫描”会优先提前触发已启用的调度任务；目录未启用时自动退化为手动扫描，不再要求前端二次确认并调用额外接口。

### 6. 日志系统 v2

- **SQLite WAL 环形存储**：应用与 Celery 的结构化日志统一写入独立数据库
  `log/logs.db`；WAL 模式支持多进程并发追加，数据库按时间和容量自动环形裁剪，并在清空或
  大量回收后执行 checkpoint / `VACUUM` 释放空间。
- **异步批量写入**：`SQLiteLogHandler` 使用有界队列、批量提交和独立原生 OS 线程刷盘；
  gevent 环境下仍使用未经 monkey patch 的线程与锁原语，避免 SQLite 操作阻塞事件循环。
- **默认预算**：老部署缺少 `logging` 配置节时自动采用 `INFO`、保留 7 天、最多 20,000 条、
  主库与 WAL 合计 10 MiB 软上限；`LOG_LEVEL`、`LOG_RETENTION_DAYS`、
  `LOG_MAX_ENTRIES`、`LOG_MAX_DB_MB` 可覆盖配置文件。
- **结构化日志台**：前端按级别、来源、模块、关键词与时间窗口组合筛选，以 `after_id`
  增量追踪、`before_id` 向前翻页，并提供空间与级别概览、异常堆栈、复制、按来源清空和
  text / jsonl 流式下载。

### 7. 系统设置与配置服务

- `ConfigService` 以默认配置和磁盘 YAML 深度合并出完整快照，保留未知 / 遗留键，并把 8 项
  敏感凭据分为 C 类：读取与保存响应统一返回空字符串，仅通过 `secrets_status` 报告是否已配置；
  恢复默认和回滚校验同样保护凭据及管理员用户名。
- 保存按生效边界分类：媒体服务、日志、默认调度间隔和文件变更处理器等 A 类字段立即热应用；
  监听地址、凭据、数据库、存储提供者、时区与跨设备同步等 B 类字段记录在
  `pending_restart_fields`，重启容器后生效。
- `POST /settings/restart/` 在返回浏览器响应前刷新 SQLite 日志队列，并通过独立原生 OS
  线程延迟约 `0.8` 秒执行重启，兼容 gevent 且避免响应尚未送达就断开连接。镜像
  `entrypoint` 使用 `exec` 启动 `supervisord`，容器内优先向 PID 1 发送 `SIGTERM`，由
  Docker 的 `restart: unless-stopped` 拉起全新容器；未满足该条件时安全回退到
  `supervisorctl restart all`。未检测到任何受支持托管方式时返回 `503`，不会盲目停机。
  可通过 `RESTART_EXECUTOR` / `RESTART_SCHEDULER` 注入测试执行器与调度器。
- 设置页操作区在「恢复默认」左侧提供「重启服务」按钮，存在待重启字段时显示醒目标识；
  点击后二次确认并提醒未保存改动不会被自动保存。重启期间禁用按钮并轮询
  `GET /settings/config/`，忽略短暂的网络错误与 `502` / `503` / `504`；恢复后刷新快照并
  提示成功，跳转登录页时提示重新登录，超过约 `45` 秒则提示检查监听地址或端口变更。
- 每次保存、恢复默认或回滚前在配置目录的 `backups/` 中创建 `0600` 自动备份，目录权限为
  `0700`；配置通过同目录临时文件、`fsync` 与 `os.replace` 原子写入。自动备份只保留最近
  20 份，手动备份不参与淘汰。
- 脱敏导出将 8 项凭据替换为 `<REDACTED>`；完整导出要求再次校验当前管理员密码。两类下载均设置
  `Cache-Control: no-store`，写接口校验同源 `Origin` / `Referer`，并兼容经反向代理终止 HTTPS
  时的 `X-Forwarded-Proto`。

## 三、文档重构

- `README.md`：重写为项目入口，覆盖功能、工作流、Docker Compose、配置、Webhook、EmbyStrm、反向代理、项目结构与运维。
- `docs/API.md`：列出页面、监控 API、日志 API、Webhook 字段、响应格式与旧接口迁移关系。
- `docs/REFACTORING.md`：记录本次 UI 方案、依赖替换、性能优化、缺陷修复和兼容性变化。

## 四、兼容性与迁移

### 配置兼容

- `template/config.yaml` 仍是推荐配置模板。
- `flask.scheduler.api_enabled` 已不再使用；即使旧配置保留该字段，后端也会固定关闭调度器 HTTP API。
- 文件变更处理器缺失时使用安全默认值：空扩展名、空路径关键词、10 秒防抖、关闭跨设备同步。
- 旧 Redis 配置中的 `pool_enabled` 继续生效，用于控制 Redis 连接池最大连接数。
- 可通过环境变量 `RATELIMIT_STORAGE_URI` 覆盖限流存储；默认使用项目 Redis。

### 接口兼容

这是一次有意的破坏性整理，Web UI 已同步更新。外部脚本若直接调用旧接口，需要按下表迁移：

| 旧接口 | 新接口 |
| --- | --- |
| `POST /monitor/scan_folder_unconditionally/` | `POST /monitor/scan/`，传 `force: true` |
| `PUT /files/update_mtime/` | `PUT /monitor/mtime/` |
| `GET /logs/get/` | `GET /logs/content/?offset=<next_offset>` |
| `GET /index/` | `GET /` |
| `GET /task_status/<task_id>` | 无替代接口，任务状态以日志与 Celery 结果后端为准 |

### 部署兼容

- 不再需要 `FLOWER_*` 环境变量。
- 容器只启动 Web 进程和 Celery Worker 两个应用进程，另由 Supervisor 管理。
- `entrypoint` 改为 POSIX `/bin/sh` 可执行脚本，移除对 Alpine 中不存在的 Bash 的依赖；
  最终通过 `exec` 启动 `supervisord`，使其作为 PID 1 接收容器 `SIGTERM` 并优雅停止全部
  子进程。
- 运行日志改为 `/app/log/logs.db`（SQLite WAL）；旧 `log/app.log`、`log/celery_task.log`
  不再作为结构化日志数据源，可在确认不再需要后单独归档清理。

## 五、验证

本次重构执行了以下检查：

1. `python -m compileall -q app run.py tests`：全部 Python 文件通过语法编译。
2. `node --check app/static/js/*.js`：全部前端脚本通过语法检查。
3. `python -m unittest discover -s tests -t . -v`：Python 单元与 Flask 集成测试全量通过；
   宿主机另外执行设置、日志、PJAX、表格分页四套 Node 运行时测试。
4. 隔离 Flask 测试客户端冒烟流程（使用临时配置、临时 SQLite 与备份目录）：
   - 登录后五个设置分组与旧入口跳转、非法分组处理正确；
   - 配置读取不回显 8 项敏感凭据，保存验证热生效、待重启、未知键保留与备份权限；
   - 恢复默认、手动备份 / 回滚 / 删除、脱敏导出和密码校验完整导出端到端通过；
   - 监控、目录浏览、日志与既有接口回归继续通过。
5. 模板和静态资源检查：
   - 页面不再引用 jQuery、Bootstrap、DataTables、Font Awesome；
   - 所有图标来自内联 SVG Symbol；
   - 静态资源目录只剩项目自己的 CSS / JS。

仓库现包含 Python 单元 / Flask 集成测试与 Node 运行时测试，均随本次改动保留。

## 六、后续建议

- 为 Webhook 增加可选签名校验和来源 IP 白名单。
- 将配置加载错误改为带字段路径的启动校验，尽早提示缺失项。
- 如果目录规模继续增长，可将 `/monitor/list/` 的分页或搜索下推到服务端。
- 在真实 Plex / Emby / CloudDrive2 环境中补充一次端到端扫描回归测试。

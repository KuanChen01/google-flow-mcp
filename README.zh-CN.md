# Google Flow MCP

[English](README.md) · 简体中文

通过 MCP 客户端管理 [Google Flow](https://flow.google.com/) 项目、生成图片和视频，并把结果下载到本机。这是一个非官方的本地 **stdio** 服务，整体架构**优先适配 [ego lite](https://lite.ego.app/) 浏览器**：检测到 `ego-browser` 时默认以 Ego 原生 TaskSpace 模式接入（复用已导入/已登录的 Ego 配置、原生下载/上传/人机交接）；未安装 Ego 时自动回退到 Playwright + CDP 模式（可执行文件同样按 `ego.exe` -> Chrome -> Edge 优先）。无需 API 密钥。

> [!IMPORTANT]
> 正式生成可能消耗账号点数，建议先用 `dryRun: true` 预览。工具可以上传本地文件、写入下载目录和永久删除项目，请只接入可信的客户端。

## 快速开始

准备好 Node.js 和 npm（推荐 Node.js 22 或 24）、本机安装的 **ego lite**（推荐，优先自动适配）或 Chrome/Edge、图形桌面环境，以及能访问 Flow 的 Google 账号。启动时优先使用 Ego 原生模式（`ego-browser` TaskSpace），若未检测到 `ego-browser` 则自动回退到 CDP 模式（优先 `ego.exe` -> Chrome -> Edge）。

### 1. 在仓库根目录构建

```sh
npm ci
npm run build
node -p "require('node:path').resolve('dist/index.js')"
```

最后一条命令会打印客户端需要的入口文件绝对路径。

### 2. 配置 MCP 客户端

如果你使用 Antigravity 或其他支持 `mcpServers` 的客户端，把下方的 `googleFlow` 条目合并到现有配置中。将示例路径替换为上一步的输出。Windows 下可以写成 `C:/projects/google-flow-mcp/dist/index.js`，也可以在 JSON 中将反斜杠写成 `\\`。

```json
{
  "mcpServers": {
    "googleFlow": {
      "command": "node",
      "args": ["/absolute/path/to/google-flow-mcp/dist/index.js"]
    }
  }
}
```

重启客户端，它会通过 stdio 启动服务。如果客户端找不到 `node`，运行 `node -p "process.execPath"`，把输出的完整路径填入 `command`。

### 3. 验证连接

第一次可以直接把下面这段话发给客户端，先确认账号和项目。

> 调用 `flow_connect`，再用 `flow_status` 检查登录状态。如果账号已就绪，用 `flow_list_projects` 列出项目名称和 ID。暂时不要提交生成任务。

`flow_connect` 会优先连接（默认 `launch: true`，未运行时自动拉起）**ego lite** 并创建/复用专用 TaskSpace（默认 `"Google Flow"`，直接复用 Ego 的默认配置；也支持传入 `spaceName`、`backend`，或在新建 TaskSpace 时指定 `profile`），或在回退模式下连接/启动 CDP 浏览器（`ego.exe` -> Chrome -> Edge）。若 `health.state` 为 `needs_login` 或 `needs_human_verification`，Ego 原生模式会自动调用 `handOff` 将任务空间控制权交还给用户；在窗口里完成登录或验证后，再次调用 `flow_status` 或 `flow_connect` 确认 `health.state` 为 `ready`。短暂空闲后（默认 30 秒）或 `watch-job` 退出时，Ego 模式会自动释放“运行中”状态并归还为普通用户态（同时保留热标签页），因此常规操作无需调用 `flow_finish`。

## 从预览到下载

从项目列表选一个 `projectId` 交给 `flow_open_project`，或用 `flow_create_project` 新建项目。打开项目后，用 `flow_list_options` 查看当前账号可用的模型、尺寸和参数。

**预览图片。** 在已打开的项目中，给 `flow_generate_image` 传入以下参数。

```json
{
  "prompt": "日出时分，一艘蓝色小渔船停在平静的湖面上，水彩纸纹理清晰可见。",
  "count": 1,
  "dryRun": true,
  "dryRunScreenshot": false,
  "autoDownload": true
}
```

预览会返回 `submitted: false`。如果页面显示点数估算，还会返回 `estimatedCredits`。**预览会替换当前草稿，也可能上传指定的参考文件**，请先保存未完成的内容。预览默认会截图，示例中已关闭。

**正式提交一次。** 确认愿意消耗点数后，把 `dryRun` 改为 `false` 再调用。图片和视频工具默认使用 `waitForCompletion: false`，提交后返回 `jobId`、`jobFile`、`watchCommand` 和 `nextAction`。

**执行返回的 `watchCommand`。** 可以在本机终端执行，也可以让有终端权限的客户端在后台运行。服务不会自动启动监听进程。在仓库根目录也可以用下面的命令，将路径替换为返回的 `jobFile`。

```sh
node dist/scripts/watch-job.js --job "/absolute/path/to/job.json"
```

监听程序每 3 秒检查一次新增素材，在两次检查之间释放浏览器共享锁。进度写入标准错误，最终 JSON 写入标准输出：单任务模式在顶层返回 `completed`、`downloads`、`skippedDuplicates` 和 `downloadErrors`；多任务模式（重复传多个 `--job`）则在顶层返回 `completed`、`totalJobs`、`completedJobs` 和 `failedJobs`，各任务明细位于 `jobs[]` 中。自动下载默认关闭，示例通过 `autoDownload` 开启。指定 `outputDir` 也会启用下载。

- **等待时长**　异步监听图片默认等 360 秒，视频等 600 秒。客户端没有终端权限时，可设置 `waitForCompletion: true` 在 MCP 调用内同步等待，图片默认 180 秒，视频默认 300 秒。两种模式都可用 `timeoutSeconds` 调整。
- **等待超时**　先查看 Flow 中的任务状态，避免重复提交。给原监听命令追加 `--timeout 900` 即可继续跟踪同一个任务。
- **并发任务与批量监听**　支持在同一项目内连续并发提交多个不同 prompt 的 `flow_generate_image` / `flow_generate_video`（`waitForCompletion: false`）。每次提交都会在项目任务队列（`jobs/queue-<projectId>.json`）中自动分配波次槽位 / 追踪 ID，各任务完成后只会认领并下载属于自己的素材到各自的 `outputDir`，无需等待同批其他较慢任务。批量监听时建议将多个任务交给同一个监听进程（`node dist/scripts/watch-job.js --job "<job1>" --job "<job2>" ...`），减少浏览器锁竞争与额外 worker 开销；并行跑多个 `watch-job` 进程也会通过共享队列协调认领。批量生成期间请避免在浏览器内手动删除生成中卡片或穿插手动生成。
- **下载去重、自动重试、文件名清洗与耗时埋点**　`watch-job` 默认开启基于项目账本（`jobs/downloaded-<projectId>.json`）的下载去重（可用 `--dedupe` / `--no-dedupe` 控制，跳过的重复项记录在 `skippedDuplicates`），并对偶发的下载事件超时或菜单瞬时失败默认自动重试 2 次（可用 `--download-retries` / `--download-timeout` 调整；`flow_download_asset` 默认重试 1 次）。所有下载入口都会自动清洗截断省略号 `…`、非法路径字符、不可见/控制字符及 Windows 保留文件名，并在 stderr（`settle` / `open` / `trig` / `wait` / `save`）与 JSON（`timings` / `downloads[].timings`）中输出分阶段耗时。

**预览视频。** 将以下参数传给 `flow_generate_video`。需要首尾帧时，用 `mode: "frames"` 搭配 `startFrameFile`、`startFrameAssetTitle`、`endFrameFile` 或 `endFrameAssetTitle`（传入任一首尾帧参数会自动选择 `"frames"` 模式）。使用参考素材时，用 `mode: "ingredients"` 搭配 `referenceFiles` 或 `referenceAssetTitles`。

```json
{
  "prompt": "小船缓缓漂过湖面，镜头固定。",
  "mode": "ingredients",
  "aspectRatio": "16:9",
  "count": 1,
  "dryRun": true
}
```

## MCP 工具

| 用途 | 工具 |
| --- | --- |
| 连接、检查账号与结束空间 | `flow_connect`、`flow_status`（在项目内传入 `includeCredits: true` 可查询剩余点数）、`flow_finish` |
| 查找和打开项目 | `flow_list_projects`、`flow_open_project` |
| 新建、重命名或永久删除项目 | `flow_create_project`、`flow_rename_project`、`flow_delete_project` |
| 查询选项和生成媒体 | `flow_list_options`、`flow_generate_image`、`flow_generate_video` |
| 查看、上传和下载素材 | `flow_list_assets`、`flow_upload_media`、`flow_download_asset` |
| 将素材移入项目回收站 | `flow_delete_asset` |
| 管理集合 | `flow_list_collections`、`flow_create_collection`、`flow_add_to_collection` |
| 截取当前页面 | `flow_screenshot` |

删除前建议核对并指定准确的 `projectId` 或 `mediaId`。上传和下载请使用绝对路径。可选的下载画质取决于素材和账号权限。Ego 原生模式下常规会话会在空闲时自动释放，仅在明确需要关闭 Flow TaskSpace（默认 `keepTabs: false`）或立即退出“运行中”状态并保留热标签页（`keepTabs: true`）时再调用 `flow_finish`（CDP 模式下仅断开连接）。

## 环境变量

可以直接为服务进程设置环境变量，或在客户端配置的 `args` 同级添加 `env` 对象。服务不会自动读取 `.env` 文件。Windows 下默认数据目录为 `%LOCALAPPDATA%\google-flow-mcp`，没有设置 `LOCALAPPDATA` 时使用 `~/.local/share/google-flow-mcp`。

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `FLOW_BROWSER_BACKEND` / `FLOW_BACKEND` | `auto` | 后端选择：`auto`（优先 Ego 原生，除非显式设置了非 Ego 的 `FLOW_BROWSER_PATH`/`FLOW_CHROME_PATH`；缺失时回退 CDP）、`ego` 或 `cdp` |
| `FLOW_EGO_SPACE` | `Google Flow` | Ego 原生模式下使用的专用 TaskSpace 名称 |
| `FLOW_EGO_PROFILE` | Ego 默认配置 | 创建 TaskSpace 时使用的 Ego 配置文件 ID（如 `Profile 2`）或名称 |
| `FLOW_EGO_BROWSER_PATH` | 自动检测 | `ego-browser` CLI 可执行文件路径 |
| `FLOW_EGO_APP_PATH` | 自动检测 | 自动拉起 `ego lite` 时使用的 `ego.exe` / 应用路径 |
| `FLOW_EGO_SERVER_NAME` | 未设置（CDP 模式的 `ego.exe` 默认 `flow-cdp-<port>`） | 多实例场景下的 `--ego-server-name` 参数，或用于隔离 CDP 模式启动的 `ego.exe` |
| `FLOW_EGO_AUTO_HANDOFF` | `true` | 遇到登录或人机验证时自动 `task.handOff()` 移交控制权 |
| `FLOW_EGO_IDLE_RELEASE_SECONDS` | `30` | 空闲多少秒后自动退出 Ego 蓝框“运行中”状态并归还为普通 Space（保留热页面，下次毫秒级接管；设 `0` 或 `off` 可关闭） |
| `FLOW_BROWSER_PATH` / `FLOW_CHROME_PATH` | 自动检测（`ego.exe` -> Chrome -> Edge） | CDP 回退模式和无头测试使用的浏览器路径（`auto` 模式下若显式指向 Chrome/Edge 等非 Ego 浏览器，会自动切到 CDP 模式） |
| `FLOW_CDP_HOST` | `127.0.0.1` | CDP 浏览器调试地址 |
| `FLOW_CDP_PORT` | `9333` | CDP 专用调试端口 |
| `FLOW_URL` | `https://flow.google.com/` | 启动页面 |
| `FLOW_PROXY_SERVER` | 未设置 | CDP 模式下可选的代理地址，例如 `http://127.0.0.1:10808` |
| `FLOW_DATA_DIR` | 见上文 | 下列默认路径中的 `<base>` |
| `FLOW_PROFILE_DIR` | `<base>/chrome-profile` | CDP 模式持久化浏览器用户数据 |
| `FLOW_DOWNLOAD_DIR` | `<base>/downloads` | 下载的媒体文件 |
| `FLOW_DEBUG_DIR` | `<base>/debug` | 截图和 DOM 快照 |
| `FLOW_JOBS_DIR` | `<base>/jobs` | 任务快照、项目波次队列（`queue-<projectId>.json`）和下载去重账本（`downloaded-<projectId>.json`） |
| `FLOW_SHARED_LOCK` | `true` | 多进程依次访问同一个标签页 |
| `FLOW_SHARED_LOCK_PATH` | `<base>/flow-ego-<space>.lock` 或 `<base>/flow-cdp-<port>.lock` | 共享锁文件路径（运行中的监听进程会在 `<lock>.watchers/` 下写入租约文件） |
| `FLOW_SHARED_LOCK_TIMEOUT_MS` | `180000` | 等待共享锁的最长时间，单位为毫秒 |
| `FLOW_FAST_MINIMIZED_CONTROLS` | `true` | 加快窗口最小化时部分控件的操作 |

让 CDP 只监听本机回环地址，使用独立的用户数据目录和端口。请将数据目录放在版本控制之外。状态输出、日志、任务文件和截图可能包含账号信息、代理地址、媒体链接或本地路径，分享前请先脱敏。

## 常见问题

- **浏览器无法启动**　Ego 原生模式下请确认已完成 `ego lite` 首次引导，并运行 `npm run launch-ego`（Windows 下也可直接运行强制 `FLOW_BROWSER_BACKEND=ego` 且缺构建时自动编译的 `launch-flow-ego.cmd`），或设置 `FLOW_EGO_BROWSER_PATH` / `FLOW_EGO_APP_PATH`。注意 `npm run launch-ego` 和 `npm run launch-browser` 都调用 `dist/scripts/launch-browser.js`（默认按 `auto` 后端解析），若环境中设置了指向 Chrome/Edge 的 `FLOW_BROWSER_PATH` / `FLOW_CHROME_PATH` 会自动切到 CDP。如需使用 CDP 回退模式，可设 `FLOW_BROWSER_BACKEND=cdp`（必要时指定 `FLOW_BROWSER_PATH` / `FLOW_CHROME_PATH`）并运行 `npm run launch-browser`。更改 CDP 代理或用户数据目录后，需要重新启动对应浏览器。
- **账号不对**　在已连接的 Flow 标签页内切换账号，用 `flow_status` 核对。导航会沿用标签页的 `/u/<数字>/` 路径。如果监听程序提示账号发生变化，切回原账号并重新执行原监听命令。
- **操作慢或找不到控件**　先还原最小化的窗口并检查页面。Flow 的布局或语言变化可能影响定位。连接浏览器后运行 `npm run inspect` 可以保存截图和 DOM 摘要。

## 开发与测试

`npm test` 会编译 TypeScript，并运行单元测试、无头浏览器拦截请求测试，以及在 `ego lite` 已运行时针对本地 `127.0.0.1` 测试服务的实时 Ego TaskSpace 集成测试（会临时创建并关闭 `__flow_mcp_*` 空间；未运行 `ego lite` 时自动跳过）。浏览器测试需要本机浏览器，但无需登录 Google 或消耗点数。使用 `npm run dev` 监听源码变化并重新编译，重启 MCP 服务后加载新构建。运行 `npm run watch-job -- --help` 查看所有监听参数。

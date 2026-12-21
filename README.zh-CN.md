# Google Flow MCP

[English](README.md) · 简体中文

通过 MCP 客户端管理 [Google Flow](https://flow.google.com/) 项目、生成图片和视频，并把结果下载到本机。这是一个非官方的本地 **stdio** 服务，基于 Playwright + Chrome DevTools Protocol（CDP）驱动独立的 Chrome / Edge 浏览器会话（独立用户目录与调试端口），直接使用你已登录的 Flow 账号，无需 API 密钥，也不会干扰日常浏览器的标签页和下载目录。

> [!IMPORTANT]
> 正式生成可能消耗账号点数，建议先用 `dryRun: true` 预览。工具可以上传本地文件、写入下载目录和永久删除项目，请只接入可信的客户端。

## 快速开始

准备好 Node.js 和 npm（推荐 Node.js 22 或 24）、本机安装的 Google Chrome 或 Microsoft Edge（Linux 下也可使用 Chromium）、图形桌面环境，以及能访问 Flow 的 Google 账号。

### 1. 在仓库根目录构建

```sh
npm ci
npm run build
node -p "require('node:path').resolve('dist/index.js')"
```

最后一条命令会打印客户端需要的入口文件绝对路径。

### 2. 配置 MCP 客户端

如果你使用 Antigravity 或其他支持 `mcpServers` 的客户端，把下方的 `googleFlow` 条目合并到现有配置中。将示例路径替换为上一步的输出。Windows 下可以写成 `C:/projects/google-flow-mcp/dist/index.js`，也可以在 JSON 中将反斜杠写成 `\\`。如需代理（`FLOW_PROXY_SERVER`）或指定浏览器路径（`FLOW_BROWSER_PATH`），可在同级添加 `env` 对象。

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

`flow_connect` 会连接或拉起专用的 CDP 浏览器（默认监听 `http://127.0.0.1:9333`，使用独立用户目录 `<base>/chrome-profile`）并打开 Google Flow。若 `health.state` 为 `needs_login` 或 `needs_human_verification`，请在可见的浏览器窗口中手动完成登录或人机验证，然后再次调用 `flow_status` 或 `flow_connect` 确认 `health.state` 为 `ready`。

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

**正式提交一次。** 确认愿意消耗点数后，把 `dryRun` 改为 `false` 再调用。图片和视频工具默认使用 `waitForCompletion: false`，提交后返回 `jobId`、`jobFile`、`watchCommand` 和 `nextAction`。省略 `count` 时会自动将页面数量选项对齐到 `x1`，避免与残留的热页面设置不一致。

**执行返回的 `watchCommand`。** 可以在本机终端执行，也可以让有终端权限的客户端在后台运行。服务不会自动启动监听进程。在仓库根目录也可以用下面的命令，将路径替换为返回的 `jobFile`。

```sh
node dist/scripts/watch-job.js --job "/absolute/path/to/job.json"
```

监听程序每 3 秒检查一次新增素材，在两次检查之间释放浏览器共享锁。进度写入标准错误，最终 JSON 写入标准输出：

- **单任务输出**在顶层返回 `status`（`completed` | `partial` | `timeout` | `error`）、`completed`、`expectedCount`、`generatedCount`、`localAvailableCount`（含校验通过的复用下载）、`downloads`、`skippedDuplicates` 和 `downloadErrors`。部分完成或未达预期数量的任务会保留已有文件、更新任务快照，并以非零退出码退出。
- **多任务输出**（重复传多个 `--job`）在顶层汇总 `completed`、`timedOut`、`totalJobs`、`completedJobs`、`partialJobs`、`failedJobs`、`expectedCount`、`generatedCount` 和 `localAvailableCount`，各任务明细位于 `jobs[]` 中。

自动下载默认关闭，示例通过 `autoDownload` 开启。指定 `outputDir` 也会启用下载。

- **等待时长**　异步监听图片默认等 360 秒，视频等 600 秒。客户端没有终端权限时，可设置 `waitForCompletion: true` 在 MCP 调用内同步等待，图片默认 180 秒，视频默认 300 秒。两种模式都可用 `timeoutSeconds` 调整。
- **生成等待超时**　即便页面正在加载或无响应，监听程序也会严格遵守生成超时截止，保留已观测到的素材与经校验的本地文件，且不会在截止后发起新的下载（截止前已启动的下载仍各自适用单次下载超时）。请先检查 Flow 并给原监听命令追加 `--timeout 900` 继续跟踪，不要自动重复提交。
- **并发任务与批量监听**　支持在同一项目内连续并发提交多个不同 prompt 的 `flow_generate_image` / `flow_generate_video`（`waitForCompletion: false`）。每次提交都会在项目任务队列（`jobs/queue-<projectId>.json`）中自动分配波次槽位 / 追踪 ID，各任务完成后只会认领并下载属于自己的素材到各自的 `outputDir`，无需等待同批其他较慢任务。批量监听时建议将多个任务交给同一个监听进程（`node dist/scripts/watch-job.js --job "<job1>" --job "<job2>" ...`），减少浏览器锁竞争；并行跑多个 `watch-job` 进程也会通过共享队列协调认领。批量生成期间请避免在浏览器内手动删除生成中卡片或穿插手动生成。
- **下载去重、自动重试、文件名清洗与耗时埋点**　`watch-job` 默认开启基于项目账本（`jobs/downloaded-<projectId>.json`）的下载去重（可用 `--dedupe` / `--no-dedupe` 控制，会校验本地文件是否存在且大小一致，跳过的有效项记录在 `skippedDuplicates`），并对偶发的下载事件超时或菜单瞬时失败默认自动重试 2 次（可用 `--download-retries` / `--download-timeout` 调整；`flow_download_asset` 默认重试 1 次）。所有下载入口都会自动清洗截断省略号 `…`、非法路径字符、不可见/控制字符及 Windows 保留文件名，并在 stderr（`settle` / `open` / `trig` / `wait` / `save`）与 JSON（`timings` / `downloads[].timings`）中输出分阶段耗时。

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
| 连接与检查账号状态 | `flow_connect`、`flow_status`（在项目内传入 `includeCredits: true` 可查询剩余点数） |
| 查找和打开项目 | `flow_list_projects`、`flow_open_project` |
| 新建、重命名或永久删除项目 | `flow_create_project`、`flow_rename_project`、`flow_delete_project` |
| 查询选项和生成媒体 | `flow_list_options`、`flow_generate_image`、`flow_generate_video` |
| 查看、上传和下载素材 | `flow_list_assets`、`flow_upload_media`、`flow_download_asset` |
| 将素材移入项目回收站 | `flow_delete_asset` |
| 管理集合 | `flow_list_collections`、`flow_create_collection`、`flow_add_to_collection` |
| 截取当前页面 | `flow_screenshot` |

删除前建议核对并指定准确的 `projectId` 或 `mediaId`。上传和下载请使用绝对路径。可选的下载画质取决于素材和账号权限。

## 环境变量

可以直接为服务进程设置环境变量，或在客户端配置的 `args` 同级添加 `env` 对象。服务不会自动读取 `.env` 文件。Windows 下默认数据目录为 `%LOCALAPPDATA%\google-flow-mcp`，没有设置 `LOCALAPPDATA` 时使用 `~/.local/share/google-flow-mcp`。

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `FLOW_BROWSER_PATH` / `FLOW_CHROME_PATH` | 自动检测（Chrome -> Edge / Chromium） | CDP 会话和无头测试使用的浏览器可执行文件路径 |
| `FLOW_CDP_HOST` | `127.0.0.1` | CDP 浏览器调试地址 |
| `FLOW_CDP_PORT` | `9333` | CDP 专用调试端口 |
| `FLOW_URL` | `https://flow.google.com/` | 启动页面 |
| `FLOW_PROXY_SERVER` | 未设置 | CDP 浏览器可选的代理地址，例如 `http://127.0.0.1:10808` |
| `FLOW_DATA_DIR` | 见上文 | 下列默认路径中的 `<base>` |
| `FLOW_PROFILE_DIR` | `<base>/chrome-profile` | 独立持久化浏览器用户数据目录 |
| `FLOW_DOWNLOAD_DIR` | `<base>/downloads` | 下载的媒体文件 |
| `FLOW_DEBUG_DIR` | `<base>/debug` | 截图和 DOM 快照 |
| `FLOW_JOBS_DIR` | `<base>/jobs` | 任务快照、项目波次队列（`queue-<projectId>.json`）和下载去重账本（`downloaded-<projectId>.json`） |
| `FLOW_SHARED_LOCK` | `true` | 多进程依次访问同一个标签页 |
| `FLOW_SHARED_LOCK_PATH` | `<base>/flow-cdp-<port>.lock` | 共享锁文件路径 |
| `FLOW_SHARED_LOCK_TIMEOUT_MS` | `180000` | 等待共享锁的最长时间，单位为毫秒 |
| `FLOW_FAST_MINIMIZED_CONTROLS` | `true` | 加快窗口最小化时部分控件的操作 |

让 CDP 只监听本机回环地址，并使用独立的用户数据目录和端口，避免干扰日常浏览器窗口和下载目录。请将数据目录放在版本控制之外。状态输出、日志、任务文件和截图可能包含账号信息、代理地址、媒体链接或本地路径，分享前请先脱敏。

## 常见问题

- **浏览器无法启动**　如果未能自动检测到浏览器，请将 `FLOW_BROWSER_PATH`（或 `FLOW_CHROME_PATH`）指向 Chrome/Edge 可执行文件，然后运行 `npm run launch-browser`（或 `npm run launch-chrome`）测试拉起专用 CDP 窗口。更改代理（`FLOW_PROXY_SERVER`）或用户数据目录（`FLOW_PROFILE_DIR`）后，需要重新启动该专用浏览器窗口。
- **账号不对**　在已连接的 Flow 标签页内切换账号，用 `flow_status` 核对。导航会沿用标签页的 `/u/<数字>/` 路径。如果监听程序提示账号发生变化，切回原账号并重新执行原监听命令。
- **操作慢或找不到控件**　先还原最小化的窗口并检查页面。Flow 的布局或语言变化可能影响定位。连接浏览器后运行 `npm run inspect` 可以保存截图和 DOM 摘要。

## 开发与测试

`npm test` 会编译 TypeScript，并运行单元测试与基于无头 Chrome/Edge 拦截页面请求的测试（`test/*.test.mjs`）。需要本机浏览器，但无需登录 Google 或消耗点数。使用 `npm run dev` 监听源码变化并重新编译，重启 MCP 服务后加载新构建。运行 `npm run watch-job -- --help` 查看所有监听参数。

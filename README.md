# Google Flow MCP

English · [简体中文](README.zh-CN.md)

Use an MCP client to manage [Google Flow](https://flow.google.com/) projects, generate images and videos, and download the results. This unofficial **stdio** server is designed **Ego-first**: when [ego lite](https://lite.ego.app/) (`ego-browser`) is installed, it connects natively to a dedicated Ego TaskSpace sharing your Ego profile, and falls back to Playwright + Chrome DevTools Protocol (CDP) prioritizing `ego.exe` -> Chrome -> Edge. It uses your signed-in Flow account and requires no API key.

> [!IMPORTANT]
> Generation can spend your Flow credits. Start with `dryRun: true`. Only connect trusted clients. The tools can upload local files, write downloads and permanently delete projects.

## Quick start

You need Node.js with npm (Node 22 or 24 recommended), a local installation of **ego lite** (recommended) or Chrome/Edge, a graphical desktop, and a Google account with Flow access. At startup the server automatically prioritizes **Ego native mode** (`ego-browser` TaskSpace), falling back to CDP (`ego.exe` -> Chrome -> Edge) when `ego-browser` is not installed.

### 1. Build from the repository root

```sh
npm ci
npm run build
node -p "require('node:path').resolve('dist/index.js')"
```

The last command prints the absolute path for your client.

### 2. Register the server

For Antigravity or another client that uses `mcpServers`, merge this entry into the existing configuration. Replace the example path with the one printed above. On Windows, use forward slashes such as `C:/projects/google-flow-mcp/dist/index.js` or escape backslashes in JSON.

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

Restart the client. It starts the server over stdio. If the client cannot find `node`, use the full path printed by `node -p "process.execPath"` as `command`.

### 3. Check the connection

Ask the client to run this first, without submitting a generation request.

> Call `flow_connect`, then `flow_status`. If the account is ready, list my projects with `flow_list_projects` and show their titles and IDs.

`flow_connect` connects to (or auto-launches when `launch: true`, the default) **ego lite** in a dedicated TaskSpace (default `"Google Flow"`, reusing your Ego profile — optionally pass `spaceName`, `backend`, or `profile` when creating a new TaskSpace), or falls back to attaching/launching a CDP browser (`ego.exe` -> Chrome -> Edge). If `health.state` is `needs_login` or `needs_human_verification`, Ego mode automatically hands off TaskSpace control to you (`handOff`); complete sign-in or verification in that window, then run `flow_status` or `flow_connect` again and look for `health.state` equal to `ready`. After brief inactivity (default 30 seconds) or when `watch-job` exits, Ego mode automatically releases its active "Running" state back to normal user ownership while keeping the Flow tab warm, so routine calls do not need `flow_finish`.

## Preview, generate and download

Open a project with `flow_open_project` using a `projectId` from the list, or create one with `flow_create_project`. Check `flow_list_options` for the models, sizes and settings available to your account.

**Preview an image.** Pass this argument object to `flow_generate_image` in the open project.

```json
{
  "prompt": "A small blue fishing boat on a still lake at sunrise, watercolor on textured paper",
  "count": 1,
  "dryRun": true,
  "dryRunScreenshot": false,
  "autoDownload": true
}
```

Expect `submitted: false` and, when Flow displays a price, `estimatedCredits`. The preview replaces the current draft and can upload any reference files you specify. Save unfinished work first. Screenshots are enabled by default for previews.

**Submit once.** To spend credits and generate, repeat the call with `dryRun: false`. Both generation tools default to `waitForCompletion: false` and return `jobId`, `jobFile`, `watchCommand` and `nextAction` after submission.

**Run the returned `watchCommand`** in a local terminal or as a background task in a client with shell access. The server does not start the watcher automatically. From the repository root, the equivalent command uses the returned `jobFile` path.

```sh
node dist/scripts/watch-job.js --job "/absolute/path/to/job.json"
```

The watcher checks for new assets every 3 seconds, releasing the shared browser lock between polls. It writes progress to stderr and a JSON result to stdout: single-job runs report `completed`, `downloads`, `skippedDuplicates`, and `downloadErrors` at the top level, while multi-job runs (`--job` passed multiple times) return top-level `completed`, `totalJobs`, `completedJobs`, and `failedJobs` with per-job details inside `jobs[]`. Downloads are off by default. The example enables them with `autoDownload`. Setting `outputDir` also enables downloads.

- **Timeouts** default to 360 seconds for images and 600 for videos. For clients without shell access, `waitForCompletion: true` waits inside the MCP call for 180 or 300 seconds respectively. Override either mode with `timeoutSeconds`.
- **If a wait times out**, check Flow before submitting again. You can rerun the original watcher with `--timeout 900` to keep watching the same job.
- **Concurrent batching.** You can submit multiple `flow_generate_image` or `flow_generate_video` calls (`waitForCompletion: false`) back-to-back in the same project. Each submission is registered in a per-project wave queue (`jobs/queue-<projectId>.json`) with slot/ID attribution so concurrent jobs claim and download only their own outputs into their own `outputDir` as soon as they finish, without waiting for slower siblings. Prefer passing all job files to one watcher (`node dist/scripts/watch-job.js --job "<job1>" --job "<job2>" ...`) to minimize lock contention and worker overhead; parallel `watch-job` processes also coordinate claiming via the shared queue. Avoid manually deleting in-flight tiles or submitting unrelated manual generations in the browser mid-wave.
- **Download deduplication, retries, filenames & timings.** `watch-job` enables per-project download deduplication by default (`--dedupe` / `--no-dedupe`, stored in `jobs/downloaded-<projectId>.json`, reporting skips in `skippedDuplicates`) and retries transient download timeouts/menu glitches up to 2 times by default (`--download-retries <n>`, `--download-timeout <sec>`; `flow_download_asset` defaults to 1 retry). All downloads sanitize truncation ellipses (`…`), illegal path characters, invisible/control characters, and Windows reserved names out of local filenames, and report per-stage timings in stderr (`settle`, `open`, `trig`, `wait`, `save`) and JSON (`timings` / `downloads[].timings`).

**Preview a video.** Pass these arguments to `flow_generate_video`. For a start or end frame, use `mode: "frames"` with `startFrameFile`, `startFrameAssetTitle`, `endFrameFile`, or `endFrameAssetTitle` (supplying any frame parameter auto-selects `"frames"`). For reference assets, use `mode: "ingredients"` with `referenceFiles` or `referenceAssetTitles`.

```json
{
  "prompt": "The boat drifts slowly across the lake. The camera stays still.",
  "mode": "ingredients",
  "aspectRatio": "16:9",
  "count": 1,
  "dryRun": true
}
```

## MCP tools

| Task | Tools |
| --- | --- |
| Connect, inspect, or finish a session | `flow_connect`, `flow_status` (pass `includeCredits: true` inside a project), `flow_finish` |
| Find and open projects | `flow_list_projects`, `flow_open_project` |
| Create, rename or permanently delete a project | `flow_create_project`, `flow_rename_project`, `flow_delete_project` |
| Check options and generate media | `flow_list_options`, `flow_generate_image`, `flow_generate_video` |
| List, upload or download assets | `flow_list_assets`, `flow_upload_media`, `flow_download_asset` |
| Move assets to project trash | `flow_delete_asset` |
| Organize collections | `flow_list_collections`, `flow_create_collection`, `flow_add_to_collection` |
| Capture the current tab | `flow_screenshot` |

Prefer exact `projectId` and `mediaId` values for destructive actions. Use absolute paths for uploads and downloads. Available download qualities depend on the asset and your account. In Ego native mode, routine sessions release automatically on idle; call `flow_finish` only when you explicitly want to close the Flow TaskSpace (`keepTabs: false`, default) or immediately exit the active "Running" state while keeping tabs warm (`keepTabs: true`; in CDP mode it simply disconnects the client).

## Configuration

Set environment variables in the server process or add an `env` object next to `args` in the client configuration. The server does not load `.env` files automatically. By default the data directory is `%LOCALAPPDATA%\google-flow-mcp` on Windows or `~/.local/share/google-flow-mcp` when `LOCALAPPDATA` is unset.

| Variable | Default | Purpose |
| --- | --- | --- |
| `FLOW_BROWSER_BACKEND` / `FLOW_BACKEND` | `auto` | Backend selection: `auto` (Ego native first unless a non-Ego `FLOW_BROWSER_PATH`/`FLOW_CHROME_PATH` is set; CDP fallback), `ego`, or `cdp` |
| `FLOW_EGO_SPACE` | `Google Flow` | Dedicated Ego TaskSpace name in Ego native mode |
| `FLOW_EGO_PROFILE` | Ego default | Optional Ego profile ID (e.g. `Profile 2`) or display name when creating the TaskSpace |
| `FLOW_EGO_BROWSER_PATH` | Auto-detected | Path to `ego-browser` CLI executable |
| `FLOW_EGO_APP_PATH` | Auto-detected | Path to `ego` / `ego.exe` app executable for auto-launch |
| `FLOW_EGO_SERVER_NAME` | Unset (CDP `ego.exe` defaults to `flow-cdp-<port>`) | Optional `--ego-server-name` for multi-instance Ego setups or CDP-mode `ego.exe` isolation |
| `FLOW_EGO_AUTO_HANDOFF` | `true` | Automatically call `task.handOff()` on login or human verification gates |
| `FLOW_EGO_IDLE_RELEASE_SECONDS` | `30` | Seconds of inactivity before releasing Ego's active "Running" state back to normal user ownership while keeping the Flow tab warm (`0` or `off` to disable) |
| `FLOW_BROWSER_PATH` / `FLOW_CHROME_PATH` | Auto-detected (`ego.exe` -> Chrome -> Edge) | Browser executable path for CDP fallback and headless tests (in `auto` mode, pointing to a non-Ego browser such as Chrome/Edge selects CDP) |
| `FLOW_CDP_HOST` | `127.0.0.1` | CDP browser debugging host |
| `FLOW_CDP_PORT` | `9333` | Dedicated CDP debugging port |
| `FLOW_URL` | `https://flow.google.com/` | Initial page |
| `FLOW_PROXY_SERVER` | Unset | Optional proxy for CDP mode, e.g. `http://127.0.0.1:10808` |
| `FLOW_DATA_DIR` | See above | Base for the default paths below |
| `FLOW_PROFILE_DIR` | `<base>/chrome-profile` | Persistent browser profile for CDP mode |
| `FLOW_DOWNLOAD_DIR` | `<base>/downloads` | Saved media |
| `FLOW_DEBUG_DIR` | `<base>/debug` | Screenshots and DOM dumps |
| `FLOW_JOBS_DIR` | `<base>/jobs` | Job snapshots, per-project wave queues (`queue-<projectId>.json`), and download dedupe ledgers (`downloaded-<projectId>.json`) |
| `FLOW_SHARED_LOCK` | `true` | Serialize access to the tab across processes |
| `FLOW_SHARED_LOCK_PATH` | `<base>/flow-ego-<space>.lock` or `<base>/flow-cdp-<port>.lock` | Lock file (active watchers also keep lease files under `<lock>.watchers/`) |
| `FLOW_SHARED_LOCK_TIMEOUT_MS` | `180000` | Maximum lock wait in milliseconds |
| `FLOW_FAST_MINIMIZED_CONTROLS` | `true` | Speed up selected controls in minimized windows |

Keep CDP on loopback and use a dedicated profile and port. Keep the data directory outside version control. Status output, logs, job files and screenshots can include account details, proxy addresses, media URLs or local paths. Redact them before sharing.

## Troubleshooting

- **Browser fails to start** — For Ego native mode, ensure `ego lite` onboarding is finished and run `npm run launch-ego` (or on Windows, `launch-flow-ego.cmd`, which forces `FLOW_BROWSER_BACKEND=ego` and auto-builds if needed), or set `FLOW_EGO_BROWSER_PATH` / `FLOW_EGO_APP_PATH`. Note that `npm run launch-ego` and `npm run launch-browser` both run `dist/scripts/launch-browser.js` using the configured backend (`auto` by default), and setting a non-Ego `FLOW_BROWSER_PATH` / `FLOW_CHROME_PATH` switches `auto` mode to CDP. For CDP fallback mode, set `FLOW_BROWSER_BACKEND=cdp` and optionally `FLOW_BROWSER_PATH` / `FLOW_CHROME_PATH`, then run `npm run launch-browser`. Proxy and CDP profile changes require a fresh CDP browser launch.
- **Wrong account** — Switch in the connected Flow tab and verify with `flow_status`. Navigation follows the tab's `/u/<number>/` path. If a saved job reports an account switch, switch back and rerun its watcher.
- **Slow or missing controls** — Restore a minimized window and check the visible UI. Flow layout or language changes can break selectors. Run `npm run inspect` with the browser connected to save a screenshot and DOM summary.

## Development

`npm test` builds the TypeScript sources and runs unit tests, headless browser tests with intercepted page requests, and—when `ego lite` is currently running—live Ego TaskSpace integration tests against a local `127.0.0.1` test server (creating and closing temporary `__flow_mcp_*` spaces; skipped if `ego lite` is not running). It needs an installed browser for browser tests, with no Google sign-in or credits. Use `npm run dev` to recompile on changes, then restart the MCP server to load the new build. Run `npm run watch-job -- --help` for all watcher options.

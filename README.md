# Google Flow MCP

English · [简体中文](README.zh-CN.md)

Use an MCP client to manage [Google Flow](https://flow.google.com/) projects, generate images and videos, and download the results. This unofficial **stdio** server drives a dedicated, isolated local Chrome or Edge session over Playwright + Chrome DevTools Protocol (CDP), using your signed-in Flow account with no API key required and without touching your everyday browser profile or downloads.

> [!IMPORTANT]
> Generation can spend your Flow credits. Start with `dryRun: true`. Only connect trusted clients. The tools can upload local files, write downloads and permanently delete projects.

## Quick start

You need Node.js with npm (Node 22 or 24 recommended), a local installation of Google Chrome or Microsoft Edge (or Chromium on Linux), a graphical desktop, and a Google account with Flow access.

### 1. Build from the repository root

```sh
npm ci
npm run build
node -p "require('node:path').resolve('dist/index.js')"
```

The last command prints the absolute path for your client.

### 2. Register the server

For Antigravity or another client that uses `mcpServers`, merge this entry into the existing configuration. Replace the example path with the one printed above. On Windows, use forward slashes such as `C:/projects/google-flow-mcp/dist/index.js` or escape backslashes in JSON. Add an `env` block if you need a local proxy (`FLOW_PROXY_SERVER`) or custom browser path (`FLOW_BROWSER_PATH`).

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

`flow_connect` attaches to or launches the dedicated CDP browser (default `http://127.0.0.1:9333` with an isolated profile at `<base>/chrome-profile`) and opens Google Flow. If `health.state` is `needs_login` or `needs_human_verification`, complete sign-in or verification manually in that visible browser window, then run `flow_status` or `flow_connect` again and look for `health.state` equal to `ready`.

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

**Submit once.** To spend credits and generate, repeat the call with `dryRun: false`. Both generation tools default to `waitForCompletion: false` and return `jobId`, `jobFile`, `watchCommand` and `nextAction` after submission. If `count` is omitted, the composer is explicitly aligned to `x1` so expected counts match.

**Run the returned `watchCommand`** in a local terminal or as a background task in a client with shell access. The server does not start the watcher automatically. From the repository root, the equivalent command uses the returned `jobFile` path.

```sh
node dist/scripts/watch-job.js --job "/absolute/path/to/job.json"
```

The watcher checks for new assets every 3 seconds, releasing the shared browser lock between polls. It writes progress to stderr and a JSON result to stdout:

- **Single-job output** reports `status` (`completed` | `partial` | `timeout` | `error`), `completed`, `expectedCount`, `generatedCount`, `localAvailableCount` (including verified reused downloads), `downloads`, `skippedDuplicates`, and `downloadErrors` at the top level. A partial or incomplete job keeps any available files, updates the job snapshot, and exits nonzero.
- **Multi-job output** (`--job` passed multiple times) reports aggregate `completed`, `timedOut`, `totalJobs`, `completedJobs`, `partialJobs`, `failedJobs`, `expectedCount`, `generatedCount`, and `localAvailableCount` at the top level, with per-job details inside `jobs[]`.

Downloads are off by default. The example enables them with `autoDownload`. Setting `outputDir` also enables downloads.

- **Timeouts** default to 360 seconds for images and 600 for videos. For clients without shell access, `waitForCompletion: true` waits inside the MCP call for 180 or 300 seconds respectively. Override either mode with `timeoutSeconds`.
- **If generation waiting times out**, the watcher keeps already observed outputs and verified local files even if the page is loading or not responding, and does not start new downloads past the generation deadline (eligible downloads already started keep their own per-attempt timeouts). Check Flow and re-run the original watcher with `--timeout 900` rather than re-submitting generation.
- **Concurrent batching.** You can submit multiple `flow_generate_image` or `flow_generate_video` calls (`waitForCompletion: false`) back-to-back in the same project. Each submission is registered in a per-project wave queue (`jobs/queue-<projectId>.json`) with slot/ID attribution so concurrent jobs claim and download only their own outputs into their own `outputDir` as soon as they finish, without waiting for slower siblings. Prefer passing all job files to one watcher (`node dist/scripts/watch-job.js --job "<job1>" --job "<job2>" ...`) to minimize lock contention; parallel `watch-job` processes also coordinate claiming via the shared queue. Avoid manually deleting in-flight tiles or submitting unrelated manual generations in the browser mid-wave.
- **Download deduplication, retries, filenames & timings.** `watch-job` enables per-project download deduplication by default (`--dedupe` / `--no-dedupe`, stored in `jobs/downloaded-<projectId>.json`, verifying file size on disk and reporting valid skips in `skippedDuplicates`) and retries transient download timeouts/menu glitches up to 2 times by default (`--download-retries <n>`, `--download-timeout <sec>`; `flow_download_asset` defaults to 1 retry). All downloads sanitize truncation ellipses (`…`), illegal path characters, invisible/control characters, and Windows reserved names out of local filenames, and report per-stage timings in stderr (`settle`, `open`, `trig`, `wait`, `save`) and JSON (`timings` / `downloads[].timings`).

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
| Connect and inspect account status | `flow_connect`, `flow_status` (pass `includeCredits: true` inside a project) |
| Find and open projects | `flow_list_projects`, `flow_open_project` |
| Create, rename or permanently delete a project | `flow_create_project`, `flow_rename_project`, `flow_delete_project` |
| Check options and generate media | `flow_list_options`, `flow_generate_image`, `flow_generate_video` |
| List, upload or download assets | `flow_list_assets`, `flow_upload_media`, `flow_download_asset` |
| Move assets to project trash | `flow_delete_asset` |
| Organize collections | `flow_list_collections`, `flow_create_collection`, `flow_add_to_collection` |
| Capture the current tab | `flow_screenshot` |

Prefer exact `projectId` and `mediaId` values for destructive actions. Use absolute paths for uploads and downloads. Available download qualities depend on the asset and your account.

## Configuration

Set environment variables in the server process or add an `env` object next to `args` in the client configuration. The server does not load `.env` files automatically. By default the data directory is `%LOCALAPPDATA%\google-flow-mcp` on Windows or `~/.local/share/google-flow-mcp` when `LOCALAPPDATA` is unset.

| Variable | Default | Purpose |
| --- | --- | --- |
| `FLOW_BROWSER_PATH` / `FLOW_CHROME_PATH` | Auto-detected (Chrome -> Edge / Chromium) | Browser executable path for CDP sessions and headless tests |
| `FLOW_CDP_HOST` | `127.0.0.1` | CDP browser debugging host |
| `FLOW_CDP_PORT` | `9333` | Dedicated CDP debugging port |
| `FLOW_URL` | `https://flow.google.com/` | Initial page |
| `FLOW_PROXY_SERVER` | Unset | Optional proxy for the CDP browser, e.g. `http://127.0.0.1:10808` |
| `FLOW_DATA_DIR` | See above | Base for the default paths below |
| `FLOW_PROFILE_DIR` | `<base>/chrome-profile` | Dedicated persistent browser profile |
| `FLOW_DOWNLOAD_DIR` | `<base>/downloads` | Saved media |
| `FLOW_DEBUG_DIR` | `<base>/debug` | Screenshots and DOM dumps |
| `FLOW_JOBS_DIR` | `<base>/jobs` | Job snapshots, per-project wave queues (`queue-<projectId>.json`), and download dedupe ledgers (`downloaded-<projectId>.json`) |
| `FLOW_SHARED_LOCK` | `true` | Serialize access to the tab across processes |
| `FLOW_SHARED_LOCK_PATH` | `<base>/flow-cdp-<port>.lock` | Shared lock file |
| `FLOW_SHARED_LOCK_TIMEOUT_MS` | `180000` | Maximum lock wait in milliseconds |
| `FLOW_FAST_MINIMIZED_CONTROLS` | `true` | Speed up selected controls in minimized windows |

Keep CDP on loopback and use a dedicated profile and port so automation never interferes with your everyday Chrome window or downloads. Keep the data directory outside version control. Status output, logs, job files and screenshots can include account details, proxy addresses, media URLs or local paths. Redact them before sharing.

## Troubleshooting

- **Browser fails to start** — Set `FLOW_BROWSER_PATH` (or `FLOW_CHROME_PATH`) to your Chrome/Edge executable if auto-detection misses it, then run `npm run launch-browser` (or `npm run launch-chrome`) to test launching the dedicated CDP window. Proxy (`FLOW_PROXY_SERVER`) and profile (`FLOW_PROFILE_DIR`) changes require restarting the dedicated CDP browser window.
- **Wrong account** — Switch in the connected Flow tab and verify with `flow_status`. Navigation follows the tab's `/u/<number>/` path. If a saved job reports an account switch, switch back and rerun its watcher.
- **Slow or missing controls** — Restore a minimized window and check the visible UI. Flow layout or language changes can break selectors. Run `npm run inspect` with the browser connected to save a screenshot and DOM summary.

## Development

`npm test` builds the TypeScript sources and runs unit tests and headless Chrome/Edge browser tests with intercepted page requests (`test/*.test.mjs`). It needs an installed browser but no Google sign-in or credits. Use `npm run dev` to recompile on changes, then restart the MCP server to load the new build. Run `npm run watch-job -- --help` for all watcher options.

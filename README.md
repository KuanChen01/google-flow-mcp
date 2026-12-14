# Google Flow MCP

English · [简体中文](README.zh-CN.md)

Use an MCP client to manage [Google Flow](https://flow.google.com/) projects, generate images and videos, and download the results. This unofficial **stdio** server uses Playwright and the Chrome DevTools Protocol (CDP) to control a visible browser on your computer. It uses your signed-in Flow account and requires no API key.

> [!IMPORTANT]
> Generation can spend your Flow credits. Start with `dryRun: true`. Only connect trusted clients. The tools can upload local files, write downloads and permanently delete projects.

## Quick start

You need Node.js with npm (Node 22 or 24 recommended), a local installation of Chrome, a graphical desktop and a Google account with Flow access. The server uses `playwright-core` and looks for an installed browser at startup.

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

`flow_connect` attaches to the configured CDP port or opens Chrome with a separate profile. If `health.state` is `needs_login` or `needs_human_verification`, complete sign-in or verification in that window. Run `flow_status` again and look for `health.state` equal to `ready`.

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

The watcher checks for new assets every 3 seconds, releasing the shared browser lock between polls. It writes progress to stderr and a JSON result to stdout. Check `completed`, `downloads` and `downloadErrors`. Downloads are off by default. The example enables them with `autoDownload`. Setting `outputDir` also enables downloads.

- **Timeouts** default to 360 seconds for images and 600 for videos. For clients without shell access, `waitForCompletion: true` waits inside the MCP call for 180 or 300 seconds respectively. Override either mode with `timeoutSeconds`.
- **If a wait times out**, check Flow before submitting again. You can rerun the original watcher with `--timeout 900` to keep watching the same job.
- **Keep jobs separate.** The watcher compares project assets against a snapshot taken before submission. Concurrent uploads or generations of the same type in one project can be mistaken for each other.

**Preview a video.** Pass these arguments to `flow_generate_video`. For a start or end frame, use `mode: "frames"` with `startFrameFile` or `endFrameFile`. For reference assets, use `mode: "ingredients"` with `referenceFiles` or `referenceAssetTitles`.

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
| Connect and inspect the account | `flow_connect`, `flow_status` (pass `includeCredits: true` inside a project) |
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
| `FLOW_CHROME_PATH` | Auto-detected | Path to the browser executable |
| `FLOW_CDP_HOST` | `127.0.0.1` | Browser debugging host |
| `FLOW_CDP_PORT` | `9333` | Dedicated debugging port |
| `FLOW_URL` | `https://flow.google.com/` | Initial page |
| `FLOW_PROXY_SERVER` | Unset | Optional Chrome proxy, e.g. `http://127.0.0.1:10808` |
| `FLOW_DATA_DIR` | See above | Base for the default paths below |
| `FLOW_PROFILE_DIR` | `<base>/chrome-profile` | Persistent browser profile |
| `FLOW_DOWNLOAD_DIR` | `<base>/downloads` | Saved media |
| `FLOW_DEBUG_DIR` | `<base>/debug` | Screenshots and DOM dumps |
| `FLOW_JOBS_DIR` | `<base>/jobs` | Job snapshots |
| `FLOW_SHARED_LOCK` | `true` | Serialize access to the tab across processes |
| `FLOW_SHARED_LOCK_PATH` | `<base>/flow-cdp-<port>.lock` | Lock file |
| `FLOW_SHARED_LOCK_TIMEOUT_MS` | `180000` | Maximum lock wait in milliseconds |
| `FLOW_FAST_MINIMIZED_CONTROLS` | `true` | Speed up selected controls in minimized windows |

Keep CDP on loopback and use a dedicated profile and port. Keep the data directory outside version control. Status output, logs, job files and screenshots can include account details, proxy addresses, media URLs or local paths. Redact them before sharing.

## Troubleshooting

- **Browser fails to start** — Set `FLOW_CHROME_PATH` to an existing executable. Run `npm run launch-chrome` with the same environment as the MCP server to check the connection. Proxy and profile changes require a fresh browser launch.
- **Wrong account** — Switch in the connected Flow tab and verify with `flow_status`. Navigation follows the tab's `/u/<number>/` path. If a saved job reports an account switch, switch back and rerun its watcher.
- **Slow or missing controls** — Restore a minimized window and check the visible UI. Flow layout or language changes can break selectors. Run `npm run inspect` with the browser connected to save a screenshot and DOM summary.

## Development

`npm test` builds the TypeScript sources and runs headless browser tests with intercepted page requests. It needs an installed browser but no Google sign-in or credits. Use `npm run dev` to recompile on changes, then restart the MCP server to load the new build. Run `npm run watch-job -- --help` for all watcher options.

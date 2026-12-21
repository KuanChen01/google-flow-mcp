import fs from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { FlowBrowserManager } from "./browser.js";
import { loadConfig } from "./config.js";
import { FlowClient } from "./flow-client.js";

const config = loadConfig();
const browserManager = new FlowBrowserManager(config);
const flow = new FlowClient(browserManager);

const server = new McpServer(
  {
    name: "google-flow-mcp",
    version: "0.1.0",
  },
  {
    instructions: [
      "Google Flow MCP automates a dedicated local Chrome/Edge Chromium CDP session on https://flow.google.com/ using your signed-in Flow account.",
      "Recommended non-blocking generation workflow (avoids MCP tool timeouts, avoids holding the shared browser lock, and wakes the agent immediately when images/videos finish and download instead of guessing a fixed timer):",
      "1. Call flow_generate_image or flow_generate_video with waitForCompletion=false (and set outputDir / autoDownload=true / downloadQuality as needed).",
      "2. The tool returns jobId, jobFile, and watchCommand.",
      "3. Run watchCommand as a background shell task (e.g. WaitMsBeforeAsync=500) and wait for task completion. watch-job polls Flow without hogging the lock, retries transient download timeouts, then reports expected, generated, and usable local counts and paths. An incomplete batch exits nonzero. Re-watch the original job rather than automatically resubmitting.",
      "Concurrent multi-prompt batching inside the same project IS supported: submit multiple flow_generate_image / flow_generate_video calls back-to-back with waitForCompletion=false (each submission is automatically assigned a wave slot / tracked ID in the per-project queue so concurrent jobs claim only their own outputs into their own outputDir without waiting for slower siblings). When watching multiple concurrent jobs in the same project, prefer passing all job files to ONE watch-job command (`node .../watch-job.js --job \"<job1>\" --job \"<job2>\" ...`) to avoid duplicate browser workers and lock contention (parallel watch-job processes also coordinate safely via the shared project queue). Avoid manually deleting/moving in-flight tiles or submitting unrelated manual generations in the browser while a batch wave is running.",
    ].join("\n"),
  },
);

function jsonText(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `Error: ${message}`,
      },
    ],
  };
}

server.tool(
  "flow_connect",
  "Connect to (or launch) the dedicated local Chrome/Edge CDP browser running Google Flow, wait for SPA hydration, and return connection and verified login status.",
  {
    launch: z
      .boolean()
      .optional()
      .default(true)
      .describe("Launch the dedicated CDP browser if not yet running."),
    navigate: z
      .boolean()
      .optional()
      .default(true)
      .describe("Navigate to Google Flow if the active tab is not already on Flow."),
    waitTimeoutSeconds: z
      .number()
      .int()
      .min(1)
      .max(60)
      .optional()
      .default(25)
      .describe("Seconds to wait for Flow page hydration before reporting login/ready status."),
  },
  async ({ launch, navigate, waitTimeoutSeconds }) => {
    try {
      const status = await flow.connect({ launch, navigate, waitTimeoutSeconds });
      return jsonText(status);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.tool(
  "flow_status",
  "Check Google Flow connection state, verified login/CAPTCHA status (waiting for hydration if still loading), active project, composer mode, and optionally remaining Google Flow credits.",
  {
    includeCredits: z
      .boolean()
      .optional()
      .default(false)
      .describe("When true and inside a project, briefly opens the Account popover to read remaining Google Flow credits and reset time."),
    waitTimeoutSeconds: z
      .number()
      .int()
      .min(1)
      .max(60)
      .optional()
      .default(10)
      .describe("Seconds to wait if the Flow page is still loading/hydrating."),
  },
  async ({ includeCredits, waitTimeoutSeconds }) => {
    try {
      const status = await flow.getStatus({ includeCredits, waitTimeoutSeconds });
      return jsonText(status);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.tool(
  "flow_list_projects",
  "Navigate to Google Flow home and list all visible projects with their IDs, titles, URLs, and thumbnails.",
  {},
  async () => {
    try {
      const projects = await flow.listProjects();
      return jsonText({ count: projects.length, projects });
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.tool(
  "flow_open_project",
  "Open an existing Google Flow project by projectId, full URL, or partial title match.",
  {
    projectId: z.string().optional().describe("Project UUID from flow_list_projects."),
    url: z.string().optional().describe("Full Google Flow project URL."),
    title: z.string().optional().describe("Partial project title to match on the Flow home page."),
  },
  async ({ projectId, url, title }) => {
    try {
      const project = await flow.openProject({ projectId, url, title });
      return jsonText(project);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.tool(
  "flow_create_project",
  "Create a new Google Flow project and optionally set its title.",
  {
    title: z.string().optional().describe("Optional title to rename the newly created project to."),
  },
  async ({ title }) => {
    try {
      const project = await flow.createProject({ title });
      return jsonText(project);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.tool(
  "flow_rename_project",
  "Rename the currently open Google Flow project.",
  {
    title: z.string().min(1).describe("New title for the active Flow project."),
  },
  async ({ title }) => {
    try {
      const res = await flow.renameProject(title);
      return jsonText(res);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.tool(
  "flow_delete_project",
  "Permanently delete a Google Flow project from the Flow home page by projectId, full URL, or unambiguous title.",
  {
    projectId: z.string().optional().describe("Exact project UUID to delete (recommended for safety)."),
    url: z.string().optional().describe("Full Google Flow project URL."),
    title: z.string().optional().describe("Exact or unambiguous partial project title on Flow home."),
  },
  async ({ projectId, url, title }) => {
    try {
      const res = await flow.deleteProject({ projectId, url, title });
      return jsonText(res);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.tool(
  "flow_list_options",
  "Inspect currently available Image and Video models, aspect ratios, resolutions, and settings in the active Google Flow project.",
  {
    projectId: z.string().optional().describe("Optional project UUID to open before inspecting options."),
  },
  async ({ projectId }) => {
    try {
      const res = await flow.inspectAvailableOptions({ projectId });
      return jsonText(res);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.tool(
  "flow_list_assets",
  "List generated and uploaded images and videos (with resolved mediaIds for both images and videos) inside the current project or a specific collection.",
  {
    projectId: z.string().optional().describe("Optional project UUID to open first."),
    filter: z
      .enum(["all", "image", "video", "uploads"])
      .optional()
      .describe("Optional left-sidebar tab filter (ignored when collectionId/collectionName is set)."),
    collectionId: z.string().optional().describe("Optional collection UUID (from flow_list_collections) to inspect."),
    collectionName: z.string().optional().describe("Optional collection name to open and list assets from."),
  },
  async ({ projectId, filter, collectionId, collectionName }) => {
    try {
      const res = await flow.listAssets({ projectId, filter, collectionId, collectionName });
      return jsonText({
        projectId: res.projectId,
        collection: res.collection,
        count: res.assets.length,
        assets: res.assets,
      });
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.tool(
  "flow_delete_asset",
  "Move one or more image/video assets to the project trash (移至回收站). Requires an explicit target (mediaIds, mediaId, title, thumbnailUrl, or index).",
  {
    projectId: z.string().optional().describe("Optional project UUID to open first."),
    mediaIds: z
      .array(z.string().min(1))
      .min(1)
      .optional()
      .describe("Batch list of asset mediaIds (from flow_list_assets) to move to trash sequentially."),
    mediaId: z.string().optional().describe("Single asset mediaId (from flow_list_assets) to move to trash."),
    title: z.string().optional().describe("Exact or substring title match of the asset to move to trash."),
    thumbnailUrl: z.string().optional().describe("Thumbnail URL or /asb/<token> URL of the asset to move to trash."),
    type: z.enum(["image", "video"]).optional().describe("Optional asset type filter when matching by title or index."),
    index: z.number().int().min(0).optional().describe("0-based tile index among matching tiles."),
    collectionId: z.string().optional().describe("Optional collection UUID if deleting an asset inside a collection."),
    collectionName: z.string().optional().describe("Optional collection name if deleting an asset inside a collection."),
  },
  async (params) => {
    try {
      const res = await flow.deleteAsset(params);
      return jsonText({
        projectId: res.projectId,
        deletedCount: res.deleted.length,
        deleted: res.deleted,
        remainingCount: res.remainingCount,
      });
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.tool(
  "flow_list_collections",
  "List all library collections (库 / 集合) in the current or specified Google Flow project.",
  {
    projectId: z.string().optional().describe("Optional project UUID to open first."),
  },
  async ({ projectId }) => {
    try {
      const res = await flow.listCollections({ projectId });
      return jsonText({ projectId: res.projectId, count: res.collections.length, collections: res.collections });
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.tool(
  "flow_create_collection",
  "Create a new library collection (集合) in the current or specified Google Flow project (reuses existing collection of the same name by default).",
  {
    name: z.string().min(1).describe("Name of the collection to create (e.g. '00-基准锚点')."),
    projectId: z.string().optional().describe("Optional project UUID to open first."),
    reuseExisting: z
      .boolean()
      .optional()
      .default(true)
      .describe("If true (default) and a collection with the same name already exists, return it instead of creating a duplicate."),
  },
  async ({ name, projectId, reuseExisting }) => {
    try {
      const res = await flow.createCollection({ name, projectId, reuseExisting });
      return jsonText(res);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.tool(
  "flow_add_to_collection",
  "Move/add one or more project root assets (images or videos) into a library collection (集合) via Flow's drag-to-collection workflow.",
  {
    projectId: z.string().optional().describe("Optional project UUID to open first."),
    collectionId: z.string().optional().describe("Target collection UUID (from flow_list_collections / flow_create_collection)."),
    collectionName: z.string().optional().describe("Target collection name (exact or unambiguous partial match)."),
    createCollectionIfMissing: z
      .boolean()
      .optional()
      .default(false)
      .describe("If true and collectionName does not exist yet, create the collection automatically first."),
    mediaIds: z
      .array(z.string().min(1))
      .min(1)
      .optional()
      .describe("Batch list of asset mediaIds (from flow_list_assets) to move into the collection."),
    mediaId: z.string().optional().describe("Single asset mediaId to move into the collection."),
    title: z.string().optional().describe("Exact or substring title match of a single asset to move."),
    thumbnailUrl: z.string().optional().describe("Thumbnail URL or /asb/<token> URL of a single asset to move."),
    type: z.enum(["image", "video"]).optional().describe("Optional asset type filter when matching by title or index."),
    index: z.number().int().min(0).optional().describe("0-based tile index among matching root tiles."),
  },
  async (params) => {
    try {
      const res = await flow.addToCollection(params);
      return jsonText({
        projectId: res.projectId,
        collection: res.collection,
        addedCount: res.added.length,
        added: res.added,
        remainingRootCount: res.remainingRootCount,
      });
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.tool(
  "flow_upload_media",
  "Upload one or more local image/video files into the current (or specified) Google Flow project.",
  {
    filePaths: z.array(z.string().min(1)).min(1).describe("Absolute local file paths to upload."),
    projectId: z.string().optional().describe("Optional project UUID to open first."),
  },
  async ({ filePaths, projectId }) => {
    try {
      const res = await flow.uploadMedia({ filePaths, projectId });
      return jsonText(res);
    } catch (err) {
      return errorResult(err);
    }
  },
);

const previewOptions = {
  dryRun: z.boolean().optional().default(false)
    .describe("Configure settings, fill the prompt and preview credits without submitting."),
  dryRunScreenshot: z.boolean().optional().default(true)
    .describe("Capture the dry-run preview. Set false for a faster credit check without a screenshot."),
};

server.tool(
  "flow_generate_image",
  "Generate images in Google Flow Direct Mode (e.g. Nano Banana 3 / 2.1 / 2 Lite), optionally attaching reference images, waiting for completion, and downloading outputs to disk. For non-blocking execution with instant completion/download wakeup, pass waitForCompletion=false (with outputDir/autoDownload if desired) and run the returned watchCommand as a background shell task instead of setting a blind timer.",
  {
    prompt: z.string().min(1).describe("Text prompt describing the image to generate."),
    projectId: z.string().optional().describe("Optional project UUID to open first; defaults to the currently open project."),
    model: z
      .string()
      .optional()
      .describe("Image model name or substring (e.g. 'Nano Banana 3', 'Nano Banana 2.1', 'Nano Banana 2 Lite')."),
    aspectRatio: z
      .string()
      .optional()
      .describe("Aspect ratio (e.g. '16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9', '4:5', '5:4', '4:1', '1:4', '8:1', '1:8')."),
    resolution: z.enum(["1K", "2K", "4K"]).optional().describe("Output resolution (1K or 2K on Nano Banana 3)."),
    thinkingLevel: z
      .enum(["low", "medium", "high", "低", "中", "高"])
      .optional()
      .describe("Reasoning/thinking depth for supported image models."),
    count: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).optional().describe("Number of output images (1-4; default 1)."),
    referenceFiles: z
      .array(z.string())
      .optional()
      .describe("Optional absolute local image paths to upload & attach as prompt references."),
    referenceAssetTitles: z
      .array(z.string())
      .optional()
      .describe("Optional titles of existing assets in the current project to attach as prompt references."),
    waitForCompletion: z
      .boolean()
      .optional()
      .default(false)
      .describe("Defaults to false (recommended, avoids MCP 3m client timeouts & browser lock contention): submits immediately, saves a job snapshot (including outputDir/downloadQuality), and returns watchCommand + nextAction to run as a background shell task for instant wakeup on completion/download. Set true only to block synchronously."),
    timeoutSeconds: z.number().int().positive().optional().describe("Max wait seconds (defaults to 360s for async watchCommand, or 180s when waitForCompletion=true)."),
    autoDownload: z
      .boolean()
      .optional()
      .default(false)
      .describe("Automatically download newly generated images to outputDir (or default download dir). Also saved into the job snapshot when waitForCompletion=false so watchCommand downloads automatically."),
    downloadQuality: z
      .enum(["original", "1k", "2k", "4k", "8k"])
      .optional()
      .default("original")
      .describe("Download resolution for autoDownload ('original' picks the native 1K/2K size; '4k'/'8k' if plan supports upscale)."),
    outputDir: z
      .string()
      .optional()
      .describe("Local directory to save downloaded images. Implies autoDownload=true when provided."),
    ...previewOptions,
  },
  async (params) => {
    try {
      const res = await flow.generateImage(params);
      return jsonText(res);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.tool(
  "flow_generate_video",
  "Generate videos in Google Flow Direct Mode (e.g. Veo 3.1 - Lite, Omni 1.2 Flash), supporting Frames mode (start/end frame) or Ingredients mode (reference assets), credit cost preview via dryRun, waiting, and auto-download. For non-blocking execution with instant completion/download wakeup, pass waitForCompletion=false (with outputDir/autoDownload if desired) and run the returned watchCommand as a background shell task instead of setting a blind timer.",
  {
    prompt: z.string().min(1).describe("Text prompt describing the video scene, motion, and camera work."),
    projectId: z.string().optional().describe("Optional project UUID to open first; defaults to the currently open project."),
    mode: z
      .enum(["frames", "ingredients"])
      .optional()
      .describe("'frames' (首尾帧) or 'ingredients' (素材参考). Auto-selected as 'frames' if startFrame/endFrame is supplied."),
    model: z
      .string()
      .optional()
      .describe("Video model name or substring (e.g. 'Veo 3.1 - Lite', 'Omni 1.2 Flash')."),
    aspectRatio: z.enum(["16:9", "9:16"]).optional().describe("Video aspect ratio ('16:9' or '9:16')."),
    resolution: z.enum(["360p", "720p", "1080p"]).optional().describe("Video generation resolution."),
    durationSeconds: z
      .number()
      .int()
      .min(1)
      .max(30)
      .optional()
      .describe("Target duration in seconds (for models with a duration slider such as Omni 1.2 Flash)."),
    count: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).optional().describe("Number of output videos (1-4; default 1)."),
    startFrameFile: z.string().optional().describe("Local image file path for the Start frame (Frames mode)."),
    startFrameAssetTitle: z.string().optional().describe("Existing project asset title for the Start frame (Frames mode)."),
    endFrameFile: z.string().optional().describe("Local image file path for the End frame (Frames mode)."),
    endFrameAssetTitle: z.string().optional().describe("Existing project asset title for the End frame (Frames mode)."),
    referenceFiles: z
      .array(z.string())
      .optional()
      .describe("Local reference file paths to attach (Ingredients mode)."),
    referenceAssetTitles: z
      .array(z.string())
      .optional()
      .describe("Existing project asset titles to attach (Ingredients mode)."),
    waitForCompletion: z
      .boolean()
      .optional()
      .default(false)
      .describe("Defaults to false (recommended, avoids MCP 3m client timeouts & browser lock contention): submits immediately, saves a job snapshot (including outputDir/downloadQuality), and returns watchCommand + nextAction to run as a background shell task for instant wakeup on completion/download. Set true only to block synchronously."),
    timeoutSeconds: z.number().int().positive().optional().describe("Max wait seconds (defaults to 600s for async watchCommand, or 300s when waitForCompletion=true)."),
    autoDownload: z
      .boolean()
      .optional()
      .default(false)
      .describe("Automatically download newly generated videos. Also saved into the job snapshot when waitForCompletion=false so watchCommand downloads automatically."),
    downloadQuality: z
      .enum(["original", "720p", "1080p", "4k", "gif"])
      .optional()
      .default("original")
      .describe("Download resolution for autoDownload ('original'/'720p', '1080p', '4k', or 'gif')."),
    outputDir: z
      .string()
      .optional()
      .describe("Local directory to save downloaded videos. Implies autoDownload=true when provided."),
    ...previewOptions,
  },
  async (params) => {
    try {
      const res = await flow.generateVideo(params);
      return jsonText(res);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.tool(
  "flow_download_asset",
  "Download an image or video tile from the active Google Flow project to a local path or directory.",
  {
    index: z.number().int().min(0).optional().describe("0-based index among matching tiles (0 = newest/first tile)."),
    type: z.enum(["image", "video"]).optional().describe("Filter by asset type."),
    title: z.string().optional().describe("Substring match against the tile's title."),
    mediaId: z.string().optional().describe("Exact data-media-id of the asset (from flow_list_assets)."),
    quality: z
      .enum(["original", "1k", "2k", "4k", "8k", "720p", "1080p", "gif"])
      .optional()
      .default("original")
      .describe("Download quality. Defaults to 'original' (native 1K/2K for generated images, 720p original for videos). Images also support '1k'/'2k'/'4k'/'8k'; videos support '720p'/'1080p'/'4k'/'gif'."),
    outputPath: z.string().optional().describe("Exact destination file path (including filename)."),
    outputDir: z.string().optional().describe("Destination directory (uses Flow's suggested filename)."),
    timeoutSeconds: z.number().int().positive().optional().describe("Download timeout in seconds (increase for 1080p/4k upscales)."),
  },
  async (params) => {
    try {
      const res = await flow.downloadAsset(params);
      return jsonText(res);
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.tool(
  "flow_screenshot",
  "Capture a fast screenshot of the current Google Flow browser tab (via CDP) for debugging or visual verification.",
  {
    outputPath: z.string().optional().describe("Optional destination PNG path."),
    fullPage: z.boolean().optional().default(false).describe("Capture full scrollable page instead of viewport."),
    includeBase64Image: z
      .boolean()
      .optional()
      .default(false)
      .describe("Also return the PNG inline as an MCP image content block."),
  },
  async ({ outputPath, fullPage, includeBase64Image }) => {
    try {
      const res = await flow.takeScreenshot({ outputPath, fullPage });
      if (includeBase64Image && fs.existsSync(res.screenshotPath)) {
        const b64 = fs.readFileSync(res.screenshotPath).toString("base64");
        return {
          content: [
            { type: "text" as const, text: JSON.stringify(res, null, 2) },
            { type: "image" as const, data: b64, mimeType: "image/png" },
          ],
        };
      }
      return jsonText(res);
    } catch (err) {
      return errorResult(err);
    }
  },
);

let shuttingDown = false;
async function gracefulShutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await browserManager.close().catch(() => {});
  } finally {
    process.exit(0);
  }
}

process.once("SIGINT", () => void gracefulShutdown());
process.once("SIGTERM", () => void gracefulShutdown());
process.stdin.once("end", () => void gracefulShutdown());

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `[google-flow-mcp] started (browser=${config.browserPath}, cdp=${config.cdpUrl}, proxy=${config.proxyServer || "none"}, flowUrl=${config.flowUrl}, sharedLock=${config.sharedLockEnabled ? config.sharedLockPath : "off"})`,
  );
}

main().catch((err) => {
  console.error("[google-flow-mcp] fatal:", err);
  process.exit(1);
});

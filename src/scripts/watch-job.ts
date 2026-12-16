import fs from "node:fs";
import path from "node:path";
import { FlowBrowserManager } from "../browser.js";
import { loadConfig, type FlowConfig } from "../config.js";
import {
  buildAssetBaseline,
  FlowClient,
  type DownloadQuality,
  type FlowJobSnapshot,
} from "../flow-client.js";

interface CliArgs {
  job?: string;
  jobId?: string;
  projectId?: string;
  type?: "image" | "video";
  count?: number;
  timeoutSeconds?: number;
  intervalSeconds?: number;
  download?: boolean;
  outputDir?: string;
  quality?: DownloadQuality;
  dedupe?: boolean;
  quiet: boolean;
  help: boolean;
}

const VALID_QUALITIES = new Set<DownloadQuality>([
  "original",
  "1k",
  "2k",
  "4k",
  "8k",
  "720p",
  "1080p",
  "gif",
]);

function printUsage(): void {
  const usage = `Usage: node dist/scripts/watch-job.js [options]

Watch a Google Flow generation job without holding the shared browser lock,
optionally auto-download new outputs via CDP as soon as they finish, print a
JSON summary to stdout, and exit immediately (triggering reactive wakeup when
run as a background task).

Options:
  --job <path>          Path to job snapshot JSON returned by flow_generate_image / flow_generate_video
  --job-id <id>         Job ID inside FLOW_JOBS_DIR (alternative to --job)
  --project-id <uuid>   Standalone mode: watch an active project without a job file
  --type <image|video>  Override expected asset type (default: job value or image)
  --count <n>           Override expected output count (default: job value or 1)
  --timeout <seconds>   Max wait seconds (default: job value or 360 for image / 600 for video)
  --interval <seconds>  Poll interval in seconds (default: 3)
  --download            Enable auto-download when generation finishes
  --no-download         Disable auto-download even if enabled in job file
  --output-dir <dir>    Directory to save downloaded files (implies --download)
  --quality <q>         Download quality: original|1k|2k|4k|8k|720p|1080p|gif
  --dedupe              Skip assets already downloaded to the same outputDir/quality (default: on)
  --no-dedupe           Force re-downloading even if already recorded in the project ledger
  --quiet               Suppress progress lines on stderr
  -h, --help            Show this help message
`;
  process.stdout.write(usage);
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { quiet: false, help: false };
  const takeValue = (flag: string, idx: number): string => {
    const val = argv[idx + 1];
    if (val === undefined || val.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    switch (token) {
      case "-h":
      case "--help":
        args.help = true;
        break;
      case "--quiet":
        args.quiet = true;
        break;
      case "--download":
        args.download = true;
        break;
      case "--no-download":
        args.download = false;
        break;
      case "--dedupe":
        args.dedupe = true;
        break;
      case "--no-dedupe":
        args.dedupe = false;
        break;
      case "--job":
        args.job = takeValue(token, i);
        i += 1;
        break;
      case "--job-id":
        args.jobId = takeValue(token, i);
        i += 1;
        break;
      case "--project-id":
        args.projectId = takeValue(token, i);
        i += 1;
        break;
      case "--type": {
        const val = takeValue(token, i).toLowerCase();
        if (val !== "image" && val !== "video") {
          throw new Error(`Invalid --type "${val}". Must be "image" or "video".`);
        }
        args.type = val;
        i += 1;
        break;
      }
      case "--count": {
        const val = Number.parseInt(takeValue(token, i), 10);
        if (!Number.isInteger(val) || val < 1 || val > 20) {
          throw new Error(`Invalid --count "${argv[i + 1]}". Must be a positive integer.`);
        }
        args.count = val;
        i += 1;
        break;
      }
      case "--timeout": {
        const val = Number.parseInt(takeValue(token, i), 10);
        if (!Number.isInteger(val) || val < 1) {
          throw new Error(`Invalid --timeout "${argv[i + 1]}". Must be a positive integer (seconds).`);
        }
        args.timeoutSeconds = val;
        i += 1;
        break;
      }
      case "--interval": {
        const val = Number.parseFloat(takeValue(token, i));
        if (!Number.isFinite(val) || val < 1) {
          throw new Error(`Invalid --interval "${argv[i + 1]}". Must be >= 1 second.`);
        }
        args.intervalSeconds = val;
        i += 1;
        break;
      }
      case "--output-dir":
        args.outputDir = path.resolve(takeValue(token, i));
        args.download = true;
        i += 1;
        break;
      case "--quality": {
        const val = takeValue(token, i).toLowerCase() as DownloadQuality;
        if (!VALID_QUALITIES.has(val)) {
          throw new Error(`Invalid --quality "${val}".`);
        }
        args.quality = val;
        i += 1;
        break;
      }
      default:
        throw new Error(`Unknown argument: ${token}. Pass --help for usage.`);
    }
  }

  return args;
}

function exitWithJson(payload: unknown, exitCode: number): never {
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  process.stdout.write(text, () => {
    process.exit(exitCode);
  });
  // Fallback in case stdout callback doesn't fire synchronously
  setTimeout(() => process.exit(exitCode), 250).unref();
  return undefined as never;
}

function mergeConfigWithJob(base: FlowConfig, job?: FlowJobSnapshot): FlowConfig {
  if (!job?.connection) return base;
  const hasExplicitBackendEnv = Boolean(process.env.FLOW_BROWSER_BACKEND || process.env.FLOW_BACKEND);
  const resolvedBackend = hasExplicitBackendEnv ? base.resolvedBackend : job.connection.backend || base.resolvedBackend;
  const egoSpaceName = process.env.FLOW_EGO_SPACE || job.connection.egoSpaceName || base.egoSpaceName;
  const egoProfile = process.env.FLOW_EGO_PROFILE || job.connection.egoProfile || base.egoProfile;
  const egoServerName = process.env.FLOW_EGO_SERVER_NAME || job.connection.egoServerName || base.egoServerName;
  const egoBrowserPath = process.env.FLOW_EGO_BROWSER_PATH || job.connection.egoBrowserPath || base.egoBrowserPath;
  const cdpHost = process.env.FLOW_CDP_HOST || job.connection.cdpHost || base.cdpHost;
  const cdpPort = process.env.FLOW_CDP_PORT ? base.cdpPort : job.connection.cdpPort || base.cdpPort;
  const downloadDir = process.env.FLOW_DOWNLOAD_DIR || job.connection.downloadDir || base.downloadDir;
  const sharedLockEnabled =
    process.env.FLOW_SHARED_LOCK !== undefined ? base.sharedLockEnabled : job.connection.sharedLockEnabled;
  const sharedLockPath = process.env.FLOW_SHARED_LOCK_PATH || job.connection.sharedLockPath || base.sharedLockPath;

  return {
    ...base,
    resolvedBackend,
    egoSpaceName,
    egoProfile,
    egoServerName,
    egoBrowserPath,
    cdpHost,
    cdpPort,
    cdpUrl: `http://${cdpHost}:${cdpPort}`,
    downloadDir,
    sharedLockEnabled,
    sharedLockPath,
  };
}

function persistJobSnapshot(jobFile: string | undefined, snapshot: FlowJobSnapshot | undefined): void {
  if (!jobFile || !snapshot) return;
  try {
    fs.writeFileSync(jobFile, JSON.stringify(snapshot, null, 2), "utf8");
  } catch {
    // Best-effort persistence
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    process.exit(0);
  }

  const baseConfig = loadConfig();
  let jobFile: string | undefined = args.job ? path.resolve(args.job) : undefined;
  if (!jobFile && args.jobId) {
    jobFile = path.join(baseConfig.jobsDir, `${args.jobId.replace(/\.json$/i, "")}.json`);
  }

  let job: FlowJobSnapshot | undefined;
  if (jobFile) {
    if (!fs.existsSync(jobFile)) {
      throw new Error(`Job snapshot file not found: ${jobFile}`);
    }
    job = JSON.parse(fs.readFileSync(jobFile, "utf8")) as FlowJobSnapshot;
  }

  const projectId = args.projectId || job?.projectId;
  if (!projectId) {
    throw new Error("Provide --job <path>, --job-id <id>, or --project-id <uuid>. Pass --help for usage.");
  }

  const expectedType = args.type || job?.expectedType || "image";
  const expectedCount = args.count ?? job?.expectedCount ?? 1;
  const timeoutSeconds = args.timeoutSeconds ?? job?.timeoutSeconds ?? (expectedType === "video" ? 600 : 360);
  const pollIntervalSeconds = args.intervalSeconds ?? 3;
  const outputDir = args.outputDir ?? job?.outputDir;
  const autoDownload = args.download ?? Boolean(job?.autoDownload || outputDir);
  const downloadQuality: DownloadQuality = args.quality ?? job?.downloadQuality ?? "original";

  const config = mergeConfigWithJob(baseConfig, job);
  const browserManager = new FlowBrowserManager(config, { enableIdleTimer: false });
  const flow = new FlowClient(browserManager);
  const releaseWatcherLease = browserManager.acquireWatcherLease({
    jobId: job?.jobId,
    projectId,
  });

  const cleanupBrowserOnExit = async (): Promise<void> => {
    releaseWatcherLease();
    if (
      config.resolvedBackend === "ego" &&
      config.egoIdleReleaseMs > 0 &&
      !browserManager.hasActiveWatcherLeases(true) &&
      !browserManager.isCrossProcessLockHeldByOther()
    ) {
      await browserManager
        .withLock(
          async () => {
            if (!browserManager.hasActiveWatcherLeases(true)) {
              await browserManager.finishEgoSpace({
                keepTabs: true,
                onlyIfAgentOwned: true,
                closeBridge: true,
              });
            }
          },
          { skipRescheduleIdle: true },
        )
        .catch(() => {});
    }
    await browserManager.close().catch(() => {});
  };

  let lastLogSig = "";
  let lastLogTime = 0;

  try {
    // If invoked standalone without a job snapshot, capture all currently completed tiles as the baseline
    let baseline = job?.baseline;
    if (!baseline) {
      const listed = await flow.listAssets({ projectId });
      const completedBefore = listed.assets.filter((a) => !a.isGenerating);
      baseline = buildAssetBaseline(completedBefore, expectedType);
    }

    const result = await flow.watchGenerationJob({
      projectId,
      projectUrl: job?.projectUrl,
      expectedType,
      expectedCount,
      baseline,
      timeoutSeconds,
      pollIntervalSeconds,
      autoDownload,
      outputDir,
      downloadQuality,
      dedupeDownloads: args.dedupe ?? true,
      onProgress: (info) => {
        if (args.quiet) return;
        const sig = `${info.status}:${info.readyCount}/${info.expectedCount}:gen=${info.generatingCount}`;
        const now = Date.now();
        if (sig !== lastLogSig || now - lastLogTime >= 30_000) {
          lastLogSig = sig;
          lastLogTime = now;
          process.stderr.write(
            `[watch-job] ${info.elapsedSeconds}s (poll #${info.poll}): status=${info.status}, ready=${info.readyCount}/${info.expectedCount}, generating=${info.generatingCount}\n`,
          );
        }
      },
    });

    const finalPayload = {
      jobId: job?.jobId,
      jobFile,
      ...result,
      downloadErrors: result.downloadErrors.length > 0 ? result.downloadErrors : undefined,
    };

    if (job) {
      job.status = result.timedOut ? "timeout" : result.completed ? "completed" : "error";
      job.completedAt = new Date().toISOString();
      job.elapsedSeconds = result.elapsedSeconds;
      job.newAssets = result.newAssets;
      job.downloads = result.downloads;
      job.skippedDuplicates = result.skippedDuplicates;
      job.downloadErrors = result.downloadErrors.length > 0 ? result.downloadErrors : undefined;
      job.warning = result.warning;
      persistJobSnapshot(jobFile, job);
    }

    const ok = result.completed && !result.timedOut && result.downloadErrors.length === 0;
    await cleanupBrowserOnExit();
    exitWithJson(finalPayload, ok ? 0 : 1);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (job) {
      job.status = "error";
      job.completedAt = new Date().toISOString();
      job.error = message;
      persistJobSnapshot(jobFile, job);
    }
    await cleanupBrowserOnExit();
    exitWithJson(
      {
        jobId: job?.jobId,
        jobFile,
        completed: false,
        timedOut: false,
        projectId,
        error: message,
      },
      1,
    );
  }
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  exitWithJson({ completed: false, error: message }, 1);
});

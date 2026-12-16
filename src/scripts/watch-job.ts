import fs from "node:fs";
import path from "node:path";
import { FlowBrowserManager } from "../browser.js";
import { loadConfig, type FlowConfig } from "../config.js";
import {
  buildAssetBaseline,
  FlowClient,
  type DownloadQuality,
  type FlowJobSnapshot,
  type WatchJobOptions,
  type WatchJobResult,
} from "../flow-client.js";

interface CliArgs {
  jobs: string[];
  jobIds: string[];
  projectId?: string;
  type?: "image" | "video";
  count?: number;
  timeoutSeconds?: number;
  intervalSeconds?: number;
  download?: boolean;
  outputDir?: string;
  quality?: DownloadQuality;
  dedupe?: boolean;
  downloadRetries?: number;
  downloadTimeoutSeconds?: number;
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

Watch one or more Google Flow generation jobs without holding the shared browser lock,
optionally auto-download new outputs as soon as each job finishes, print a JSON summary
to stdout, and exit immediately (triggering reactive wakeup when run as a background task).

Options:
  --job <path>               Path to job snapshot JSON (repeatable to watch multiple concurrent jobs)
  --job-id <id>              Job ID inside FLOW_JOBS_DIR (repeatable, alternative to --job)
  --project-id <uuid>        Standalone mode: watch an active project without a job file
  --type <image|video>       Override expected asset type (default: job value or image)
  --count <n>                Override expected output count (default: job value or 1)
  --timeout <seconds>        Max wait seconds (default: job value or 360 for image / 600 for video)
  --interval <seconds>       Poll interval in seconds (default: 3)
  --download                 Enable auto-download when generation finishes
  --no-download              Disable auto-download even if enabled in job file
  --output-dir <dir>         Directory to save downloaded files (implies --download)
  --quality <q>              Download quality: original|1k|2k|4k|8k|720p|1080p|gif
  --dedupe                   Skip assets already downloaded to the same outputDir/quality (default: on)
  --no-dedupe                Force re-downloading even if already recorded in the project ledger
  --download-retries <n>     Max automatic retries per failed/timed-out download (default: 2)
  --download-timeout <sec>   Per-attempt download wait timeout in seconds (default: 60 / 180 for upscale)
  --quiet                    Suppress progress lines on stderr
  -h, --help                 Show this help message
`;
  process.stdout.write(usage);
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { jobs: [], jobIds: [], quiet: false, help: false };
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
        args.jobs.push(takeValue(token, i));
        i += 1;
        break;
      case "--job-id":
        args.jobIds.push(takeValue(token, i));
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
      case "--download-retries": {
        const val = Number.parseInt(takeValue(token, i), 10);
        if (!Number.isInteger(val) || val < 0 || val > 5) {
          throw new Error(`Invalid --download-retries "${argv[i + 1]}". Must be an integer 0..5.`);
        }
        args.downloadRetries = val;
        i += 1;
        break;
      }
      case "--download-timeout": {
        const val = Number.parseInt(takeValue(token, i), 10);
        if (!Number.isInteger(val) || val < 5) {
          throw new Error(`Invalid --download-timeout "${argv[i + 1]}". Must be an integer >= 5 seconds.`);
        }
        args.downloadTimeoutSeconds = val;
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

function applyResultToSnapshot(snapshot: FlowJobSnapshot, result: WatchJobResult): void {
  snapshot.status = result.timedOut ? "timeout" : result.completed ? "completed" : "error";
  snapshot.completedAt = new Date().toISOString();
  snapshot.elapsedSeconds = result.elapsedSeconds;
  snapshot.attributionMode = result.attributionMode;
  snapshot.timings = result.timings;
  snapshot.newAssets = result.newAssets;
  snapshot.downloads = result.downloads;
  snapshot.skippedDuplicates = result.skippedDuplicates;
  snapshot.downloadErrors = result.downloadErrors.length > 0 ? result.downloadErrors : undefined;
  snapshot.warning = result.warning;
}

function formatMs(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return "-";
  return `${(ms / 1000).toFixed(1)}s`;
}

function logJobSummaryToStderr(result: WatchJobResult, quiet: boolean): void {
  if (quiet) return;
  const label = result.jobId ? `${result.jobId} ` : "";
  const mode = result.attributionMode ? `mode=${result.attributionMode}, ` : "";
  const settle = result.timings?.settleMs !== undefined ? `settle=${formatMs(result.timings.settleMs)}, ` : "";
  const dlSummary =
    result.downloads.length > 0
      ? result.downloads
          .map((d) => {
            const t = d.timings;
            const timingDetail = t
              ? ` [open=${formatMs(t.openMenuMs)}, trig=${formatMs(t.triggerMenuMs)}, wait=${formatMs(t.waitDownloadEventMs)}, save=${formatMs(t.saveFileMs)}, tries=${t.attempts ?? 1}]`
              : "";
            return `${d.filename}${timingDetail}`;
          })
          .join("; ")
      : `${result.newAssets.length} asset(s), 0 downloaded`;
  const errNote = result.downloadErrors.length > 0 ? `, errors=${result.downloadErrors.length}` : "";
  process.stderr.write(
    `[watch-job] ${label}done (${mode}${settle}elapsed=${result.elapsedSeconds}s${errNote}): ${dlSummary}\n`,
  );
}

interface LoadedJobEntry {
  jobFile?: string;
  job?: FlowJobSnapshot;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    process.exit(0);
  }

  const baseConfig = loadConfig();
  const jobFiles: string[] = [
    ...args.jobs.map((p) => path.resolve(p)),
    ...args.jobIds.map((id) => path.join(baseConfig.jobsDir, `${id.replace(/\.json$/i, "")}.json`)),
  ];

  const loadedEntries: LoadedJobEntry[] = [];
  if (jobFiles.length > 0) {
    for (const jf of jobFiles) {
      if (!fs.existsSync(jf)) {
        throw new Error(`Job snapshot file not found: ${jf}`);
      }
      const parsed = JSON.parse(fs.readFileSync(jf, "utf8")) as FlowJobSnapshot;
      loadedEntries.push({ jobFile: jf, job: parsed });
    }
  } else if (args.projectId) {
    loadedEntries.push({});
  } else {
    throw new Error("Provide --job <path>, --job-id <id>, or --project-id <uuid>. Pass --help for usage.");
  }

  const isMultiJob = loadedEntries.length > 1;
  const pollIntervalSeconds = args.intervalSeconds ?? 3;
  const firstJob = loadedEntries[0].job;
  const config = mergeConfigWithJob(baseConfig, firstJob);
  const browserManager = new FlowBrowserManager(config, { enableIdleTimer: false });
  const flow = new FlowClient(browserManager);
  const releaseWatcherLease = browserManager.acquireWatcherLease({
    jobId: isMultiJob ? `batch-${loadedEntries.length}` : firstJob?.jobId,
    projectId: args.projectId || firstJob?.projectId,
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

  const lastLogByJob = new Map<string, { sig: string; time: number }>();

  try {
    const watchOptionsList: WatchJobOptions[] = [];

    for (const entry of loadedEntries) {
      const job = entry.job;
      const projectId = args.projectId || job?.projectId;
      if (!projectId) {
        throw new Error(`Missing projectId in job file: ${entry.jobFile || "(standalone)"}`);
      }

      const expectedType = args.type || job?.expectedType || "image";
      const expectedCount = args.count ?? job?.expectedCount ?? 1;
      const timeoutSeconds = args.timeoutSeconds ?? job?.timeoutSeconds ?? (expectedType === "video" ? 600 : 360);
      const outputDir = args.outputDir ?? job?.outputDir;
      const autoDownload = args.download ?? Boolean(job?.autoDownload || outputDir);
      const downloadQuality: DownloadQuality = args.quality ?? job?.downloadQuality ?? "original";

      let baseline = job?.baseline;
      if (!baseline) {
        const listed = await flow.listAssets({ projectId });
        const completedBefore = listed.assets.filter((a) => !a.isGenerating);
        baseline = buildAssetBaseline(completedBefore, expectedType);
      }

      const logKey = job?.jobId || projectId;
      watchOptionsList.push({
        jobId: job?.jobId,
        projectId,
        projectUrl: job?.projectUrl,
        expectedType,
        expectedCount,
        baseline,
        waveId: job?.waveId,
        slotOffset: job?.slotOffset,
        waveBaseline: job?.waveBaseline,
        trackedMediaIds: job?.trackedMediaIds,
        timeoutSeconds,
        pollIntervalSeconds,
        autoDownload,
        outputDir,
        downloadQuality,
        dedupeDownloads: args.dedupe ?? true,
        downloadRetries: args.downloadRetries,
        downloadTimeoutSeconds: args.downloadTimeoutSeconds,
        onProgress: (info) => {
          if (args.quiet) return;
          const sig = `${info.status}:${info.readyCount}/${info.expectedCount}:gen=${info.generatingCount}`;
          const now = Date.now();
          const prev = lastLogByJob.get(logKey);
          if (!prev || prev.sig !== sig || now - prev.time >= 30_000) {
            lastLogByJob.set(logKey, { sig, time: now });
            const prefix = isMultiJob && info.jobId ? `[${info.jobId}] ` : "";
            process.stderr.write(
              `[watch-job] ${prefix}${info.elapsedSeconds}s (poll #${info.poll}): status=${info.status}, ready=${info.readyCount}/${info.expectedCount}, generating=${info.generatingCount}\n`,
            );
          }
        },
      });
    }

    const results = await flow.watchGenerationJobs(watchOptionsList, {
      pollIntervalSeconds,
      onJobDone: (result, idx) => {
        const entry = loadedEntries[idx];
        if (entry?.job) {
          applyResultToSnapshot(entry.job, result);
          persistJobSnapshot(entry.jobFile, entry.job);
        }
        logJobSummaryToStderr(result, args.quiet);
      },
    });

    await cleanupBrowserOnExit();

    if (!isMultiJob) {
      const result = results[0];
      const entry = loadedEntries[0];
      const finalPayload = {
        jobId: entry.job?.jobId,
        jobFile: entry.jobFile,
        ...result,
        downloadErrors: result.downloadErrors.length > 0 ? result.downloadErrors : undefined,
      };
      const ok = result.completed && !result.timedOut && result.downloadErrors.length === 0;
      exitWithJson(finalPayload, ok ? 0 : 1);
    }

    const jobPayloads = results.map((result, idx) => ({
      jobId: loadedEntries[idx].job?.jobId ?? result.jobId,
      jobFile: loadedEntries[idx].jobFile,
      ...result,
      downloadErrors: result.downloadErrors.length > 0 ? result.downloadErrors : undefined,
    }));
    const completedJobs = results.filter((r) => r.completed && !r.timedOut && r.downloadErrors.length === 0).length;
    const timedOutJobs = results.filter((r) => r.timedOut).length;
    const failedJobs = results.length - completedJobs;
    const multiPayload = {
      completed: failedJobs === 0,
      timedOut: timedOutJobs > 0,
      totalJobs: results.length,
      completedJobs,
      failedJobs,
      jobs: jobPayloads,
    };
    exitWithJson(multiPayload, failedJobs === 0 ? 0 : 1);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    for (const entry of loadedEntries) {
      if (entry.job && entry.job.status === "pending") {
        entry.job.status = "error";
        entry.job.completedAt = new Date().toISOString();
        entry.job.error = message;
        persistJobSnapshot(entry.jobFile, entry.job);
      }
    }
    await cleanupBrowserOnExit();
    exitWithJson(
      {
        jobId: isMultiJob ? undefined : loadedEntries[0]?.job?.jobId,
        jobFile: isMultiJob ? undefined : loadedEntries[0]?.jobFile,
        completed: false,
        timedOut: false,
        projectId: args.projectId || firstJob?.projectId,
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

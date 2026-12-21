import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface FlowConfig {
  cdpHost: string;
  cdpPort: number;
  cdpUrl: string;
  browserPath: string;
  chromePath: string;
  profileDir: string;
  flowUrl: string;
  proxyServer?: string;
  downloadDir: string;
  debugDir: string;
  jobsDir: string;
  sharedLockEnabled: boolean;
  sharedLockPath: string;
  sharedLockTimeoutMs: number;
  fastMinimizedControls?: boolean;
}

export interface DetectEnv {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homedir?: string;
  existsSync?: (p: string) => boolean;
}

function defaultExists(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

export function detectBrowserPath(opts: DetectEnv = {}): string | undefined {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const homedir = opts.homedir ?? os.homedir();
  const existsSync = opts.existsSync ?? defaultExists;

  const explicit = env.FLOW_BROWSER_PATH?.trim() || env.FLOW_CHROME_PATH?.trim();
  if (explicit && existsSync(explicit)) {
    return explicit;
  }

  const candidates: string[] = [];
  if (platform === "win32") {
    const programFiles = env["PROGRAMFILES"] || "C:\\Program Files";
    const programFilesX86 = env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const localAppData = env.LOCALAPPDATA || path.join(homedir, "AppData", "Local");
    candidates.push(
      path.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
    );
  } else if (platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    );
  } else {
    candidates.push("/usr/bin/google-chrome", "/usr/bin/chromium-browser", "/usr/bin/chromium");
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

export function inferBrowserLabel(browserPath?: string): string {
  const lower = (browserPath || "").toLowerCase();
  if (lower.includes("msedge") || lower.includes("microsoft edge")) return "Microsoft Edge (CDP)";
  if (lower.includes("chrome")) return "Google Chrome (CDP)";
  return "Chromium browser (CDP)";
}

export function loadConfig(opts: DetectEnv = {}): FlowConfig {
  const env = opts.env ?? process.env;
  const homedir = opts.homedir ?? os.homedir();

  const cdpHost = env.FLOW_CDP_HOST || "127.0.0.1";
  const cdpPort = Number.parseInt(env.FLOW_CDP_PORT || "9333", 10);
  const baseDataDir =
    env.FLOW_DATA_DIR ||
    path.join(env.LOCALAPPDATA || path.join(homedir, ".local", "share"), "google-flow-mcp");

  const browserPath = detectBrowserPath(opts);
  if (!browserPath) {
    throw new Error(
      "Could not find Chrome or Edge executable. Install Google Chrome or set FLOW_BROWSER_PATH / FLOW_CHROME_PATH.",
    );
  }

  const profileDir = env.FLOW_PROFILE_DIR || path.join(baseDataDir, "chrome-profile");
  const downloadDir = env.FLOW_DOWNLOAD_DIR || path.join(baseDataDir, "downloads");
  const debugDir = env.FLOW_DEBUG_DIR || path.join(baseDataDir, "debug");
  const jobsDir = env.FLOW_JOBS_DIR || path.join(baseDataDir, "jobs");
  const flowUrl = env.FLOW_URL || "https://flow.google.com/";
  const proxyServer = env.FLOW_PROXY_SERVER?.trim() || undefined;
  const sharedLockEnv = (env.FLOW_SHARED_LOCK ?? "true").trim().toLowerCase();
  const sharedLockEnabled = !["0", "false", "no", "off"].includes(sharedLockEnv);
  const sharedLockPath = env.FLOW_SHARED_LOCK_PATH?.trim() || path.join(baseDataDir, `flow-cdp-${cdpPort}.lock`);
  const parsedLockTimeout = Number.parseInt(env.FLOW_SHARED_LOCK_TIMEOUT_MS || "180000", 10);
  const sharedLockTimeoutMs = Number.isFinite(parsedLockTimeout) && parsedLockTimeout > 0 ? parsedLockTimeout : 180_000;

  return {
    cdpHost,
    cdpPort,
    cdpUrl: `http://${cdpHost}:${cdpPort}`,
    browserPath,
    chromePath: browserPath,
    profileDir,
    flowUrl,
    proxyServer,
    downloadDir,
    debugDir,
    jobsDir,
    sharedLockEnabled,
    sharedLockPath,
    sharedLockTimeoutMs,
    fastMinimizedControls: !/^(false|off|0|no)$/i.test(env.FLOW_FAST_MINIMIZED_CONTROLS?.trim() ?? ""),
  };
}

export function ensureDir(dirPath: string): string {
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

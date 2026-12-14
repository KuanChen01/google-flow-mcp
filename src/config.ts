import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface FlowConfig {
  cdpHost: string;
  cdpPort: number;
  cdpUrl: string;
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

function detectChromePath(): string {
  if (process.env.FLOW_CHROME_PATH && fs.existsSync(process.env.FLOW_CHROME_PATH)) {
    return process.env.FLOW_CHROME_PATH;
  }

  const candidates: string[] = [];
  if (process.platform === "win32") {
    const programFiles = process.env["PROGRAMFILES"] || "C:\\Program Files";
    const programFilesX86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    candidates.push(
      path.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    );
  } else {
    candidates.push("/usr/bin/google-chrome", "/usr/bin/chromium-browser", "/usr/bin/chromium");
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `Could not find Chrome executable. Set FLOW_CHROME_PATH environment variable. Checked: ${candidates.join(", ")}`,
  );
}

export function loadConfig(): FlowConfig {
  const cdpHost = process.env.FLOW_CDP_HOST || "127.0.0.1";
  const cdpPort = Number.parseInt(process.env.FLOW_CDP_PORT || "9333", 10);
  const baseDataDir =
    process.env.FLOW_DATA_DIR ||
    path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), ".local", "share"), "google-flow-mcp");

  const profileDir = process.env.FLOW_PROFILE_DIR || path.join(baseDataDir, "chrome-profile");
  const downloadDir = process.env.FLOW_DOWNLOAD_DIR || path.join(baseDataDir, "downloads");
  const debugDir = process.env.FLOW_DEBUG_DIR || path.join(baseDataDir, "debug");
  const jobsDir = process.env.FLOW_JOBS_DIR || path.join(baseDataDir, "jobs");
  const flowUrl = process.env.FLOW_URL || "https://flow.google.com/";
  const proxyServer = process.env.FLOW_PROXY_SERVER?.trim() || undefined;
  const sharedLockEnv = (process.env.FLOW_SHARED_LOCK ?? "true").trim().toLowerCase();
  const sharedLockEnabled = !["0", "false", "no", "off"].includes(sharedLockEnv);
  const sharedLockPath =
    process.env.FLOW_SHARED_LOCK_PATH?.trim() || path.join(baseDataDir, `flow-cdp-${cdpPort}.lock`);
  const parsedLockTimeout = Number.parseInt(process.env.FLOW_SHARED_LOCK_TIMEOUT_MS || "180000", 10);
  const sharedLockTimeoutMs = Number.isFinite(parsedLockTimeout) && parsedLockTimeout > 0 ? parsedLockTimeout : 180_000;

  return {
    cdpHost,
    cdpPort,
    cdpUrl: `http://${cdpHost}:${cdpPort}`,
    chromePath: detectChromePath(),
    profileDir,
    flowUrl,
    proxyServer,
    downloadDir,
    debugDir,
    jobsDir,
    sharedLockEnabled,
    sharedLockPath,
    sharedLockTimeoutMs,
    fastMinimizedControls: !/^(false|off|0|no)$/i.test(process.env.FLOW_FAST_MINIMIZED_CONTROLS?.trim() ?? ""),
  };
}

export function ensureDir(dirPath: string): string {
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

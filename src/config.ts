import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type BrowserBackend = "auto" | "ego" | "cdp";
export type ResolvedBackend = "ego" | "cdp";

export interface FlowConfig {
  backend: BrowserBackend;
  resolvedBackend: ResolvedBackend;
  egoBrowserPath?: string;
  egoAppPath?: string;
  egoSpaceName: string;
  egoProfile?: string;
  egoServerName?: string;
  egoAutoHandOff: boolean;
  egoIdleReleaseMs: number;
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
  readdirSync?: (p: string) => string[];
}

function defaultExists(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function defaultReaddir(p: string): string[] {
  try {
    return fs.readdirSync(p);
  } catch {
    return [];
  }
}

function findInPath(
  names: string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  existsSync: (p: string) => boolean,
): string | undefined {
  const pathVal = env.PATH || env.Path || "";
  const sep = platform === "win32" ? ";" : ":";
  const dirs = pathVal
    .split(sep)
    .map((d) => d.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);

  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

function compareVersionDesc(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

export function isEgoExecutablePath(filePath?: string): boolean {
  if (!filePath) return false;
  const normalized = filePath.replace(/\\/g, "/").toLowerCase();
  const base = path.posix.basename(normalized);
  return (
    base === "ego.exe" ||
    base === "ego" ||
    base === "ego lite" ||
    base === "ego-browser.exe" ||
    base === "ego-browser" ||
    normalized.includes("/citro labs/ego") ||
    normalized.includes("/ego lite.app/")
  );
}

export function detectEgoAppPath(opts: DetectEnv = {}): string | undefined {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const homedir = opts.homedir ?? os.homedir();
  const existsSync = opts.existsSync ?? defaultExists;

  if (env.FLOW_EGO_APP_PATH && existsSync(env.FLOW_EGO_APP_PATH)) {
    return env.FLOW_EGO_APP_PATH;
  }

  const candidates: string[] = [];
  if (platform === "win32") {
    const programFiles = env["PROGRAMFILES"] || "C:\\Program Files";
    const programFilesX86 = env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const localAppData = env.LOCALAPPDATA || path.join(homedir, "AppData", "Local");
    candidates.push(
      path.join(programFiles, "Citro Labs", "ego lite", "Application", "ego.exe"),
      path.join(programFilesX86, "Citro Labs", "ego lite", "Application", "ego.exe"),
      path.join(localAppData, "Citro Labs", "ego lite", "Application", "ego.exe"),
      path.join(programFiles, "Citro Labs", "ego", "Application", "ego.exe"),
      path.join(localAppData, "Citro Labs", "ego", "Application", "ego.exe"),
    );
  } else if (platform === "darwin") {
    candidates.push(
      "/Applications/ego lite.app/Contents/MacOS/ego lite",
      "/Applications/ego.app/Contents/MacOS/ego",
      path.join(homedir, "Applications", "ego lite.app", "Contents", "MacOS", "ego lite"),
      path.join(homedir, "Applications", "ego.app", "Contents", "MacOS", "ego"),
    );
  } else {
    candidates.push("/usr/bin/ego-lite", "/usr/bin/ego", "/opt/ego-lite/ego");
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function detectEgoBrowserPath(opts: DetectEnv = {}): string | undefined {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const homedir = opts.homedir ?? os.homedir();
  const existsSync = opts.existsSync ?? defaultExists;
  const readdirSync = opts.readdirSync ?? defaultReaddir;

  if (env.FLOW_EGO_BROWSER_PATH && existsSync(env.FLOW_EGO_BROWSER_PATH)) {
    return env.FLOW_EGO_BROWSER_PATH;
  }

  const candidates: string[] = [];
  if (platform === "win32") {
    const programFiles = env["PROGRAMFILES"] || "C:\\Program Files";
    const programFilesX86 = env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const localAppData = env.LOCALAPPDATA || path.join(homedir, "AppData", "Local");

    candidates.push(
      path.join(homedir, ".local", "share", "ego", "active_version_dir", "ego-browser.exe"),
      path.join(programFiles, "Citro Labs", "ego lite", "Application", "Current", "ego-browser.exe"),
      path.join(programFilesX86, "Citro Labs", "ego lite", "Application", "Current", "ego-browser.exe"),
      path.join(localAppData, "Citro Labs", "ego lite", "Application", "Current", "ego-browser.exe"),
      path.join(programFiles, "Citro Labs", "ego", "Application", "Current", "ego-browser.exe"),
    );

    const appRoots = [
      path.join(programFiles, "Citro Labs", "ego lite", "Application"),
      path.join(programFilesX86, "Citro Labs", "ego lite", "Application"),
      path.join(localAppData, "Citro Labs", "ego lite", "Application"),
    ];
    for (const root of appRoots) {
      const versionDirs = readdirSync(root)
        .filter((name) => /^\d+(\.\d+)+$/.test(name))
        .sort(compareVersionDesc);
      for (const ver of versionDirs) {
        candidates.push(path.join(root, ver, "ego-browser.exe"));
      }
    }
  } else if (platform === "darwin") {
    candidates.push(
      path.join(homedir, ".local", "share", "ego", "active_version_dir", "ego-browser"),
      "/Applications/ego lite.app/Contents/MacOS/ego-browser",
      "/Applications/ego lite.app/Contents/Resources/ego-browser",
      "/Applications/ego.app/Contents/MacOS/ego-browser",
      path.join(homedir, "Applications", "ego lite.app", "Contents", "MacOS", "ego-browser"),
    );
  } else {
    candidates.push(
      path.join(homedir, ".local", "share", "ego", "active_version_dir", "ego-browser"),
      "/usr/local/bin/ego-browser",
      "/usr/bin/ego-browser",
    );
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  const pathNames = platform === "win32" ? ["ego-browser.exe", "ego-browser.cmd", "ego-browser"] : ["ego-browser"];
  return findInPath(pathNames, env, platform, existsSync);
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

  // Prioritize Ego browser executable before Chrome / Edge / Chromium
  const egoApp = detectEgoAppPath(opts);
  if (egoApp) {
    return egoApp;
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

export function parseBackendEnv(raw?: string): BrowserBackend {
  const v = (raw || "auto").trim().toLowerCase();
  if (v === "ego" || v === "ego-native" || v === "ego-lite") return "ego";
  if (v === "cdp" || v === "chrome" || v === "playwright") return "cdp";
  return "auto";
}

export function resolveBackend(
  requested: BrowserBackend,
  egoBrowserPath?: string,
  explicitBrowserPath?: string,
): ResolvedBackend {
  if (requested === "ego") return "ego";
  if (requested === "cdp") return "cdp";
  // In auto mode: respect explicit non-Ego browser override (e.g. FLOW_CHROME_PATH=chrome.exe)
  if (explicitBrowserPath && !isEgoExecutablePath(explicitBrowserPath)) {
    return "cdp";
  }
  return egoBrowserPath ? "ego" : "cdp";
}

export function inferBrowserLabel(backend: ResolvedBackend, browserPath?: string): string {
  if (backend === "ego") return "Ego browser (native)";
  if (isEgoExecutablePath(browserPath)) return "Ego browser (CDP)";
  const lower = (browserPath || "").toLowerCase();
  if (lower.includes("msedge") || lower.includes("microsoft edge")) return "Microsoft Edge (CDP)";
  if (lower.includes("chrome")) return "Google Chrome (CDP)";
  return "Chromium browser (CDP)";
}

function sanitizeLockSlug(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "default";
}

export function loadConfig(opts: DetectEnv = {}): FlowConfig {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const homedir = opts.homedir ?? os.homedir();

  const cdpHost = env.FLOW_CDP_HOST || "127.0.0.1";
  const cdpPort = Number.parseInt(env.FLOW_CDP_PORT || "9333", 10);
  const baseDataDir =
    env.FLOW_DATA_DIR ||
    path.join(env.LOCALAPPDATA || path.join(homedir, ".local", "share"), "google-flow-mcp");

  const backend = parseBackendEnv(env.FLOW_BROWSER_BACKEND || env.FLOW_BACKEND);
  const egoBrowserPath = detectEgoBrowserPath(opts);
  const egoAppPath = detectEgoAppPath(opts);
  const explicitBrowserPath = env.FLOW_BROWSER_PATH?.trim() || env.FLOW_CHROME_PATH?.trim() || undefined;
  const resolvedBackend = resolveBackend(backend, egoBrowserPath, explicitBrowserPath);
  const detectedBrowserPath = detectBrowserPath(opts);

  if (resolvedBackend === "cdp" && !detectedBrowserPath) {
    throw new Error(
      "Could not find Ego, Chrome, or Edge executable. Install ego lite or set FLOW_BROWSER_PATH / FLOW_CHROME_PATH.",
    );
  }
  if (backend === "ego" && !egoBrowserPath) {
    throw new Error(
      "FLOW_BROWSER_BACKEND=ego was requested, but ego-browser executable was not found. Install ego lite or set FLOW_EGO_BROWSER_PATH.",
    );
  }

  const egoSpaceName = env.FLOW_EGO_SPACE?.trim() || "Google Flow";
  const egoProfile = env.FLOW_EGO_PROFILE?.trim() || undefined;
  const egoServerName = env.FLOW_EGO_SERVER_NAME?.trim() || undefined;
  const egoAutoHandOff = !/^(false|off|0|no)$/i.test(env.FLOW_EGO_AUTO_HANDOFF?.trim() ?? "");
  const rawIdleRelease = env.FLOW_EGO_IDLE_RELEASE_SECONDS?.trim();
  let egoIdleReleaseMs = 30_000;
  if (rawIdleRelease !== undefined && rawIdleRelease !== "") {
    if (/^(false|off|no)$/i.test(rawIdleRelease)) {
      egoIdleReleaseMs = 0;
    } else {
      const parsedSeconds = Number.parseFloat(rawIdleRelease);
      if (Number.isFinite(parsedSeconds)) {
        egoIdleReleaseMs = parsedSeconds > 0 ? Math.round(parsedSeconds * 1000) : 0;
      }
    }
  }

  const profileDir = env.FLOW_PROFILE_DIR || path.join(baseDataDir, "chrome-profile");
  const downloadDir = env.FLOW_DOWNLOAD_DIR || path.join(baseDataDir, "downloads");
  const debugDir = env.FLOW_DEBUG_DIR || path.join(baseDataDir, "debug");
  const jobsDir = env.FLOW_JOBS_DIR || path.join(baseDataDir, "jobs");
  const flowUrl = env.FLOW_URL || "https://flow.google.com/";
  const proxyServer = env.FLOW_PROXY_SERVER?.trim() || undefined;
  const sharedLockEnv = (env.FLOW_SHARED_LOCK ?? "true").trim().toLowerCase();
  const sharedLockEnabled = !["0", "false", "no", "off"].includes(sharedLockEnv);
  const defaultLockFile =
    resolvedBackend === "ego"
      ? `flow-ego-${sanitizeLockSlug(egoSpaceName)}.lock`
      : `flow-cdp-${cdpPort}.lock`;
  const sharedLockPath = env.FLOW_SHARED_LOCK_PATH?.trim() || path.join(baseDataDir, defaultLockFile);
  const parsedLockTimeout = Number.parseInt(env.FLOW_SHARED_LOCK_TIMEOUT_MS || "180000", 10);
  const sharedLockTimeoutMs = Number.isFinite(parsedLockTimeout) && parsedLockTimeout > 0 ? parsedLockTimeout : 180_000;

  const browserPath = detectedBrowserPath || egoAppPath || "";

  return {
    backend,
    resolvedBackend,
    egoBrowserPath,
    egoAppPath,
    egoSpaceName,
    egoProfile,
    egoServerName,
    egoAutoHandOff,
    egoIdleReleaseMs,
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

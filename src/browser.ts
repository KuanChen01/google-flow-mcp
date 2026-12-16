import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import {
  ensureDir,
  inferBrowserLabel,
  isEgoExecutablePath,
  resolveBackend,
  type BrowserBackend,
  type FlowConfig,
  type ResolvedBackend,
} from "./config.js";
import {
  EgoBridge,
  type EgoFinishSpaceRpcResult,
  type EgoFlowTabResult,
  type EgoProfileInfo,
  type EgoSpaceInfo,
} from "./ego/bridge.js";
import { EgoPage } from "./ego/locator.js";
import { resolveUniqueFilePath, sanitizeDownloadFilename } from "./filename.js";
import type { FlowPage } from "./page-types.js";

export { sanitizeDownloadFilename };

export type FlowGateState =
  | "ready"
  | "loading"
  | "needs_login"
  | "needs_human_verification"
  | "not_on_flow"
  | "unknown";

export interface PageHealth {
  state: FlowGateState;
  loggedIn: boolean;
  url: string;
  title: string;
  accountLabel?: string;
  reason?: string;
  handedOff?: boolean;
}

export interface DownloadTimings {
  openMenuMs?: number;
  triggerMenuMs?: number;
  waitDownloadEventMs?: number;
  saveFileMs?: number;
  totalMs?: number;
  attempts?: number;
}

export interface CdpDownloadResult {
  filePath: string;
  filename: string;
  bytes: number;
  suggestedFilename: string;
  url: string;
  timings?: DownloadTimings;
}

export interface EgoRuntimeDetails {
  spaceId?: number;
  spaceName: string;
  ownership?: string;
  profileId?: string;
  profileName?: string;
  pageLabel?: string;
  handedOff?: boolean;
  idleReleaseSeconds?: number;
  availableProfiles?: EgoProfileInfo[];
}

export interface EgoFinishResult {
  backend: ResolvedBackend;
  finished: boolean;
  spaceName?: string;
  spaceId?: number;
  keep?: "all" | string[];
  closed?: boolean;
  ownership?: string;
  reason?: string;
}

export interface FlowBrowserManagerOptions {
  enableIdleTimer?: boolean;
}

export interface BrowserRuntimeInfo {
  backend: ResolvedBackend;
  browserName: string;
  cdpUrl?: string;
  ego?: EgoRuntimeDetails;
}

export async function isCdpEndpointReady(cdpUrl: string, timeoutMs = 1500): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(`${cdpUrl}/json/version`, { signal: controller.signal });
    return resp.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function launchVisibleBrowser(config: FlowConfig, startUrl?: string): Promise<void> {
  if (!config.browserPath || !fs.existsSync(config.browserPath)) {
    throw new Error(
      `Could not find browser executable (${config.browserPath || "unset"}). Install ego lite / Chrome / Edge or set FLOW_BROWSER_PATH / FLOW_CHROME_PATH.`,
    );
  }
  ensureDir(config.profileDir);

  const alreadyRunning = await isCdpEndpointReady(config.cdpUrl, 1200);
  if (alreadyRunning) {
    return;
  }

  const args = [
    `--remote-debugging-port=${config.cdpPort}`,
    `--remote-debugging-address=${config.cdpHost}`,
    `--user-data-dir=${config.profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1440,960",
  ];

  if (isEgoExecutablePath(config.browserPath)) {
    // Prevent a CDP-mode ego.exe from sharing the default ego-browser IPC pipe with desktop ego lite
    args.push(`--ego-server-name=${config.egoServerName || `flow-cdp-${config.cdpPort}`}`);
  }

  if (config.proxyServer) {
    args.push(`--proxy-server=${config.proxyServer}`);
    args.push("--proxy-bypass-list=127.0.0.1;localhost;::1");
  }

  args.push(startUrl || config.flowUrl);

  const child = spawn(config.browserPath, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  child.unref();

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await isCdpEndpointReady(config.cdpUrl, 1000)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 400));
  }

  throw new Error(
    `Launched ${inferBrowserLabel("cdp", config.browserPath)} (${config.browserPath}) with profile ${config.profileDir}, but CDP endpoint ${config.cdpUrl} did not become ready within 20s.`,
  );
}

/** Backwards-compatible alias for launchVisibleBrowser */
export const launchVisibleChrome = launchVisibleBrowser;

export function isFlowUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname === "flow.google.com" ||
      (parsed.hostname === "labs.google" && parsed.pathname.includes("/flow")) ||
      parsed.hostname.endsWith(".labs.google")
    );
  } catch {
    return false;
  }
}

export function isGoogleAuthUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname === "accounts.google.com" ||
      parsed.hostname === "consent.google.com" ||
      parsed.hostname === "myaccount.google.com"
    );
  } catch {
    return false;
  }
}

function moveFileSafe(src: string, dest: string): void {
  ensureDir(path.dirname(dest));
  try {
    fs.renameSync(src, dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EXDEV" || code === "EPERM" || code === "EEXIST") {
      fs.copyFileSync(src, dest);
      fs.unlinkSync(src);
    } else {
      throw err;
    }
  }
}

const UUID_EXACT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ASB_TOKEN_RE = /\/asb\/([A-Za-z0-9_-]+)/;
const ASB_TOKEN_GLOBAL_RE = /\/asb\/([A-Za-z0-9_-]+)/g;

export function extractAsbToken(url?: string | null): string | undefined {
  if (!url) return undefined;
  const m = url.match(ASB_TOKEN_RE);
  return m?.[1];
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means the process exists but we don't have permission to signal it
    return code === "EPERM";
  }
}

interface SharedLockPayload {
  pid: number;
  acquiredAt: number;
  heartbeatAt: number;
  backend: ResolvedBackend;
  cdpUrl?: string;
  egoSpaceName?: string;
}

interface WatcherLeasePayload {
  pid: number;
  spaceName: string;
  startedAt: number;
  heartbeatAt: number;
  jobId?: string;
  projectId?: string;
}

export class FlowBrowserManager {
  private activeBackend: ResolvedBackend;
  private runtimeSpaceName: string;
  private runtimeProfile?: string;
  private readonly enableIdleTimer: boolean;

  // CDP / Playwright state
  private browser: Browser | null = null;
  private cdpPage: Page | null = null;

  // Ego-Native state
  private egoBridge: EgoBridge | null = null;
  private egoPage: EgoPage | null = null;
  private egoSpaceInfo: EgoSpaceInfo | null = null;
  private egoAvailableProfiles: EgoProfileInfo[] = [];
  private egoHandedOff = false;
  private egoMayBeAgentOwned = false;
  private idleReleaseTimer: ReturnType<typeof setTimeout> | null = null;

  // Shared state
  private lockChain: Promise<void> = Promise.resolve();
  private activeLockCount = 0;
  private heldLockPath: string | null = null;
  private readonly heldWatcherLeasePaths = new Set<string>();
  private exitCleanupListener: (() => void) | null = null;
  private readonly hookedPages = new WeakSet<Page>();
  private readonly asbToMediaId = new Map<string, string>();
  private readonly syncedProjects = new Set<string>();
  private windowState?: { page: FlowPage; minimized: boolean };

  constructor(public readonly config: FlowConfig, options: FlowBrowserManagerOptions = {}) {
    this.activeBackend = config.resolvedBackend;
    this.runtimeSpaceName = config.egoSpaceName;
    this.runtimeProfile = config.egoProfile;
    this.enableIdleTimer = options.enableIdleTimer ?? true;
  }

  getActiveBackend(): ResolvedBackend {
    return this.activeBackend;
  }

  getBrowserDisplayName(): string {
    return inferBrowserLabel(this.activeBackend, this.config.browserPath);
  }

  getRuntimeInfo(): BrowserRuntimeInfo {
    if (this.activeBackend === "ego") {
      return {
        backend: "ego",
        browserName: this.getBrowserDisplayName(),
        ego: {
          spaceId: this.egoSpaceInfo?.spaceId,
          spaceName: this.egoSpaceInfo?.spaceName || this.runtimeSpaceName,
          ownership: this.egoSpaceInfo?.ownership,
          profileId: this.egoSpaceInfo?.profileId,
          profileName: this.egoSpaceInfo?.profileName,
          pageLabel: this.egoPage?.label,
          handedOff: this.egoHandedOff || undefined,
          idleReleaseSeconds: this.config.egoIdleReleaseMs > 0 ? this.config.egoIdleReleaseMs / 1000 : 0,
          availableProfiles: this.egoAvailableProfiles.length > 0 ? this.egoAvailableProfiles : undefined,
        },
      };
    }
    return {
      backend: "cdp",
      browserName: this.getBrowserDisplayName(),
      cdpUrl: this.config.cdpUrl,
    };
  }

  configureSession(options: { backend?: BrowserBackend; spaceName?: string; profile?: string } = {}): void {
    if (options.backend) {
      const next = resolveBackend(options.backend, this.config.egoBrowserPath, undefined);
      if (next === "ego" && !this.config.egoBrowserPath) {
        throw new Error(
          "Requested backend='ego', but ego-browser executable was not found. Install ego lite or set FLOW_EGO_BROWSER_PATH.",
        );
      }
      if (next !== this.activeBackend) {
        this.activeBackend = next;
        this.egoPage = null;
        this.cdpPage = null;
        this.windowState = undefined;
      }
    }
    if (options.spaceName?.trim() && options.spaceName.trim() !== this.runtimeSpaceName) {
      this.cancelIdleRelease();
      this.runtimeSpaceName = options.spaceName.trim();
      this.egoPage = null;
      this.egoSpaceInfo = null;
      this.egoHandedOff = false;
      this.egoMayBeAgentOwned = false;
    }
    if (options.profile !== undefined) {
      this.runtimeProfile = options.profile.trim() || undefined;
    }
  }

  async getPageUrl(page: FlowPage): Promise<string> {
    if (typeof page.syncUrl === "function") {
      return page.syncUrl();
    }
    return page.url();
  }

  async syncNetworkObservations(page: FlowPage): Promise<void> {
    if (page instanceof EgoPage) {
      const texts = await page.drainBatchExecute().catch(() => []);
      for (const text of texts) {
        this.ingestBatchExecuteText(text);
      }
    }
  }

  async handOffEgoControl(): Promise<boolean> {
    if (this.activeBackend !== "ego" || !this.egoBridge?.isConnected()) {
      return false;
    }
    try {
      const res = await this.egoBridge.call<{ handedOff: boolean; space?: EgoSpaceInfo }>("handOffSpace", {}, { autoLaunch: false });
      if (res.handedOff) {
        this.cancelIdleRelease();
        this.egoHandedOff = true;
        this.egoMayBeAgentOwned = false;
        if (res.space) this.egoSpaceInfo = res.space;
      }
      return res.handedOff;
    } catch {
      return false;
    }
  }

  cancelIdleRelease(): void {
    if (this.idleReleaseTimer) {
      clearTimeout(this.idleReleaseTimer);
      this.idleReleaseTimer = null;
    }
  }

  private getWatcherLeaseDir(): string {
    return `${this.config.sharedLockPath}.watchers`;
  }

  acquireWatcherLease(meta: { jobId?: string; projectId?: string } = {}): () => void {
    const leaseDir = this.getWatcherLeaseDir();
    ensureDir(leaseDir);
    this.ensureExitCleanupRegistered();

    const leasePath = path.join(leaseDir, `pid-${process.pid}-${crypto.randomBytes(4).toString("hex")}.json`);
    const now = Date.now();
    const payload: WatcherLeasePayload = {
      pid: process.pid,
      spaceName: this.runtimeSpaceName,
      startedAt: now,
      heartbeatAt: now,
      jobId: meta.jobId,
      projectId: meta.projectId,
    };

    try {
      fs.writeFileSync(leasePath, JSON.stringify(payload), "utf8");
      this.heldWatcherLeasePaths.add(leasePath);
    } catch {
      return () => {};
    }

    const heartbeat = setInterval(() => {
      if (!this.heldWatcherLeasePaths.has(leasePath)) return;
      try {
        fs.writeFileSync(leasePath, JSON.stringify({ ...payload, heartbeatAt: Date.now() }), "utf8");
      } catch {
        // Best-effort heartbeat
      }
    }, 5000);
    heartbeat.unref();

    let released = false;
    return () => {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      this.heldWatcherLeasePaths.delete(leasePath);
      try {
        fs.unlinkSync(leasePath);
      } catch {
        // Already removed
      }
      try {
        if (fs.readdirSync(leaseDir).length === 0) {
          fs.rmdirSync(leaseDir);
        }
      } catch {
        // Ignore non-empty or concurrently modified directory
      }
    };
  }

  hasActiveWatcherLeases(excludeSelf = false): boolean {
    const leaseDir = this.getWatcherLeaseDir();
    let entries: string[];
    try {
      entries = fs.readdirSync(leaseDir);
    } catch {
      return false;
    }

    const staleAfterMs = 60_000;
    let foundActive = false;

    for (const file of entries) {
      if (!file.endsWith(".json")) continue;
      const fullPath = path.join(leaseDir, file);
      try {
        const raw = fs.readFileSync(fullPath, "utf8");
        const parsed = JSON.parse(raw) as Partial<WatcherLeasePayload>;
        const ownerPid = parsed.pid ?? 0;
        const lastBeat = parsed.heartbeatAt ?? parsed.startedAt ?? 0;
        const alive = ownerPid > 0 && isProcessAlive(ownerPid);
        const fresh = lastBeat > 0 && Date.now() - lastBeat <= staleAfterMs;
        if (!alive || !fresh) {
          try {
            fs.unlinkSync(fullPath);
          } catch {
            // Ignore race
          }
          continue;
        }
        if (excludeSelf && ownerPid === process.pid) {
          continue;
        }
        if (!parsed.spaceName || parsed.spaceName === this.runtimeSpaceName) {
          foundActive = true;
        }
      } catch {
        try {
          const st = fs.statSync(fullPath);
          if (Date.now() - st.mtimeMs > 5000) {
            fs.unlinkSync(fullPath);
          }
        } catch {
          // Ignore race
        }
      }
    }

    return foundActive;
  }

  isCrossProcessLockHeldByOther(): boolean {
    if (!this.config.sharedLockEnabled) return false;
    try {
      const raw = fs.readFileSync(this.config.sharedLockPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<SharedLockPayload>;
      const ownerPid = parsed.pid ?? 0;
      const lastBeat = parsed.heartbeatAt ?? parsed.acquiredAt ?? 0;
      if (!ownerPid || ownerPid === process.pid) return false;
      if (!isProcessAlive(ownerPid)) return false;
      return lastBeat > 0 && Date.now() - lastBeat <= 60_000;
    } catch {
      return false;
    }
  }

  private scheduleIdleRelease(): void {
    this.cancelIdleRelease();
    if (
      !this.enableIdleTimer ||
      this.activeBackend !== "ego" ||
      this.config.egoIdleReleaseMs <= 0 ||
      !this.egoMayBeAgentOwned ||
      this.egoHandedOff ||
      this.activeLockCount > 0
    ) {
      return;
    }
    this.idleReleaseTimer = setTimeout(() => {
      this.idleReleaseTimer = null;
      void this.onIdleReleaseTimer();
    }, this.config.egoIdleReleaseMs);
    this.idleReleaseTimer.unref();
  }

  private async onIdleReleaseTimer(): Promise<void> {
    if (
      this.activeBackend !== "ego" ||
      !this.egoMayBeAgentOwned ||
      this.egoHandedOff ||
      this.activeLockCount > 0
    ) {
      return;
    }
    if (this.isCrossProcessLockHeldByOther() || this.hasActiveWatcherLeases()) {
      this.scheduleIdleRelease();
      return;
    }
    await this.releaseEgoSpaceIfIdle().catch(() => {});
  }

  async releaseEgoSpaceIfIdle(): Promise<EgoFinishResult | null> {
    if (this.activeBackend !== "ego" || !this.egoMayBeAgentOwned || this.egoHandedOff) {
      return null;
    }
    let deferredToWatcher = false;
    const result = await this.withLock(
      async () => {
        if (this.activeBackend !== "ego" || !this.egoMayBeAgentOwned || this.egoHandedOff) {
          return null;
        }
        if (this.hasActiveWatcherLeases()) {
          deferredToWatcher = true;
          return null;
        }
        return this.finishEgoSpace({
          keepTabs: true,
          onlyIfAgentOwned: true,
          closeBridge: true,
        });
      },
      { skipRescheduleIdle: true },
    );
    if (deferredToWatcher) {
      this.scheduleIdleRelease();
    }
    return result;
  }

  async finishEgoSpace(
    options: {
      keepTabs?: boolean;
      spaceName?: string;
      onlyIfAgentOwned?: boolean;
      closeBridge?: boolean;
    } = {},
  ): Promise<EgoFinishResult> {
    if (this.activeBackend !== "ego") {
      await this.close();
      return {
        backend: "cdp",
        finished: false,
        reason: "Disconnected CDP client (Ego TaskSpace finish applies to the Ego-native backend only).",
      };
    }

    const targetSpace = options.spaceName?.trim() || this.runtimeSpaceName;
    const targetingActive = targetSpace === this.runtimeSpaceName;
    const keep: "all" | string[] = options.keepTabs ? "all" : [];
    const onlyIfAgentOwned = Boolean(options.onlyIfAgentOwned);
    const closeBridge = options.closeBridge ?? targetingActive;

    if (targetingActive) {
      this.cancelIdleRelease();
    }

    if (onlyIfAgentOwned && !this.egoBridge?.isConnected() && !this.egoMayBeAgentOwned) {
      return {
        backend: "ego",
        finished: false,
        spaceName: targetSpace,
        keep,
        reason: "not_connected",
      };
    }

    const bridge = this.getOrCreateEgoBridge();
    let res: EgoFinishSpaceRpcResult;
    try {
      res = await bridge.call<EgoFinishSpaceRpcResult>(
        "finishSpace",
        {
          spaceName: targetSpace,
          keep,
          onlyIfAgentOwned,
        },
        { autoLaunch: false, timeoutMs: 15_000 },
      );
    } catch (err) {
      if (onlyIfAgentOwned) {
        if (targetingActive) {
          this.egoPage = null;
          this.egoMayBeAgentOwned = false;
        }
        if (closeBridge && this.egoBridge) {
          await this.egoBridge.close().catch(() => {});
          this.egoBridge = null;
        }
        return {
          backend: "ego",
          finished: false,
          spaceName: targetSpace,
          keep,
          reason: err instanceof Error ? err.message : String(err),
        };
      }
      throw err;
    }

    if (targetingActive) {
      this.egoPage = null;
      this.egoMayBeAgentOwned = false;
      if (res.closed) {
        this.egoSpaceInfo = null;
        this.egoHandedOff = false;
        this.asbToMediaId.clear();
        this.syncedProjects.clear();
      } else if (res.ownership) {
        this.egoSpaceInfo = {
          spaceId: res.spaceId ?? this.egoSpaceInfo?.spaceId ?? 0,
          spaceName: res.spaceName || targetSpace,
          ownership: res.ownership,
          profileId: this.egoSpaceInfo?.profileId,
          profileName: this.egoSpaceInfo?.profileName,
        };
        this.egoHandedOff = res.ownership === "agentDelegatedToUser";
      }
    }

    if (closeBridge && this.egoBridge) {
      await this.egoBridge.close().catch(() => {});
      this.egoBridge = null;
    }

    return {
      backend: "ego",
      ...res,
    };
  }

  async close(): Promise<void> {
    this.cancelIdleRelease();
    this.egoMayBeAgentOwned = false;
    if (this.egoBridge) {
      await this.egoBridge.close().catch(() => {});
      this.egoBridge = null;
    }
    this.egoPage = null;
    this.cdpPage = null;
    if (this.browser) {
      await this.browser.close().catch(() => {});
      this.browser = null;
    }
    this.maybeDetachExitCleanup();
  }

  // Playwright emulates focus, so document.visibilityState may still say visible
  // while Windows throttles animation frames. Check lazily once per locked operation.
  async useFastControls(page: FlowPage): Promise<boolean> {
    if (this.config.fastMinimizedControls === false) return false;
    if (this.windowState?.page === page) return this.windowState.minimized;

    if (page instanceof EgoPage) {
      const info = await page
        .cdp<{ bounds?: { windowState?: string } }>("Browser.getWindowForTarget", undefined, 3000)
        .catch(() => undefined);
      const minimized = info?.bounds?.windowState === "minimized";
      this.windowState = { page, minimized };
      return minimized;
    }

    const pwPage = page as unknown as Page;
    const cdp = await pwPage.context?.()?.newCDPSession?.(pwPage).catch(() => undefined);
    if (!cdp) return false;
    try {
      const info = await cdp.send("Browser.getWindowForTarget").catch(() => undefined);
      const minimized = info?.bounds.windowState === "minimized";
      this.windowState = { page, minimized };
      return minimized;
    } finally {
      await cdp.detach().catch(() => {});
    }
  }

  getCachedMediaId(thumbnailUrl?: string | null): string | undefined {
    const token = extractAsbToken(thumbnailUrl);
    return token ? this.asbToMediaId.get(token) : undefined;
  }

  hasSyncedProjectMedia(projectId?: string): boolean {
    return projectId ? this.syncedProjects.has(projectId.toLowerCase()) : false;
  }

  markProjectMediaSynced(projectId?: string): void {
    if (projectId) {
      this.syncedProjects.add(projectId.toLowerCase());
    }
  }

  private ingestBatchExecuteText(text: string): void {
    if (!text.includes("wrb.fr") || !text.includes("/asb/")) return;

    const extractMediaRecords = (node: unknown, depth = 0): void => {
      if (depth > 14 || !Array.isArray(node)) return;

      // Flow media records inside batchexecute payloads have shape [mediaIdUuid, projectIdUuid, ...containing "/asb/<token>"]
      if (
        node.length >= 3 &&
        typeof node[0] === "string" &&
        typeof node[1] === "string" &&
        UUID_EXACT_RE.test(node[0]) &&
        UUID_EXACT_RE.test(node[1])
      ) {
        const mediaId = node[0];
        const projectId = node[1].toLowerCase();
        const serialized = JSON.stringify(node);
        ASB_TOKEN_GLOBAL_RE.lastIndex = 0;
        let match: RegExpExecArray | null;
        let matchedAny = false;
        while ((match = ASB_TOKEN_GLOBAL_RE.exec(serialized)) !== null) {
          this.asbToMediaId.set(match[1], mediaId);
          matchedAny = true;
        }
        if (matchedAny) {
          this.syncedProjects.add(projectId);
          return;
        }
      }

      for (const child of node) {
        if (Array.isArray(child)) {
          extractMediaRecords(child, depth + 1);
        }
      }
    };

    for (const line of text.split("\n")) {
      if (!line.includes("wrb.fr") || !line.includes("/asb/")) continue;
      try {
        const outer = JSON.parse(line);
        if (!Array.isArray(outer)) continue;
        for (const frame of outer) {
          if (
            Array.isArray(frame) &&
            frame[0] === "wrb.fr" &&
            typeof frame[2] === "string" &&
            frame[2].includes("/asb/")
          ) {
            try {
              const payload = JSON.parse(frame[2]);
              extractMediaRecords(payload);
            } catch {
              // Ignore non-JSON or partial frame payloads
            }
          }
        }
      } catch {
        // Ignore non-JSON lines in batchexecute framing
      }
    }
  }

  private attachNetworkObserver(page: Page): void {
    if (this.hookedPages.has(page)) return;
    this.hookedPages.add(page);
    page.on("response", (resp) => {
      const url = resp.url();
      if (!url.includes("/batchexecute")) return;
      if (resp.status() !== 200) return;
      resp
        .text()
        .then((text) => this.ingestBatchExecuteText(text))
        .catch(() => {});
    });
  }

  private ensureExitCleanupRegistered(): void {
    if (this.exitCleanupListener) return;
    this.exitCleanupListener = () => {
      if (this.heldLockPath) {
        try {
          const raw = fs.readFileSync(this.heldLockPath, "utf8");
          const parsed = JSON.parse(raw) as Partial<SharedLockPayload>;
          if (parsed.pid === process.pid) {
            fs.unlinkSync(this.heldLockPath);
          }
        } catch {
          // Ignore cleanup errors on exit
        }
        this.heldLockPath = null;
      }
      for (const leasePath of this.heldWatcherLeasePaths) {
        try {
          fs.unlinkSync(leasePath);
        } catch {
          // Ignore cleanup errors on exit
        }
      }
      this.heldWatcherLeasePaths.clear();
    };
    process.once("exit", this.exitCleanupListener);
  }

  private maybeDetachExitCleanup(): void {
    if (this.exitCleanupListener && !this.heldLockPath && this.heldWatcherLeasePaths.size === 0) {
      process.off("exit", this.exitCleanupListener);
      this.exitCleanupListener = null;
    }
  }

  private async acquireCrossProcessLock(): Promise<() => void> {
    if (!this.config.sharedLockEnabled) {
      return () => {};
    }

    const lockPath = this.config.sharedLockPath;
    ensureDir(path.dirname(lockPath));
    this.ensureExitCleanupRegistered();

    const staleAfterMs = 60_000;
    const deadline = Date.now() + this.config.sharedLockTimeoutMs;

    while (true) {
      const now = Date.now();
      const payload: SharedLockPayload = {
        pid: process.pid,
        acquiredAt: now,
        heartbeatAt: now,
        backend: this.activeBackend,
        cdpUrl: this.activeBackend === "cdp" ? this.config.cdpUrl : undefined,
        egoSpaceName: this.activeBackend === "ego" ? this.runtimeSpaceName : undefined,
      };

      try {
        const fd = fs.openSync(lockPath, "wx");
        try {
          fs.writeFileSync(fd, JSON.stringify(payload), "utf8");
        } finally {
          fs.closeSync(fd);
        }
        this.heldLockPath = lockPath;

        const heartbeat = setInterval(() => {
          try {
            if (this.heldLockPath !== lockPath) return;
            const updated: SharedLockPayload = {
              ...payload,
              heartbeatAt: Date.now(),
            };
            fs.writeFileSync(lockPath, JSON.stringify(updated), "utf8");
          } catch {
            // Best-effort heartbeat
          }
        }, 5000);
        heartbeat.unref();

        let released = false;
        return () => {
          if (released) return;
          released = true;
          clearInterval(heartbeat);
          try {
            const raw = fs.readFileSync(lockPath, "utf8");
            const existing = JSON.parse(raw) as Partial<SharedLockPayload>;
            if (existing.pid === process.pid) {
              fs.unlinkSync(lockPath);
            }
          } catch {
            // Lock already gone or replaced
          }
          if (this.heldLockPath === lockPath) {
            this.heldLockPath = null;
          }
        };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") {
          throw err;
        }

        // Check whether existing lock is stale (owner dead or heartbeat expired)
        let holderInfo = "unknown process";
        let shouldBreakStale = false;
        try {
          const raw = fs.readFileSync(lockPath, "utf8");
          const existing = JSON.parse(raw) as Partial<SharedLockPayload>;
          const ownerPid = existing.pid ?? 0;
          const lastBeat = existing.heartbeatAt ?? existing.acquiredAt ?? 0;
          holderInfo = `PID ${ownerPid || "unknown"}`;
          const pidAlive = ownerPid > 0 ? isProcessAlive(ownerPid) : false;
          if (!pidAlive || (lastBeat > 0 && Date.now() - lastBeat > staleAfterMs)) {
            shouldBreakStale = true;
          }
        } catch {
          // Corrupt/empty lock file: check mtime before removing so we don't race a fresh writer
          try {
            const st = fs.statSync(lockPath);
            if (Date.now() - st.mtimeMs > 5000) {
              shouldBreakStale = true;
            }
          } catch {
            // Lock file disappeared between checks -> retry immediately
            continue;
          }
        }

        if (shouldBreakStale) {
          try {
            fs.unlinkSync(lockPath);
          } catch {
            // Another waiter may have already removed it
          }
          continue;
        }

        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out after ${Math.round(this.config.sharedLockTimeoutMs / 1000)}s waiting for shared Google Flow page lock (${lockPath}, currently held by ${holderInfo}).`,
          );
        }

        await new Promise((r) => setTimeout(r, 150 + Math.floor(Math.random() * 100)));
      }
    }
  }

  async withLock<T>(fn: () => Promise<T>, options: { skipRescheduleIdle?: boolean } = {}): Promise<T> {
    this.activeLockCount += 1;
    this.cancelIdleRelease();
    let releaseLocal!: () => void;
    const next = new Promise<void>((resolve) => {
      releaseLocal = resolve;
    });
    const prev = this.lockChain;
    this.lockChain = prev.then(() => next);
    await prev;
    let releaseCrossProcess: (() => void) | undefined;
    try {
      releaseCrossProcess = await this.acquireCrossProcessLock();
      return await fn();
    } finally {
      this.windowState = undefined;
      try {
        releaseCrossProcess?.();
      } finally {
        this.activeLockCount = Math.max(0, this.activeLockCount - 1);
        releaseLocal();
        if (!options.skipRescheduleIdle) {
          this.scheduleIdleRelease();
        }
      }
    }
  }

  private getOrCreateEgoBridge(): EgoBridge {
    if (!this.egoBridge) {
      this.egoBridge = new EgoBridge(this.config);
    }
    return this.egoBridge;
  }

  private async getEgoFlowPage(options: { autoLaunch: boolean; navigate: boolean }): Promise<EgoPage> {
    const bridge = this.getOrCreateEgoBridge();
    const res = await bridge.call<EgoFlowTabResult>(
      "getFlowTab",
      {
        spaceName: this.runtimeSpaceName,
        profile: this.runtimeProfile,
        createIfMissing: options.autoLaunch,
        flowUrl: this.config.flowUrl,
        navigate: options.navigate,
      },
      { autoLaunch: options.autoLaunch, timeoutMs: 60_000 },
    );

    this.egoSpaceInfo = res.space;
    this.egoAvailableProfiles = res.availableProfiles || [];
    this.egoHandedOff = false;
    this.egoMayBeAgentOwned = (res.space.ownership || "agent") === "agent";

    if (this.egoPage && this.egoPage.label === res.label && this.egoPage.targetId === res.targetId && !this.egoPage.isClosed()) {
      await this.egoPage.syncUrl().catch(() => {});
      return this.egoPage;
    }

    this.egoPage = new EgoPage(bridge, res.label, res.targetId, res.url);
    return this.egoPage;
  }

  async connect(autoLaunch = true): Promise<Browser> {
    if (this.browser && this.browser.isConnected()) {
      return this.browser;
    }

    const ready = await isCdpEndpointReady(this.config.cdpUrl, 1500);
    if (!ready) {
      if (!autoLaunch) {
        throw new Error(
          `Browser CDP endpoint ${this.config.cdpUrl} is not reachable. Call flow_connect with launch=true first.`,
        );
      }
      await launchVisibleBrowser(this.config);
    }

    const browser = await chromium.connectOverCDP(this.config.cdpUrl);
    browser.on("disconnected", () => {
      if (this.browser === browser) {
        this.browser = null;
        this.cdpPage = null;
      }
    });
    this.browser = browser;
    return browser;
  }

  async getContext(autoLaunch = true): Promise<BrowserContext> {
    const browser = await this.connect(autoLaunch);
    const contexts = browser.contexts();
    if (contexts.length > 0) {
      return contexts[0];
    }
    return browser.newContext();
  }

  private async getCdpFlowPage(options: { autoLaunch: boolean; navigate: boolean }): Promise<Page> {
    const { autoLaunch, navigate } = options;
    const wasReachable = await isCdpEndpointReady(this.config.cdpUrl, 800);
    const context = await this.getContext(autoLaunch);

    if (this.cdpPage && !this.cdpPage.isClosed()) {
      const currentUrl = this.cdpPage.url();
      if (!navigate || isFlowUrl(currentUrl) || isGoogleAuthUrl(currentUrl)) {
        this.attachNetworkObserver(this.cdpPage);
        return this.cdpPage;
      }
    }

    // If browser was just launched, give its startup tab a brief moment to appear and start navigating
    if (!wasReachable) {
      const waitDeadline = Date.now() + 5000;
      while (Date.now() < waitDeadline) {
        const currentPages = context.pages().filter((p) => !p.isClosed());
        if (currentPages.some((p) => isFlowUrl(p.url()) || isGoogleAuthUrl(p.url()))) {
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    }

    const pages = context.pages().filter((p) => !p.isClosed());

    const flowTab = pages.find((p) => isFlowUrl(p.url()));
    if (flowTab) {
      this.cdpPage = flowTab;
      this.attachNetworkObserver(flowTab);
      return flowTab;
    }

    const authTab = pages.find((p) => isGoogleAuthUrl(p.url()));
    if (authTab) {
      this.cdpPage = authTab;
      this.attachNetworkObserver(authTab);
      return authTab;
    }

    const usableTab =
      pages.find((p) => !p.url().startsWith("devtools://") && !p.url().startsWith("chrome-extension://")) ||
      (await context.newPage());

    this.cdpPage = usableTab;
    this.attachNetworkObserver(usableTab);

    if (navigate && !isFlowUrl(usableTab.url()) && !isGoogleAuthUrl(usableTab.url())) {
      await usableTab.goto(this.config.flowUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
    }

    return usableTab;
  }

  async getFlowPage(options: { autoLaunch?: boolean; navigate?: boolean } = {}): Promise<FlowPage> {
    const autoLaunch = options.autoLaunch ?? true;
    const navigate = options.navigate ?? true;

    if (this.activeBackend === "ego") {
      return this.getEgoFlowPage({ autoLaunch, navigate });
    }
    return (await this.getCdpFlowPage({ autoLaunch, navigate })) as unknown as FlowPage;
  }

  async dismissOverlays(page: FlowPage): Promise<void> {
    const hasBlockingOverlay = async (): Promise<boolean> =>
      page
        .evaluate(() => {
          if (document.querySelector(".cdk-overlay-backdrop-showing")) {
            return true;
          }
          const panes = Array.from(document.querySelectorAll(".cdk-overlay-pane"));
          return panes.some((p) => {
            const r = p.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            // Ignore passive tooltips and toast snackbars
            if (
              p.classList.contains("mat-mdc-tooltip-panel") ||
              p.querySelector(".mat-mdc-tooltip, .mdc-tooltip, .mat-mdc-snack-bar-container")
            ) {
              return false;
            }
            return true;
          });
        })
        .catch(() => false);

    for (let i = 0; i < 4; i++) {
      if (!(await hasBlockingOverlay())) break;

      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(150);

      if (await hasBlockingOverlay()) {
        await page.mouse.click(4, 4).catch(() => {});
        await page.waitForTimeout(150);
      }
    }
  }

  private async maybeAutoHandOff(health: PageHealth): Promise<PageHealth> {
    if (
      this.activeBackend === "ego" &&
      this.config.egoAutoHandOff &&
      (health.state === "needs_login" || health.state === "needs_human_verification")
    ) {
      const handedOff = await this.handOffEgoControl();
      if (handedOff) {
        return {
          ...health,
          handedOff: true,
          reason: `${health.reason || ""} Control of Ego TaskSpace "${this.runtimeSpaceName}" has been handed off to you; call flow_connect or flow_status once finished.`.trim(),
        };
      }
    }
    return health;
  }

  async inspectHealth(page?: FlowPage): Promise<PageHealth> {
    const target = page || (await this.getFlowPage({ autoLaunch: false, navigate: false }));
    const url = await this.getPageUrl(target);
    const title = await target.title().catch(() => "");
    const windowLabel = this.activeBackend === "ego" ? `Ego browser (TaskSpace "${this.runtimeSpaceName}")` : "visible browser window";

    if (!url || url === "about:blank") {
      return {
        state: "loading",
        loggedIn: false,
        url,
        title,
        reason: "Browser tab is still initializing navigation.",
      };
    }

    if (isGoogleAuthUrl(url)) {
      return this.maybeAutoHandOff({
        state: "needs_login",
        loggedIn: false,
        url,
        title,
        reason: `Browser is currently on a Google sign-in/consent page. Please finish signing in inside the ${windowLabel}.`,
      });
    }

    // Detect visible CAPTCHA / human verification challenges (never attempt to bypass or solve)
    const gateCheck = await target
      .evaluate(() => {
        const bodyText = (document.body?.innerText || "").toLowerCase();
        const captchaIframe = document.querySelector(
          'iframe[src*="recaptcha"][title*="challenge" i], iframe[src*="hcaptcha"], iframe[src*="turnstile"]',
        );
        const visibleCaptcha =
          captchaIframe &&
          (() => {
            const rect = captchaIframe.getBoundingClientRect();
            return rect.width > 10 && rect.height > 10;
          })();
        if (visibleCaptcha) {
          return { gated: true, reason: "Visible CAPTCHA challenge detected." };
        }
        if (
          bodyText.includes("verify you are human") ||
          bodyText.includes("unusual traffic from your computer network")
        ) {
          return { gated: true, reason: "Human verification prompt detected on page." };
        }
        return { gated: false, reason: "" };
      })
      .catch(() => ({ gated: false, reason: "" }));

    if (gateCheck.gated) {
      return this.maybeAutoHandOff({
        state: "needs_human_verification",
        loggedIn: false,
        url,
        title,
        reason: `${gateCheck.reason} Please complete it manually in the ${windowLabel} and retry.`,
      });
    }

    if (!isFlowUrl(url)) {
      return {
        state: "not_on_flow",
        loggedIn: false,
        url,
        title,
        reason: `Active tab is not on Google Flow (${url}).`,
      };
    }

    const parsedUrl = new URL(url);
    if (parsedUrl.pathname.startsWith("/about")) {
      return this.maybeAutoHandOff({
        state: "needs_login",
        loggedIn: false,
        url,
        title,
        reason: `Google Flow landing/sign-in page (/about) is open. Please click 'Create with Google Flow' / '使用 Google Flow 创建' and sign in inside the ${windowLabel}.`,
      });
    }

    const uiSignals = await target
      .evaluate(() => {
        const acctLink = document.querySelector('a[href*="accounts.google.com/SignOutOptions"]');
        const accountLabel = acctLink?.getAttribute("aria-label")?.replace(/\s+/g, " ").trim() || undefined;
        const hasProjectApp = Boolean(
          document.querySelector(
            "flow-project-shell, flow-base-prompt-box, a.project-thumbnail-container, button.new-project-button, button.projects-grid-new-project-button, button.home-tab-pill",
          ),
        );
        const visibleButtons = Array.from(document.querySelectorAll("button, a")).filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        const hasSignInCta = visibleButtons.some((el) => {
          const text = (el.textContent || "").replace(/\s+/g, " ").trim();
          return /^(使用\s*google\s*flow\s*创建|create\s+with\s+(google\s+)?flow|sign\s*in(\s+with\s+google)?|登录|使用\s*google\s*账号登录)$/i.test(
            text,
          );
        });
        return {
          readyState: document.readyState,
          accountLabel,
          hasProjectApp,
          hasSignInCta,
        };
      })
      .catch(() => null);

    // Mid-navigation / destroyed execution context -> still loading
    if (!uiSignals) {
      return {
        state: "loading",
        loggedIn: false,
        url,
        title,
        reason: "Google Flow page is currently navigating or hydrating.",
      };
    }

    if (uiSignals.accountLabel || uiSignals.hasProjectApp) {
      await this.syncNetworkObservations(target);
      return {
        state: "ready",
        loggedIn: true,
        url,
        title,
        accountLabel: uiSignals.accountLabel,
      };
    }

    if (uiSignals.hasSignInCta) {
      return this.maybeAutoHandOff({
        state: "needs_login",
        loggedIn: false,
        url,
        title,
        reason: `Google Flow sign-in screen is open. Please sign in inside the ${windowLabel}.`,
      });
    }

    return {
      state: "loading",
      loggedIn: false,
      url,
      title,
      reason: `Google Flow page is still loading/hydrating (readyState=${uiSignals.readyState}).`,
    };
  }

  async waitForSettledHealth(page?: FlowPage, timeoutMs = 25_000): Promise<PageHealth> {
    const target = page || (await this.getFlowPage({ autoLaunch: false, navigate: false }));
    const deadline = Date.now() + timeoutMs;
    let lastHealth = await this.inspectHealth(target);

    while (lastHealth.state === "loading" && Date.now() < deadline) {
      await target.waitForTimeout(400).catch(() => {});
      lastHealth = await this.inspectHealth(target);
    }

    return lastHealth;
  }

  async assertReady(page: FlowPage, timeoutMs = 25_000): Promise<PageHealth> {
    const health = await this.waitForSettledHealth(page, timeoutMs);
    if (health.state !== "ready") {
      throw new Error(`[${health.state}] ${health.reason || "Google Flow is not ready."} (URL: ${health.url})`);
    }
    return health;
  }

  async captureScreenshot(filePath?: string, fullPage = false): Promise<string> {
    const page = await this.getFlowPage({ autoLaunch: false, navigate: false });
    ensureDir(this.config.debugDir);
    const outPath =
      filePath ||
      path.join(this.config.debugDir, `flow-${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
    ensureDir(path.dirname(outPath));

    if (page instanceof EgoPage) {
      return page.screenshot(outPath, fullPage);
    }

    const pwPage = page as unknown as Page;
    if (!fullPage) {
      try {
        const cdp = await pwPage.context().newCDPSession(pwPage);
        try {
          const timer = new Promise<never>((_, rej) =>
            setTimeout(() => rej(new Error("CDP screenshot timeout")), 8000).unref(),
          );
          const { data } = await Promise.race([
            cdp.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true }),
            timer,
          ]);
          fs.writeFileSync(outPath, Buffer.from(data, "base64"));
          return outPath;
        } finally {
          await cdp.detach().catch(() => {});
        }
      } catch {
        // Fallback to Playwright screenshot
      }
    }

    await pwPage.screenshot({ path: outPath, fullPage, animations: "disabled", timeout: 15_000 });
    return outPath;
  }

  private async recycleEgoWorker(clearFileChooserIntercept = false): Promise<EgoPage> {
    const bridge = this.getOrCreateEgoBridge();
    await bridge.close().catch(() => {});
    // Re-attach the active TaskSpace and Page on the SAME EgoBridge instance so any
    // existing EgoPage / EgoLocator references in the caller remain valid.
    const res = await bridge.call<EgoFlowTabResult>(
      "getFlowTab",
      {
        spaceName: this.runtimeSpaceName,
        profile: this.runtimeProfile,
        createIfMissing: false,
        flowUrl: this.config.flowUrl,
        navigate: false,
      },
      { autoLaunch: false, timeoutMs: 30_000 },
    );
    this.egoSpaceInfo = res.space;
    this.egoAvailableProfiles = res.availableProfiles || [];
    this.egoHandedOff = false;
    this.egoMayBeAgentOwned = (res.space.ownership || "agent") === "agent";
    if (!this.egoPage || this.egoPage.label !== res.label || this.egoPage.targetId !== res.targetId || this.egoPage.isClosed()) {
      this.egoPage = new EgoPage(bridge, res.label, res.targetId, res.url);
    }
    if (clearFileChooserIntercept) {
      await this.egoPage.cdp("Page.setInterceptFileChooserDialog", { enabled: false }, 2000).catch(() => {});
    }
    return this.egoPage;
  }

  async uploadWithFileChooser(
    page: FlowPage,
    triggerClick: () => Promise<void>,
    files: string | string[],
    timeoutMs = 10_000,
  ): Promise<void> {
    if (!(page instanceof EgoPage)) {
      const [fileChooser] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: timeoutMs }),
        triggerClick(),
      ]);
      await fileChooser.setFiles(files);
      return;
    }

    const bridge = this.getOrCreateEgoBridge();
    let targetPage: EgoPage = page;

    const arm = async () =>
      bridge.call<{ id: string }>(
        "fileChooser.arm",
        { pageLabel: targetPage.label, timeout: timeoutMs },
        { autoLaunch: false, timeoutMs: 15_000 },
      );

    let armed: { id: string };
    try {
      armed = await arm();
    } catch (err) {
      const code = (err as { code?: string })?.code;
      const msg = err instanceof Error ? err.message : String(err);
      if (code === "EGO_FILE_CHOOSER_LOCKED" || /already waiting for a file chooser/i.test(msg)) {
        targetPage = await this.recycleEgoWorker(true);
        armed = await arm();
      } else {
        throw err;
      }
    }

    try {
      await triggerClick();
      await bridge.call(
        "fileChooser.wait",
        { id: armed.id },
        { autoLaunch: false, timeoutMs: timeoutMs + 10_000 },
      );
      await bridge.call(
        "fileChooser.setFiles",
        { id: armed.id, files },
        { autoLaunch: false, timeoutMs: 30_000 },
      );
    } catch (err) {
      const cancelRes = await bridge
        .call<{ ok: boolean; stillPending?: boolean }>("fileChooser.cancel", { id: armed.id }, { autoLaunch: false })
        .catch(() => ({ ok: false, stillPending: true }));
      if (cancelRes.stillPending) {
        await this.recycleEgoWorker(true).catch(() => {});
      }
      throw err;
    }
  }

  private async downloadViaEgo(
    triggerDownload: () => Promise<void>,
    options: { outputPath?: string; outputDir?: string; timeoutMs?: number },
  ): Promise<CdpDownloadResult> {
    let page = this.egoPage || (await this.getEgoFlowPage({ autoLaunch: false, navigate: false }));
    const bridge = this.getOrCreateEgoBridge();
    const timeoutMs = options.timeoutMs ?? 120_000;
    const targetDir = ensureDir(
      options.outputPath
        ? path.dirname(path.resolve(options.outputPath))
        : path.resolve(options.outputDir || this.config.downloadDir),
    );

    const arm = async () =>
      bridge.call<{ id: string }>(
        "download.arm",
        { pageLabel: page.label, timeout: timeoutMs },
        { autoLaunch: false, timeoutMs: 15_000 },
      );

    let armed: { id: string };
    try {
      armed = await arm();
    } catch (err) {
      const code = (err as { code?: string })?.code;
      const msg = err instanceof Error ? err.message : String(err);
      if (code === "EGO_ACTIVE_DOWNLOAD_LOCK" || /already has an active download wait/i.test(msg)) {
        page = await this.recycleEgoWorker();
        armed = await arm();
      } else {
        throw err;
      }
    }

    const triggerStartedAt = Date.now();
    try {
      await triggerDownload();
    } catch (err) {
      const cancelRes = await bridge
        .call<{ ok: boolean; stillPending?: boolean }>("download.cancel", { id: armed.id }, { autoLaunch: false })
        .catch(() => ({ ok: false, stillPending: true }));
      if (cancelRes.stillPending) {
        await this.recycleEgoWorker().catch(() => {});
      }
      throw err;
    }
    const triggerMenuMs = Date.now() - triggerStartedAt;

    try {
      const res = await bridge.call<CdpDownloadResult>(
        "download.complete",
        {
          id: armed.id,
          outputPath: options.outputPath ? path.resolve(options.outputPath) : undefined,
          targetDir,
        },
        { autoLaunch: false, timeoutMs: timeoutMs + 15_000 },
      );
      return {
        ...res,
        timings: {
          ...res.timings,
          triggerMenuMs,
        },
      };
    } catch (err) {
      const cancelRes = await bridge
        .call<{ ok: boolean; stillPending?: boolean }>("download.cancel", { id: armed.id }, { autoLaunch: false })
        .catch(() => ({ ok: false, stillPending: true }));
      if (cancelRes.stillPending) {
        await this.recycleEgoWorker().catch(() => {});
      }
      throw err;
    }
  }

  async downloadViaCdp(
    triggerDownload: () => Promise<void>,
    options: { outputPath?: string; outputDir?: string; timeoutMs?: number } = {},
  ): Promise<CdpDownloadResult> {
    if (this.activeBackend === "ego") {
      return this.downloadViaEgo(triggerDownload, options);
    }

    const browser = await this.connect(false);
    const timeoutMs = options.timeoutMs ?? 120_000;
    const targetDir = ensureDir(
      options.outputPath ? path.dirname(path.resolve(options.outputPath)) : path.resolve(options.outputDir || this.config.downloadDir),
    );
    const stagingDir = ensureDir(path.join(this.config.downloadDir, ".staging"));

    const browserCdp = await browser.newBrowserCDPSession();
    try {
      await browserCdp.send("Browser.setDownloadBehavior", {
        behavior: "allowAndName",
        downloadPath: stagingDir,
        eventsEnabled: true,
      });

      let activeGuid = "";
      let suggestedFilename = "";
      let downloadUrl = "";
      let timer: ReturnType<typeof setTimeout> | undefined;

      const waitCompleted = new Promise<{
        guid: string;
        filePath: string;
        suggestedFilename: string;
        url: string;
        bytes: number;
      }>((resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for Flow download after ${Math.round(timeoutMs / 1000)}s.`));
        }, timeoutMs);

        browserCdp.on("Browser.downloadWillBegin", (ev) => {
          if (!activeGuid) {
            activeGuid = ev.guid;
            suggestedFilename = ev.suggestedFilename || "";
            downloadUrl = ev.url || "";
          }
        });

        browserCdp.on("Browser.downloadProgress", (ev) => {
          if (!activeGuid || ev.guid !== activeGuid) return;
          if (ev.state === "completed") {
            if (timer) clearTimeout(timer);
            const stagedPath = ev.filePath || path.join(stagingDir, ev.guid);
            resolve({
              guid: ev.guid,
              filePath: stagedPath,
              suggestedFilename,
              url: downloadUrl,
              bytes: ev.receivedBytes || ev.totalBytes || 0,
            });
          } else if (ev.state === "canceled") {
            if (timer) clearTimeout(timer);
            reject(new Error("Download was canceled by the browser."));
          }
        });
      });

      // Prevent unhandled rejection if triggerDownload throws before waitCompleted is awaited
      waitCompleted.catch(() => {});

      let done: Awaited<typeof waitCompleted>;
      let triggerMenuMs = 0;
      let waitDownloadEventMs = 0;
      try {
        const triggerStartedAt = Date.now();
        await triggerDownload();
        triggerMenuMs = Date.now() - triggerStartedAt;
        const waitStartedAt = Date.now();
        done = await waitCompleted;
        waitDownloadEventMs = Date.now() - waitStartedAt;
      } finally {
        if (timer) clearTimeout(timer);
      }

      if (!fs.existsSync(done.filePath)) {
        throw new Error(`Browser reported download complete, but file not found at ${done.filePath}`);
      }

      const saveStartedAt = Date.now();
      const finalPath = options.outputPath
        ? path.resolve(options.outputPath)
        : resolveUniqueFilePath(targetDir, done.suggestedFilename || `flow-download-${Date.now()}`);

      moveFileSafe(done.filePath, finalPath);
      const saveFileMs = Date.now() - saveStartedAt;
      const stat = fs.statSync(finalPath);

      return {
        filePath: finalPath,
        filename: path.basename(finalPath),
        bytes: stat.size,
        suggestedFilename: done.suggestedFilename,
        url: done.url,
        timings: {
          triggerMenuMs,
          waitDownloadEventMs,
          saveFileMs,
        },
      };
    } finally {
      await browserCdp.detach().catch(() => {});
    }
  }

  /** Alias for downloadViaCdp that reflects dual Ego-native / CDP support */
  async downloadMedia(
    triggerDownload: () => Promise<void>,
    options: { outputPath?: string; outputDir?: string; timeoutMs?: number } = {},
  ): Promise<CdpDownloadResult> {
    return this.downloadViaCdp(triggerDownload, options);
  }

  async writeJsonDebug(prefix: string, data: unknown): Promise<string> {
    ensureDir(this.config.debugDir);
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const target = path.join(this.config.debugDir, `${prefix}-${ts}.json`);
    fs.writeFileSync(target, JSON.stringify(data, null, 2), "utf8");
    return target;
  }
}

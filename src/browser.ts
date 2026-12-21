import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { ensureDir, inferBrowserLabel, type FlowConfig } from "./config.js";
import { resolveUniqueFilePath, sanitizeDownloadFilename } from "./filename.js";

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

export interface BrowserRuntimeInfo {
  browserName: string;
  cdpUrl: string;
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
      `Could not find browser executable (${config.browserPath || "unset"}). Install Google Chrome / Edge or set FLOW_BROWSER_PATH / FLOW_CHROME_PATH.`,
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
    `Launched ${inferBrowserLabel(config.browserPath)} (${config.browserPath}) with profile ${config.profileDir}, but CDP endpoint ${config.cdpUrl} did not become ready within 20s.`,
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
  cdpUrl: string;
}

export class FlowBrowserManager {
  private browser: Browser | null = null;
  private cdpPage: Page | null = null;

  private lockChain: Promise<void> = Promise.resolve();
  private activeLockCount = 0;
  private heldLockPath: string | null = null;
  private exitCleanupListener: (() => void) | null = null;
  private readonly hookedPages = new WeakSet<Page>();
  private readonly asbToMediaId = new Map<string, string>();
  private readonly syncedProjects = new Set<string>();
  private windowState?: { page: Page; minimized: boolean };

  constructor(public readonly config: FlowConfig) {}

  getBrowserDisplayName(): string {
    return inferBrowserLabel(this.config.browserPath);
  }

  getRuntimeInfo(): BrowserRuntimeInfo {
    return {
      browserName: this.getBrowserDisplayName(),
      cdpUrl: this.config.cdpUrl,
    };
  }

  getPageUrl(page: Page): string {
    return page.url();
  }

  hasPendingOperations(): boolean {
    return this.activeLockCount > 0;
  }

  async close(): Promise<void> {
    this.cdpPage = null;
    if (this.browser) {
      await this.browser.close().catch(() => {});
      this.browser = null;
    }
    this.maybeDetachExitCleanup();
  }

  // Playwright emulates focus, so document.visibilityState may still say visible
  // while Windows throttles animation frames. Check lazily once per locked operation.
  async useFastControls(page: Page): Promise<boolean> {
    if (this.config.fastMinimizedControls === false) return false;
    if (this.windowState?.page === page) return this.windowState.minimized;

    const cdp = await page.context?.()?.newCDPSession?.(page).catch(() => undefined);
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
    };
    process.once("exit", this.exitCleanupListener);
  }

  private maybeDetachExitCleanup(): void {
    if (this.exitCleanupListener && !this.heldLockPath) {
      process.off("exit", this.exitCleanupListener);
      this.exitCleanupListener = null;
    }
  }

  private async acquireCrossProcessLock(signal?: AbortSignal): Promise<() => void> {
    if (!this.config.sharedLockEnabled) {
      return () => {};
    }

    const lockPath = this.config.sharedLockPath;
    ensureDir(path.dirname(lockPath));
    this.ensureExitCleanupRegistered();

    const staleAfterMs = 60_000;
    const deadline = Date.now() + this.config.sharedLockTimeoutMs;

    while (true) {
      signal?.throwIfAborted();
      const now = Date.now();
      const payload: SharedLockPayload = {
        pid: process.pid,
        acquiredAt: now,
        heartbeatAt: now,
        cdpUrl: this.config.cdpUrl,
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

        await delay(150 + Math.floor(Math.random() * 100), undefined, { signal });
      }
    }
  }

  async withLock<T>(
    fn: () => Promise<T>,
    options: { signal?: AbortSignal } = {},
  ): Promise<T> {
    this.activeLockCount += 1;
    let releaseLocal!: () => void;
    const next = new Promise<void>((resolve) => {
      releaseLocal = resolve;
    });
    const prev = this.lockChain;
    this.lockChain = prev.then(() => next);
    await prev;
    let releaseCrossProcess: (() => void) | undefined;
    try {
      options.signal?.throwIfAborted();
      releaseCrossProcess = await this.acquireCrossProcessLock(options.signal);
      options.signal?.throwIfAborted();
      return await fn();
    } finally {
      this.windowState = undefined;
      try {
        releaseCrossProcess?.();
      } finally {
        this.activeLockCount = Math.max(0, this.activeLockCount - 1);
        releaseLocal();
      }
    }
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

  async getFlowPage(options: { autoLaunch?: boolean; navigate?: boolean } = {}): Promise<Page> {
    const autoLaunch = options.autoLaunch ?? true;
    const navigate = options.navigate ?? true;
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

  async dismissOverlays(page: Page): Promise<void> {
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

  async inspectHealth(page?: Page, options: { signal?: AbortSignal } = {}): Promise<PageHealth> {
    const signal = options.signal;
    const target = page || (await this.getFlowPage({ autoLaunch: false, navigate: false }));
    const url = target.url();
    const title = await target.title().catch(() => "");
    signal?.throwIfAborted();
    const windowLabel = "visible browser window";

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
      signal?.throwIfAborted();
      return {
        state: "needs_login",
        loggedIn: false,
        url,
        title,
        reason: `Browser is currently on a Google sign-in/consent page. Please finish signing in inside the ${windowLabel}.`,
      };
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
      signal?.throwIfAborted();
      return {
        state: "needs_human_verification",
        loggedIn: false,
        url,
        title,
        reason: `${gateCheck.reason} Please complete it manually in the ${windowLabel} and retry.`,
      };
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
      signal?.throwIfAborted();
      return {
        state: "needs_login",
        loggedIn: false,
        url,
        title,
        reason: `Google Flow landing/sign-in page (/about) is open. Please click 'Create with Google Flow' / '使用 Google Flow 创建' and sign in inside the ${windowLabel}.`,
      };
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
      signal?.throwIfAborted();
      return {
        state: "ready",
        loggedIn: true,
        url,
        title,
        accountLabel: uiSignals.accountLabel,
      };
    }

    if (uiSignals.hasSignInCta) {
      signal?.throwIfAborted();
      return {
        state: "needs_login",
        loggedIn: false,
        url,
        title,
        reason: `Google Flow sign-in screen is open. Please sign in inside the ${windowLabel}.`,
      };
    }

    return {
      state: "loading",
      loggedIn: false,
      url,
      title,
      reason: `Google Flow page is still loading/hydrating (readyState=${uiSignals.readyState}).`,
    };
  }

  async waitForSettledHealth(page?: Page, timeoutMs = 25_000): Promise<PageHealth> {
    const target = page || (await this.getFlowPage({ autoLaunch: false, navigate: false }));
    const deadline = Date.now() + timeoutMs;
    let lastHealth = await this.inspectHealth(target);

    while (lastHealth.state === "loading" && Date.now() < deadline) {
      await target.waitForTimeout(400).catch(() => {});
      lastHealth = await this.inspectHealth(target);
    }

    return lastHealth;
  }

  async assertReady(page: Page, timeoutMs = 25_000): Promise<PageHealth> {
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

    if (!fullPage) {
      try {
        const cdp = await page.context().newCDPSession(page);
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

    await page.screenshot({ path: outPath, fullPage, animations: "disabled", timeout: 15_000 });
    return outPath;
  }

  async uploadWithFileChooser(
    page: Page,
    triggerClick: () => Promise<void>,
    files: string | string[],
    timeoutMs = 10_000,
  ): Promise<void> {
    const [fileChooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: timeoutMs }),
      triggerClick(),
    ]);
    await fileChooser.setFiles(files);
  }

  async downloadViaCdp(
    triggerDownload: () => Promise<void>,
    options: { outputPath?: string; outputDir?: string; timeoutMs?: number } = {},
  ): Promise<CdpDownloadResult> {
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

  async writeJsonDebug(prefix: string, data: unknown): Promise<string> {
    ensureDir(this.config.debugDir);
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const target = path.join(this.config.debugDir, `${prefix}-${ts}.json`);
    fs.writeFileSync(target, JSON.stringify(data, null, 2), "utf8");
    return target;
  }
}

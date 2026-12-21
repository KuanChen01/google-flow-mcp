import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "playwright-core";
import {
  extractAsbToken,
  type CdpDownloadResult,
  type DownloadTimings,
  type FlowBrowserManager,
  type PageHealth,
} from "./browser.js";
import { ensureDir } from "./config.js";
import {
  buildAssetBaselineSnapshot,
  filterAssetsAboveBaseline,
  markJobClaimedInProjectQueue,
  readProjectQueueState,
  registerJobInProjectQueue,
  resolveJobAssetsFromQueue,
  writeProjectQueueState,
  type AssetBaselineSnapshot,
  type JobResolutionResult,
} from "./job-queue.js";

export type { AssetBaselineSnapshot };

export interface FlowProject {
  id: string;
  title: string;
  url: string;
  thumbnailUrl?: string;
}

export interface FlowCreditsInfo {
  credits?: number;
  plan?: string;
  email?: string;
  resetText?: string;
  rawText: string;
}

export interface FlowStatus {
  connected: boolean;
  loggedIn: boolean;
  browserName: string;
  account?: string;
  cdpUrl: string;
  proxyServer?: string;
  sharedLockEnabled?: boolean;
  sharedLockPath?: string;
  health: PageHealth;
  projectId?: string;
  projectTitle?: string;
  composerMode?: "direct" | "agent" | "unknown";
  composerSummary?: string;
  credits?: FlowCreditsInfo;
}

export interface FlowCollection {
  id: string;
  name: string;
  url: string;
  depth: number;
}

export interface AssetSelector {
  index?: number;
  type?: "image" | "video";
  title?: string;
  mediaId?: string;
  thumbnailUrl?: string;
}

export interface DeleteAssetOptions extends AssetSelector {
  projectId?: string;
  mediaIds?: string[];
  collectionId?: string;
  collectionName?: string;
}

export interface DeleteProjectOptions {
  projectId?: string;
  url?: string;
  title?: string;
}

export interface AddToCollectionOptions extends AssetSelector {
  projectId?: string;
  collectionId?: string;
  collectionName?: string;
  createCollectionIfMissing?: boolean;
  mediaIds?: string[];
}

export interface FlowAsset {
  index: number;
  type: "image" | "video";
  title: string;
  mediaId?: string;
  thumbnailUrl?: string;
  isGenerating: boolean;
  statusText?: string;
}

export type DownloadQuality = "original" | "1k" | "2k" | "4k" | "8k" | "720p" | "1080p" | "gif";

export interface GenerateImageOptions {
  prompt: string;
  projectId?: string;
  model?: string;
  aspectRatio?: string;
  resolution?: "1K" | "2K" | "4K";
  thinkingLevel?: "low" | "medium" | "high" | "低" | "中" | "高";
  count?: 1 | 2 | 3 | 4;
  referenceFiles?: string[];
  referenceAssetTitles?: string[];
  waitForCompletion?: boolean;
  timeoutSeconds?: number;
  autoDownload?: boolean;
  downloadQuality?: DownloadQuality;
  outputDir?: string;
  dryRun?: boolean;
  dryRunScreenshot?: boolean;
}

export interface GenerateVideoOptions {
  prompt: string;
  projectId?: string;
  mode?: "frames" | "ingredients";
  model?: string;
  aspectRatio?: "16:9" | "9:16";
  resolution?: "360p" | "720p" | "1080p";
  durationSeconds?: number;
  count?: 1 | 2 | 3 | 4;
  startFrameFile?: string;
  startFrameAssetTitle?: string;
  endFrameFile?: string;
  endFrameAssetTitle?: string;
  referenceFiles?: string[];
  referenceAssetTitles?: string[];
  waitForCompletion?: boolean;
  timeoutSeconds?: number;
  autoDownload?: boolean;
  downloadQuality?: "original" | "720p" | "1080p" | "4k" | "gif";
  outputDir?: string;
  dryRun?: boolean;
  dryRunScreenshot?: boolean;
}

export interface DownloadAssetError {
  asset: FlowAsset;
  error: string;
}

export interface SkippedDuplicateDownload {
  asset: FlowAsset;
  filePath: string;
  filename: string;
  bytes: number;
  reason: "already_downloaded";
}

interface DownloadedLedgerEntry {
  mediaId?: string;
  asbToken?: string;
  outputDir: string;
  quality: DownloadQuality;
  filePath: string;
  filename: string;
  bytes: number;
  downloadedAt: string;
}

export interface FlowJobSnapshot {
  jobId: string;
  createdAt: string;
  status: "pending" | "completed" | "partial" | "timeout" | "error";
  projectId: string;
  projectUrl: string;
  expectedType: "image" | "video";
  expectedCount: number;
  timeoutSeconds: number;
  autoDownload: boolean;
  outputDir?: string;
  downloadQuality: DownloadQuality;
  baseline: AssetBaselineSnapshot;
  waveId?: string;
  slotOffset?: number;
  waveBaseline?: AssetBaselineSnapshot;
  trackedMediaIds?: string[];
  promptSnippet?: string;
  connection: {
    cdpHost: string;
    cdpPort: number;
    downloadDir: string;
    sharedLockEnabled: boolean;
    sharedLockPath: string;
  };
  estimatedCredits?: number;
  estimatedCreditsText?: string;
  composerSummary?: string;
  completedAt?: string;
  elapsedSeconds?: number;
  generatedCount?: number;
  localAvailableCount?: number;
  watchedExpectedCount?: number;
  attributionMode?: JobResolutionResult["attributionMode"];
  timings?: {
    settleMs?: number;
    downloadTotalMs?: number;
  };
  newAssets?: FlowAsset[];
  downloads?: CdpDownloadResult[];
  skippedDuplicates?: SkippedDuplicateDownload[];
  downloadErrors?: DownloadAssetError[];
  warning?: string;
  error?: string;
}

export interface WatchJobOptions {
  jobId?: string;
  projectId: string;
  projectUrl?: string;
  expectedType: "image" | "video";
  expectedCount: number;
  baseline: AssetBaselineSnapshot;
  waveId?: string;
  slotOffset?: number;
  waveBaseline?: AssetBaselineSnapshot;
  trackedMediaIds?: string[];
  timeoutSeconds?: number;
  pollIntervalSeconds?: number;
  autoDownload?: boolean;
  outputDir?: string;
  downloadQuality?: DownloadQuality;
  dedupeDownloads?: boolean;
  downloadRetries?: number;
  downloadTimeoutSeconds?: number;
  knownAssets?: FlowAsset[];
  onProgress?: (info: {
    poll: number;
    elapsedSeconds: number;
    readyCount: number;
    generatingCount: number;
    expectedCount: number;
    status: string;
    jobId?: string;
  }) => void;
}

interface DeliveryCounts {
  expectedCount: number;
  generatedCount: number;
  localAvailableCount: number;
  downloadRequested: boolean;
}

export interface WatchJobResult extends DeliveryCounts {
  jobId?: string;
  status: "completed" | "partial" | "timeout" | "error";
  completed: boolean;
  timedOut: boolean;
  projectId: string;
  projectUrl: string;
  elapsedSeconds: number;
  attributionMode?: JobResolutionResult["attributionMode"];
  timings?: {
    settleMs?: number;
    downloadTotalMs?: number;
  };
  newAssets: FlowAsset[];
  downloads: CdpDownloadResult[];
  skippedDuplicates?: SkippedDuplicateDownload[];
  downloadErrors: DownloadAssetError[];
  warning?: string;
}

export interface GenerationResult extends Partial<DeliveryCounts> {
  completed?: boolean;
  timedOut?: boolean;
  submitted: boolean;
  dryRun: boolean;
  nextAction?: string;
  watchCommand?: string;
  jobId?: string;
  jobFile?: string;
  projectId?: string;
  projectUrl: string;
  estimatedCredits?: number;
  estimatedCreditsText?: string;
  composerSummary?: string;
  newAssets: FlowAsset[];
  downloads: CdpDownloadResult[];
  downloadErrors?: DownloadAssetError[];
  warning?: string;
  screenshotPath?: string;
}

export interface DownloadAssetOptions {
  index?: number;
  type?: "image" | "video";
  title?: string;
  mediaId?: string;
  thumbnailUrl?: string;
  quality?: DownloadQuality;
  outputPath?: string;
  outputDir?: string;
  timeoutSeconds?: number;
  maxRetries?: number;
}

function extractProjectId(url: string): string | undefined {
  const m = url.match(/\/project\/([a-f0-9-]+)/i);
  return m?.[1];
}

// Google selects the account by path. Read it from the tab on each operation
// so manual account switches take effect even in a long-running MCP process.
function flowAccountPath(url: string): string {
  const parsed = new URL(url);
  if (parsed.hostname !== "flow.google.com") return "";
  return parsed.pathname.match(/^\/u\/\d+(?=\/|$)/)?.[0] ?? "";
}

function flowProjectBase(currentUrl: string): string {
  return `https://flow.google.com${flowAccountPath(currentUrl)}/project/`;
}

function assertSameFlowAccount(startUrl: string, currentUrl: string): void {
  const expected = flowAccountPath(startUrl) || "/u/0";
  const actual = flowAccountPath(currentUrl) || "/u/0";
  if (expected !== actual) {
    throw new Error(`Google Flow switched accounts from ${expected} to ${actual}. Select the intended account in the browser and retry.`);
  }
}

function isFlowHome(url: URL): boolean {
  return url.origin === "https://flow.google.com" && /^\/(?:u\/\d+\/?)?$/.test(url.pathname);
}

function isProjectRootUrl(url: string, projectId?: string): boolean {
  try {
    const parsed = new URL(url);
    const m = parsed.pathname.match(/^\/(?:u\/\d+\/)?project\/([a-f0-9-]+)\/?$/i);
    if (!m) return false;
    return !projectId || m[1].toLowerCase() === projectId.toLowerCase();
  } catch {
    return false;
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function buildAssetBaseline(assets: FlowAsset[], expectedType: "image" | "video"): AssetBaselineSnapshot {
  return buildAssetBaselineSnapshot(assets, expectedType);
}

export function filterNewAssetsAgainstBaseline(
  current: FlowAsset[],
  baseline: AssetBaselineSnapshot,
  expectedType: "image" | "video",
  includeGenerating = false,
): FlowAsset[] {
  return filterAssetsAboveBaseline(current, baseline, expectedType, includeGenerating);
}

function getWatchScriptPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "scripts", "watch-job.js");
}

function formatWatchCommand(jobFile: string): string {
  const scriptPosix = getWatchScriptPath().replace(/\\/g, "/");
  const jobPosix = path.resolve(jobFile).replace(/\\/g, "/");
  return `node "${scriptPosix}" --job "${jobPosix}"`;
}

function buildWatchNextAction(params: {
  expectedType: "image" | "video";
  autoDownload: boolean;
  outputDir?: string;
  defaultDownloadDir: string;
  timeoutSeconds: number;
}): string {
  const notifySec = params.timeoutSeconds + 60;
  const plural = params.expectedType === "video" ? "videos" : "images";
  if (params.autoDownload) {
    const dest = params.outputDir || params.defaultDownloadDir;
    return `REQUIRED: Do NOT call schedule/timer to blindly wait. Immediately invoke run_command with CommandLine set to watchCommand (WaitMsBeforeAsync=500, NotificationTimeoutSeconds=${notifySec}) and end your turn. watch-job polls Google Flow every 3s without holding the browser lock, automatically downloads all finished ${plural} to "${dest}", prints the final JSON (with exact local file paths), and exits immediately to wake you up.`;
  }
  return `REQUIRED: Do NOT call schedule/timer to blindly wait. Immediately invoke run_command with CommandLine set to watchCommand (WaitMsBeforeAsync=500, NotificationTimeoutSeconds=${notifySec}) and end your turn — or append --output-dir "<local_dir>" to watchCommand to also auto-download finished ${plural} before wakeup. watch-job polls Google Flow every 3s without holding the browser lock, prints the final JSON as soon as generation completes, and exits immediately to wake you up.`;
}

function uniqueReadyAssets(assets: FlowAsset[], expectedCount: number): FlowAsset[] {
  const seen = new Set<string>();
  const matched: FlowAsset[] = [];
  for (const asset of assets) {
    if (asset.isGenerating) continue;
    const identities = [
      asset.mediaId && `id:${asset.mediaId.toLowerCase()}`,
      asset.thumbnailUrl && `thumb:${extractAsbToken(asset.thumbnailUrl) || asset.thumbnailUrl}`,
    ].filter((id): id is string => Boolean(id));
    const keys = identities.length ? identities : [`index:${asset.index}`];
    if (keys.some((id) => seen.has(id))) continue;
    for (const id of keys) seen.add(id);
    matched.push(asset);
    if (matched.length >= expectedCount) break;
  }
  return matched;
}

function availableFileCount(files: Array<{ filePath: string; bytes: number }>): number {
  const unique = new Set<string>();
  for (const file of files) {
    const resolved = path.resolve(file.filePath);
    try {
      const stat = fs.statSync(resolved);
      if (stat.isFile() && stat.size > 0 && stat.size === file.bytes) {
        unique.add(process.platform === "win32" ? resolved.toLowerCase() : resolved);
      }
    } catch {
      // A stale or inaccessible ledger path is not a delivered output.
    }
  }
  return unique.size;
}

async function abortable<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      }),
      work(),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export class FlowClient {
  constructor(public readonly browser: FlowBrowserManager) {}

  async connect(
    options: {
      launch?: boolean;
      navigate?: boolean;
      waitTimeoutSeconds?: number;
    } = {},
  ): Promise<FlowStatus> {
    return this.browser.withLock(async () => {
      const page = await this.browser.getFlowPage({
        autoLaunch: options.launch ?? true,
        navigate: options.navigate ?? true,
      });
      const waitMs = (options.waitTimeoutSeconds ?? 25) * 1000;
      return this.readStatusInternal(page, false, waitMs);
    });
  }

  async getStatus(options: { includeCredits?: boolean; waitTimeoutSeconds?: number } = {}): Promise<FlowStatus> {
    return this.browser.withLock(async () => {
      const page = await this.browser.getFlowPage({ autoLaunch: false, navigate: false });
      const waitMs = (options.waitTimeoutSeconds ?? 10) * 1000;
      return this.readStatusInternal(page, options.includeCredits ?? false, waitMs);
    });
  }

  private async readStatusInternal(page: Page, includeCredits: boolean, waitTimeoutMs = 10_000): Promise<FlowStatus> {
    const health = await this.browser.waitForSettledHealth(page, waitTimeoutMs);
    const projectId = extractProjectId(health.url);

    let projectTitle: string | undefined;
    let composerMode: "direct" | "agent" | "unknown" = "unknown";
    let composerSummary: string | undefined;

    if (health.state === "ready" && projectId) {
      const info = await page
        .evaluate(() => {
          const titleInput = document.querySelector("input.editable-text-input") as HTMLInputElement | null;
          const agentPanelVisible = Boolean(
            document.querySelector("flow-agent-panel button")?.getBoundingClientRect().width,
          );
          const modeSwitch = document.querySelector("flow-agent-mode-switch button.switch");
          const switchPressed = modeSwitch?.getAttribute("aria-pressed");
          const summary = (document.querySelector("button.settings-trigger-button")?.textContent || "")
            .replace(/\s+/g, " ")
            .trim();
          let mode: "direct" | "agent" | "unknown" = "unknown";
          if (agentPanelVisible || switchPressed === "true") {
            mode = "agent";
          } else if (switchPressed === "false" || summary) {
            mode = "direct";
          }
          return {
            projectTitle: titleInput?.value?.trim() || undefined,
            mode,
            summary: summary || undefined,
          };
        })
        .catch(() => ({ projectTitle: undefined, mode: "unknown" as const, summary: undefined }));

      projectTitle = info.projectTitle;
      composerMode = info.mode;
      composerSummary = info.summary;
    }

    let credits: FlowCreditsInfo | undefined;
    if (includeCredits && health.state === "ready") {
      credits = await this.readCreditsInternal(page).catch(() => undefined);
    }

    const runtime = this.browser.getRuntimeInfo();
    return {
      connected: true,
      loggedIn: health.loggedIn,
      browserName: runtime.browserName,
      account: health.accountLabel,
      cdpUrl: runtime.cdpUrl,
      proxyServer: this.browser.config.proxyServer,
      sharedLockEnabled: this.browser.config.sharedLockEnabled,
      sharedLockPath: this.browser.config.sharedLockEnabled ? this.browser.config.sharedLockPath : undefined,
      health,
      projectId,
      projectTitle,
      composerMode,
      composerSummary,
      credits,
    };
  }

  private async readCreditsInternal(page: Page): Promise<FlowCreditsInfo> {
    await this.browser.dismissOverlays(page);
    const acctBtn = page
      .locator('div.header-user-button, div[role="button"][aria-label*="账号"], div[role="button"][aria-label*="Account" i]')
      .first();

    if (!(await acctBtn.isVisible().catch(() => false))) {
      throw new Error("Account details button is not visible on the current page (open a project first).");
    }

    await acctBtn.click();
    await page.waitForTimeout(500);

    const rawText = await page.evaluate(() => (document.querySelector(".cdk-overlay-container")?.textContent || "").trim());
    const innerText = await page.evaluate(
      () => ((document.querySelector(".cdk-overlay-container") as HTMLElement | null)?.innerText || "").trim(),
    );
    const text = innerText || rawText;

    const closeBtn = page.locator("button.close-btn").first();
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click().catch(() => {});
      await page.waitForTimeout(200);
    }
    await this.browser.dismissOverlays(page);

    const creditsMatch = text.match(/([\d,]+)\s*(?:个\s*)?(?:Google\s*Flow\s*)?(?:点数|credits?)/i);
    const credits = creditsMatch ? Number.parseInt(creditsMatch[1].replace(/,/g, ""), 10) : undefined;
    const emailMatch = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
    const planMatch = text.match(/\b(ULTRA|PRO|FREE|PLUS)\b/);
    const resetMatch = text.match(/(?:重置时间[：:]\s*[^\n]+|Resets?[^\n]+)/i);

    return {
      credits,
      plan: planMatch?.[1],
      email: emailMatch?.[0],
      resetText: resetMatch?.[0]?.trim(),
      rawText: text.slice(0, 600),
    };
  }

  private async navigateToHomeInternal(
    page: Page,
    options: { waitForProjects?: boolean } = {},
  ): Promise<void> {
    const waitForProjects = options.waitForProjects ?? true;
    const startUrl = page.url();
    if (!isFlowHome(new URL(startUrl))) {
      const accountPath = flowAccountPath(startUrl);
      const homeUrl = new URL(startUrl).origin === "https://flow.google.com"
        ? new URL(`${accountPath}/`, startUrl).href
        : this.browser.config.flowUrl;
      // Only click the Home button (avoid clicking /edit/<mediaId>'s arrow_back button, which only goes back one level)
      const homeBtn = page
        .locator('button[aria-label="首页"], button[aria-label="Home"], button.back-button:has-text("home")')
        .first();
      if (await homeBtn.isVisible().catch(() => false)) {
        await homeBtn.click();
        await page.waitForURL(isFlowHome, { timeout: 10_000 }).catch(() => {});
      }
      if (!isFlowHome(new URL(page.url())) || flowAccountPath(page.url()) !== accountPath) {
        await page.goto(homeUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
      }
    }
    await page
      .locator(
        'button.new-project-button:visible, button.projects-grid-new-project-button:visible, a.project-thumbnail-container:visible, button[role="tab"].home-tab-pill:visible',
      )
      .first()
      .waitFor({ state: "visible", timeout: 20_000 })
      .catch(() => {});

    // Dismiss optional new-homepage walkthrough popover if present
    const skipWalkthrough = page
      .locator("button.walkthrough-action-button")
      .filter({ hasText: /^Skip$|^跳过$/i })
      .first();
    if (await skipWalkthrough.isVisible().catch(() => false)) {
      await skipWalkthrough.click().catch(() => {});
      await page.waitForTimeout(250);
    }

    // New Flow homepage defaults to the "Quick Flows" tab; switch to the "Projects" tab when present
    const projectsTab = page
      .locator('button[role="tab"].home-tab-pill')
      .filter({ hasText: /grid_view|项目|Projects/i })
      .first();
    if (await projectsTab.isVisible().catch(() => false)) {
      const selected = await projectsTab.getAttribute("aria-selected").catch(() => null);
      if (selected !== "true") {
        await projectsTab.click().catch(() => {});
        await page
          .locator("button.new-project-button:visible, button.projects-grid-new-project-button:visible, a.project-thumbnail-container:visible")
          .first()
          .waitFor({ state: "visible", timeout: 10_000 })
          .catch(() => {});
      }
    }

    if (waitForProjects) {
      // New-project button renders before the project list RPC completes; wait for project cards to hydrate too
      await page
        .locator("a.project-thumbnail-container:visible")
        .first()
        .waitFor({ state: "visible", timeout: 8000 })
        .catch(() => {});
    }
    await page.waitForTimeout(400);
    assertSameFlowAccount(startUrl, page.url());
  }

  async listProjects(): Promise<FlowProject[]> {
    return this.browser.withLock(async () => {
      const page = await this.browser.getFlowPage({ autoLaunch: true, navigate: true });
      await this.browser.assertReady(page);
      await this.browser.dismissOverlays(page);
      await this.navigateToHomeInternal(page);
      await this.browser.assertReady(page);

      return this.readHomeProjectsInternal(page);
    });
  }

  private async readHomeProjectsInternal(page: Page): Promise<FlowProject[]> {
    return page.evaluate((base) => {
      const links = Array.from(document.querySelectorAll<HTMLAnchorElement>("a.project-thumbnail-container"));
      return links
        .map((a) => {
          const idMatch = a.pathname.match(/\/project\/([a-f0-9-]+)/i);
          if (!idMatch) return null;
          const card = a.closest(".project-card") || a.parentElement?.parentElement;
          const img = a.querySelector("img");
          const rawText = (card?.textContent || "").replace(/\s+/g, " ").trim();
          const cleanedTitle = rawText.replace(/\b(edit|delete)\b/g, "").replace(/\s+/g, " ").trim();
          return {
            id: idMatch[1],
            title: cleanedTitle || idMatch[1],
            url: `${base}${idMatch[1]}`,
            thumbnailUrl: img?.getAttribute("src") || undefined,
          };
        })
        .filter((p): p is NonNullable<typeof p> => p !== null);
    }, flowProjectBase(page.url()));
  }

  async openProject(options: { projectId?: string; url?: string; title?: string }): Promise<{
    id: string;
    title?: string;
    url: string;
  }> {
    return this.browser.withLock(async () => {
      const page = await this.browser.getFlowPage({ autoLaunch: true, navigate: true });
      await this.browser.assertReady(page);
      await this.browser.dismissOverlays(page);
      return this.openProjectInternal(page, options);
    });
  }

  private async openProjectInternal(
    page: Page,
    options: { projectId?: string; url?: string; title?: string; signal?: AbortSignal },
  ): Promise<{ id: string; title?: string; url: string }> {
    const { signal } = options;
    signal?.throwIfAborted();
    let targetId = options.projectId?.trim();
    if (!targetId && options.url) {
      targetId = extractProjectId(options.url);
    }

    if (!targetId && options.title) {
      await this.navigateToHomeInternal(page);
      const needle = options.title.trim().toLowerCase();
      const projects = await this.readHomeProjectsInternal(page);
      const matched = projects.find((project) => project.title.toLowerCase().includes(needle));
      if (!matched) {
        throw new Error(`No Google Flow project found matching title "${options.title}".`);
      }
      targetId = matched.id;
    }

    if (!targetId) {
      throw new Error("Provide projectId, url, or title to open a project.");
    }

    if (!/^[a-f0-9-]+$/i.test(targetId)) {
      throw new Error("Invalid Google Flow project ID.");
    }
    const startUrl = page.url();
    const currentId = extractProjectId(startUrl);
    const alreadyAtProjectRoot = isProjectRootUrl(startUrl, targetId);
    if (!alreadyAtProjectRoot) {
      const targetUrl = flowProjectBase(startUrl) + targetId;
      const atProject = (url: URL) => isProjectRootUrl(url.href, targetId);

      if (currentId?.toLowerCase() === targetId.toLowerCase()) {
        // Currently on a subpage of the same project (e.g. /project/<id>/edit/<mediaId>).
        // Try the SPA back button first for speed, then fall back to direct navigation.
        const backBtn = page.locator('button.back-button:has-text("arrow_back")').first();
        if (await backBtn.isVisible().catch(() => false)) {
          signal?.throwIfAborted();
          await backBtn.click().catch(() => {});
          signal?.throwIfAborted();
          await page.waitForURL(atProject, { timeout: 6000 }).catch(() => {});
        }
      } else {
        // Only follow a card if the resolved link keeps the current account.
        const cardLink = page.locator(`a.project-thumbnail-container[href*="${targetId}"]`).first();
        if (await cardLink.isVisible().catch(() => false)) {
          const href = await cardLink.evaluate((a) => (a as HTMLAnchorElement).href);
          if (isProjectRootUrl(href, targetId) && flowAccountPath(href) === flowAccountPath(startUrl)) {
            signal?.throwIfAborted();
            await cardLink.click();
            signal?.throwIfAborted();
            await page.waitForURL(atProject, { timeout: 25_000 });
          }
        }
      }
      if (!isProjectRootUrl(page.url(), targetId) || flowAccountPath(page.url()) !== flowAccountPath(startUrl)) {
        signal?.throwIfAborted();
        await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
      }
    }

    signal?.throwIfAborted();
    await page
      .locator("flow-project-nav-list:visible, flow-base-prompt-box:visible")
      .first()
      .waitFor({ state: "visible", timeout: 25_000 });
    await page.waitForTimeout(800);
    signal?.throwIfAborted();
    // A watcher verifies readiness on its own next read: avoid any stale poll from this helper after expiry.
    if (!signal) await this.browser.assertReady(page);
    assertSameFlowAccount(startUrl, page.url());
    if (!isProjectRootUrl(page.url(), targetId)) {
      throw new Error(`Google Flow did not open the requested project ${targetId}.`);
    }

    const title = await page
      .locator("input.editable-text-input")
      .first()
      .inputValue({ timeout: 2000 })
      .catch(() => undefined);

    return {
      id: extractProjectId(page.url()) || targetId,
      title: title?.trim() || undefined,
      url: page.url(),
    };
  }

  async createProject(options: { title?: string } = {}): Promise<{ id: string; title?: string; url: string }> {
    return this.browser.withLock(async () => {
      const page = await this.browser.getFlowPage({ autoLaunch: true, navigate: true });
      await this.browser.assertReady(page);
      await this.browser.dismissOverlays(page);
      await this.navigateToHomeInternal(page, { waitForProjects: false });

      const homeUrl = page.url();
      const newBtn = page.locator("button.new-project-button, button.projects-grid-new-project-button").first();
      await newBtn.waitFor({ state: "visible", timeout: 15_000 });
      assertSameFlowAccount(homeUrl, page.url());
      await newBtn.click();

      await page.waitForURL(/\/project\/[a-f0-9-]+/i, { timeout: 30_000 });
      await page
        .locator("flow-project-nav-list:visible, flow-base-prompt-box:visible, flow-project-shell:visible")
        .first()
        .waitFor({ state: "visible", timeout: 25_000 });
      await page.waitForTimeout(1200);
      assertSameFlowAccount(homeUrl, page.url());

      if (options.title?.trim()) {
        await this.renameCurrentProjectInternal(page, options.title.trim());
      }

      const finalTitle = await page
        .locator("input.editable-text-input")
        .first()
        .inputValue({ timeout: 2000 })
        .catch(() => options.title);

      return {
        id: extractProjectId(page.url()) || "",
        title: finalTitle?.trim() || undefined,
        url: page.url(),
      };
    });
  }

  async renameProject(title: string): Promise<{ id?: string; title: string; url: string }> {
    return this.browser.withLock(async () => {
      const page = await this.browser.getFlowPage({ autoLaunch: true, navigate: false });
      await this.browser.assertReady(page);
      await this.ensureInProjectInternal(page);
      await this.renameCurrentProjectInternal(page, title.trim());
      return {
        id: extractProjectId(page.url()),
        title: title.trim(),
        url: page.url(),
      };
    });
  }

  async deleteProject(options: DeleteProjectOptions): Promise<{
    deleted: boolean;
    project: FlowProject;
    remainingProjectsCount: number;
  }> {
    return this.browser.withLock(async () => {
      let targetId = options.projectId?.trim();
      if (!targetId && options.url) {
        targetId = extractProjectId(options.url);
      }
      const targetTitle = options.title?.trim();
      if (!targetId && !targetTitle) {
        throw new Error("Provide projectId, url, or title to delete a Google Flow project.");
      }

      const page = await this.browser.getFlowPage({ autoLaunch: true, navigate: true });
      await this.browser.assertReady(page);
      await this.browser.dismissOverlays(page);
      await this.navigateToHomeInternal(page);
      await this.browser.assertReady(page);

      const projects = await this.readHomeProjectsInternal(page);
      let matched: FlowProject | undefined;

      if (targetId) {
        matched = projects.find((p) => p.id.toLowerCase() === targetId!.toLowerCase());
      } else if (targetTitle) {
        const needle = targetTitle.toLowerCase();
        const exactMatches = projects.filter((p) => p.title.toLowerCase() === needle);
        if (exactMatches.length === 1) {
          matched = exactMatches[0];
        } else if (exactMatches.length > 1) {
          throw new Error(
            `Multiple projects have exact title "${targetTitle}": ${exactMatches.map((p) => `${p.title} (${p.id})`).join(", ")}. Pass projectId instead.`,
          );
        } else {
          const partialMatches = projects.filter((p) => p.title.toLowerCase().includes(needle));
          if (partialMatches.length === 1) {
            matched = partialMatches[0];
          } else if (partialMatches.length > 1) {
            throw new Error(
              `Ambiguous project title "${targetTitle}" matched ${partialMatches.length} projects: ${partialMatches.map((p) => `${p.title} (${p.id})`).join(", ")}. Pass projectId instead.`,
            );
          }
        }
      }

      if (!matched) {
        throw new Error(
          `Project not found (${targetId || targetTitle}). Available projects: ${projects.map((p) => `${p.title} (${p.id})`).join(", ")}`,
        );
      }

      const card = page
        .locator(`.project-card:has(a.project-thumbnail-container[href*="${matched.id}"])`)
        .first();
      await card.waitFor({ state: "visible", timeout: 8000 });
      await card.scrollIntoViewIfNeeded().catch(() => {});

      const delBtn = card
        .locator('button[aria-label="删除项目"], button[aria-label*="Delete project" i], button:has-text("delete")')
        .first();
      await delBtn.waitFor({ state: "visible", timeout: 5000 });

      try {
        assertSameFlowAccount(matched.url, page.url());
        await delBtn.click();
        const dialog = page.locator(".cdk-overlay-container .mat-mdc-dialog-panel").first();
        await dialog.waitFor({ state: "visible", timeout: 6000 });

        const confirmBtn = dialog
          .locator("button")
          .filter({ hasText: /删除项目|Delete project|^删除$|^Delete$|^确认$|^Confirm$/i })
          .last();
        await confirmBtn.waitFor({ state: "visible", timeout: 5000 });
        assertSameFlowAccount(matched.url, page.url());
        await confirmBtn.click();

        const cardLink = page.locator(`a.project-thumbnail-container[href*="${matched.id}"]`);
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          if ((await cardLink.count()) === 0) {
            break;
          }
          await page.waitForTimeout(300);
        }

        if ((await cardLink.count()) > 0) {
          throw new Error(`Confirmed deletion of project "${matched.title}" (${matched.id}), but it is still listed on Flow home.`);
        }
      } finally {
        await this.browser.dismissOverlays(page).catch(() => {});
      }

      const remaining = await this.readHomeProjectsInternal(page);
      return {
        deleted: true,
        project: matched,
        remainingProjectsCount: remaining.length,
      };
    });
  }

  private async renameCurrentProjectInternal(page: Page, newTitle: string): Promise<void> {
    const input = page.locator("input.editable-text-input").first();
    await input.waitFor({ state: "visible", timeout: 8000 });
    await input.click();
    await input.fill(newTitle);
    await input.press("Enter");
    await page.waitForTimeout(400);
  }

  private assertInProject(page: Page): string {
    const id = extractProjectId(page.url());
    if (!id) {
      throw new Error(
        `Not currently inside a Google Flow project (current URL: ${page.url()}). Call flow_open_project or flow_create_project first, or pass projectId.`,
      );
    }
    return id;
  }

  private async ensureInProjectInternal(page: Page, projectId?: string): Promise<string> {
    if (projectId) {
      const opened = await this.openProjectInternal(page, { projectId });
      return opened.id;
    }
    const id = this.assertInProject(page);
    if (!isProjectRootUrl(page.url(), id)) {
      const opened = await this.openProjectInternal(page, { projectId: id });
      return opened.id;
    }
    return id;
  }

  private async ensureDirectModeInternal(page: Page): Promise<void> {
    await this.browser.dismissOverlays(page);

    // If right-side Flow Agent sidebar is open, close it so the bottom direct composer appears
    const agentPanel = page.locator("flow-agent-panel").first();
    if (await agentPanel.isVisible().catch(() => false)) {
      // If inside an Agent Settings subview, back out first
      for (let i = 0; i < 3; i++) {
        const backBtn = agentPanel.locator('button:has-text("arrow_back")').first();
        if (await backBtn.isVisible().catch(() => false)) {
          await backBtn.click();
          await page.waitForTimeout(250);
        } else {
          break;
        }
      }
      const closeBtn = agentPanel.locator('button:has-text("right_panel_close")').first();
      if (await closeBtn.isVisible().catch(() => false)) {
        await closeBtn.click();
        await page.waitForTimeout(600);
      }
    }

    // Ensure the Flow Agent switch on the bottom prompt bar is OFF (aria-pressed="false")
    const switchBtn = page.locator("flow-agent-mode-switch button.switch").first();
    if (await switchBtn.isVisible().catch(() => false)) {
      const pressed = await switchBtn.getAttribute("aria-pressed");
      if (pressed === "true") {
        await switchBtn.click();
        await page.waitForTimeout(500);
      }
    }

    await page.locator("button.settings-trigger-button").first().waitFor({ state: "visible", timeout: 10_000 });
  }

  private async openSettingsPopoverInternal(page: Page): Promise<void> {
    await this.browser.dismissOverlays(page);
    const trigger = page.locator("button.settings-trigger-button").first();
    await trigger.waitFor({ state: "visible", timeout: 8000 });
    const fast = await this.clickControl(trigger);
    await page.locator('.cdk-overlay-container button[role="radio"]').first().waitFor({ state: "visible", timeout: 6000 });
    if (!fast) await page.waitForTimeout(250);
  }

  // Only use for ordinary UI controls. Keep submission, deletion, downloads and
  // file choosers on normal pointer input (real user activation). Never retry an ambiguous click.
  private async tryControlClick(button: Locator): Promise<boolean> {
    if (!(await this.browser.useFastControls(button.page())) || !(await button.isVisible())) return false;
    return button.evaluate((el) => {
      if (
        !(el instanceof HTMLButtonElement) || !el.isConnected || el.matches(":disabled") ||
        el.closest('[aria-disabled="true"], [inert], [hidden]') || (el.form && el.type === "submit")
      ) return false;
      if (document.querySelector(".cdk-overlay-backdrop-showing") && !el.closest(".cdk-overlay-pane")) return false;
      el.click();
      return true;
    }, undefined, { timeout: 1000 });
  }

  private async clickControl(button: Locator): Promise<boolean> {
    if (await this.tryControlClick(button)) return true;
    await button.click();
    return false;
  }

  private async openSettingsMenu(button: Locator, delayMs: number): Promise<Locator> {
    const page = button.page();
    const items = page.locator(
      '.cdk-overlay-container button[role="menuitem"]:visible, .cdk-overlay-container button[role="menuitemradio"]:visible',
    );
    if (await this.clickControl(button)) {
      await items.first().waitFor({ state: "visible", timeout: 4000 });
    } else {
      await page.waitForTimeout(delayMs);
    }
    return items;
  }

  private async clickOverlayRadio(page: Page, pattern: RegExp, labelForError: string): Promise<void> {
    const btn = page.locator('.cdk-overlay-container button[role="radio"]').filter({ hasText: pattern }).first();
    if (!(await btn.isVisible().catch(() => false))) {
      const available = await page.evaluate(() =>
        Array.from(document.querySelectorAll('.cdk-overlay-container button[role="radio"]'))
          .map((el) => (el.textContent || "").replace(/\s+/g, " ").trim())
          .filter(Boolean),
      );
      throw new Error(`Could not find option "${labelForError}" in Flow settings. Available radios: ${available.join(", ")}`);
    }
    const checked = await btn.getAttribute("aria-checked");
    if (checked !== "true") {
      if (await this.clickControl(btn)) {
        await btn.and(page.locator('[aria-checked="true"]')).waitFor({ state: "visible", timeout: 3000 });
      } else {
        await page.waitForTimeout(250);
      }
    }
  }

  private async selectOutputCount(page: Page, count?: number): Promise<void> {
    const buttons = page.locator('.cdk-overlay-container button[role="radio"]:visible');
    const anyCount = buttons.filter({ hasText: /^(?:x|×)\s*[1-4]$/i }).first();
    if (count === undefined && !(await anyCount.isVisible())) return; // Some views have no count setting.
    const expected = count ?? 1;
    const pattern = new RegExp(`^(?:x|×)\\s*${expected}$`, "i");
    await this.clickOverlayRadio(page, pattern, `x${expected}`);
    await buttons
      .filter({ hasText: pattern })
      .and(page.locator('[aria-checked="true"]'))
      .first()
      .waitFor({ state: "visible", timeout: 3000 });
  }

  private async selectModelInPopover(page: Page, modelQuery: string): Promise<string> {
    const modelBtn = page
      .locator('.cdk-overlay-container button[aria-haspopup="menu"]:not(.aspect-ratio-menu-trigger)')
      .first();
    if (!(await modelBtn.isVisible().catch(() => false))) {
      throw new Error("Model selector dropdown is not visible in the Flow settings popover.");
    }

    const currentText = (await modelBtn.innerText()).replace(/arrow_drop_down/g, "").trim();
    if (currentText.toLowerCase().includes(modelQuery.trim().toLowerCase())) {
      return currentText;
    }

    const items = await this.openSettingsMenu(modelBtn, 300);
    const count = await items.count();
    const needle = modelQuery.trim().toLowerCase();
    const available: string[] = [];

    for (let i = 0; i < count; i++) {
      const item = items.nth(i);
      if (!(await item.isVisible().catch(() => false))) continue;
      const txt = (await item.innerText()).replace(/\s+/g, " ").trim();
      available.push(txt);
      if (txt.toLowerCase().includes(needle)) {
        if (await this.clickControl(item)) {
          await items.first().waitFor({ state: "hidden", timeout: 3000 });
          if (!(await modelBtn.innerText()).toLowerCase().includes(needle)) {
            throw new Error(`Flow did not select model "${modelQuery}".`);
          }
        } else {
          await page.waitForTimeout(350);
        }
        return txt;
      }
    }

    await page.keyboard.press("Escape").catch(() => {});
    throw new Error(`Model "${modelQuery}" not found. Available models: ${available.join(" | ")}`);
  }

  private async selectImageAspectRatioInPopover(page: Page, ratio: string): Promise<void> {
    const arBtn = page.locator(".cdk-overlay-container button.aspect-ratio-menu-trigger").first();
    await arBtn.waitFor({ state: "visible", timeout: 5000 });
    const exactRe = new RegExp(`(^|\\D)${escapeRegExp(ratio.trim())}(\\D|$)`);
    const isSelected = async () =>
      exactRe.test(await arBtn.innerText()) || exactRe.test((await arBtn.getAttribute("aria-label")) || "");
    if (await isSelected()) return;

    const items = await this.openSettingsMenu(arBtn, 300);
    const count = await items.count();
    const available: string[] = [];
    for (let i = 0; i < count; i++) {
      const item = items.nth(i);
      if (!(await item.isVisible().catch(() => false))) continue;
      const txt = (await item.innerText()).replace(/\s+/g, " ").trim();
      available.push(txt);
      if (exactRe.test(txt)) {
        if (await this.clickControl(item)) {
          await items.first().waitFor({ state: "hidden", timeout: 3000 });
          if (!(await isSelected())) {
            throw new Error(`Flow did not select aspect ratio "${ratio}".`);
          }
        } else {
          await page.waitForTimeout(250);
        }
        return;
      }
    }

    await page.keyboard.press("Escape").catch(() => {});
    throw new Error(`Aspect ratio "${ratio}" not found. Available: ${available.join(", ")}`);
  }

  private async setVideoDurationSliderInPopover(page: Page, targetSeconds: number): Promise<number | undefined> {
    const slider = page.locator('.cdk-overlay-container input[type="range"].mdc-slider__input').first();
    if (!(await slider.isVisible().catch(() => false))) {
      return undefined;
    }

    const readDisplayedSeconds = async (): Promise<number | undefined> => {
      const text = await page.evaluate(
        () => ((document.querySelector(".cdk-overlay-container") as HTMLElement | null)?.innerText || ""),
      );
      const m = text.match(/(\d+)\s*(?:秒|s\b|sec)/i);
      return m ? Number.parseInt(m[1], 10) : undefined;
    };

    await slider.focus();
    for (let step = 0; step < 20; step++) {
      const current = await readDisplayedSeconds();
      if (current === undefined || current === targetSeconds) {
        return current;
      }
      const key = targetSeconds > current ? "ArrowRight" : "ArrowLeft";
      await page.keyboard.press(key);
      await page.waitForTimeout(100);
      const after = await readDisplayedSeconds();
      if (after === current) {
        // Reached slider min/max boundary
        return current;
      }
    }
    return readDisplayedSeconds();
  }

  private async readEstimatedCreditsInPopover(page: Page): Promise<{ credits?: number; text?: string }> {
    const text = await page.evaluate(
      () => ((document.querySelector(".cdk-overlay-container") as HTMLElement | null)?.innerText || ""),
    );
    const line = text
      .split("\n")
      .map((l) => l.trim())
      .find((l) => /点数|credit/i.test(l));
    if (!line) return {};
    const m = line.match(/(\d+)/);
    return {
      credits: m ? Number.parseInt(m[1], 10) : undefined,
      text: line,
    };
  }

  private async switchProjectTabInternal(
    page: Page,
    tab: "all" | "image" | "video" | "uploads",
    signal?: AbortSignal,
  ): Promise<void> {
    const iconMap: Record<typeof tab, string> = {
      all: "dashboard",
      image: "image",
      video: "videocam",
      uploads: "drive_folder_upload",
    };
    const iconName = iconMap[tab];
    const btn = page.locator(`flow-project-nav-list button:has-text("${iconName}")`).first();
    if (await btn.isVisible().catch(() => false)) {
      if (await this.browser.useFastControls(page) &&
          await btn.evaluate((el) => el.matches('.mdc-list-item--activated, [aria-selected="true"]'))) return;
      signal?.throwIfAborted();
      // Use one awaited browser operation in the watcher; don't run a fall-back click after it expires.
      if (signal) await btn.click({ timeout: 2500 });
      else await this.clickControl(btn);
      await page.waitForTimeout(500);
    }
  }

  private async readDomAssetsInternal(page: Page): Promise<FlowAsset[]> {
    const rawAssets = await page.evaluate(() => {
      const tiles = Array.from(document.querySelectorAll("flow-video-tile, flow-image-tile"));
      return tiles.map((tile, index) => {
        const tag = tile.tagName.toLowerCase();
        const type: "image" | "video" = tag === "flow-video-tile" ? "video" : "image";
        const img = tile.querySelector("img") as HTMLImageElement | null;
        const video = tile.querySelector("video") as HTMLVideoElement | null;
        const titleEl = tile.querySelector(".footer-title");
        const title = (titleEl?.textContent || img?.getAttribute("alt") || `${type}-${index}`).trim();
        const mediaId =
          img?.getAttribute("data-media-id") ||
          video?.getAttribute("data-media-id") ||
          tile.getAttribute("data-media-id") ||
          undefined;
        const thumbnailUrl = img?.getAttribute("src") || video?.getAttribute("src") || undefined;

        const tileText = (tile.textContent || "").replace(/\s+/g, " ").trim();
        const hasSpinner = Boolean(
          tile.querySelector("mat-progress-spinner, mat-spinner, [role='progressbar'], .loading, .generating, .shimmer"),
        );
        const hasPercent = /\b\d{1,3}%/.test(tileText);
        const hasGeneratingWord = /正在生成|排队|generating|queued|processing/i.test(tileText);
        const hasMoreBtn = Boolean(
          tile.querySelector('button[aria-label="更多选项"], button[aria-label*="More" i], button.mat-mdc-menu-trigger'),
        );
        const mediaLoaded = Boolean(
          (img && img.src && img.complete && img.naturalWidth > 0) || (video && Boolean(video.src)),
        );
        const isGenerating = hasSpinner || hasPercent || hasGeneratingWord || (!mediaLoaded && !hasMoreBtn);

        return {
          index,
          type,
          title,
          mediaId,
          thumbnailUrl,
          isGenerating,
          statusText: isGenerating ? tileText.slice(0, 120) : undefined,
        };
      });
    });

    return rawAssets.map((a) => ({
      ...a,
      mediaId: a.mediaId || this.browser.getCachedMediaId(a.thumbnailUrl),
    }));
  }

  private async hasUnsavedComposerDraftInternal(page: Page): Promise<boolean> {
    return page
      .evaluate(() => {
        const box = document.querySelector("flow-base-prompt-box");
        if (!box) return false;
        if (box.querySelector("flow-ingredient-chip, .frame-trigger img")) return true;
        const editor = box.querySelector('div.ProseMirror[role="textbox"]');
        const text = (editor?.textContent || "").replace(/[\u200B\s]/g, "");
        return text.length > 0;
      })
      .catch(() => false);
  }

  private async readAssetsInternal(
    page: Page,
    options: { resolveVideoMediaIds?: boolean } = {},
  ): Promise<FlowAsset[]> {
    const assets = await this.readDomAssetsInternal(page);
    const resolveVideoMediaIds = options.resolveVideoMediaIds ?? true;
    if (!resolveVideoMediaIds) {
      return assets;
    }

    const projectId = extractProjectId(page.url());
    const hasUnresolvedVideo = assets.some(
      (a) => a.type === "video" && !a.isGenerating && !a.mediaId && Boolean(extractAsbToken(a.thumbnailUrl)),
    );

    if (hasUnresolvedVideo && projectId && !this.browser.hasSyncedProjectMedia(projectId)) {
      // Cold-attached to an already-open tab before our batchexecute response observer attached.
      // Do a single safe reload (only when composer has no unsaved draft) so Flow's project RPC populates all video mediaIds.
      const hasDraft = await this.hasUnsavedComposerDraftInternal(page);
      if (!hasDraft) {
        await page.reload({ waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => {});
        await page
          .locator("flow-video-tile:visible, flow-image-tile:visible, flow-project-nav-list:visible")
          .first()
          .waitFor({ state: "visible", timeout: 15_000 })
          .catch(() => {});
        await page.waitForTimeout(900);
        this.browser.markProjectMediaSynced(projectId);
        return this.readDomAssetsInternal(page);
      }
    }

    return assets;
  }

  private async ensureLibraryExpandedInternal(page: Page): Promise<void> {
    const expandBtn = page
      .locator(
        'flow-project-nav-list button.library-expand-button, flow-project-nav-list button[aria-label*="展开"], flow-project-nav-list button[aria-label*="Expand" i]',
      )
      .first();
    if (!(await expandBtn.isVisible().catch(() => false))) {
      return;
    }
    const text = (await expandBtn.innerText().catch(() => "")).toLowerCase();
    // Expanded icon is "keyboard_arrow_up"; collapsed icon is "keyboard_arrow_down" / "chevron_right" / "expand_more"
    if (text.includes("down") || text.includes("right") || text.includes("more")) {
      await expandBtn.click().catch(() => {});
      await page.waitForTimeout(350);
    }
  }

  private async readCollectionsInternal(page: Page, projectId: string): Promise<FlowCollection[]> {
    await this.ensureLibraryExpandedInternal(page);
    return page.evaluate((projectUrl) => {
      const rows = Array.from(document.querySelectorAll("flow-project-nav-list .nested-list-row[data-item-id]"));
      const collections: Array<{ id: string; name: string; url: string; depth: number }> = [];
      for (const row of rows) {
        const id = row.getAttribute("data-item-id")?.trim();
        if (!id) continue;
        const btn = row.querySelector("button.nested-list-item-button") || row.querySelector("button");
        const name = (btn?.textContent || row.textContent || "").replace(/\s+/g, " ").trim();
        const depth = Number.parseInt(row.getAttribute("data-depth") || "0", 10) || 0;
        collections.push({
          id,
          name,
          url: `${projectUrl}/collection/${id}`,
          depth,
        });
      }
      return collections;
    }, flowProjectBase(page.url()) + projectId);
  }

  private async resolveCollectionInternal(
    page: Page,
    projectId: string,
    selector: { collectionId?: string; collectionName?: string },
  ): Promise<FlowCollection> {
    const collections = await this.readCollectionsInternal(page, projectId);
    const id = selector.collectionId?.trim();
    const name = selector.collectionName?.trim();

    if (id) {
      const exact = collections.find((c) => c.id.toLowerCase() === id.toLowerCase());
      if (exact) return exact;
    }
    if (name) {
      const needle = name.toLowerCase();
      const exact = collections.find((c) => c.name.toLowerCase() === needle);
      if (exact) return exact;
      const partial = collections.filter((c) => c.name.toLowerCase().includes(needle));
      if (partial.length === 1) return partial[0];
      if (partial.length > 1) {
        throw new Error(
          `Ambiguous collection name "${name}" matched: ${partial.map((c) => `${c.name} (${c.id})`).join(", ")}. Pass collectionId or exact collectionName.`,
        );
      }
    }

    throw new Error(
      `Collection "${id || name || ""}" not found. Available collections: ${collections.map((c) => `${c.name} (${c.id})`).join(", ") || "(none)"}`,
    );
  }

  private async openCollectionInternal(
    page: Page,
    projectId: string,
    selector: { collectionId?: string; collectionName?: string },
  ): Promise<FlowCollection> {
    const coll = await this.resolveCollectionInternal(page, projectId, selector);
    const rowBtn = page
      .locator(`flow-project-nav-list .nested-list-row[data-item-id="${coll.id}"] button.nested-list-item-button`)
      .first();
    if (await rowBtn.isVisible().catch(() => false)) {
      await rowBtn.click();
      await page.waitForURL(new RegExp(`/collection/${escapeRegExp(coll.id)}`, "i"), { timeout: 10_000 }).catch(() => {});
    }
    if (!page.url().toLowerCase().includes(`/collection/${coll.id.toLowerCase()}`)) {
      await page.goto(coll.url, { waitUntil: "domcontentloaded", timeout: 45_000 });
    }
    await page
      .locator("flow-project-nav-list:visible, flow-base-prompt-box:visible")
      .first()
      .waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForTimeout(700);
    assertSameFlowAccount(coll.url, page.url());
    return coll;
  }

  async listCollections(options: { projectId?: string } = {}): Promise<{
    projectId: string;
    collections: FlowCollection[];
  }> {
    return this.browser.withLock(async () => {
      const page = await this.browser.getFlowPage({ autoLaunch: true, navigate: false });
      await this.browser.assertReady(page);
      const projectId = await this.ensureInProjectInternal(page, options.projectId);
      await this.browser.dismissOverlays(page);
      const collections = await this.readCollectionsInternal(page, projectId);
      return { projectId, collections };
    });
  }

  private async createCollectionInternal(
    page: Page,
    projectId: string,
    cleanName: string,
  ): Promise<FlowCollection> {
    const before = await this.readCollectionsInternal(page, projectId);
    const beforeIds = new Set(before.map((c) => c.id));

    const addCollBtn = page
      .locator(
        'flow-project-nav-list button.library-add-button, flow-project-nav-list button[aria-label="创建集合"], flow-project-nav-list button[aria-label*="Create collection" i]',
      )
      .first();
    await addCollBtn.waitFor({ state: "visible", timeout: 8000 });
    await addCollBtn.click();

    const renameInput = page
      .locator(
        'flow-project-nav-list input.item-rename-input, flow-project-nav-list input[aria-label*="重命名"], flow-project-nav-list input[aria-label*="Rename" i]',
      )
      .first();
    await renameInput.waitFor({ state: "visible", timeout: 6000 });
    await renameInput.fill(cleanName);
    await page.waitForTimeout(120);

    // Press Enter first — clicking rename-confirm-button can trigger input blur which detaches the button mid-click!
    await renameInput.press("Enter").catch(() => {});
    await page.waitForTimeout(250);

    if (await renameInput.isVisible().catch(() => false)) {
      const confirmBtn = page
        .locator(
          'flow-project-nav-list button.rename-confirm-button, flow-project-nav-list button[aria-label="确认重命名"], flow-project-nav-list button[aria-label*="Confirm" i]',
        )
        .first();
      if (await confirmBtn.isVisible().catch(() => false)) {
        await confirmBtn.click({ timeout: 2000 }).catch(() => {});
      }
    }

    const deadline = Date.now() + 10_000;
    let createdColl: FlowCollection | undefined;
    while (Date.now() < deadline) {
      await page.waitForTimeout(300);
      const inputStillVisible = await renameInput.isVisible().catch(() => false);
      const after = await this.readCollectionsInternal(page, projectId);
      createdColl =
        after.find((c) => !beforeIds.has(c.id) && c.name.toLowerCase() === cleanName.toLowerCase()) ||
        after.find((c) => !beforeIds.has(c.id)) ||
        after.find((c) => c.name.toLowerCase() === cleanName.toLowerCase());
      if (!inputStillVisible && createdColl) {
        return createdColl;
      }
    }

    throw new Error(`Failed to verify newly created collection "${cleanName}" in sidebar.`);
  }

  async createCollection(options: {
    name: string;
    projectId?: string;
    reuseExisting?: boolean;
  }): Promise<{
    projectId: string;
    created: boolean;
    alreadyExisted: boolean;
    collection: FlowCollection;
  }> {
    return this.browser.withLock(async () => {
      const cleanName = options.name.trim();
      if (!cleanName) {
        throw new Error("Collection name must not be empty.");
      }

      const page = await this.browser.getFlowPage({ autoLaunch: true, navigate: false });
      await this.browser.assertReady(page);
      const projectId = await this.ensureInProjectInternal(page, options.projectId);
      await this.browser.dismissOverlays(page);

      const reuseExisting = options.reuseExisting ?? true;
      if (reuseExisting) {
        const before = await this.readCollectionsInternal(page, projectId);
        const existing = before.find((c) => c.name.toLowerCase() === cleanName.toLowerCase());
        if (existing) {
          return {
            projectId,
            created: false,
            alreadyExisted: true,
            collection: existing,
          };
        }
      }

      const collection = await this.createCollectionInternal(page, projectId, cleanName);
      return {
        projectId,
        created: true,
        alreadyExisted: false,
        collection,
      };
    });
  }

  async addToCollection(options: AddToCollectionOptions): Promise<{
    projectId: string;
    collection: FlowCollection;
    added: FlowAsset[];
    remainingRootCount: number;
  }> {
    return this.browser.withLock(async () => {
      const targets: AssetSelector[] =
        options.mediaIds && options.mediaIds.length > 0
          ? options.mediaIds.map((mediaId) => ({ mediaId }))
          : options.mediaId || options.title || options.thumbnailUrl || options.index !== undefined
            ? [
                {
                  mediaId: options.mediaId,
                  title: options.title,
                  thumbnailUrl: options.thumbnailUrl,
                  index: options.index,
                  type: options.type,
                },
              ]
            : [];

      if (targets.length === 0) {
        throw new Error("Provide mediaIds, mediaId, title, thumbnailUrl, or index to add asset(s) to a collection.");
      }
      if (!options.collectionId?.trim() && !options.collectionName?.trim()) {
        throw new Error("Provide collectionId or collectionName.");
      }

      const page = await this.browser.getFlowPage({ autoLaunch: true, navigate: false });
      await this.browser.assertReady(page);
      const projectId = await this.ensureInProjectInternal(page, options.projectId);
      await this.browser.dismissOverlays(page);
      await this.switchProjectTabInternal(page, "all");

      let collection: FlowCollection;
      try {
        collection = await this.resolveCollectionInternal(page, projectId, {
          collectionId: options.collectionId,
          collectionName: options.collectionName,
        });
      } catch (err) {
        if (options.createCollectionIfMissing && options.collectionName?.trim()) {
          collection = await this.createCollectionInternal(page, projectId, options.collectionName.trim());
        } else {
          throw err;
        }
      }

      const added: FlowAsset[] = [];

      for (const target of targets) {
        let moved = false;
        let lastErr: unknown;
        let movedAsset: FlowAsset | undefined;

        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            await this.browser.dismissOverlays(page);
            await this.ensureLibraryExpandedInternal(page);

            const beforeAssets = await this.readAssetsInternal(page);
            const { asset, tile } = await this.locateAssetTileInternal(page, target, { allowGenerating: false });
            movedAsset = asset;

            const gridTile = tile.locator("xpath=ancestor::flow-grid-tile-container[1]");
            const targetRow = page
              .locator(`flow-project-nav-list .nested-list-row[data-item-id="${collection.id}"]`)
              .first();

            await gridTile.scrollIntoViewIfNeeded().catch(() => {});
            await targetRow.scrollIntoViewIfNeeded().catch(() => {});
            await page.waitForTimeout(200);

            if (attempt <= 2) {
              await gridTile.dragTo(targetRow, { timeout: 8000 });
            } else {
              const srcBox = await gridTile.boundingBox();
              const dstBox = await targetRow.boundingBox();
              if (!srcBox || !dstBox) {
                throw new Error("Could not compute bounding boxes for drag-and-drop into collection.");
              }
              await page.mouse.move(srcBox.x + srcBox.width / 2, srcBox.y + srcBox.height / 2);
              await page.mouse.down();
              await page.mouse.move(srcBox.x + srcBox.width / 2 + 20, srcBox.y + srcBox.height / 2 + 20, { steps: 5 });
              await page.waitForTimeout(150);
              await page.mouse.move(dstBox.x + dstBox.width / 2, dstBox.y + dstBox.height / 2, { steps: 14 });
              await page.waitForTimeout(250);
              await page.mouse.up();
            }

            // Verify asset disappeared from the root media grid (Flow moves dragged tiles into the collection folder)
            const verifyDeadline = Date.now() + 4500;
            const assetAsb = extractAsbToken(asset.thumbnailUrl);
            while (Date.now() < verifyDeadline) {
              await page.waitForTimeout(300);
              const afterAssets = await this.readAssetsInternal(page, { resolveVideoMediaIds: false });
              const stillInRoot = afterAssets.some((a) => {
                if (asset.mediaId && a.mediaId) return a.mediaId === asset.mediaId;
                if (assetAsb && extractAsbToken(a.thumbnailUrl) === assetAsb) return true;
                return false;
              });
              if (!stillInRoot || afterAssets.length < beforeAssets.length) {
                moved = true;
                break;
              }
            }

            if (moved) break;
            lastErr = new Error(
              `Dragged asset "${asset.title}" (${asset.mediaId || `index ${asset.index}`}) onto collection "${collection.name}", but it remained in the root view.`,
            );
          } catch (err) {
            lastErr = err;
          }
          await page.waitForTimeout(400 * attempt);
        }

        if (!moved || !movedAsset) {
          throw lastErr instanceof Error
            ? lastErr
            : new Error(`Failed to add asset to collection "${collection.name}": ${String(lastErr)}`);
        }
        added.push(movedAsset);
      }

      const remainingRoot = await this.readAssetsInternal(page, { resolveVideoMediaIds: false });
      return {
        projectId,
        collection,
        added,
        remainingRootCount: remainingRoot.length,
      };
    });
  }

  async deleteAsset(options: DeleteAssetOptions): Promise<{
    projectId: string;
    deleted: FlowAsset[];
    remainingCount: number;
  }> {
    return this.browser.withLock(async () => {
      const targets: AssetSelector[] =
        options.mediaIds && options.mediaIds.length > 0
          ? options.mediaIds.map((mediaId) => ({ mediaId }))
          : options.mediaId || options.title || options.thumbnailUrl || options.index !== undefined
            ? [
                {
                  mediaId: options.mediaId,
                  title: options.title,
                  thumbnailUrl: options.thumbnailUrl,
                  index: options.index,
                  type: options.type,
                },
              ]
            : [];

      if (targets.length === 0) {
        throw new Error(
          "Provide mediaIds, mediaId, title, thumbnailUrl, or index to delete asset(s). Refusing to delete without an explicit target.",
        );
      }

      const page = await this.browser.getFlowPage({ autoLaunch: true, navigate: false });
      await this.browser.assertReady(page);
      const projectId = await this.ensureInProjectInternal(page, options.projectId);
      await this.browser.dismissOverlays(page);

      if (options.collectionId || options.collectionName) {
        await this.openCollectionInternal(page, projectId, {
          collectionId: options.collectionId,
          collectionName: options.collectionName,
        });
      } else {
        await this.switchProjectTabInternal(page, "all");
      }

      const deleted: FlowAsset[] = [];

      for (const target of targets) {
        const beforeAssets = await this.readAssetsInternal(page);
        const { asset, menuItem } = await this.openTileMenuItemInternal(
          page,
          target,
          /移至回收站|Move to trash|Delete/i,
          "Move to trash",
          { allowGenerating: true },
        );

        try {
          try {
            await menuItem.click({ timeout: 2500 });
          } catch {
            await menuItem.click({ force: true });
          }

          // If a confirmation dialog ever appears, confirm it
          const dialog = page.locator(".cdk-overlay-container .mat-mdc-dialog-panel").first();
          if (await dialog.isVisible({ timeout: 450 }).catch(() => false)) {
            const confirmBtn = dialog
              .locator("button")
              .filter({ hasText: /移至回收站|删除|确认|Move to trash|Delete|Confirm/i })
              .last();
            if (await confirmBtn.isVisible().catch(() => false)) {
              await confirmBtn.click().catch(() => {});
            }
          }

          const assetAsb = extractAsbToken(asset.thumbnailUrl);
          const verifyDeadline = Date.now() + 6000;
          let gone = false;
          while (Date.now() < verifyDeadline) {
            await page.waitForTimeout(250);
            const afterAssets = await this.readAssetsInternal(page, { resolveVideoMediaIds: false });
            const stillThere = afterAssets.some((a) => {
              if (asset.mediaId && a.mediaId) return a.mediaId === asset.mediaId;
              if (assetAsb && extractAsbToken(a.thumbnailUrl) === assetAsb) return true;
              return false;
            });
            if (!stillThere || afterAssets.length < beforeAssets.length) {
              gone = true;
              break;
            }
          }

          if (!gone) {
            throw new Error(
              `Clicked "Move to trash" for asset "${asset.title}" (${asset.mediaId || `index ${asset.index}`}), but it still appears in the grid.`,
            );
          }
          deleted.push(asset);
        } finally {
          await this.browser.dismissOverlays(page).catch(() => {});
        }
      }

      const remaining = await this.readAssetsInternal(page, { resolveVideoMediaIds: false });
      return {
        projectId,
        deleted,
        remainingCount: remaining.length,
      };
    });
  }

  async listAssets(options: {
    projectId?: string;
    filter?: "all" | "image" | "video" | "uploads";
    collectionId?: string;
    collectionName?: string;
  } = {}): Promise<{
    projectId: string;
    collection?: FlowCollection;
    assets: FlowAsset[];
  }> {
    return this.browser.withLock(async () => {
      const page = await this.browser.getFlowPage({ autoLaunch: true, navigate: false });
      await this.browser.assertReady(page);
      const projectId = await this.ensureInProjectInternal(page, options.projectId);
      await this.browser.dismissOverlays(page);
      let collection: FlowCollection | undefined;
      if (options.collectionId || options.collectionName) {
        collection = await this.openCollectionInternal(page, projectId, {
          collectionId: options.collectionId,
          collectionName: options.collectionName,
        });
      } else if (options.filter) {
        await this.switchProjectTabInternal(page, options.filter);
      }
      const assets = await this.readAssetsInternal(page);
      return { projectId, collection, assets };
    });
  }

  async uploadMedia(options: { filePaths: string[]; projectId?: string }): Promise<{
    projectId: string;
    uploadedFiles: string[];
    assetsCountAfter: number;
  }> {
    return this.browser.withLock(async () => {
      const absPaths = options.filePaths.map((p) => path.resolve(p));
      for (const p of absPaths) {
        if (!fs.existsSync(p)) {
          throw new Error(`File does not exist: ${p}`);
        }
      }

      const page = await this.browser.getFlowPage({ autoLaunch: true, navigate: false });
      await this.browser.assertReady(page);
      const projectId = await this.ensureInProjectInternal(page, options.projectId);
      await this.browser.dismissOverlays(page);

      const beforeCount = (await this.readAssetsInternal(page)).length;

      const topAddBtn = page.locator('button[aria-label="添加媒体菜单"], button[aria-label*="Add media" i]').first();
      await topAddBtn.waitFor({ state: "visible", timeout: 8000 });
      await topAddBtn.click();
      await page.waitForTimeout(350);

      const uploadItem = page
        .locator('.cdk-overlay-container button[role="menuitem"], .cdk-overlay-container button')
        .filter({ hasText: /上传|Upload/i })
        .first();
      await uploadItem.waitFor({ state: "visible", timeout: 5000 });

      await this.browser.uploadWithFileChooser(
        page,
        async () => {
          await uploadItem.click();
        },
        absPaths,
        10_000,
      );

      // Wait for new tiles to appear
      const deadline = Date.now() + 45_000;
      let assetsCountAfter = beforeCount;
      while (Date.now() < deadline) {
        await page.waitForTimeout(1000);
        const current = await this.readAssetsInternal(page);
        assetsCountAfter = current.length;
        const stillLoading = current.some((a) => a.isGenerating);
        if (assetsCountAfter >= beforeCount + absPaths.length && !stillLoading) {
          break;
        }
      }

      return {
        projectId,
        uploadedFiles: absPaths,
        assetsCountAfter,
      };
    });
  }

  private async isAssetPickerOpenInternal(page: Page): Promise<boolean> {
    return page
      .evaluate(() => {
        const ov = document.querySelector(".cdk-overlay-container");
        if (!ov) return false;
        const marker = ov.querySelector(
          "button.asset-item, button.detail-add-to-prompt-btn, button.sidebar-upload-btn, input.search-input",
        );
        if (!marker) return false;
        const r = marker.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      })
      .catch(() => false);
  }

  private async countPromptAttachmentsInternal(page: Page): Promise<number> {
    return page
      .evaluate(() => {
        const box = document.querySelector("flow-base-prompt-box");
        if (!box) return 0;
        const chips = box.querySelectorAll("flow-ingredient-chip").length;
        const frameImgs = box.querySelectorAll(".frame-trigger img").length;
        return chips + frameImgs;
      })
      .catch(() => 0);
  }

  private getPickerAddButton(page: Page): Locator {
    return page
      .locator(
        '.cdk-overlay-container button.detail-add-to-prompt-btn, .cdk-overlay-container button:has-text("添加到提示"), .cdk-overlay-container button:has-text("Add to prompt")',
      )
      .first();
  }

  private async confirmPickerSelectionInternal(page: Page, beforeAttachments: number): Promise<boolean> {
    // Flow's asset picker has two behaviors when clicking an asset-item:
    // 1. If the item is ALREADY active (e.g. first item or single search result), clicking it immediately
    //    attaches the asset and closes the picker overlay.
    // 2. If the item is NOT yet active, clicking it activates/previews it and keeps the picker open with
    //    the "添加到提示" / button.detail-add-to-prompt-btn confirm button.
    const autoCloseDeadline = Date.now() + 380;
    while (Date.now() < autoCloseDeadline) {
      if (!(await this.isAssetPickerOpenInternal(page))) {
        return true;
      }
      if ((await this.countPromptAttachmentsInternal(page)) > beforeAttachments) {
        await this.browser.dismissOverlays(page);
        return true;
      }
      await page.waitForTimeout(120);
    }

    const addBtn = this.getPickerAddButton(page);
    const btnDeadline = Date.now() + 4500;
    while (Date.now() < btnDeadline) {
      if (!(await this.isAssetPickerOpenInternal(page))) {
        return true;
      }
      if ((await this.countPromptAttachmentsInternal(page)) > beforeAttachments) {
        await this.browser.dismissOverlays(page);
        return true;
      }

      const visible = await addBtn.isVisible().catch(() => false);
      const disabled = visible
        ? await addBtn
            .evaluate((el) => (el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true")
            .catch(() => true)
        : true;

      if (visible && !disabled) {
        await addBtn.click().catch(() => {});
        const closeDeadline = Date.now() + 4000;
        while (Date.now() < closeDeadline) {
          if (!(await this.isAssetPickerOpenInternal(page))) {
            return true;
          }
          if ((await this.countPromptAttachmentsInternal(page)) > beforeAttachments) {
            await this.browser.dismissOverlays(page);
            return true;
          }
          await page.waitForTimeout(150);
        }
        return false;
      }
      await page.waitForTimeout(150);
    }

    return (
      !(await this.isAssetPickerOpenInternal(page)) ||
      (await this.countPromptAttachmentsInternal(page)) > beforeAttachments
    );
  }

  private async findPickerAssetIndexInternal(
    page: Page,
    query: string,
  ): Promise<{ index: number; available: string[] }> {
    const needle = query.trim().toLowerCase();
    return page.evaluate((q) => {
      const allItems = Array.from(document.querySelectorAll(".cdk-overlay-container button.asset-item"));
      const visibleParsed: Array<{ idx: number; firstLine: string; fullNorm: string }> = [];
      allItems.forEach((el, idx) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return;
        const rawInner = ((el as HTMLElement).innerText || el.textContent || "").trim();
        const firstLine = rawInner.split(/\r?\n/)[0]?.trim() || rawInner;
        const fullNorm = rawInner.replace(/\s+/g, " ").trim();
        visibleParsed.push({ idx, firstLine, fullNorm });
      });

      const available = visibleParsed.map((p) => p.firstLine);
      const exact = visibleParsed.find((p) => p.firstLine.toLowerCase() === q);
      if (exact) return { index: exact.idx, available };

      const subTitle = visibleParsed.find((p) => p.firstLine.toLowerCase().includes(q));
      if (subTitle) return { index: subTitle.idx, available };

      const subFull = visibleParsed.find((p) => p.fullNorm.toLowerCase().includes(q));
      if (subFull) return { index: subFull.idx, available };

      return { index: -1, available };
    }, needle);
  }

  private async clearPromptComposerInternal(page: Page): Promise<void> {
    await this.browser.dismissOverlays(page);

    // 1. Prefer Flow's built-in "Clear prompt" (×) button when visible — clears both text and chips while keeping settings.
    const clearBtn = page
      .locator(
        'flow-base-prompt-box button.clear-button, flow-base-prompt-box button[aria-label="清除提示"], flow-base-prompt-box button[aria-label*="Clear prompt" i]',
      )
      .first();
    if (await clearBtn.isVisible().catch(() => false)) {
      await this.clickControl(clearBtn).catch(() => {});
      await page.waitForTimeout(250);
    }

    // 2. Fallback: remove any remaining reference chips individually (clicking chip-container removes it).
    for (let attempt = 0; attempt < 12; attempt++) {
      const chipBtn = page.locator("flow-base-prompt-box flow-ingredient-chip button.chip-container").first();
      if (!(await chipBtn.isVisible().catch(() => false))) break;
      await chipBtn.click().catch(() => {});
      await page.waitForTimeout(200);
    }

    // 3. Fallback for Video Frames mode: clear any leftover start/end frame remove buttons.
    const frameRemoveBtns = page.locator(
      'flow-base-prompt-box flow-ingredient-bar .frame-trigger button:has-text("close"), flow-base-prompt-box flow-ingredient-bar .frame-trigger button[aria-label*="移除"], flow-base-prompt-box flow-ingredient-bar .frame-trigger button[aria-label*="Remove" i]',
    );
    const frameRemoveCount = await frameRemoveBtns.count().catch(() => 0);
    for (let i = 0; i < frameRemoveCount; i++) {
      const btn = frameRemoveBtns.first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click().catch(() => {});
        await page.waitForTimeout(200);
      }
    }
  }

  private async pickAssetInOpenPickerInternal(
    page: Page,
    source: { filePath?: string; assetTitle?: string },
  ): Promise<void> {
    const beforeAttachments = await this.countPromptAttachmentsInternal(page);
    try {
      await page.locator(".cdk-overlay-container").first().waitFor({ state: "visible", timeout: 6000 });
      await page.waitForTimeout(350);

      if (source.filePath) {
        const absPath = path.resolve(source.filePath);
        if (!fs.existsSync(absPath)) {
          throw new Error(`Reference file does not exist: ${absPath}`);
        }
        const uploadBtn = page
          .locator(".cdk-overlay-container button.sidebar-upload-btn, .cdk-overlay-container button")
          .filter({ hasText: /上传媒体|Upload media|Upload/i })
          .first();
        await uploadBtn.waitFor({ state: "visible", timeout: 6000 });

        await this.browser.uploadWithFileChooser(
          page,
          async () => {
            await uploadBtn.click();
          },
          absPath,
          10_000,
        );

        // Wait for either picker to auto-close, attachment count to grow, or uploaded asset to appear & be attachable
        const baseName = path.basename(absPath);
        const stem = baseName.replace(/\.[^.]+$/, "");
        const deadline = Date.now() + 45_000;
        while (Date.now() < deadline) {
          await page.waitForTimeout(700);
          if (
            !(await this.isAssetPickerOpenInternal(page)) ||
            (await this.countPromptAttachmentsInternal(page)) > beforeAttachments
          ) {
            return;
          }
          const match = await this.findPickerAssetIndexInternal(page, stem);
          if (match.index >= 0) {
            const matchedItem = page.locator(".cdk-overlay-container button.asset-item").nth(match.index);
            await matchedItem.click().catch(() => {});
            const confirmed = await this.confirmPickerSelectionInternal(page, beforeAttachments);
            if (confirmed) {
              return;
            }
          }
        }

        // Final fallback: click "添加到提示" / detail-add-to-prompt-btn if still visible & enabled
        if (await this.isAssetPickerOpenInternal(page)) {
          await this.confirmPickerSelectionInternal(page, beforeAttachments);
        }
        return;
      }

      if (source.assetTitle) {
        const query = source.assetTitle.trim();
        let match = await this.findPickerAssetIndexInternal(page, query);
        const initialAvailable = match.available;

        // If not in the initially visible list (e.g. large library), filter via the picker's search input
        if (match.index < 0) {
          const searchInput = page.locator(".cdk-overlay-container input.search-input").first();
          if (await searchInput.isVisible().catch(() => false)) {
            await searchInput.fill(query);
            await page.waitForTimeout(500);
            match = await this.findPickerAssetIndexInternal(page, query);
          }
        }

        if (match.index < 0) {
          throw new Error(
            `Asset "${source.assetTitle}" not found in picker. Available: ${initialAvailable.join(", ")}`,
          );
        }

        const item = page.locator(".cdk-overlay-container button.asset-item").nth(match.index);
        await item.scrollIntoViewIfNeeded().catch(() => {});
        await item.click();

        const confirmed = await this.confirmPickerSelectionInternal(page, beforeAttachments);
        if (!confirmed) {
          throw new Error(
            `Selected asset "${source.assetTitle}" in picker, but it did not attach to the prompt box.`,
          );
        }
        await page.waitForTimeout(250);
      }
    } finally {
      // Always close any remaining picker overlay so failures never leave a blocking backdrop on screen
      await this.browser.dismissOverlays(page).catch(() => {});
    }
  }

  private async attachToPromptBarInternal(
    page: Page,
    files?: string[],
    assetTitles?: string[],
  ): Promise<void> {
    const items: Array<{ filePath?: string; assetTitle?: string }> = [
      ...(files || []).map((filePath) => ({ filePath })),
      ...(assetTitles || []).map((assetTitle) => ({ assetTitle })),
    ];
    for (const item of items) {
      await this.browser.dismissOverlays(page);
      const addBtn = page.locator("flow-base-prompt-box button.add-menu-trigger").first();
      await addBtn.waitFor({ state: "visible", timeout: 6000 });
      await addBtn.click();
      await this.pickAssetInOpenPickerInternal(page, item);
      await this.browser.dismissOverlays(page);
    }
  }

  private async setFrameSlotInternal(
    page: Page,
    slotIndex: 0 | 1,
    source: { filePath?: string; assetTitle?: string },
  ): Promise<void> {
    if (!source.filePath && !source.assetTitle) return;
    await this.browser.dismissOverlays(page);

    const triggers = page.locator("flow-ingredient-bar .frame-trigger");
    const slot = triggers.nth(slotIndex);
    await slot.waitFor({ state: "visible", timeout: 6000 });

    // Clear existing frame chip if it has a close/remove icon button
    const removeBtn = slot.locator('button:has-text("close"), button[aria-label*="移除"], button[aria-label*="Remove" i]').first();
    if (await removeBtn.isVisible().catch(() => false)) {
      await removeBtn.click();
      await page.waitForTimeout(300);
    }

    const chipBtn = slot.locator("button.empty-chip, button").first();
    await chipBtn.click();
    await this.pickAssetInOpenPickerInternal(page, source);
    await this.browser.dismissOverlays(page);
  }

  private async waitUntilEnabled(btn: Locator, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!(await btn.isDisabled().catch(() => true))) {
        return;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error("Generate button remained disabled. Check that the prompt or required frame/reference inputs are valid.");
  }

  private async fillPromptInternal(page: Page, prompt: string): Promise<void> {
    const editor = page.locator('flow-base-prompt-box div.ProseMirror[role="textbox"]').first();
    await editor.waitFor({ state: "visible", timeout: 8000 });
    if (await this.browser.useFastControls(page)) {
      await editor.focus();
      if (!(await editor.evaluate((el) => el === document.activeElement))) await editor.click();
    } else {
      await editor.click();
      await page.waitForTimeout(150);
    }
    await page.keyboard.press("Control+A");
    await page.keyboard.press("Backspace");
    await page.waitForTimeout(100);
    await page.keyboard.insertText(prompt);
    await page.waitForTimeout(250);
  }

  private async readRecentErrorToastInternal(page: Page): Promise<string | undefined> {
    return page.evaluate(() => {
      const toasts = Array.from(
        document.querySelectorAll('.mat-mdc-snack-bar-container, [role="alert"], .error-message, .snackbar'),
      );
      for (const t of toasts) {
        const txt = (t.textContent || "").replace(/\s+/g, " ").trim();
        if (
          txt &&
          /错误|失败|无法|违反|政策|点数不足|限制|error|failed|unable|policy|violat|insufficient|limit/i.test(txt)
        ) {
          return txt;
        }
      }
      return undefined;
    });
  }

  private async waitForSubmittedTilesInternal(
    page: Page,
    beforeAssets: FlowAsset[],
    expectedType: "image" | "video",
    expectedCount: number,
    timeoutMs = 2500,
  ): Promise<FlowAsset[]> {
    const beforeOfType = beforeAssets.filter((a) => a.type === expectedType);
    const beforeIds = new Set(
      beforeOfType.map((a) => a.mediaId?.toLowerCase()).filter((v): v is string => Boolean(v)),
    );
    const deadline = Date.now() + timeoutMs;
    let latest = beforeAssets;

    while (Date.now() < deadline) {
      await page.waitForTimeout(150);
      latest = await this.readAssetsInternal(page, { resolveVideoMediaIds: false }).catch(() => latest);
      const afterOfType = latest.filter((a) => a.type === expectedType);
      if (afterOfType.length >= beforeOfType.length + expectedCount) {
        return latest;
      }
      const newIds = afterOfType.filter((a) => a.mediaId && !beforeIds.has(a.mediaId.toLowerCase()));
      if (newIds.length >= expectedCount) {
        return latest;
      }
      const toast = await this.readRecentErrorToastInternal(page).catch(() => undefined);
      if (toast) {
        return latest;
      }
    }
    return latest;
  }

  private createJobSnapshotInternal(params: {
    projectId: string;
    projectUrl: string;
    expectedType: "image" | "video";
    expectedCount: number;
    beforeAssets: FlowAsset[];
    afterAssets?: FlowAsset[];
    prompt?: string;
    timeoutSeconds: number;
    autoDownload: boolean;
    outputDir?: string;
    downloadQuality: DownloadQuality;
    estimatedCredits?: number;
    estimatedCreditsText?: string;
    composerSummary?: string;
  }): {
    jobId: string;
    jobFile: string;
    watchCommand: string;
    waveId: string;
    slotOffset: number;
    waveBaseline: AssetBaselineSnapshot;
    trackedMediaIds?: string[];
  } {
    const jobsDir = ensureDir(this.browser.config.jobsDir);
    const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
    const rand = crypto.randomBytes(3).toString("hex");
    const prefix = params.expectedType === "video" ? "vid" : "img";
    const jobId = `${prefix}-${stamp}-${rand}`;
    const jobFile = path.join(jobsDir, `${jobId}.json`);
    const createdAt = new Date().toISOString();

    const currentQueue = readProjectQueueState(jobsDir, params.projectId);
    const registered = registerJobInProjectQueue(currentQueue, {
      jobId,
      expectedType: params.expectedType,
      expectedCount: params.expectedCount,
      beforeAssets: params.beforeAssets,
      afterAssets: params.afterAssets,
      prompt: params.prompt,
      nowIso: createdAt,
    });
    writeProjectQueueState(jobsDir, registered.state);

    const snapshot: FlowJobSnapshot = {
      jobId,
      createdAt,
      status: "pending",
      projectId: params.projectId,
      projectUrl: params.projectUrl,
      expectedType: params.expectedType,
      expectedCount: params.expectedCount,
      timeoutSeconds: params.timeoutSeconds,
      autoDownload: params.autoDownload,
      outputDir: params.outputDir ? path.resolve(params.outputDir) : undefined,
      downloadQuality: params.downloadQuality,
      baseline: buildAssetBaseline(params.beforeAssets, params.expectedType),
      waveId: registered.wave.waveId,
      slotOffset: registered.job.slotOffset,
      waveBaseline: registered.wave.baseline,
      trackedMediaIds: registered.job.trackedMediaIds,
      promptSnippet: registered.job.promptSnippet,
      connection: {
        cdpHost: this.browser.config.cdpHost,
        cdpPort: this.browser.config.cdpPort,
        downloadDir: this.browser.config.downloadDir,
        sharedLockEnabled: this.browser.config.sharedLockEnabled,
        sharedLockPath: this.browser.config.sharedLockPath,
      },
      estimatedCredits: params.estimatedCredits,
      estimatedCreditsText: params.estimatedCreditsText,
      composerSummary: params.composerSummary,
    };

    fs.writeFileSync(jobFile, JSON.stringify(snapshot, null, 2), "utf8");
    return {
      jobId,
      jobFile,
      watchCommand: formatWatchCommand(jobFile),
      waveId: registered.wave.waveId,
      slotOffset: registered.job.slotOffset,
      waveBaseline: registered.wave.baseline,
      trackedMediaIds: registered.job.trackedMediaIds,
    };
  }

  private async settleCompletedAssetsInternal(
    page: Page,
    options: {
      baseline: AssetBaselineSnapshot;
      expectedType: "image" | "video";
      initialNew: FlowAsset[];
      resolveVideoMediaIds: boolean;
      requireGlobalIdle?: boolean;
      signal?: AbortSignal;
      maxSettleMs?: number;
    },
  ): Promise<{ assets: FlowAsset[]; settleMs: number }> {
    const settleStartedAt = performance.now();
    const maxSettleMs = Math.min(4000, options.maxSettleMs ?? 4000);
    const settleDeadline = settleStartedAt + maxSettleMs;
    const observe = <T>(work: () => Promise<T>) => (options.signal ? abortable(work, options.signal) : work());
    const requireGlobalIdle = options.requireGlobalIdle ?? false;
    const targetIds = new Set(
      options.initialNew.map((a) => a.mediaId?.toLowerCase()).filter((v): v is string => Boolean(v)),
    );
    const targetTokens = new Set(
      options.initialNew.map((a) => extractAsbToken(a.thumbnailUrl)).filter((v): v is string => Boolean(v)),
    );

    let finalNew: FlowAsset[] = options.initialNew;
    if (maxSettleMs < 900) return { assets: finalNew, settleMs: 0 };
    await observe(() => page.waitForTimeout(900));
    while (performance.now() < settleDeadline) {
      const settled = await observe(() =>
        this.readAssetsInternal(page, { resolveVideoMediaIds: options.resolveVideoMediaIds }),
      );
      const stillGen = settled.some((a) => a.isGenerating);

      let candidates: FlowAsset[];
      if (targetIds.size > 0 || targetTokens.size > 0) {
        candidates = settled.filter((a) => {
          if (a.type !== options.expectedType || a.isGenerating) return false;
          if (a.mediaId && targetIds.has(a.mediaId.toLowerCase())) return true;
          const tok = extractAsbToken(a.thumbnailUrl);
          if (tok && targetTokens.has(tok)) return true;
          return false;
        });
      } else {
        candidates = filterNewAssetsAgainstBaseline(settled, options.baseline, options.expectedType, false);
      }

      if (candidates.length > 0) {
        finalNew = candidates;
      }

      const idleOk = !requireGlobalIdle || !stillGen;
      if (idleOk && candidates.length > 0) {
        const allTilesReady = await observe(() =>
          page
            .evaluate((indices) => {
              const tiles = Array.from(document.querySelectorAll("flow-video-tile, flow-image-tile"));
              return indices.every((idx) => {
                const t = tiles[idx];
                if (!t) return false;
                const hasMenu = Boolean(
                  t.querySelector('button[aria-label="更多选项"], button[aria-label*="More" i], button.mat-mdc-menu-trigger'),
                );
                if (!hasMenu) return false;
                if (t.tagName.toLowerCase() === "flow-image-tile") {
                  const img = t.querySelector("img") as HTMLImageElement | null;
                  return Boolean(img && img.src && img.complete && img.naturalWidth > 0);
                }
                return true;
              });
            }, finalNew.map((a) => a.index))
            .catch(() => false),
        );
        if (allTilesReady) {
          break;
        }
      }
      await observe(() => page.waitForTimeout(Math.max(0, Math.min(350, settleDeadline - performance.now()))));
    }
    return { assets: finalNew, settleMs: Math.round(performance.now() - settleStartedAt) };
  }

  private normalizeLedgerDir(dir: string): string {
    const resolved = path.resolve(dir);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  }

  private getDownloadLedgerPath(projectId: string): string {
    const slug = projectId.replace(/[^a-z0-9_-]+/gi, "_").toLowerCase();
    return path.join(this.browser.config.jobsDir, `downloaded-${slug}.json`);
  }

  private readDownloadLedger(projectId: string): DownloadedLedgerEntry[] {
    const filePath = this.getDownloadLedgerPath(projectId);
    try {
      if (!fs.existsSync(filePath)) return [];
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      return Array.isArray(parsed) ? (parsed as DownloadedLedgerEntry[]) : [];
    } catch {
      return [];
    }
  }

  private writeDownloadLedger(projectId: string, entries: DownloadedLedgerEntry[]): void {
    try {
      ensureDir(this.browser.config.jobsDir);
      const maxAgeMs = 7 * 24 * 60 * 60 * 1000;
      const now = Date.now();
      const pruned = entries
        .filter((e) => {
          const ts = Date.parse(e.downloadedAt);
          if (Number.isFinite(ts) && now - ts > maxAgeMs) return false;
          return Boolean(e.filePath && fs.existsSync(e.filePath));
        })
        .slice(-500);
      fs.writeFileSync(this.getDownloadLedgerPath(projectId), JSON.stringify(pruned, null, 2), "utf8");
    } catch {
      // Best-effort dedupe persistence
    }
  }

  private findDownloadedLedgerMatch(
    entries: DownloadedLedgerEntry[],
    asset: FlowAsset,
    targetDir: string,
    quality: DownloadQuality,
  ): DownloadedLedgerEntry | undefined {
    const normDir = this.normalizeLedgerDir(targetDir);
    const mediaId = asset.mediaId?.toLowerCase();
    const asbToken = extractAsbToken(asset.thumbnailUrl);
    if (!mediaId && !asbToken) return undefined;

    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (!entry || entry.quality !== quality || typeof entry.outputDir !== "string") continue;
      if (this.normalizeLedgerDir(entry.outputDir) !== normDir) continue;
      const idMatch = Boolean(mediaId && entry.mediaId && entry.mediaId.toLowerCase() === mediaId);
      const tokenMatch = Boolean(asbToken && entry.asbToken && entry.asbToken === asbToken);
      if ((idMatch || tokenMatch) && entry.filePath && availableFileCount([entry]) === 1) {
        return entry;
      }
    }
    return undefined;
  }

  private async downloadNewAssetsInternal(
    page: Page,
    assets: FlowAsset[],
    options: {
      expectedType: "image" | "video";
      downloadQuality: DownloadQuality;
      outputDir?: string;
      projectId?: string;
      dedupe?: boolean;
      spacingMs?: number;
      downloadRetries?: number;
      downloadTimeoutSeconds?: number;
    },
  ): Promise<{
    downloads: CdpDownloadResult[];
    downloadErrors: DownloadAssetError[];
    skippedDuplicates: SkippedDuplicateDownload[];
    downloadTotalMs: number;
  }> {
    const startedAt = Date.now();
    const downloads: CdpDownloadResult[] = [];
    const downloadErrors: DownloadAssetError[] = [];
    const skippedDuplicates: SkippedDuplicateDownload[] = [];
    const targetDir = path.resolve(options.outputDir || this.browser.config.downloadDir);
    const spacingMs = options.spacingMs ?? 750;
    const maxRetries = options.downloadRetries ?? 2;
    const ledger = options.projectId ? this.readDownloadLedger(options.projectId) : [];
    let ledgerDirty = false;
    let triggeredCount = 0;

    for (const asset of assets) {
      if (asset.isGenerating) continue;

      if (options.dedupe && options.projectId) {
        const existing = this.findDownloadedLedgerMatch(ledger, asset, targetDir, options.downloadQuality);
        if (existing) {
          skippedDuplicates.push({
            asset,
            filePath: existing.filePath,
            filename: existing.filename,
            bytes: existing.bytes,
            reason: "already_downloaded",
          });
          continue;
        }
      }

      if (triggeredCount > 0 && spacingMs > 0) {
        await page.waitForTimeout(spacingMs);
      }
      triggeredCount += 1;

      try {
        const dl = await this.downloadAssetInternal(page, {
          type: options.expectedType,
          mediaId: asset.mediaId,
          thumbnailUrl: asset.thumbnailUrl,
          index: asset.index,
          quality: options.downloadQuality,
          outputDir: options.outputDir,
          timeoutSeconds: options.downloadTimeoutSeconds,
          maxRetries,
        });
        downloads.push(dl);
        if (options.projectId && (asset.mediaId || extractAsbToken(asset.thumbnailUrl))) {
          ledger.push({
            mediaId: asset.mediaId?.toLowerCase(),
            asbToken: extractAsbToken(asset.thumbnailUrl),
            outputDir: targetDir,
            quality: options.downloadQuality,
            filePath: dl.filePath,
            filename: dl.filename,
            bytes: dl.bytes,
            downloadedAt: new Date().toISOString(),
          });
          ledgerDirty = true;
        }
      } catch (err) {
        downloadErrors.push({
          asset,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (ledgerDirty && options.projectId) {
      this.writeDownloadLedger(options.projectId, ledger);
    }

    return { downloads, downloadErrors, skippedDuplicates, downloadTotalMs: Date.now() - startedAt };
  }

  private async waitForNewOutputsInternal(
    page: Page,
    before: FlowAsset[],
    options: { expectedType: "image" | "video"; expectedCount: number; timeoutSeconds: number },
  ): Promise<{ newAssets: FlowAsset[]; timedOut: boolean; warning?: string }> {
    const baseline = buildAssetBaseline(before, options.expectedType);
    const startedAt = performance.now();
    const deadline = startedAt + options.timeoutSeconds * 1000;
    const signal = AbortSignal.timeout(Math.ceil(Math.max(0, options.timeoutSeconds * 1000)));
    const observe = <T>(work: () => Promise<T>) => abortable(work, signal);
    let newAssets: FlowAsset[] = [];
    let sawGenerating = false;
    let idlePolls = 0;
    let lastErrorToast: string | undefined;

    try {
      while (performance.now() < deadline) {
        await delay(Math.max(0, Math.min(2500, deadline - performance.now())), undefined, { signal });
        const health = await observe(() => this.browser.inspectHealth(page, { signal }));
        if (health.state === "needs_human_verification" || health.state === "needs_login") {
          throw new Error(`[${health.state}] ${health.reason}`);
        }
        if (health.state === "loading") continue;
        if (health.state !== "ready") {
          throw new Error(`[${health.state}] ${health.reason || "Google Flow not ready."}`);
        }

        lastErrorToast = (await observe(() => this.readRecentErrorToastInternal(page))) || lastErrorToast;
        const current = await observe(() => this.readAssetsInternal(page, { resolveVideoMediaIds: false }));
        const anyGenerating = current.some((a) => a.type === options.expectedType && a.isGenerating);
        sawGenerating ||= anyGenerating;
        idlePolls = anyGenerating ? 0 : idlePolls + 1;
        const ready = uniqueReadyAssets(
          filterNewAssetsAgainstBaseline(current, baseline, options.expectedType),
          options.expectedCount,
        );
        if (ready.length > 0) newAssets = ready;
        if (
          !anyGenerating &&
          (ready.length >= options.expectedCount ||
            (ready.length > 0 && idlePolls >= (sawGenerating ? 2 : 4)) ||
            (lastErrorToast && performance.now() - startedAt >= 15_000))
        ) {
          if (ready.length > 0) {
            const settled = await observe(() =>
              this.settleCompletedAssetsInternal(page, {
                baseline,
                expectedType: options.expectedType,
                initialNew: ready,
                resolveVideoMediaIds: false,
                requireGlobalIdle: true,
                signal,
                maxSettleMs: Math.max(0, deadline - performance.now() - 50),
              }),
            );
            newAssets = uniqueReadyAssets(settled.assets, options.expectedCount);
          }
          return { newAssets, timedOut: false, warning: lastErrorToast };
        }
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    }

    return {
      newAssets,
      timedOut: true,
      warning: [
        `Timed out after ${options.timeoutSeconds}s waiting for generation. Check the original job; do not automatically resubmit.`,
        lastErrorToast,
      ]
        .filter(Boolean)
        .join(" | "),
    };
  }

  async watchGenerationJob(options: WatchJobOptions): Promise<WatchJobResult> {
    const results = await this.watchGenerationJobs([options]);
    return results[0];
  }

  async watchGenerationJobs(
    jobOptionsList: WatchJobOptions[],
    batchOptions: {
      pollIntervalSeconds?: number;
      onJobDone?: (result: WatchJobResult, index: number) => void;
    } = {},
  ): Promise<WatchJobResult[]> {
    if (jobOptionsList.length === 0) return [];

    const pollIntervalMs = Math.max(
      1000,
      Math.round((batchOptions.pollIntervalSeconds ?? jobOptionsList[0].pollIntervalSeconds ?? 3) * 1000),
    );
    const jobsDir = this.browser.config.jobsDir;
    const stop = new AbortController();

    interface JobRuntime {
      idx: number;
      options: WatchJobOptions;
      timeoutSeconds: number;
      shouldDownload: boolean;
      downloadQuality: DownloadQuality;
      startedAt: number;
      deadline: number;
      timer?: ReturnType<typeof setTimeout>;
      sawGenerating: boolean;
      idlePollsWithNoGenerating: number;
      lastErrorToast?: string;
      lastProjectUrl?: string;
      lastPause?: string;
      readyAssets: FlowAsset[];
      attributionMode?: JobResolutionResult["attributionMode"];
      result?: WatchJobResult;
    }

    const runtimes: JobRuntime[] = jobOptionsList.map((opts, idx) => {
      const timeoutSeconds = opts.timeoutSeconds ?? (opts.expectedType === "video" ? 600 : 360);
      if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0 || timeoutSeconds * 1000 > 2_147_483_647) {
        throw new Error("Invalid generation timeout.");
      }
      if (!Number.isInteger(opts.expectedCount) || opts.expectedCount < 1) {
        throw new Error("Invalid expected output count.");
      }
      const startedAt = performance.now();
      return {
        idx,
        options: opts,
        timeoutSeconds,
        shouldDownload: Boolean(opts.autoDownload ?? opts.outputDir),
        downloadQuality: opts.downloadQuality ?? "original",
        startedAt,
        deadline: startedAt + timeoutSeconds * 1000,
        sawGenerating: false,
        idlePollsWithNoGenerating: 0,
        lastProjectUrl: opts.projectUrl,
        readyAssets: uniqueReadyAssets(
          (opts.knownAssets ?? []).filter((a) => a.type === opts.expectedType),
          opts.expectedCount,
        ),
      };
    });

    const elapsed = (rt: JobRuntime) => Math.round((performance.now() - rt.startedAt) / 1000);
    const deliver = (
      rt: JobRuntime,
      details: {
        newAssets: FlowAsset[];
        timedOut?: boolean;
        warning?: string;
        settleMs?: number;
        downloadTotalMs?: number;
        downloads?: CdpDownloadResult[];
        skippedDuplicates?: SkippedDuplicateDownload[];
        downloadErrors?: DownloadAssetError[];
      },
    ) => {
      if (rt.result) return;
      clearTimeout(rt.timer);
      const { options: opts } = rt;
      const { newAssets, downloads = [], skippedDuplicates = [], downloadErrors = [] } = details;
      const generatedCount = newAssets.length;
      const localAvailableCount = availableFileCount([...downloads, ...skippedDuplicates]);
      const completed =
        !details.timedOut &&
        generatedCount >= opts.expectedCount &&
        (!rt.shouldDownload || (localAvailableCount >= opts.expectedCount && downloadErrors.length === 0));
      const status = details.timedOut ? "timeout" : completed ? "completed" : generatedCount > 0 ? "partial" : "error";
      const warning =
        [
          details.warning,
          !completed &&
            `Expected ${opts.expectedCount}; observed ${generatedCount} generated${rt.shouldDownload ? `, ${localAvailableCount} usable local` : ""}. Inspect or re-watch the original job; do not resubmit it automatically.`,
        ]
          .filter(Boolean)
          .join(" | ") || undefined;
      const result: WatchJobResult = {
        jobId: opts.jobId,
        status,
        completed,
        timedOut: details.timedOut ?? false,
        projectId: opts.projectId,
        projectUrl: rt.lastProjectUrl || flowProjectBase(this.browser.config.flowUrl) + opts.projectId,
        elapsedSeconds: elapsed(rt),
        expectedCount: opts.expectedCount,
        generatedCount,
        localAvailableCount,
        downloadRequested: rt.shouldDownload,
        attributionMode: rt.attributionMode,
        timings:
          details.settleMs !== undefined || details.downloadTotalMs !== undefined
            ? { settleMs: details.settleMs, downloadTotalMs: details.downloadTotalMs }
            : undefined,
        newAssets,
        downloads,
        downloadErrors,
        skippedDuplicates: skippedDuplicates.length > 0 ? skippedDuplicates : undefined,
        warning,
      };
      rt.result = result;
      batchOptions.onJobDone?.(result, rt.idx);
    };

    const expire = (rt: JobRuntime) => {
      if (rt.result) return;
      // Do not navigate or start a new download after the generation deadline. Reuse only verified local files.
      const skippedDuplicates: SkippedDuplicateDownload[] = [];
      if (rt.shouldDownload) {
        const { options: opts } = rt;
        const ledger = this.readDownloadLedger(opts.projectId);
        const targetDir = opts.outputDir || this.browser.config.downloadDir;
        for (const asset of rt.readyAssets) {
          const existing = this.findDownloadedLedgerMatch(ledger, asset, targetDir, rt.downloadQuality);
          if (existing) {
            skippedDuplicates.push({
              asset,
              filePath: existing.filePath,
              filename: existing.filename,
              bytes: existing.bytes,
              reason: "already_downloaded",
            });
          }
        }
      }
      deliver(rt, {
        newAssets: rt.readyAssets,
        timedOut: true,
        skippedDuplicates,
        warning: [
          `Timed out after ${rt.timeoutSeconds}s waiting for generation. Google Flow may still be running the original job.`,
          rt.lastPause,
          rt.lastErrorToast,
        ]
          .filter(Boolean)
          .join(" | "),
      });
      if (runtimes.every((item) => item.result)) stop.abort();
    };

    let poll = 0;
    const reportWait = (status: string, reason?: string) => {
      for (const rt of runtimes) {
        if (rt.result) continue;
        rt.lastPause = reason;
        rt.options.onProgress?.({
          poll,
          elapsedSeconds: elapsed(rt),
          readyCount: rt.readyAssets.length,
          generatingCount: 0,
          expectedCount: rt.options.expectedCount,
          status,
          jobId: rt.options.jobId,
        });
      }
    };

    try {
      for (const rt of runtimes) {
        rt.timer = setTimeout(() => expire(rt), Math.max(0, Math.ceil(rt.deadline - performance.now())));
      }
      while (runtimes.some((rt) => !rt.result)) {
        poll += 1;
        try {
          await abortable(
            () =>
              this.browser.withLock(
                async () => {
                  // Abort queued poll work even if a different local operation still holds the lock.
                  const observe = <T>(work: () => Promise<T>) => abortable(work, stop.signal);
                  const page = await observe(() =>
                    this.browser.getFlowPage({ autoLaunch: false, navigate: false }),
                  );
                  const health = await observe(() => this.browser.inspectHealth(page, { signal: stop.signal }));
                  if (health.state === "needs_human_verification" || health.state === "needs_login") {
                    throw new Error(`[${health.state}] ${health.reason}`);
                  }
                  if (health.state === "loading") {
                    reportWait("page_loading");
                    return;
                  }
                  if (health.state !== "ready") {
                    throw new Error(
                      `[${health.state}] ${health.reason || "Google Flow is not ready."} (URL: ${health.url})`,
                    );
                  }

                  // Use a single DOM snapshot for concurrent jobs in the same project.
                  const pendingByProject = new Map<string, JobRuntime[]>();
                  for (const rt of runtimes) {
                    if (rt.result) continue;
                    rt.lastPause = undefined;
                    const list = pendingByProject.get(rt.options.projectId) || [];
                    list.push(rt);
                    pendingByProject.set(rt.options.projectId, list);
                  }

                  for (const [projectId, projectJobs] of pendingByProject.entries()) {
                    if (projectJobs.every((rt) => rt.result)) continue;
                    const refUrl = projectJobs.find((j) => j.lastProjectUrl)?.lastProjectUrl;
                    if (refUrl) assertSameFlowAccount(refUrl, page.url());
                    if (!isProjectRootUrl(page.url(), projectId)) {
                      await observe(() => this.openProjectInternal(page, { projectId, signal: stop.signal }));
                      if (projectJobs.every((rt) => rt.result)) continue;
                      const projectHealth = await observe(() =>
                        this.browser.inspectHealth(page, { signal: stop.signal }),
                      );
                      if (projectHealth.state === "loading") continue;
                      if (projectHealth.state !== "ready") {
                        throw new Error(
                          `[${projectHealth.state}] ${projectHealth.reason || "Google Flow is not ready."}`,
                        );
                      }
                      await observe(() => this.switchProjectTabInternal(page, "all", stop.signal));
                    }
                    for (const rt of projectJobs) rt.lastProjectUrl = page.url();
                    const toast = await observe(() => this.readRecentErrorToastInternal(page));
                    let current = await observe(() =>
                      this.readAssetsInternal(page, { resolveVideoMediaIds: false }),
                    );
                    let queueState = readProjectQueueState(jobsDir, projectId);

                    for (const rt of projectJobs) {
                      if (rt.result) continue;
                      const opts = rt.options;
                      if (toast) rt.lastErrorToast = toast;
                      const ofTypeGen = current.some((a) => a.type === opts.expectedType && a.isGenerating);
                      if (ofTypeGen) {
                        rt.sawGenerating = true;
                        rt.idlePollsWithNoGenerating = 0;
                      } else {
                        rt.idlePollsWithNoGenerating += 1;
                      }
                      const resolution = resolveJobAssetsFromQueue({
                        state: queueState,
                        jobId: opts.jobId,
                        waveId: opts.waveId,
                        slotOffset: opts.slotOffset,
                        waveBaseline: opts.waveBaseline,
                        trackedMediaIds: opts.trackedMediaIds,
                        currentAssets: current,
                        expectedType: opts.expectedType,
                        expectedCount: opts.expectedCount,
                        jobBaseline: opts.baseline,
                        sawGenerating: rt.sawGenerating,
                        idlePollsWithNoGenerating: rt.idlePollsWithNoGenerating,
                      });
                      const ready = uniqueReadyAssets(resolution.readyAssets, opts.expectedCount);
                      rt.attributionMode = resolution.attributionMode;
                      if (ready.length > 0) rt.readyAssets = ready;
                      opts.onProgress?.({
                        poll,
                        elapsedSeconds: elapsed(rt),
                        readyCount: ready.length,
                        generatingCount: resolution.generatingCount,
                        expectedCount: opts.expectedCount,
                        status: resolution.status,
                        jobId: opts.jobId,
                      });

                      const noMoreExpected =
                        resolution.status === "partial_failed" ||
                        (rt.lastErrorToast && resolution.allOfTypeGeneratingCount === 0 && elapsed(rt) >= 15);
                      if (resolution.status !== "ready" && !noMoreExpected) continue;
                      if (performance.now() >= rt.deadline) {
                        expire(rt);
                        continue;
                      }

                      // "ready" is a terminal observation, not proof that the requested number exists.
                      const settled =
                        ready.length > 0
                          ? await observe(() =>
                              this.settleCompletedAssetsInternal(page, {
                                baseline: opts.baseline,
                                expectedType: opts.expectedType,
                                initialNew: ready,
                                resolveVideoMediaIds: false,
                                requireGlobalIdle: resolution.attributionMode === "baseline_diff",
                                signal: stop.signal,
                                maxSettleMs: Math.max(0, rt.deadline - performance.now() - 50),
                              }),
                            )
                          : { assets: ready, settleMs: 0 };
                      if (rt.result) continue;
                      const assets = uniqueReadyAssets(settled.assets, opts.expectedCount);
                      rt.readyAssets = assets;
                      if (performance.now() >= rt.deadline) {
                        expire(rt);
                        continue;
                      }

                      // Generation waiting ends here. Downloads keep their separate per-attempt timeout.
                      clearTimeout(rt.timer);
                      if (opts.jobId) {
                        queueState = markJobClaimedInProjectQueue(queueState, {
                          jobId: opts.jobId,
                          status:
                            assets.length >= opts.expectedCount
                              ? "completed"
                              : assets.length > 0
                                ? "partial"
                                : "error",
                          assets,
                        });
                        writeProjectQueueState(jobsDir, queueState);
                      }
                      const download =
                        rt.shouldDownload && assets.length > 0
                          ? await this.downloadNewAssetsInternal(page, assets, {
                              expectedType: opts.expectedType,
                              downloadQuality: rt.downloadQuality,
                              outputDir: opts.outputDir,
                              projectId,
                              dedupe: opts.dedupeDownloads ?? true,
                              downloadRetries: opts.downloadRetries,
                              downloadTimeoutSeconds: opts.downloadTimeoutSeconds,
                            })
                          : undefined;
                      deliver(rt, {
                        newAssets: assets,
                        settleMs: settled.settleMs,
                        ...download,
                        warning: [rt.lastErrorToast, resolution.warning].filter(Boolean).join(" | ") || undefined,
                      });

                      if (projectJobs.some((other) => !other.result)) {
                        current = await observe(() =>
                          this.readAssetsInternal(page, { resolveVideoMediaIds: false }),
                        );
                      }
                    }
                  }
                },
                { signal: stop.signal },
              ),
            stop.signal,
          );
        } catch (error) {
          if (!stop.signal.aborted || !runtimes.every((rt) => rt.result)) throw error;
        }
        if (runtimes.every((rt) => rt.result)) break;
        try {
          await delay(pollIntervalMs, undefined, { signal: stop.signal });
        } catch (error) {
          if (!stop.signal.aborted) throw error;
        }
      }
      return runtimes.map((rt) => rt.result!);
    } finally {
      for (const rt of runtimes) clearTimeout(rt.timer);
      stop.abort();
    }
  }

  async generateImage(options: GenerateImageOptions): Promise<GenerationResult> {
    return this.browser.withLock(async () => {
      const page = await this.browser.getFlowPage({ autoLaunch: true, navigate: false });
      await this.browser.assertReady(page);
      const projectId = await this.ensureInProjectInternal(page, options.projectId);
      await this.switchProjectTabInternal(page, "all");
      await this.ensureDirectModeInternal(page);

      // Configure Image settings in Direct Composer popover
      let estimate: { credits?: number; text?: string } = {};
      await this.openSettingsPopoverInternal(page);
      try {
        await this.clickOverlayRadio(page, /图片|Image/i, "Image");

        if (options.aspectRatio) {
          await this.selectImageAspectRatioInPopover(page, options.aspectRatio);
        }
        if (options.model) {
          await this.selectModelInPopover(page, options.model);
        }
        if (options.resolution) {
          await this.clickOverlayRadio(page, new RegExp(`^${escapeRegExp(options.resolution)}$`, "i"), options.resolution);
        }
        if (options.thinkingLevel) {
          const levelMap: Record<string, RegExp> = {
            low: /^(低|Low)$/i,
            低: /^(低|Low)$/i,
            medium: /^(中|Medium)$/i,
            中: /^(中|Medium)$/i,
            high: /^(高|High)$/i,
            高: /^(高|High)$/i,
          };
          const re = levelMap[options.thinkingLevel.toLowerCase()] || new RegExp(escapeRegExp(options.thinkingLevel), "i");
          await this.clickOverlayRadio(page, re, options.thinkingLevel);
        }
        // Keep the recorded expectation aligned with a warm composer's output count.
        await this.selectOutputCount(page, options.count);

        estimate = await this.readEstimatedCreditsInPopover(page);
      } finally {
        await this.browser.dismissOverlays(page).catch(() => {});
      }

      // Clear any residual draft text or previously attached reference chips before attaching fresh references
      await this.clearPromptComposerInternal(page);

      // Attach any reference images
      if (options.referenceFiles?.length || options.referenceAssetTitles?.length) {
        await this.attachToPromptBarInternal(page, options.referenceFiles, options.referenceAssetTitles);
      }

      // Fill prompt
      await this.fillPromptInternal(page, options.prompt);

      const composerSummary = await page
        .locator("button.settings-trigger-button")
        .first()
        .innerText()
        .then((s) => s.replace(/\s+/g, " ").trim())
        .catch(() => undefined);

      if (options.dryRun) {
        const screenshotPath = options.dryRunScreenshot === false ? undefined : await this.browser.captureScreenshot().catch(() => undefined);
        return {
          submitted: false,
          dryRun: true,
          projectId,
          projectUrl: page.url(),
          estimatedCredits: estimate.credits,
          estimatedCreditsText: estimate.text,
          composerSummary,
          newAssets: [],
          downloads: [],
          screenshotPath,
        };
      }

      const beforeAssets = await this.readAssetsInternal(page, { resolveVideoMediaIds: false });
      const submitBtn = page.locator("flow-base-prompt-box button.generate-icon-button").first();
      await submitBtn.waitFor({ state: "visible", timeout: 6000 });
      await this.waitUntilEnabled(submitBtn, 4000);
      await submitBtn.click();

      const waitForCompletion = options.waitForCompletion ?? false;
      const timeoutSeconds = options.timeoutSeconds ?? (waitForCompletion ? 180 : 360);
      const autoDownload = Boolean(options.autoDownload || options.outputDir);
      const downloadQuality: DownloadQuality = options.downloadQuality ?? "original";

      if (!waitForCompletion) {
        const afterAssets = await this.waitForSubmittedTilesInternal(page, beforeAssets, "image", options.count ?? 1);
        const job = this.createJobSnapshotInternal({
          projectId,
          projectUrl: page.url(),
          expectedType: "image",
          expectedCount: options.count ?? 1,
          beforeAssets,
          afterAssets,
          prompt: options.prompt,
          timeoutSeconds,
          autoDownload,
          outputDir: options.outputDir,
          downloadQuality,
          estimatedCredits: estimate.credits,
          estimatedCreditsText: estimate.text,
          composerSummary,
        });
        const nextAction = buildWatchNextAction({
          expectedType: "image",
          autoDownload,
          outputDir: options.outputDir ? path.resolve(options.outputDir) : undefined,
          defaultDownloadDir: this.browser.config.downloadDir,
          timeoutSeconds,
        });
        return {
          submitted: true,
          dryRun: false,
          nextAction,
          watchCommand: job.watchCommand,
          jobId: job.jobId,
          jobFile: job.jobFile,
          projectId,
          projectUrl: page.url(),
          estimatedCredits: estimate.credits,
          estimatedCreditsText: estimate.text,
          composerSummary,
          newAssets: [],
          downloads: [],
        };
      }

      const { newAssets, warning, timedOut } = await this.waitForNewOutputsInternal(page, beforeAssets, {
        expectedType: "image",
        expectedCount: options.count ?? 1,
        timeoutSeconds,
      });

      const { downloads, downloadErrors } =
        autoDownload && !timedOut && newAssets.length > 0
          ? await this.downloadNewAssetsInternal(page, newAssets, {
              expectedType: "image",
              downloadQuality,
              outputDir: options.outputDir,
              projectId,
              dedupe: false,
            })
          : { downloads: [], downloadErrors: [] };

      const expectedCount = options.count ?? 1;
      const generatedCount = newAssets.length;
      const localAvailableCount = availableFileCount(downloads);
      const completed =
        !timedOut &&
        generatedCount >= expectedCount &&
        (!autoDownload || (localAvailableCount >= expectedCount && downloadErrors.length === 0));
      const finalWarning =
        [
          warning,
          !completed &&
            `Expected ${expectedCount}; observed ${generatedCount} generated${autoDownload ? `, ${localAvailableCount} usable local` : ""}. Check the original generation; do not automatically resubmit.`,
        ]
          .filter(Boolean)
          .join(" | ") || undefined;

      return {
        submitted: true,
        dryRun: false,
        completed,
        timedOut,
        expectedCount,
        generatedCount,
        localAvailableCount,
        downloadRequested: autoDownload,
        projectId,
        projectUrl: page.url(),
        estimatedCredits: estimate.credits,
        estimatedCreditsText: estimate.text,
        composerSummary,
        newAssets,
        downloads,
        downloadErrors: downloadErrors.length > 0 ? downloadErrors : undefined,
        warning: finalWarning,
      };
    });
  }

  async generateVideo(options: GenerateVideoOptions): Promise<GenerationResult> {
    return this.browser.withLock(async () => {
      const page = await this.browser.getFlowPage({ autoLaunch: true, navigate: false });
      await this.browser.assertReady(page);
      const projectId = await this.ensureInProjectInternal(page, options.projectId);
      await this.switchProjectTabInternal(page, "all");
      await this.ensureDirectModeInternal(page);

      const videoMode: "frames" | "ingredients" =
        options.mode ||
        (options.startFrameFile || options.startFrameAssetTitle || options.endFrameFile || options.endFrameAssetTitle
          ? "frames"
          : "ingredients");

      let estimate: { credits?: number; text?: string } = {};
      await this.openSettingsPopoverInternal(page);
      try {
        await this.clickOverlayRadio(page, /视频|Video/i, "Video");
        await this.clickOverlayRadio(
          page,
          videoMode === "frames" ? /crop_free|帧|Frames/i : /chrome_extension|素材|Ingredients/i,
          videoMode,
        );

        if (options.aspectRatio) {
          await this.clickOverlayRadio(page, new RegExp(escapeRegExp(options.aspectRatio)), options.aspectRatio);
        }
        if (options.model) {
          await this.selectModelInPopover(page, options.model);
        }
        if (options.resolution) {
          await this.clickOverlayRadio(page, new RegExp(escapeRegExp(options.resolution), "i"), options.resolution);
        }
        if (options.durationSeconds !== undefined) {
          await this.setVideoDurationSliderInPopover(page, options.durationSeconds);
        }
        // Keep the recorded expectation aligned with a warm composer's output count.
        await this.selectOutputCount(page, options.count);

        estimate = await this.readEstimatedCreditsInPopover(page);
      } finally {
        await this.browser.dismissOverlays(page).catch(() => {});
      }

      // Clear any residual draft text, reference chips, or leftover frame slots before attaching fresh inputs
      await this.clearPromptComposerInternal(page);

      if (videoMode === "frames") {
        if (options.startFrameFile || options.startFrameAssetTitle) {
          await this.setFrameSlotInternal(page, 0, {
            filePath: options.startFrameFile,
            assetTitle: options.startFrameAssetTitle,
          });
        }
        if (options.endFrameFile || options.endFrameAssetTitle) {
          await this.setFrameSlotInternal(page, 1, {
            filePath: options.endFrameFile,
            assetTitle: options.endFrameAssetTitle,
          });
        }
      } else if (options.referenceFiles?.length || options.referenceAssetTitles?.length) {
        await this.attachToPromptBarInternal(page, options.referenceFiles, options.referenceAssetTitles);
      }

      await this.fillPromptInternal(page, options.prompt);

      const composerSummary = await page
        .locator("button.settings-trigger-button")
        .first()
        .innerText()
        .then((s) => s.replace(/\s+/g, " ").trim())
        .catch(() => undefined);

      if (options.dryRun) {
        const screenshotPath = options.dryRunScreenshot === false ? undefined : await this.browser.captureScreenshot().catch(() => undefined);
        return {
          submitted: false,
          dryRun: true,
          projectId,
          projectUrl: page.url(),
          estimatedCredits: estimate.credits,
          estimatedCreditsText: estimate.text,
          composerSummary,
          newAssets: [],
          downloads: [],
          screenshotPath,
        };
      }

      const beforeAssets = await this.readAssetsInternal(page, { resolveVideoMediaIds: false });
      const submitBtn = page.locator("flow-base-prompt-box button.generate-icon-button").first();
      await submitBtn.waitFor({ state: "visible", timeout: 6000 });
      await this.waitUntilEnabled(submitBtn, 4000);
      await submitBtn.click();

      const waitForCompletion = options.waitForCompletion ?? false;
      const timeoutSeconds = options.timeoutSeconds ?? (waitForCompletion ? 300 : 600);
      const autoDownload = Boolean(options.autoDownload || options.outputDir);
      const downloadQuality: DownloadQuality = options.downloadQuality ?? "original";

      if (!waitForCompletion) {
        const afterAssets = await this.waitForSubmittedTilesInternal(page, beforeAssets, "video", options.count ?? 1);
        const job = this.createJobSnapshotInternal({
          projectId,
          projectUrl: page.url(),
          expectedType: "video",
          expectedCount: options.count ?? 1,
          beforeAssets,
          afterAssets,
          prompt: options.prompt,
          timeoutSeconds,
          autoDownload,
          outputDir: options.outputDir,
          downloadQuality,
          estimatedCredits: estimate.credits,
          estimatedCreditsText: estimate.text,
          composerSummary,
        });
        const nextAction = buildWatchNextAction({
          expectedType: "video",
          autoDownload,
          outputDir: options.outputDir ? path.resolve(options.outputDir) : undefined,
          defaultDownloadDir: this.browser.config.downloadDir,
          timeoutSeconds,
        });
        return {
          submitted: true,
          dryRun: false,
          nextAction,
          watchCommand: job.watchCommand,
          jobId: job.jobId,
          jobFile: job.jobFile,
          projectId,
          projectUrl: page.url(),
          estimatedCredits: estimate.credits,
          estimatedCreditsText: estimate.text,
          composerSummary,
          newAssets: [],
          downloads: [],
        };
      }

      const { newAssets, warning, timedOut } = await this.waitForNewOutputsInternal(page, beforeAssets, {
        expectedType: "video",
        expectedCount: options.count ?? 1,
        timeoutSeconds,
      });

      const { downloads, downloadErrors } =
        autoDownload && !timedOut && newAssets.length > 0
          ? await this.downloadNewAssetsInternal(page, newAssets, {
              expectedType: "video",
              downloadQuality,
              outputDir: options.outputDir,
              projectId,
              dedupe: false,
            })
          : { downloads: [], downloadErrors: [] };

      const expectedCount = options.count ?? 1;
      const generatedCount = newAssets.length;
      const localAvailableCount = availableFileCount(downloads);
      const completed =
        !timedOut &&
        generatedCount >= expectedCount &&
        (!autoDownload || (localAvailableCount >= expectedCount && downloadErrors.length === 0));
      const finalWarning =
        [
          warning,
          !completed &&
            `Expected ${expectedCount}; observed ${generatedCount} generated${autoDownload ? `, ${localAvailableCount} usable local` : ""}. Check the original generation; do not automatically resubmit.`,
        ]
          .filter(Boolean)
          .join(" | ") || undefined;

      return {
        submitted: true,
        dryRun: false,
        completed,
        timedOut,
        expectedCount,
        generatedCount,
        localAvailableCount,
        downloadRequested: autoDownload,
        projectId,
        projectUrl: page.url(),
        estimatedCredits: estimate.credits,
        estimatedCreditsText: estimate.text,
        composerSummary,
        newAssets,
        downloads,
        downloadErrors: downloadErrors.length > 0 ? downloadErrors : undefined,
        warning: finalWarning,
      };
    });
  }

  async downloadAsset(options: DownloadAssetOptions = {}): Promise<CdpDownloadResult & { asset: FlowAsset }> {
    return this.browser.withLock(async () => {
      const page = await this.browser.getFlowPage({ autoLaunch: true, navigate: false });
      await this.browser.assertReady(page);
      await this.ensureInProjectInternal(page);
      await this.browser.dismissOverlays(page);
      const { dl, asset } = await this.downloadAssetWithMetaInternal(page, options);
      return { ...dl, asset };
    });
  }

  private async locateAssetTileInternal(
    page: Page,
    options: AssetSelector,
    behavior: { allowGenerating?: boolean } = {},
  ): Promise<{ asset: FlowAsset; tile: Locator }> {
    let assets = await this.readAssetsInternal(page, { resolveVideoMediaIds: false });
    if (
      options.mediaId &&
      options.type !== "image" &&
      !assets.some((a) => a.mediaId?.toLowerCase() === options.mediaId!.trim().toLowerCase())
    ) {
      // Cold-attached process looking up a video by mediaId: sync project mediaIds once
      assets = await this.readAssetsInternal(page, { resolveVideoMediaIds: true });
    }
    if (assets.length === 0) {
      throw new Error("No media tiles found in the current Google Flow project.");
    }

    let matched: FlowAsset | undefined;
    if (options.mediaId) {
      const idNeedle = options.mediaId.trim().toLowerCase();
      matched = assets.find((a) => a.mediaId?.toLowerCase() === idNeedle);
    }
    if (!matched && options.thumbnailUrl) {
      const targetAsb = extractAsbToken(options.thumbnailUrl);
      matched = assets.find(
        (a) =>
          a.thumbnailUrl === options.thumbnailUrl ||
          (targetAsb && extractAsbToken(a.thumbnailUrl) === targetAsb),
      );
    }
    if (!matched && options.title) {
      const q = options.title.trim().toLowerCase();
      matched =
        assets.find((a) => (!options.type || a.type === options.type) && a.title.toLowerCase() === q) ||
        assets.find((a) => (!options.type || a.type === options.type) && a.title.toLowerCase().includes(q));
    }
    if (!matched && !options.mediaId && !options.thumbnailUrl && !options.title) {
      const filtered = options.type ? assets.filter((a) => a.type === options.type) : assets;
      const idx = options.index ?? 0;
      matched = filtered[idx];
    }
    if (!matched && options.index !== undefined) {
      matched = assets[options.index];
    }

    if (!matched) {
      throw new Error(
        `Matching asset not found. Available assets: ${assets.map((a) => `[${a.index}] ${a.type}: ${a.title}${a.mediaId ? ` (${a.mediaId})` : ""}`).join("; ")}`,
      );
    }
    if (!behavior.allowGenerating && matched.isGenerating) {
      throw new Error(`Asset "${matched.title}" is still generating and cannot be operated on yet.`);
    }

    const tile = page.locator("flow-video-tile, flow-image-tile").nth(matched.index);
    return { asset: matched, tile };
  }

  private async openTileMenuItemInternal(
    page: Page,
    options: AssetSelector,
    menuItemPattern: RegExp,
    menuLabelForError: string,
    behavior: { allowGenerating?: boolean; fastMenu?: boolean } = {},
  ): Promise<{ asset: FlowAsset; menuItem: Locator }> {
    const maxAttempts = 4;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.browser.dismissOverlays(page);
        const { asset, tile } = await this.locateAssetTileInternal(page, options, behavior);

        const moreBtn = tile
          .locator('button[aria-label="更多选项"], button[aria-label*="More" i], button:has-text("more_vert")')
          .first();
        let opened = false;
        if (attempt === 1 && behavior.fastMenu && await this.browser.useFastControls(page)) {
          if (!(await moreBtn.isVisible())) {
            // Flow may only mount the button when the tile receives pointer input.
            await tile.hover({ force: true, timeout: 1200 }).catch(() => {});
            await moreBtn.waitFor({ state: "visible", timeout: 800 }).catch(() => {});
          }
          opened = await this.tryControlClick(moreBtn);
        }
        if (!opened) {
          await tile.scrollIntoViewIfNeeded();
          await tile.hover({ timeout: 3000 }).catch(() => {});
          await page.waitForTimeout(attempt === 1 ? 250 : 400);

          await moreBtn.waitFor({ state: "attached", timeout: 4000 });

          // Prefer normal Playwright click so stability & hit-testing are checked;
          // fall back to force click only if hover-opacity or transient overlay intercepts.
          try {
            await moreBtn.click({ timeout: 2500 });
          } catch {
            await tile.hover({ force: true }).catch(() => {});
            await page.waitForTimeout(150);
            await moreBtn.click({ force: true, timeout: 2500 });
          }
        }

        const menuItem = page
          .locator('.cdk-overlay-container button[role="menuitem"]')
          .filter({ hasText: menuItemPattern })
          .first();

        try {
          await menuItem.waitFor({ state: "visible", timeout: attempt === maxAttempts ? 4000 : 1800 });
          return { asset, menuItem };
        } catch (waitErr) {
          lastError = waitErr;
          // Menu didn't open (e.g. grid DOM still re-laying out right after generation finished); dismiss and retry
          await this.browser.dismissOverlays(page).catch(() => {});
          if (attempt < maxAttempts) {
            await page.waitForTimeout(450 * attempt);
          }
        }
      } catch (err) {
        lastError = err;
        await this.browser.dismissOverlays(page).catch(() => {});
        if (attempt < maxAttempts) {
          await page.waitForTimeout(450 * attempt);
        }
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error(`Failed to open tile "${menuLabelForError}" menu item after ${maxAttempts} attempts: ${String(lastError)}`);
  }

  private async openTileDownloadMenuInternal(
    page: Page,
    options: DownloadAssetOptions,
  ): Promise<{ asset: FlowAsset; dlMenuItem: Locator }> {
    const { asset, menuItem } = await this.openTileMenuItemInternal(page, options, /下载|Download/i, "Download", {
      fastMenu: true,
    });
    return { asset, dlMenuItem: menuItem };
  }

  private isRetryableDownloadError(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      /is disabled|requires plan upgrade/i.test(msg) ||
      /not found in .* download submenu/i.test(msg) ||
      /is still generating/i.test(msg) ||
      /\[(needs_login|needs_human_verification|not_on_flow)\]/i.test(msg) ||
      /switched accounts/i.test(msg) ||
      /No media tiles found/i.test(msg)
    ) {
      return false;
    }
    return true;
  }

  private async downloadAssetInternal(page: Page, options: DownloadAssetOptions): Promise<CdpDownloadResult> {
    const { dl } = await this.downloadAssetWithMetaInternal(page, options);
    return dl;
  }

  private async downloadAssetWithMetaInternal(
    page: Page,
    options: DownloadAssetOptions,
  ): Promise<{ dl: CdpDownloadResult; asset: FlowAsset }> {
    const maxRetries = Math.max(0, options.maxRetries ?? 1);
    const maxAttempts = maxRetries + 1;
    const totalStartedAt = Date.now();
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const openMenuStartedAt = Date.now();
        const { asset, dlMenuItem } = await this.openTileDownloadMenuInternal(page, options);
        const openMenuMs = Date.now() - openMenuStartedAt;
        const dl = await this.downloadFromOpenMenuInternal(page, dlMenuItem, asset.type, options);
        const timings: DownloadTimings = {
          ...dl.timings,
          openMenuMs,
          totalMs: Date.now() - totalStartedAt,
          attempts: attempt,
        };
        return { dl: { ...dl, timings }, asset };
      } catch (err) {
        lastError = err;
        await this.browser.dismissOverlays(page).catch(() => {});
        if (attempt >= maxAttempts || !this.isRetryableDownloadError(err)) {
          throw err;
        }
        await page.waitForTimeout(1200 * attempt).catch(() => {});
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async downloadFromOpenMenuInternal(
    page: Page,
    dlMenuItem: Locator,
    type: "image" | "video",
    options: DownloadAssetOptions,
  ): Promise<CdpDownloadResult> {
    const quality: DownloadQuality = options.quality ?? "original";
    const isUpscale = quality === "1080p" || quality === "4k" || quality === "8k";
    const timeoutMs = (options.timeoutSeconds ?? (isUpscale ? 180 : 60)) * 1000;

    const beforePanelCount = await page.locator(".cdk-overlay-container .mat-mdc-menu-panel").count();
    const isSubmenuTrigger = await dlMenuItem
      .evaluate(
        (el) =>
          el.getAttribute("aria-haspopup") === "menu" ||
          el.classList.contains("mat-mdc-menu-item-submenu-trigger"),
      )
      .catch(() => false);

    try {
      const res = await this.browser.downloadViaCdp(
        async () => {
          const panels = page.locator(".cdk-overlay-container .mat-mdc-menu-panel");
          if (isSubmenuTrigger && await this.tryControlClick(dlMenuItem)) {
            await panels.nth(beforePanelCount).waitFor({ state: "visible", timeout: 900 }).catch(() => {});
          }
          if (isSubmenuTrigger && (await panels.count()) <= beforePanelCount) {
            await dlMenuItem.hover().catch(() => {});
            await page.waitForTimeout(250);
          }
          const alreadyOpenedSubmenu = isSubmenuTrigger && (await panels.count()) > beforePanelCount;
          if (!alreadyOpenedSubmenu) {
            try {
              await dlMenuItem.click({ timeout: 2500 });
            } catch {
              await dlMenuItem.click({ force: true });
            }
          }

          // Wait briefly to see whether clicking Download opens a secondary resolution submenu
          // (generated Nano Banana images & Veo/Omni videos open a submenu; uploaded images download directly).
          const submenuPanel = panels.nth(beforePanelCount);
          const ready = await submenuPanel.locator('button[role="menuitem"]').first()
            .waitFor({ state: "visible", timeout: isSubmenuTrigger ? 2500 : 500 })
            .then(() => true, () => false);
          if (!ready) {
            if (isSubmenuTrigger) throw new Error("Flow did not open the download quality menu.");
            return; // Uploaded assets may download immediately without a submenu.
          }
          // Let Angular Material finish its submenu enter animation/positioning before clicking coordinates
          await page.waitForTimeout(120);
          const submenuItems = await submenuPanel.evaluate((panel) =>
            Array.from(panel.querySelectorAll('button[role="menuitem"]')).map((el, index) => ({
              index,
              text: (el.textContent || "").replace(/\s+/g, " ").trim(),
              disabled: el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true",
            })),
          );

          if (submenuItems.length === 0) {
            throw new Error("Download submenu opened but contained no menu items.");
          }

          const patternMap: Record<DownloadQuality, RegExp> = {
            original: type === "video" ? /原始|Original|720p/i : /原始|Original/i,
            "1k": /\b1K\b/i,
            "2k": /\b2K\b/i,
            "4k": /\b4K\b/i,
            "8k": /\b8K\b/i,
            "720p": /720p|原始|Original/i,
            "1080p": /1080p/i,
            gif: /GIF|270p/i,
          };

          let picked = submenuItems.find((item) => patternMap[quality].test(item.text));
          if (!picked && quality === "original") {
            picked = submenuItems.find((item) => !item.disabled);
          }

          if (!picked) {
            const list = submenuItems.map((i) => `${i.text}${i.disabled ? " [disabled]" : ""}`).join(", ");
            throw new Error(
              `Download quality "${quality}" not found in ${type} download submenu. Available: ${list}`,
            );
          }

          if (picked.disabled) {
            const enabled = submenuItems
              .filter((i) => !i.disabled)
              .map((i) => i.text)
              .join(", ");
            throw new Error(
              `Download quality "${quality}" ("${picked.text}") is disabled / requires plan upgrade in Google Flow. Enabled options: ${enabled || "(none)"}`,
            );
          }

          // Always trigger the final download confirmation with real pointer input (isTrusted: true
          // user activation) rather than synthetic el.click() so Chromium does not flag or
          // throttle consecutive blob: downloads.
          const targetSubmenuBtn = submenuPanel.locator('button[role="menuitem"]').nth(picked.index);
          try {
            await targetSubmenuBtn.click({ timeout: 2500 });
          } catch {
            await targetSubmenuBtn.click({ force: true });
          }
        },
        {
          outputPath: options.outputPath,
          outputDir: options.outputDir,
          timeoutMs,
        },
      );
      return res;
    } finally {
      await this.browser.dismissOverlays(page).catch(() => {});
    }
  }

  async takeScreenshot(options: { outputPath?: string; fullPage?: boolean } = {}): Promise<{
    screenshotPath: string;
    url: string;
    title: string;
  }> {
    return this.browser.withLock(async () => {
      const page = await this.browser.getFlowPage({ autoLaunch: false, navigate: false });
      const screenshotPath = await this.browser.captureScreenshot(options.outputPath, options.fullPage ?? false);
      return {
        screenshotPath,
        url: this.browser.getPageUrl(page),
        title: await page.title().catch(() => ""),
      };
    });
  }

  async inspectAvailableOptions(options: { projectId?: string } = {}): Promise<{
    projectId: string;
    imageOptions: { rawText: string; models: string[]; aspectRatios: string[] };
    videoOptions: { rawText: string; models: string[] };
  }> {
    return this.browser.withLock(async () => {
      const page = await this.browser.getFlowPage({ autoLaunch: true, navigate: false });
      await this.browser.assertReady(page);
      const projectId = await this.ensureInProjectInternal(page, options.projectId);
      await this.ensureDirectModeInternal(page);

      await this.openSettingsPopoverInternal(page);
      try {
        await this.clickOverlayRadio(page, /图片|Image/i, "Image");
        const imageRaw = await page.evaluate(
          () => ((document.querySelector(".cdk-overlay-container") as HTMLElement | null)?.innerText || "").trim(),
        );

        const readMenu = async (trigger: Locator): Promise<string[]> => {
          if (!(await trigger.isVisible().catch(() => false))) return [];
          const items = await this.openSettingsMenu(trigger, 250);
          try {
            return (await items.allTextContents()).map((text) => text.replace(/\s+/g, " ").trim());
          } finally {
            await page.keyboard.press("Escape");
            await items.first().waitFor({ state: "hidden", timeout: 3000 });
          }
        };
        const modelTrigger = page
          .locator('.cdk-overlay-container button[aria-haspopup="menu"]:not(.aspect-ratio-menu-trigger)')
          .first();
        const aspectRatios = await readMenu(page.locator(".cdk-overlay-container button.aspect-ratio-menu-trigger").first());
        const imageModels = await readMenu(modelTrigger);

        await this.clickOverlayRadio(page, /视频|Video/i, "Video");
        const videoRaw = await page.evaluate(
          () => ((document.querySelector(".cdk-overlay-container") as HTMLElement | null)?.innerText || "").trim(),
        );
        const videoModels = await readMenu(modelTrigger);

        return {
          projectId,
          imageOptions: { rawText: imageRaw, models: imageModels, aspectRatios },
          videoOptions: { rawText: videoRaw, models: videoModels },
        };
      } finally {
        await this.browser.dismissOverlays(page).catch(() => {});
      }
    });
  }
}

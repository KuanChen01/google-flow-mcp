import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { resolveUniqueFilePath } from "../filename.js";

interface EgoProfileInfo {
  id: string;
  name: string;
  isDefault: boolean;
}

interface EgoTaskSpaceSummary {
  id: number;
  name: string;
  ownership: "agent" | "user" | "agentDelegatedToUser" | string;
  profileId?: string;
  profileName?: string;
  pinned?: boolean;
  recentTabTitles?: string[];
}

interface EgoTabInfo {
  label?: string;
  page: EgoPageHandle;
  targetId?: string;
  title?: string;
  url?: string;
  active?: boolean;
  openedBy?: string;
}

interface EgoFileChooserHandle {
  isMultiple(): boolean;
  setFiles(pathOrPaths: string | string[]): Promise<unknown>;
}

interface EgoDownloadHandle {
  url(): string;
  suggestedFilename(): string;
  saveAs(absolutePath: string): Promise<void>;
  path(): Promise<string>;
  failure(): Promise<string | null>;
  cancel(): Promise<void>;
  delete(): Promise<void>;
}

interface EgoPageHandle {
  label: string;
  spaceId: number;
  openedBy: string;
  targetId: string;
  url(): Promise<string>;
  title(): Promise<string>;
  info(): Promise<{ url: string; title: string; viewport?: unknown; scroll?: unknown; dialog?: unknown }>;
  goto(url: string, opts?: { referer?: string; timeout?: number; waitUntil?: string }): Promise<unknown>;
  reload(opts?: { timeout?: number; waitUntil?: string }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  evaluate(fnOrString: unknown, arg?: unknown): Promise<unknown>;
  screenshot(opts?: { path?: string; fullPage?: boolean }): Promise<string>;
  cdp(method: string, params?: Record<string, unknown>, opts?: { timeout?: number }): Promise<unknown>;
  events(): Promise<Array<{ method?: string; params?: Record<string, unknown>; sessionId?: string }>>;
  waitForFileChooser(opts?: { timeout?: number }): Promise<EgoFileChooserHandle>;
  waitForEvent(event: "download" | "popup", opts?: { timeout?: number }): Promise<EgoDownloadHandle>;
  close(): Promise<void>;
  mouse: {
    click(x: number, y: number, opts?: Record<string, unknown>): Promise<unknown>;
    move(x: number, y: number, opts?: Record<string, unknown>): Promise<unknown>;
    down(opts?: Record<string, unknown>): Promise<unknown>;
    up(opts?: Record<string, unknown>): Promise<unknown>;
    wheel(deltaX: number, deltaY: number, opts?: Record<string, unknown>): Promise<unknown>;
  };
  keyboard: {
    down(key: string): Promise<unknown>;
    up(key: string): Promise<unknown>;
    press(chord: string, opts?: Record<string, unknown>): Promise<unknown>;
    type(text: string, opts?: Record<string, unknown>): Promise<unknown>;
    insertText(text: string): Promise<unknown>;
    paste(text: string): Promise<unknown>;
  };
}

interface EgoTaskSpaceHandle {
  spaceId: number;
  name: string;
  ownership: string;
  page(label: string): EgoPageHandle;
  userPage(): EgoPageHandle | undefined;
  pages(): Promise<EgoPageHandle[]>;
  tabs(): Promise<EgoTabInfo[]>;
  newPage(): Promise<EgoPageHandle>;
  handOff(): Promise<void>;
  finish(opts: { keep: "all" | string[] }): Promise<void>;
  cdp(method: string, params?: Record<string, unknown>, opts?: { timeout?: number }): Promise<unknown>;
}

declare function profiles(): Promise<EgoProfileInfo[]>;
declare function listTaskSpaces(): Promise<EgoTaskSpaceSummary[]>;
declare function createTaskSpace(name: string, opts?: { profileId?: string }): Promise<EgoTaskSpaceHandle>;
declare function useTaskSpace(nameOrId: string | number): Promise<EgoTaskSpaceHandle>;
declare function claimTaskSpace(nameOrId: string | number): Promise<EgoTaskSpaceHandle>;
declare function takeOverTaskSpace(nameOrId: string | number): Promise<EgoTaskSpaceHandle>;

interface RpcRequest {
  id: number;
  method: string;
  params?: Record<string, any>;
}

interface SpaceMeta {
  spaceId: number;
  spaceName: string;
  ownership: string;
  profileId?: string;
  profileName?: string;
}

function isFlowUrl(url?: string): boolean {
  if (!url) return false;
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

function isGoogleAuthUrl(url?: string): boolean {
  if (!url) return false;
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

function isUnusableInternalUrl(url?: string): boolean {
  if (!url) return false;
  return url.startsWith("devtools://") || url.startsWith("chrome-extension://");
}

interface PendingBatchEntry {
  addedAt: number;
  finished: boolean;
  attempts: number;
}

interface PendingFileChooserEntry {
  id: string;
  pageLabel: string;
  promise: Promise<EgoFileChooserHandle>;
  chooser?: EgoFileChooserHandle;
  consumed: boolean;
  canceled: boolean;
  settled: boolean;
  rejectedError?: Error;
}

interface PendingDownloadEntry {
  id: string;
  pageLabel: string;
  promise: Promise<EgoDownloadHandle>;
  canceled: boolean;
  settled: boolean;
  rejectedError?: Error;
}

let activeSpace: EgoTaskSpaceHandle | null = null;
let activeSpaceMeta: SpaceMeta | null = null;
const cachedPagesByLabel = new Map<string, EgoPageHandle>();
const networkEnabledTargets = new Set<string>();
const pendingBatchByLabel = new Map<string, Map<string, PendingBatchEntry>>();
const pendingFileChoosers = new Map<string, PendingFileChooserEntry>();
const activeFileChooserByLabel = new Map<string, PendingFileChooserEntry>();
const pendingDownloads = new Map<string, PendingDownloadEntry>();
const activeDownloadByLabel = new Map<string, PendingDownloadEntry>();

async function disposeUnconsumedChooser(entry: PendingFileChooserEntry): Promise<void> {
  if (!entry.chooser || entry.consumed) return;
  entry.consumed = true;
  await entry.chooser.setFiles([]).catch(() => {});
}

async function ensureSpace(params: {
  spaceName: string;
  profile?: string;
  createIfMissing?: boolean;
}): Promise<{
  space: EgoTaskSpaceHandle;
  meta: SpaceMeta;
  created: boolean;
  availableProfiles: EgoProfileInfo[];
}> {
  const spaceName = params.spaceName || "Google Flow";
  const createIfMissing = params.createIfMissing ?? true;
  const availableProfiles = await profiles().catch(() => [] as EgoProfileInfo[]);
  const spaces = await listTaskSpaces();
  const existing = spaces.find((s) => s.name === spaceName);

  if (existing) {
    let handle: EgoTaskSpaceHandle;
    if (existing.ownership === "agent") {
      handle = await useTaskSpace(existing.name);
    } else if (existing.ownership === "agentDelegatedToUser") {
      handle = await takeOverTaskSpace(existing.name);
    } else {
      handle = await claimTaskSpace(existing.name);
    }
    const meta: SpaceMeta = {
      spaceId: handle.spaceId,
      spaceName: handle.name || existing.name,
      ownership: handle.ownership || "agent",
      profileId: existing.profileId,
      profileName: existing.profileName,
    };
    if (!activeSpace || activeSpace.spaceId !== handle.spaceId) {
      cachedPagesByLabel.clear();
    }
    activeSpace = handle;
    activeSpaceMeta = meta;
    return { space: handle, meta, created: false, availableProfiles };
  }

  if (!createIfMissing) {
    throw new Error(
      `Ego TaskSpace "${spaceName}" does not exist yet. Call flow_connect with launch=true first.`,
    );
  }

  let profileId: string | undefined;
  let profileName: string | undefined;
  if (params.profile?.trim()) {
    const needle = params.profile.trim().toLowerCase();
    const matched =
      availableProfiles.find((p) => p.id.toLowerCase() === needle) ||
      availableProfiles.find((p) => p.name.toLowerCase() === needle) ||
      availableProfiles.find((p) => p.name.toLowerCase().includes(needle));
    if (!matched) {
      const choices = availableProfiles.map((p) => `${p.id} (${p.name}${p.isDefault ? ", default" : ""})`).join(", ");
      throw new Error(`Ego profile "${params.profile}" not found. Available profiles: ${choices || "(none)"}`);
    }
    profileId = matched.id;
    profileName = matched.name;
  } else {
    const def = availableProfiles.find((p) => p.isDefault);
    profileId = def?.id;
    profileName = def?.name;
  }

  const handle = await createTaskSpace(spaceName, profileId ? { profileId } : undefined);
  const meta: SpaceMeta = {
    spaceId: handle.spaceId,
    spaceName: handle.name || spaceName,
    ownership: handle.ownership || "agent",
    profileId,
    profileName,
  };
  cachedPagesByLabel.clear();
  activeSpace = handle;
  activeSpaceMeta = meta;
  return { space: handle, meta, created: true, availableProfiles };
}

function requireSpace(): EgoTaskSpaceHandle {
  if (!activeSpace) {
    throw new Error("No active Ego TaskSpace. Call ensureSpace / getFlowTab first.");
  }
  return activeSpace;
}

function getPage(label: string): EgoPageHandle {
  const space = requireSpace();
  const cached = cachedPagesByLabel.get(label);
  if (cached && cached.spaceId === space.spaceId) {
    return cached;
  }
  const page = space.page(label);
  cachedPagesByLabel.set(label, page);
  return page;
}

async function ensureNetworkEnabled(page: EgoPageHandle): Promise<void> {
  const key = page.targetId || `${page.spaceId}:${page.label}`;
  if (networkEnabledTargets.has(key)) return;
  try {
    await page.cdp("Network.enable");
    networkEnabledTargets.add(key);
  } catch {
    // Best-effort; non-fatal if target rejects Network.enable
  }
}

async function handleMethod(method: string, params: Record<string, any> = {}): Promise<unknown> {
  switch (method) {
    case "ping":
      return { ok: true, nodeVersion: process.version };

    case "profiles":
      return await profiles();

    case "listSpaces":
      return await listTaskSpaces();

    case "ensureSpace": {
      const res = await ensureSpace({
        spaceName: params.spaceName,
        profile: params.profile,
        createIfMissing: params.createIfMissing,
      });
      return {
        ...res.meta,
        created: res.created,
        availableProfiles: res.availableProfiles,
      };
    }

    case "handOffSpace": {
      if (!activeSpace) return { handedOff: false };
      await activeSpace.handOff();
      if (activeSpaceMeta) {
        activeSpaceMeta = { ...activeSpaceMeta, ownership: "agentDelegatedToUser" };
      }
      return { handedOff: true, space: activeSpaceMeta };
    }

    case "finishSpace": {
      const requestedName =
        typeof params.spaceName === "string" && params.spaceName.trim()
          ? params.spaceName.trim()
          : activeSpaceMeta?.spaceName;
      const keep: "all" | string[] =
        params.keep === "all" ? "all" : Array.isArray(params.keep) ? params.keep : [];
      const onlyIfAgentOwned = Boolean(params.onlyIfAgentOwned);

      if (!requestedName) {
        return { finished: false, reason: "no_active_space" };
      }

      const spaces = await listTaskSpaces();
      const existing = spaces.find((s) => s.name === requestedName);
      const isTargetingActive = !activeSpaceMeta || activeSpaceMeta.spaceName === requestedName;

      if (!existing) {
        if (isTargetingActive) {
          activeSpace = null;
          activeSpaceMeta = null;
          cachedPagesByLabel.clear();
          networkEnabledTargets.clear();
          pendingBatchByLabel.clear();
        }
        return {
          finished: false,
          reason: "space_not_found",
          spaceName: requestedName,
          keep,
          closed: true,
          ownership: "closed",
        };
      }

      if (onlyIfAgentOwned && existing.ownership !== "agent") {
        if (isTargetingActive) {
          activeSpace = null;
          cachedPagesByLabel.clear();
          activeSpaceMeta = {
            spaceId: existing.id,
            spaceName: existing.name,
            ownership: existing.ownership,
            profileId: existing.profileId,
            profileName: existing.profileName,
          };
        }
        return {
          finished: false,
          reason: "not_agent_owned",
          spaceName: existing.name,
          spaceId: existing.id,
          keep,
          closed: false,
          ownership: existing.ownership,
        };
      }

      if (keep === "all" && existing.ownership === "user") {
        if (isTargetingActive) {
          activeSpace = null;
          cachedPagesByLabel.clear();
          activeSpaceMeta = {
            spaceId: existing.id,
            spaceName: existing.name,
            ownership: existing.ownership,
            profileId: existing.profileId,
            profileName: existing.profileName,
          };
        }
        return {
          finished: false,
          reason: "already_user_owned",
          spaceName: existing.name,
          spaceId: existing.id,
          keep,
          closed: false,
          ownership: existing.ownership,
        };
      }

      let handle: EgoTaskSpaceHandle;
      if (activeSpace && activeSpaceMeta?.spaceName === existing.name && existing.ownership === "agent") {
        handle = activeSpace;
      } else if (existing.ownership === "agent") {
        handle = await useTaskSpace(existing.name);
      } else if (existing.ownership === "agentDelegatedToUser") {
        handle = await takeOverTaskSpace(existing.name);
      } else {
        handle = await claimTaskSpace(existing.name);
      }

      await handle.finish({ keep });

      if (isTargetingActive) {
        activeSpace = null;
        activeSpaceMeta = null;
        cachedPagesByLabel.clear();
        networkEnabledTargets.clear();
        pendingBatchByLabel.clear();
      }

      const after = (await listTaskSpaces().catch(() => [])).find((s) => s.name === existing.name);
      return {
        finished: true,
        spaceName: existing.name,
        spaceId: existing.id,
        keep,
        closed: !after,
        ownership: after?.ownership ?? "closed",
      };
    }

    case "getFlowTab": {
      const ensured = await ensureSpace({
        spaceName: params.spaceName,
        profile: params.profile,
        createIfMissing: params.createIfMissing ?? true,
      });
      const space = ensured.space;
      const flowUrl = String(params.flowUrl || "https://flow.google.com/");
      const navigate = params.navigate ?? true;

      const tabs = await space.tabs();
      const labeledTabs = tabs.filter((t) => Boolean(t.label && t.page));

      let chosen =
        labeledTabs.find((t) => isFlowUrl(t.url)) ||
        labeledTabs.find((t) => isGoogleAuthUrl(t.url)) ||
        labeledTabs.find((t) => !isUnusableInternalUrl(t.url));

      let page: EgoPageHandle;
      if (chosen) {
        const cached = chosen.label ? cachedPagesByLabel.get(chosen.label) : undefined;
        page = cached && cached.spaceId === space.spaceId ? cached : chosen.page;
      } else {
        page = await space.newPage();
      }
      if (page.label) {
        cachedPagesByLabel.set(page.label, page);
      }

      await ensureNetworkEnabled(page);

      let currentUrl = await page.url().catch(() => chosen?.url || "");
      if (navigate && !isFlowUrl(currentUrl) && !isGoogleAuthUrl(currentUrl)) {
        await page.goto(flowUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
        currentUrl = await page.url().catch(() => flowUrl);
      }

      const title = await page.title().catch(() => "");
      return {
        label: page.label,
        targetId: page.targetId,
        openedBy: page.openedBy,
        url: currentUrl,
        title,
        space: ensured.meta,
        createdSpace: ensured.created,
        availableProfiles: ensured.availableProfiles,
      };
    }

    case "page.url": {
      const page = getPage(params.pageLabel);
      return { url: await page.url() };
    }

    case "page.title": {
      const page = getPage(params.pageLabel);
      return { title: await page.title() };
    }

    case "page.info": {
      const page = getPage(params.pageLabel);
      return await page.info();
    }

    case "page.goto": {
      const page = getPage(params.pageLabel);
      await ensureNetworkEnabled(page);
      await page.goto(params.url, {
        waitUntil: params.waitUntil || "domcontentloaded",
        timeout: params.timeout ?? 45_000,
      });
      return { url: await page.url() };
    }

    case "page.reload": {
      const page = getPage(params.pageLabel);
      await ensureNetworkEnabled(page);
      await page.reload({
        waitUntil: params.waitUntil || "domcontentloaded",
        timeout: params.timeout ?? 45_000,
      });
      return { url: await page.url() };
    }

    case "page.waitForTimeout": {
      const page = getPage(params.pageLabel);
      await page.waitForTimeout(Number(params.timeout) || 0);
      return { url: await page.url().catch(() => undefined) };
    }

    case "page.evaluate": {
      const page = getPage(params.pageLabel);
      const fnSource = String(params.fnSource || "").trim();
      let value: unknown;
      if (params.isFunction) {
        // Compiled inside Node.js (NOT inside browser page), so page CSP never blocks it.
        const compiled = new Function(`return (${fnSource})`)();
        value = params.hasArg ? await page.evaluate(compiled, params.arg) : await page.evaluate(compiled);
      } else {
        value = await page.evaluate(fnSource);
      }
      return { value };
    }

    case "page.screenshot": {
      const page = getPage(params.pageLabel);
      const savedPath = await page.screenshot({
        path: params.path,
        fullPage: Boolean(params.fullPage),
      });
      return { path: savedPath || params.path };
    }

    case "page.cdp": {
      const page = getPage(params.pageLabel);
      return await page.cdp(
        params.method,
        params.cdpParams,
        params.timeout ? { timeout: params.timeout } : undefined,
      );
    }

    case "task.cdp": {
      const space = requireSpace();
      return await space.cdp(
        params.method,
        params.cdpParams,
        params.timeout ? { timeout: params.timeout } : undefined,
      );
    }

    case "page.drainBatchExecute": {
      const label = String(params.pageLabel);
      const page = getPage(label);
      await ensureNetworkEnabled(page);
      const events = await page.events().catch(() => []);
      let pending = pendingBatchByLabel.get(label);
      if (!pending) {
        pending = new Map<string, PendingBatchEntry>();
        pendingBatchByLabel.set(label, pending);
      }

      const now = Date.now();
      for (const ev of events) {
        if (ev.method === "Network.responseReceived") {
          const resp = ev.params?.response as { url?: string; status?: number } | undefined;
          const reqId = ev.params?.requestId as string | undefined;
          if (reqId && resp?.url?.includes("/batchexecute") && resp.status === 200) {
            if (!pending.has(reqId)) {
              pending.set(reqId, { addedAt: now, finished: false, attempts: 0 });
            }
          }
        } else if (ev.method === "Network.loadingFinished") {
          const reqId = ev.params?.requestId as string | undefined;
          const entry = reqId ? pending.get(reqId) : undefined;
          if (entry) {
            entry.finished = true;
          }
        } else if (ev.method === "Network.loadingFailed") {
          const reqId = ev.params?.requestId as string | undefined;
          if (reqId) pending.delete(reqId);
        }
      }

      const readyIds: string[] = [];
      for (const [reqId, entry] of pending.entries()) {
        if (now - entry.addedAt > 15_000) {
          pending.delete(reqId);
          continue;
        }
        // Only query body once Chromium signaled loadingFinished, or after a brief grace period
        // in case loadingFinished arrived before/without tracking.
        if (entry.finished || now - entry.addedAt >= 1200) {
          readyIds.push(reqId);
        }
      }

      const texts: string[] = [];
      for (const reqId of readyIds) {
        const entry = pending.get(reqId);
        if (!entry) continue;
        entry.attempts += 1;
        try {
          const bodyResp = (await page.cdp("Network.getResponseBody", { requestId: reqId }, { timeout: 1500 })) as
            | { body?: string; base64Encoded?: boolean }
            | undefined;
          if (bodyResp?.body) {
            const text = bodyResp.base64Encoded
              ? Buffer.from(bodyResp.body, "base64").toString("utf8")
              : bodyResp.body;
            texts.push(text);
          }
          pending.delete(reqId);
        } catch {
          // If loading already finished, Chromium has already evicted or has no body for this request.
          // Otherwise allow at most 2 attempts before dropping to avoid repeated CDP timeout stalls.
          if (entry.finished || entry.attempts >= 2 || Date.now() - entry.addedAt > 15_000) {
            pending.delete(reqId);
          }
        }
      }

      return { texts };
    }

    case "page.mouse.click": {
      const page = getPage(params.pageLabel);
      await page.mouse.click(params.x, params.y, params.options);
      return { url: await page.url().catch(() => undefined) };
    }

    case "page.mouse.move": {
      const page = getPage(params.pageLabel);
      await page.mouse.move(params.x, params.y, params.options);
      return { ok: true };
    }

    case "page.mouse.down": {
      const page = getPage(params.pageLabel);
      await page.mouse.down(params.options);
      return { ok: true };
    }

    case "page.mouse.up": {
      const page = getPage(params.pageLabel);
      await page.mouse.up(params.options);
      return { url: await page.url().catch(() => undefined) };
    }

    case "page.mouse.wheel": {
      const page = getPage(params.pageLabel);
      await page.mouse.wheel(params.deltaX, params.deltaY, params.options);
      return { ok: true };
    }

    case "page.keyboard.down": {
      const page = getPage(params.pageLabel);
      await page.keyboard.down(params.key);
      return { ok: true };
    }

    case "page.keyboard.up": {
      const page = getPage(params.pageLabel);
      await page.keyboard.up(params.key);
      return { ok: true };
    }

    case "page.keyboard.press": {
      const page = getPage(params.pageLabel);
      await page.keyboard.press(params.key, params.options);
      return { url: await page.url().catch(() => undefined) };
    }

    case "page.keyboard.type": {
      const page = getPage(params.pageLabel);
      await page.keyboard.type(params.text, params.options);
      return { ok: true };
    }

    case "page.keyboard.insertText": {
      const page = getPage(params.pageLabel);
      await page.keyboard.insertText(params.text);
      return { ok: true };
    }

    case "fileChooser.arm": {
      const pageLabel = String(params.pageLabel);
      const page = getPage(pageLabel);
      const existing = activeFileChooserByLabel.get(pageLabel);
      if (existing) {
        if (existing.chooser && !existing.consumed) {
          await disposeUnconsumedChooser(existing);
          pendingFileChoosers.delete(existing.id);
          if (activeFileChooserByLabel.get(pageLabel) === existing) {
            activeFileChooserByLabel.delete(pageLabel);
          }
        } else if (!existing.settled) {
          const err = new Error("this Page is already waiting for a file chooser") as Error & { code?: string };
          err.code = "EGO_FILE_CHOOSER_LOCKED";
          throw err;
        } else {
          activeFileChooserByLabel.delete(pageLabel);
        }
      }

      const id = crypto.randomBytes(8).toString("hex");
      const timeout = Number(params.timeout) || 10_000;
      let promise: Promise<EgoFileChooserHandle>;
      try {
        promise = page.waitForFileChooser({ timeout });
      } catch (rawErr) {
        const err = (rawErr instanceof Error ? rawErr : new Error(String(rawErr))) as Error & { code?: string };
        if (/already waiting for a file chooser/i.test(err.message)) {
          err.code = "EGO_FILE_CHOOSER_LOCKED";
        }
        throw err;
      }

      const entry: PendingFileChooserEntry = {
        id,
        pageLabel,
        promise,
        consumed: false,
        canceled: false,
        settled: false,
      };
      pendingFileChoosers.set(id, entry);
      activeFileChooserByLabel.set(pageLabel, entry);

      promise.then(
        async (chooser) => {
          entry.settled = true;
          entry.chooser = chooser;
          if (entry.canceled) {
            await disposeUnconsumedChooser(entry);
            pendingFileChoosers.delete(id);
            if (activeFileChooserByLabel.get(pageLabel) === entry) {
              activeFileChooserByLabel.delete(pageLabel);
            }
          }
        },
        (rawErr) => {
          entry.settled = true;
          entry.rejectedError = rawErr instanceof Error ? rawErr : new Error(String(rawErr));
          if (activeFileChooserByLabel.get(pageLabel) === entry) {
            activeFileChooserByLabel.delete(pageLabel);
          }
          if (entry.canceled) {
            pendingFileChoosers.delete(id);
          }
        },
      );

      // Yield briefly so Ego's async pending.arm (Page.setInterceptFileChooserDialog) finishes before host clicks
      await new Promise((r) => setTimeout(r, 80));
      if (entry.rejectedError) {
        pendingFileChoosers.delete(id);
        if (activeFileChooserByLabel.get(pageLabel) === entry) {
          activeFileChooserByLabel.delete(pageLabel);
        }
        const err = entry.rejectedError as Error & { code?: string };
        if (/already waiting for a file chooser/i.test(err.message)) {
          err.code = "EGO_FILE_CHOOSER_LOCKED";
        }
        throw err;
      }
      return { id };
    }

    case "fileChooser.wait": {
      const id = String(params.id);
      const entry = pendingFileChoosers.get(id);
      if (!entry) throw new Error(`FileChooser handle "${id}" not found.`);
      try {
        entry.chooser = await entry.promise;
        return { id };
      } catch (err) {
        pendingFileChoosers.delete(id);
        if (activeFileChooserByLabel.get(entry.pageLabel) === entry) {
          activeFileChooserByLabel.delete(entry.pageLabel);
        }
        throw err;
      }
    }

    case "fileChooser.setFiles": {
      const id = String(params.id);
      const entry = pendingFileChoosers.get(id);
      if (!entry?.chooser) throw new Error(`FileChooser "${id}" is not ready.`);
      entry.consumed = true;
      try {
        await entry.chooser.setFiles(params.files);
        return { ok: true };
      } finally {
        pendingFileChoosers.delete(id);
        if (activeFileChooserByLabel.get(entry.pageLabel) === entry) {
          activeFileChooserByLabel.delete(entry.pageLabel);
        }
      }
    }

    case "fileChooser.cancel": {
      const id = String(params.id);
      const entry = pendingFileChoosers.get(id);
      if (!entry) return { ok: true, stillPending: false };
      entry.canceled = true;
      pendingFileChoosers.delete(id);
      if (entry.chooser && !entry.consumed) {
        await disposeUnconsumedChooser(entry);
        if (activeFileChooserByLabel.get(entry.pageLabel) === entry) {
          activeFileChooserByLabel.delete(entry.pageLabel);
        }
        return { ok: true, stillPending: false };
      }
      if (entry.settled && activeFileChooserByLabel.get(entry.pageLabel) === entry) {
        activeFileChooserByLabel.delete(entry.pageLabel);
      }
      return { ok: true, stillPending: !entry.settled };
    }

    case "download.arm": {
      const pageLabel = String(params.pageLabel);
      const page = getPage(pageLabel);
      const existing = activeDownloadByLabel.get(pageLabel);
      if (existing && !existing.settled) {
        const err = new Error("this Page already has an active download wait") as Error & { code?: string };
        err.code = "EGO_ACTIVE_DOWNLOAD_LOCK";
        throw err;
      }

      const id = crypto.randomBytes(8).toString("hex");
      const timeout = Number(params.timeout) || 120_000;
      let promise: Promise<EgoDownloadHandle>;
      try {
        promise = page.waitForEvent("download", { timeout });
      } catch (rawErr) {
        const err = (rawErr instanceof Error ? rawErr : new Error(String(rawErr))) as Error & { code?: string };
        if (/already has an active download wait/i.test(err.message)) {
          err.code = "EGO_ACTIVE_DOWNLOAD_LOCK";
        }
        throw err;
      }

      const entry: PendingDownloadEntry = {
        id,
        pageLabel,
        promise,
        canceled: false,
        settled: false,
      };
      pendingDownloads.set(id, entry);
      activeDownloadByLabel.set(pageLabel, entry);

      promise.then(
        async (dl) => {
          entry.settled = true;
          if (activeDownloadByLabel.get(pageLabel) === entry) {
            activeDownloadByLabel.delete(pageLabel);
          }
          if (entry.canceled) {
            pendingDownloads.delete(id);
            await dl.cancel().catch(() => {});
            await dl.delete().catch(() => {});
          }
        },
        (rawErr) => {
          entry.settled = true;
          entry.rejectedError = rawErr instanceof Error ? rawErr : new Error(String(rawErr));
          if (activeDownloadByLabel.get(pageLabel) === entry) {
            activeDownloadByLabel.delete(pageLabel);
          }
          if (entry.canceled) {
            pendingDownloads.delete(id);
          }
        },
      );

      await new Promise((r) => setTimeout(r, 50));
      if (entry.rejectedError) {
        pendingDownloads.delete(id);
        if (activeDownloadByLabel.get(pageLabel) === entry) {
          activeDownloadByLabel.delete(pageLabel);
        }
        const err = entry.rejectedError as Error & { code?: string };
        if (/already has an active download wait/i.test(err.message)) {
          err.code = "EGO_ACTIVE_DOWNLOAD_LOCK";
        }
        throw err;
      }
      return { id };
    }

    case "download.complete": {
      const id = String(params.id);
      const entry = pendingDownloads.get(id);
      if (!entry) throw new Error(`Download handle "${id}" not found.`);
      try {
        const waitStartedAt = Date.now();
        const dl = await entry.promise;
        const waitDownloadEventMs = Date.now() - waitStartedAt;
        const preFailure = await dl.failure().catch(() => null);
        if (preFailure) {
          await dl.delete().catch(() => {});
          throw new Error(`Ego download failed/blocked: ${preFailure}`);
        }
        const suggestedFilename = dl.suggestedFilename() || "";
        const url = dl.url() || "";
        const targetDir = path.resolve(String(params.targetDir));
        fs.mkdirSync(targetDir, { recursive: true });
        const finalPath = params.outputPath
          ? path.resolve(String(params.outputPath))
          : resolveUniqueFilePath(targetDir, suggestedFilename || `flow-download-${Date.now()}`);
        fs.mkdirSync(path.dirname(finalPath), { recursive: true });
        const saveStartedAt = Date.now();
        try {
          await dl.saveAs(finalPath);
        } catch (saveErr) {
          const failure = await dl.failure().catch(() => null);
          await dl.delete().catch(() => {});
          if (failure) {
            throw new Error(`Ego download failed/blocked (${failure}): ${saveErr instanceof Error ? saveErr.message : String(saveErr)}`);
          }
          throw saveErr;
        }
        const saveFileMs = Date.now() - saveStartedAt;
        const failure = await dl.failure().catch(() => null);
        if (failure) {
          throw new Error(`Ego download failed/blocked: ${failure}`);
        }
        if (!fs.existsSync(finalPath)) {
          throw new Error(`Ego reported download complete, but file not found at ${finalPath}`);
        }
        const stat = fs.statSync(finalPath);
        return {
          filePath: finalPath,
          filename: path.basename(finalPath),
          bytes: stat.size,
          suggestedFilename,
          url,
          timings: {
            waitDownloadEventMs,
            saveFileMs,
          },
        };
      } finally {
        pendingDownloads.delete(id);
        if (entry.settled && activeDownloadByLabel.get(entry.pageLabel) === entry) {
          activeDownloadByLabel.delete(entry.pageLabel);
        }
      }
    }

    case "download.cancel": {
      const id = String(params.id);
      const entry = pendingDownloads.get(id);
      if (!entry) return { ok: true, stillPending: false };
      entry.canceled = true;
      pendingDownloads.delete(id);
      if (entry.settled && activeDownloadByLabel.get(entry.pageLabel) === entry) {
        activeDownloadByLabel.delete(entry.pageLabel);
      }
      return { ok: true, stillPending: !entry.settled };
    }

    default:
      throw new Error(`Unknown Ego worker method: ${method}`);
  }
}

async function startWorker(): Promise<void> {
  const bootstrap = (globalThis as Record<string, unknown>).__FLOW_EGO_BOOTSTRAP__ as
    | { port?: number; token?: string }
    | undefined;
  if (!bootstrap?.port || !bootstrap?.token) {
    throw new Error("Missing __FLOW_EGO_BOOTSTRAP__ { port, token }.");
  }

  const socket = net.createConnection(bootstrap.port, "127.0.0.1");
  socket.setNoDelay(true);

  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });

  const send = (payload: unknown) => {
    if (!socket.destroyed && socket.writable) {
      socket.write(`${JSON.stringify(payload)}\n`);
    }
  };

  send({ type: "auth", token: bootstrap.token });

  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let req: RpcRequest;
      try {
        req = JSON.parse(line) as RpcRequest;
      } catch {
        continue;
      }
      handleMethod(req.method, req.params)
        .then((result) => send({ id: req.id, ok: true, result }))
        .catch((err) => {
          const error = err instanceof Error ? err : new Error(String(err));
          const code = (err as { code?: string })?.code;
          send({ id: req.id, ok: false, error: error.message, code });
        });
    }
  });

  const shutdown = () => {
    process.exit(0);
  };
  socket.on("close", shutdown);
  socket.on("end", shutdown);
  socket.on("error", shutdown);
}

startWorker().catch((err) => {
  process.stderr.write(`[ego-worker] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

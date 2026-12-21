import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { FlowBrowserManager } from "../dist/browser.js";
import { detectBrowserPath, inferBrowserLabel, loadConfig } from "../dist/config.js";
import { buildAssetBaseline, FlowClient } from "../dist/flow-client.js";
import {
  createEmptyProjectQueueState,
  readProjectQueueState,
  registerJobInProjectQueue,
  writeProjectQueueState,
} from "../dist/job-queue.js";

const projectId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const projectUrl = "https://flow.google.com/project/" + projectId;
const tile = (i, isGenerating = false) => ({
  index: i,
  type: "image",
  title: "fixture-" + i,
  mediaId: "asset-" + i,
  isGenerating,
});

function fixture(t, extraConfig = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "flow-stability-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const config = {
    ...loadConfig(),
    jobsDir: path.join(temp, "jobs"),
    downloadDir: path.join(temp, "download"),
    sharedLockEnabled: false,
    sharedLockPath: path.join(temp, "fixture.lock"),
    ...extraConfig,
  };
  const browser = new FlowBrowserManager(config);
  const client = new FlowClient(browser);
  browser.getFlowPage = async () => ({ url: () => projectUrl, waitForTimeout: async () => {}, evaluate: async () => true });
  browser.inspectHealth = async () => ({ state: "ready", loggedIn: true, url: projectUrl, title: "Fixture" });
  client.readRecentErrorToastInternal = async () => undefined;
  client.readAssetsInternal = async () => [tile(0)];
  const opts = {
    projectId,
    projectUrl,
    expectedType: "image",
    expectedCount: 4,
    baseline: buildAssetBaseline([], "image"),
    pollIntervalSeconds: 1,
    timeoutSeconds: 10,
    trackedMediaIds: [tile(0).mediaId],
  };
  return { temp, browser, client, opts, config };
}

test("config auto-detection prioritizes Chrome then Edge and respects explicit overrides", () => {
  const winChrome = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  const winEdge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  const baseOpts = {
    platform: "win32",
    homedir: "C:\\Users\\Test",
    env: {
      PROGRAMFILES: "C:\\Program Files",
      "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
      LOCALAPPDATA: "C:\\Users\\Test\\AppData\\Local",
    },
    existsSync: (p) => p === winChrome || p === winEdge,
  };

  assert.equal(detectBrowserPath(baseOpts), winChrome);
  const cfg = loadConfig(baseOpts);
  assert.equal(cfg.browserPath, winChrome);
  assert.equal(cfg.chromePath, winChrome);
  assert.match(cfg.sharedLockPath, /flow-cdp-9333\.lock$/);
  assert.equal(inferBrowserLabel(winChrome), "Google Chrome (CDP)");
  assert.equal(inferBrowserLabel(winEdge), "Microsoft Edge (CDP)");

  const edgeOnly = loadConfig({ ...baseOpts, existsSync: (p) => p === winEdge });
  assert.equal(edgeOnly.browserPath, winEdge);

  const customOverride = loadConfig({
    ...baseOpts,
    env: { ...baseOpts.env, FLOW_BROWSER_PATH: winEdge },
  });
  assert.equal(customOverride.browserPath, winEdge);

  assert.throws(
    () => loadConfig({ ...baseOpts, existsSync: () => false }),
    /Could not find Chrome or Edge executable/,
  );
});

test("one of four is explicitly partial, is claimed once, and preserves the downloaded output", async (t) => {
  const { client, opts, config } = fixture(t);
  const { state, job } = registerJobInProjectQueue(createEmptyProjectQueueState(projectId), {
    jobId: "partial-fixture",
    expectedType: "image",
    expectedCount: 4,
    beforeAssets: [],
  });
  job.trackedMediaIds = opts.trackedMediaIds;
  writeProjectQueueState(config.jobsDir, state);
  client.downloadAssetInternal = async (_page, options) => {
    fs.mkdirSync(options.outputDir, { recursive: true });
    const filePath = path.join(options.outputDir, "asset-0.png");
    fs.writeFileSync(filePath, "fixture");
    return { filePath, filename: "asset-0.png", bytes: 7, suggestedFilename: "asset-0.png", url: "blob:fixture" };
  };
  const results = await client.watchGenerationJob({ ...opts, jobId: job.jobId, outputDir: config.downloadDir });
  assert.equal(results.completed, false);
  assert.equal(results.status, "partial");
  assert.deepEqual([results.expectedCount, results.generatedCount, results.localAvailableCount], [4, 1, 1]);
  assert.equal(results.downloads.length, 1);
  assert.equal(fs.readFileSync(results.downloads[0].filePath, "utf8"), "fixture");
  assert.match(results.warning, /do not resubmit/i);
  assert.equal(readProjectQueueState(config.jobsDir, projectId).jobs[0].status, "partial");
  assert.deepEqual(readProjectQueueState(config.jobsDir, projectId).jobs[0].claimedMediaIds, ["asset-0"]);
});

test("full generation and verified deduplicated files are success; a missing local file is not", async (t) => {
  const { client, opts, config } = fixture(t);
  client.readAssetsInternal = async () => [0, 1, 2, 3].map((i) => tile(i));
  const full = { ...opts, trackedMediaIds: [0, 1, 2, 3].map((i) => tile(i).mediaId) };
  const outputs = await client.watchGenerationJob(full);
  assert.deepEqual([outputs.completed, outputs.expectedCount, outputs.generatedCount, outputs.localAvailableCount], [true, 4, 4, 0]);
  const downloadOpts = { ...opts, expectedCount: 1, outputDir: config.downloadDir };
  let calls = 0;
  client.downloadAssetInternal = async (_page, options) => {
    calls += 1;
    fs.mkdirSync(options.outputDir, { recursive: true });
    const filePath = path.join(options.outputDir, "asset-0.png");
    if (calls === 1) fs.writeFileSync(filePath, "fixture");
    return { filePath, filename: "asset-0.png", bytes: 7, suggestedFilename: "asset-0.png", url: "blob:fixture" };
  };
  const first = await client.watchGenerationJob(downloadOpts);
  assert.equal(first.completed, true);
  const second = await client.watchGenerationJob(downloadOpts);
  assert.deepEqual(
    [second.completed, second.localAvailableCount, second.downloads.length, second.skippedDuplicates.length],
    [true, 1, 0, 1],
  );
  assert.equal(calls, 1);
  fs.writeFileSync(first.downloads[0].filePath, "bad");
  const broken = await client.watchGenerationJob(downloadOpts);
  assert.deepEqual([broken.completed, broken.status, broken.localAvailableCount], [false, "partial", 0]);
  assert.equal(calls, 2, "invalid ledger references need a real re-download, not a success");
});

test("loading, a stuck browser read, and a queued browser lock respect generation timeout", async (t) => {
  const { browser, client, opts } = fixture(t);
  const startedAt = performance.now();
  browser.inspectHealth = async () => ({ state: "loading", loggedIn: false, url: projectUrl, title: "" });
  const deadline = { ...opts, timeoutSeconds: 0.06 };
  const loading = await client.watchGenerationJob(deadline);
  assert.equal(loading.status, "timeout");
  assert.ok(performance.now() - startedAt < 700);
  browser.inspectHealth = async () => new Promise(() => {});
  const stuck = await client.watchGenerationJob(deadline);
  assert.equal(stuck.status, "timeout");
  let releaseHeld;
  const held = browser.withLock(
    () =>
      new Promise((resolve) => {
        releaseHeld = resolve;
      }),
  );
  await delay(10);
  let pageCalls = 0;
  browser.getFlowPage = async () => {
    pageCalls += 1;
    throw new Error("late call");
  };
  const queued = await client.watchGenerationJob(deadline);
  assert.equal(queued.status, "timeout");
  releaseHeld();
  await held;
  await delay(30);
  assert.equal(pageCalls, 0, "expired queued work must never enter the browser callback");
});

test("timeout retains an observed partial output, without initiating late downloads", async (t) => {
  const { browser, client, opts } = fixture(t);
  let ticks = 0;
  browser.inspectHealth = async () => {
    if (++ticks > 1) return new Promise(() => {});
    return { state: "ready", loggedIn: true, url: projectUrl, title: "Fixture" };
  };
  client.readAssetsInternal = async () => [tile(0), tile(1, true)];
  const result = await client.watchGenerationJob({
    ...opts,
    trackedMediaIds: ["asset-0", "asset-1"],
    timeoutSeconds: 1.2,
    autoDownload: true,
  });
  assert.deepEqual([result.status, result.completed, result.generatedCount, result.localAvailableCount], ["timeout", false, 1, 0]);
  assert.equal(result.newAssets[0].mediaId, "asset-0");
  assert.deepEqual(result.downloads, []);
});

test("watch-job CLI reports nonzero for partial while preserving the job snapshot and supports full success", async (t) => {
  const { temp, config } = fixture(t);
  const preload = path.join(temp, "fake-flow.mjs");
  const browserUrl = new URL("../dist/browser.js", import.meta.url).href;
  const clientUrl = new URL("../dist/flow-client.js", import.meta.url).href;
  fs.writeFileSync(
    preload,
    [
      "import { FlowBrowserManager } from " + JSON.stringify(browserUrl) + ";",
      "import { FlowClient } from " + JSON.stringify(clientUrl) + ";",
      "const url = " + JSON.stringify(projectUrl) + ";",
      "FlowBrowserManager.prototype.getFlowPage = async () => ({ url: () => url, waitForTimeout: async () => {}, evaluate: async () => true });",
      "FlowBrowserManager.prototype.inspectHealth = async () => ({ state: 'ready', loggedIn: true, url, title: 'Fake Flow' });",
      "FlowClient.prototype.readRecentErrorToastInternal = async () => undefined;",
      "FlowClient.prototype.readAssetsInternal = async () => [{ index: 0, type: 'image', title: 'fixture', mediaId: 'asset-0', isGenerating: false }];",
    ].join("\n"),
  );
  const env = { ...process.env, FLOW_DATA_DIR: temp, FLOW_JOBS_DIR: config.jobsDir };
  for (const expectedCount of [4, 1]) {
    const jobFile = path.join(temp, "job-" + expectedCount + ".json");
    fs.writeFileSync(
      jobFile,
      JSON.stringify({
        status: "pending",
        jobId: "job-" + expectedCount,
        projectId,
        projectUrl,
        expectedType: "image",
        expectedCount,
        baseline: buildAssetBaseline([], "image"),
        trackedMediaIds: ["asset-0"],
        timeoutSeconds: 5,
      }),
    );
    const child = spawn(
      process.execPath,
      [
        "--import",
        pathToFileURL(preload).href,
        fileURLToPath(new URL("../dist/scripts/watch-job.js", import.meta.url)),
        "--quiet",
        "--interval",
        "1",
        "--job",
        jobFile,
      ],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    t.after(() => {
      if (child.exitCode === null) child.kill();
    });
    let output = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (s) => {
      output += s;
    });
    child.stderr.setEncoding("utf8").on("data", (s) => {
      stderr += s;
    });
    const code = await new Promise((resolve, reject) => {
      child.once("close", resolve);
      child.once("error", reject);
    });
    assert.equal(code, expectedCount === 4 ? 1 : 0, stderr || output);
    const json = JSON.parse(output);
    const saved = JSON.parse(fs.readFileSync(jobFile, "utf8"));
    assert.equal(json.status, expectedCount === 4 ? "partial" : "completed");
    assert.deepEqual([json.expectedCount, json.generatedCount, json.localAvailableCount], [expectedCount, 1, 0]);
    assert.deepEqual(
      [saved.status, saved.watchedExpectedCount, saved.generatedCount, saved.localAvailableCount],
      [json.status, expectedCount, 1, 0],
    );
    assert.equal(saved.newAssets[0].mediaId, "asset-0");
  }
});

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { FlowBrowserManager } from "../dist/browser.js";
import { loadConfig } from "../dist/config.js";
import { resolveUniqueFilePath, sanitizeDownloadFilename } from "../dist/filename.js";
import { FlowClient } from "../dist/flow-client.js";
import {
  buildAssetBaselineSnapshot,
  createEmptyProjectQueueState,
  markJobClaimedInProjectQueue,
  registerJobInProjectQueue,
  resolveJobAssetsFromQueue,
  writeProjectQueueState,
} from "../dist/job-queue.js";

test("sanitizeDownloadFilename strips truncation ellipses and illegal chars while preserving CJK and extensions", () => {
  assert.equal(
    sanitizeDownloadFilename("Monochromatic_luxury_app_icon_de…_0f32949d.jpg"),
    "Monochromatic_luxury_app_icon_de_0f32949d.jpg",
  );
  assert.equal(
    sanitizeDownloadFilename("Flocked_snowman_figurine_studio_…_6d2a15e2.jpg"),
    "Flocked_snowman_figurine_studio_6d2a15e2.jpg",
  );
  assert.equal(
    sanitizeDownloadFilename("日出时分_蓝色小渔船…_1234abcd.jpg"),
    "日出时分_蓝色小渔船_1234abcd.jpg",
  );
  assert.equal(sanitizeDownloadFilename("foo...bar.png"), "foo_bar.png");
  assert.equal(sanitizeDownloadFilename("ego-test-sample.txt"), "ego-test-sample.txt");
  assert.equal(sanitizeDownloadFilename("a<>:\"/\\|?*\u200Bb.webp"), "a_b.webp");
  assert.equal(sanitizeDownloadFilename("CON.jpg"), "CON_asset.jpg");
  assert.match(sanitizeDownloadFilename("…....jpg"), /^flow-asset-\d+\.jpg$/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-sanitize-test-"));
  try {
    const p1 = resolveUniqueFilePath(tmpDir, "App_icon_de…_abc.jpg");
    assert.equal(path.basename(p1), "App_icon_de_abc.jpg");
    fs.writeFileSync(p1, "x");
    const p2 = resolveUniqueFilePath(tmpDir, "App_icon_de…_abc.jpg");
    assert.equal(path.basename(p2), "App_icon_de_abc_1.jpg");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("downloadAssetWithMetaInternal retries transient timeouts, records timings, and fails fast on disabled qualities", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-retry-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const cfg = { ...loadConfig(), sharedLockEnabled: false, jobsDir: tmpDir, downloadDir: tmpDir };
  const manager = new FlowBrowserManager(cfg, { enableIdleTimer: false });
  const client = new FlowClient(manager);

  const waits = [];
  const fakePage = {
    waitForTimeout: async (ms) => {
      waits.push(ms);
    },
  };
  manager.dismissOverlays = async () => {};

  const fakeAsset = {
    index: 0,
    type: "image",
    title: "Test Icon",
    mediaId: "2c5ee7be-e974-4daf-80ae-725eb647486a",
    isGenerating: false,
  };

  let openCalls = 0;
  client.openTileDownloadMenuInternal = async () => {
    openCalls += 1;
    return { asset: fakeAsset, dlMenuItem: {} };
  };

  // 1. Transient timeout on attempt 1 -> automatic retry succeeds on attempt 2
  let dlCalls = 0;
  client.downloadFromOpenMenuInternal = async () => {
    dlCalls += 1;
    if (dlCalls === 1) {
      throw new Error('page.waitForEvent("download") timed out after 60000ms');
    }
    return {
      filePath: path.join(tmpDir, "icon.jpg"),
      filename: "icon.jpg",
      bytes: 1234,
      suggestedFilename: "icon.jpg",
      url: "blob:https://flow.google.com/ok",
      timings: { triggerMenuMs: 120, waitDownloadEventMs: 1500, saveFileMs: 40 },
    };
  };

  const okRes = await client.downloadAssetWithMetaInternal(fakePage, {
    mediaId: fakeAsset.mediaId,
    maxRetries: 2,
  });
  assert.equal(openCalls, 2);
  assert.equal(dlCalls, 2);
  assert.equal(okRes.dl.timings.attempts, 2);
  assert.equal(okRes.dl.timings.waitDownloadEventMs, 1500);
  assert.equal(typeof okRes.dl.timings.openMenuMs, "number");
  assert.equal(typeof okRes.dl.timings.totalMs, "number");
  assert.deepEqual(waits, [1200]);

  // 2. Permanent disabled-quality error fails fast on attempt 1 without retrying
  openCalls = 0;
  dlCalls = 0;
  waits.length = 0;
  client.downloadFromOpenMenuInternal = async () => {
    dlCalls += 1;
    throw new Error('Download quality "4k" ("4K") is disabled / requires plan upgrade in Google Flow.');
  };

  await assert.rejects(
    client.downloadAssetWithMetaInternal(fakePage, { mediaId: fakeAsset.mediaId, quality: "4k", maxRetries: 2 }),
    /requires plan upgrade/,
  );
  assert.equal(openCalls, 1);
  assert.equal(dlCalls, 1);
  assert.deepEqual(waits, []);
});

test("locateAssetTileInternal does not trigger video mediaId reload when downloading images", async () => {
  const cfg = { ...loadConfig(), sharedLockEnabled: false };
  const manager = new FlowBrowserManager(cfg, { enableIdleTimer: false });
  const client = new FlowClient(manager);

  const readCalls = [];
  client.readAssetsInternal = async (_page, opts) => {
    readCalls.push(opts?.resolveVideoMediaIds ?? true);
    return [
      { index: 0, type: "image", title: "My Image", mediaId: "img-111", isGenerating: false },
      { index: 1, type: "video", title: "Unresolved Video", thumbnailUrl: "https://flow.google.com/asb/tok1", isGenerating: false },
    ];
  };

  const fakePage = {
    locator: () => ({ nth: (idx) => ({ idx }) }),
  };

  const found = await client.locateAssetTileInternal(fakePage, { type: "image", mediaId: "img-111" });
  assert.equal(found.asset.mediaId, "img-111");
  assert.deepEqual(readCalls, [false]);
});

test("concurrent wave slot claiming handles out-of-order completion, mixed counts, mid-wave deletion, and policy rejection", () => {
  const oldTile = { index: 0, type: "image", title: "Old", mediaId: "old-0", isGenerating: false };
  const baseOld = buildAssetBaselineSnapshot([oldTile], "image");

  // --- Scenario 1: 3 concurrent jobs (count=1, 2, 1) finishing out-of-order ---
  let state = createEmptyProjectQueueState("proj-1");

  // Submit J1 (count=1) when grid has [old]
  const reg1 = registerJobInProjectQueue(state, {
    jobId: "J1",
    expectedType: "image",
    expectedCount: 1,
    beforeAssets: [oldTile],
    prompt: "Prompt 1",
    nowIso: "2026-12-16T10:00:00.000Z",
  });
  state = reg1.state;
  assert.equal(reg1.job.slotOffset, 0);

  // Submit J2 (count=2) while J1 is still generating
  const gen1 = { index: 0, type: "image", title: "", isGenerating: true };
  const reg2 = registerJobInProjectQueue(state, {
    jobId: "J2",
    expectedType: "image",
    expectedCount: 2,
    beforeAssets: [gen1, { ...oldTile, index: 1 }],
    prompt: "Prompt 2",
    nowIso: "2026-12-16T10:00:05.000Z",
  });
  state = reg2.state;
  assert.equal(reg2.wave.waveId, reg1.wave.waveId);
  assert.equal(reg2.job.slotOffset, 1);

  // Submit J3 (count=1) while J1 & J2 are still generating
  const gen2b = { index: 0, type: "image", title: "", isGenerating: true };
  const gen2a = { index: 1, type: "image", title: "", isGenerating: true };
  const reg3 = registerJobInProjectQueue(state, {
    jobId: "J3",
    expectedType: "image",
    expectedCount: 1,
    beforeAssets: [gen2b, gen2a, { ...gen1, index: 2 }, { ...oldTile, index: 3 }],
    prompt: "Prompt 3",
    nowIso: "2026-12-16T10:00:10.000Z",
  });
  state = reg3.state;
  assert.equal(reg3.wave.waveId, reg1.wave.waveId);
  assert.equal(reg3.job.slotOffset, 3);

  // J3 finishes FIRST while J1 and J2 are still generating!
  const done3 = { index: 0, type: "image", title: "P3", mediaId: "id-j3", isGenerating: false };
  const gridT1 = [
    done3,
    { index: 1, type: "image", title: "", isGenerating: true },
    { index: 2, type: "image", title: "", isGenerating: true },
    { index: 3, type: "image", title: "", isGenerating: true },
    { ...oldTile, index: 4 },
  ];

  const r3 = resolveJobAssetsFromQueue({
    state,
    jobId: "J3",
    currentAssets: gridT1,
    expectedType: "image",
    expectedCount: 1,
    jobBaseline: baseOld,
    sawGenerating: true,
    idlePollsWithNoGenerating: 0,
  });
  assert.equal(r3.status, "ready");
  assert.equal(r3.attributionMode, "wave_slot");
  assert.deepEqual(r3.readyAssets.map((a) => a.mediaId), ["id-j3"]);

  // J1 and J2 must still see "generating" (NOT claim J3's tile!)
  const r1AtT1 = resolveJobAssetsFromQueue({
    state,
    jobId: "J1",
    currentAssets: gridT1,
    expectedType: "image",
    expectedCount: 1,
    jobBaseline: baseOld,
    sawGenerating: true,
    idlePollsWithNoGenerating: 0,
  });
  assert.equal(r1AtT1.status, "generating");

  state = markJobClaimedInProjectQueue(state, { jobId: "J3", status: "completed", assets: r3.readyAssets });

  // Now J1 finishes, then user DELETES J1's tile from grid while J2 finishes!
  const done1 = { index: 3, type: "image", title: "P1", mediaId: "id-j1", isGenerating: false };
  const gridT2 = [
    done3,
    { index: 1, type: "image", title: "P2b", mediaId: "id-j2b", isGenerating: false },
    { index: 2, type: "image", title: "P2a", mediaId: "id-j2a", isGenerating: false },
    done1,
    { ...oldTile, index: 4 },
  ];
  const r1 = resolveJobAssetsFromQueue({
    state,
    jobId: "J1",
    currentAssets: gridT2,
    expectedType: "image",
    expectedCount: 1,
    jobBaseline: baseOld,
    sawGenerating: true,
    idlePollsWithNoGenerating: 1,
  });
  assert.equal(r1.status, "ready");
  assert.deepEqual(r1.readyAssets.map((a) => a.mediaId), ["id-j1"]);
  state = markJobClaimedInProjectQueue(state, { jobId: "J1", status: "completed", assets: r1.readyAssets });

  // Simulate J1's tile deleted before J2 resolves -> J2's effectiveStart shifts down by 1 and still gets id-j2a, id-j2b!
  const gridAfterDeleteJ1 = [
    done3,
    { index: 1, type: "image", title: "P2b", mediaId: "id-j2b", isGenerating: false },
    { index: 2, type: "image", title: "P2a", mediaId: "id-j2a", isGenerating: false },
    { ...oldTile, index: 3 },
  ];
  const r2 = resolveJobAssetsFromQueue({
    state,
    jobId: "J2",
    currentAssets: gridAfterDeleteJ1,
    expectedType: "image",
    expectedCount: 2,
    jobBaseline: baseOld,
    sawGenerating: true,
    idlePollsWithNoGenerating: 1,
  });
  assert.equal(r2.status, "ready");
  assert.equal(r2.attributionMode, "wave_slot");
  assert.deepEqual(r2.readyAssets.map((a) => a.mediaId), ["id-j2a", "id-j2b"]);

  // --- Scenario 2: Policy rejection shrinks wave mid-flight (do NOT steal sibling while generating!) ---
  let state2 = createEmptyProjectQueueState("proj-2");
  const pA = registerJobInProjectQueue(state2, {
    jobId: "A",
    expectedType: "image",
    expectedCount: 1,
    beforeAssets: [oldTile],
    nowIso: "2026-12-16T11:00:00.000Z",
  });
  state2 = pA.state;
  const pB = registerJobInProjectQueue(state2, {
    jobId: "B",
    expectedType: "image",
    expectedCount: 1,
    beforeAssets: [{ index: 0, type: "image", title: "", isGenerating: true }, { ...oldTile, index: 1 }],
    nowIso: "2026-12-16T11:00:05.000Z",
  });
  state2 = pB.state;

  // Suppose A was policy-rejected and vanished while B is still generating -> only 1 tile left
  const shrunkWhileGen = [{ index: 0, type: "image", title: "", isGenerating: true }, { ...oldTile, index: 1 }];
  const rAWhileGen = resolveJobAssetsFromQueue({
    state: state2,
    jobId: "A",
    currentAssets: shrunkWhileGen,
    expectedType: "image",
    expectedCount: 1,
    jobBaseline: baseOld,
    sawGenerating: true,
    idlePollsWithNoGenerating: 0,
  });
  assert.equal(rAWhileGen.status, "generating", "must wait instead of mis-slicing while wave is still generating");

  // Once all generating finishes (idlePolls=2), fallback claims unclaimed with warning and no double-claim
  const shrunkDone = [{ index: 0, type: "image", title: "B", mediaId: "id-b", isGenerating: false }, { ...oldTile, index: 1 }];
  const rAFallback = resolveJobAssetsFromQueue({
    state: state2,
    jobId: "A",
    currentAssets: shrunkDone,
    expectedType: "image",
    expectedCount: 1,
    jobBaseline: baseOld,
    sawGenerating: true,
    idlePollsWithNoGenerating: 2,
  });
  assert.equal(rAFallback.status, "ready");
  assert.equal(rAFallback.attributionMode, "fallback_unclaimed");
  assert.match(rAFallback.warning || "", /verify attribution/i);
  state2 = markJobClaimedInProjectQueue(state2, { jobId: "A", status: "completed", assets: rAFallback.readyAssets });

  // Second job sees 0 unclaimed tiles left -> partial_failed (never double-claims id-b)
  const rBLeft = resolveJobAssetsFromQueue({
    state: state2,
    jobId: "B",
    currentAssets: shrunkDone,
    expectedType: "image",
    expectedCount: 1,
    jobBaseline: baseOld,
    sawGenerating: true,
    idlePollsWithNoGenerating: 4,
  });
  assert.equal(rBLeft.status, "partial_failed");
  assert.equal(rBLeft.readyAssets.length, 0);

  // --- Scenario 3: Tracked mediaIds only capture newly prepended top tiles (ignore earlier completing tiles) ---
  let state3 = createEmptyProjectQueueState("proj-3");
  const prevGen = { index: 0, type: "image", title: "", isGenerating: true };
  const s3First = registerJobInProjectQueue(state3, {
    jobId: "S1",
    expectedType: "image",
    expectedCount: 1,
    beforeAssets: [oldTile],
    nowIso: "2026-12-16T12:00:00.000Z",
  });
  state3 = s3First.state;
  const s3Second = registerJobInProjectQueue(state3, {
    jobId: "S2",
    expectedType: "image",
    expectedCount: 1,
    beforeAssets: [prevGen, { ...oldTile, index: 1 }],
    // S1 finished mid-submit (index 1 got id-s1), while S2 mounted at index 0 with id-s2
    afterAssets: [
      { index: 0, type: "image", title: "S2", mediaId: "id-s2", isGenerating: true },
      { index: 1, type: "image", title: "S1", mediaId: "id-s1", isGenerating: false },
      { ...oldTile, index: 2 },
    ],
    nowIso: "2026-12-16T12:00:05.000Z",
  });
  assert.deepEqual(s3Second.job.trackedMediaIds, ["id-s2"]);
});

test("watchGenerationJobs resolves and downloads multiple concurrent jobs into distinct outputDirs as each finishes", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-multiwatch-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const jobsDir = path.join(tmpDir, "jobs");
  const dir1 = path.join(tmpDir, "out1");
  const dir2 = path.join(tmpDir, "out2");
  const dir3 = path.join(tmpDir, "out3");
  fs.mkdirSync(jobsDir, { recursive: true });

  const projectId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const projectUrl = `https://flow.google.com/project/${projectId}`;
  const oldTile = { index: 0, type: "image", title: "Anchor", mediaId: "anchor-0", isGenerating: false };
  const baseOld = buildAssetBaselineSnapshot([oldTile], "image");

  // Register 3 concurrent jobs in the same wave
  let q = createEmptyProjectQueueState(projectId);
  const r1 = registerJobInProjectQueue(q, { jobId: "job-1", expectedType: "image", expectedCount: 1, beforeAssets: [oldTile] });
  q = r1.state;
  const r2 = registerJobInProjectQueue(q, {
    jobId: "job-2",
    expectedType: "image",
    expectedCount: 1,
    beforeAssets: [{ index: 0, type: "image", title: "", isGenerating: true }, { ...oldTile, index: 1 }],
  });
  q = r2.state;
  const r3 = registerJobInProjectQueue(q, {
    jobId: "job-3",
    expectedType: "image",
    expectedCount: 1,
    beforeAssets: [
      { index: 0, type: "image", title: "", isGenerating: true },
      { index: 1, type: "image", title: "", isGenerating: true },
      { ...oldTile, index: 2 },
    ],
  });
  q = r3.state;
  writeProjectQueueState(jobsDir, q);

  const cfg = { ...loadConfig(), sharedLockEnabled: false, jobsDir, downloadDir: tmpDir };
  const manager = new FlowBrowserManager(cfg, { enableIdleTimer: false });
  const client = new FlowClient(manager);

  const fakePage = {
    url: () => projectUrl,
    waitForTimeout: async () => {},
    evaluate: async () => true,
  };
  manager.getFlowPage = async () => fakePage;
  manager.inspectHealth = async () => ({ state: "ready", loggedIn: true, url: projectUrl, title: "Flow" });

  // Simulate progressive out-of-order completion across polls:
  // Poll 1: all 3 generating -> Poll 2: job-2 done -> Poll 3: job-3 done -> Poll 4: job-1 done
  let readTick = 0;
  const snapshots = [
    [
      { index: 0, type: "image", title: "", isGenerating: true },
      { index: 1, type: "image", title: "", isGenerating: true },
      { index: 2, type: "image", title: "", isGenerating: true },
      { ...oldTile, index: 3 },
    ],
    [
      { index: 0, type: "image", title: "", isGenerating: true },
      { index: 1, type: "image", title: "Second", mediaId: "mid-2", isGenerating: false },
      { index: 2, type: "image", title: "", isGenerating: true },
      { ...oldTile, index: 3 },
    ],
    [
      { index: 0, type: "image", title: "Third", mediaId: "mid-3", isGenerating: false },
      { index: 1, type: "image", title: "Second", mediaId: "mid-2", isGenerating: false },
      { index: 2, type: "image", title: "", isGenerating: true },
      { ...oldTile, index: 3 },
    ],
    [
      { index: 0, type: "image", title: "Third", mediaId: "mid-3", isGenerating: false },
      { index: 1, type: "image", title: "Second", mediaId: "mid-2", isGenerating: false },
      { index: 2, type: "image", title: "First", mediaId: "mid-1", isGenerating: false },
      { ...oldTile, index: 3 },
    ],
  ];

  client.readRecentErrorToastInternal = async () => undefined;
  client.readAssetsInternal = async () => {
    const snap = snapshots[Math.min(readTick, snapshots.length - 1)];
    return snap;
  };
  // Advance snapshot once per poll loop (intercept inspectHealth which runs once per poll)
  let pollCounter = 0;
  manager.inspectHealth = async () => {
    readTick = pollCounter;
    pollCounter += 1;
    return { state: "ready", loggedIn: true, url: projectUrl, title: "Flow" };
  };

  client.downloadAssetInternal = async (_page, opts) => {
    fs.mkdirSync(opts.outputDir, { recursive: true });
    const filename = `${opts.mediaId}.jpg`;
    const filePath = path.join(opts.outputDir, filename);
    fs.writeFileSync(filePath, opts.mediaId);
    return { filePath, filename, bytes: opts.mediaId.length, suggestedFilename: filename, url: "blob:test" };
  };

  const doneOrder = [];
  const results = await client.watchGenerationJobs(
    [
      {
        jobId: "job-1",
        projectId,
        projectUrl,
        expectedType: "image",
        expectedCount: 1,
        baseline: baseOld,
        waveId: r1.wave.waveId,
        slotOffset: r1.job.slotOffset,
        waveBaseline: r1.wave.baseline,
        autoDownload: true,
        outputDir: dir1,
      },
      {
        jobId: "job-2",
        projectId,
        projectUrl,
        expectedType: "image",
        expectedCount: 1,
        baseline: baseOld,
        waveId: r2.wave.waveId,
        slotOffset: r2.job.slotOffset,
        waveBaseline: r2.wave.baseline,
        autoDownload: true,
        outputDir: dir2,
      },
      {
        jobId: "job-3",
        projectId,
        projectUrl,
        expectedType: "image",
        expectedCount: 1,
        baseline: baseOld,
        waveId: r3.wave.waveId,
        slotOffset: r3.job.slotOffset,
        waveBaseline: r3.wave.baseline,
        autoDownload: true,
        outputDir: dir3,
      },
    ],
    {
      pollIntervalSeconds: 1,
      onJobDone: (res) => doneOrder.push(res.jobId),
    },
  );

  // Completed in actual out-of-order finish sequence: job-2 -> job-3 -> job-1!
  assert.deepEqual(doneOrder, ["job-2", "job-3", "job-1"]);

  // Results array preserves input job order and each job claimed ONLY its own mediaId into its own outputDir
  assert.equal(results.length, 3);
  assert.deepEqual(results[0].newAssets.map((a) => a.mediaId), ["mid-1"]);
  assert.equal(results[0].downloads[0].filePath, path.join(dir1, "mid-1.jpg"));
  assert.deepEqual(results[1].newAssets.map((a) => a.mediaId), ["mid-2"]);
  assert.equal(results[1].downloads[0].filePath, path.join(dir2, "mid-2.jpg"));
  assert.deepEqual(results[2].newAssets.map((a) => a.mediaId), ["mid-3"]);
  assert.equal(results[2].downloads[0].filePath, path.join(dir3, "mid-3.jpg"));
});

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { chromium } from "playwright-core";
import { FlowBrowserManager } from "../dist/browser.js";
import {
  detectBrowserPath,
  detectEgoBrowserPath,
  inferBrowserLabel,
  isEgoExecutablePath,
  loadConfig,
  resolveBackend,
} from "../dist/config.js";
import { EgoBridge } from "../dist/ego/bridge.js";
import { EgoPage, resolveLocatorStepsInDom } from "../dist/ego/locator.js";

test("config auto-detection prioritizes Ego native backend and ego.exe executable", () => {
  const winEgoBrowser = "C:\\Program Files\\Citro Labs\\ego lite\\Application\\Current\\ego-browser.exe";
  const winEgoApp = "C:\\Program Files\\Citro Labs\\ego lite\\Application\\ego.exe";
  const winChrome = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  const winEdge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

  const fakeFs = new Set([winEgoBrowser, winEgoApp, winChrome, winEdge]);
  const baseOpts = {
    platform: "win32",
    homedir: "C:\\Users\\Test",
    env: {
      PROGRAMFILES: "C:\\Program Files",
      "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
      LOCALAPPDATA: "C:\\Users\\Test\\AppData\\Local",
    },
    existsSync: (p) => fakeFs.has(p),
    readdirSync: () => [],
  };

  assert.equal(detectEgoBrowserPath(baseOpts), winEgoBrowser);
  assert.equal(detectBrowserPath(baseOpts), winEgoApp);

  const cfgAuto = loadConfig(baseOpts);
  assert.equal(cfgAuto.resolvedBackend, "ego");
  assert.equal(cfgAuto.browserPath, winEgoApp);
  assert.equal(cfgAuto.chromePath, winEgoApp);
  assert.equal(cfgAuto.egoIdleReleaseMs, 30_000);
  assert.match(cfgAuto.sharedLockPath, /flow-ego-google-flow\.lock$/);
  assert.equal(inferBrowserLabel("ego", winEgoApp), "Ego browser (native)");
  assert.equal(inferBrowserLabel("cdp", winEgoApp), "Ego browser (CDP)");

  const cfgCustomIdle = loadConfig({ ...baseOpts, env: { ...baseOpts.env, FLOW_EGO_IDLE_RELEASE_SECONDS: "12.5" } });
  assert.equal(cfgCustomIdle.egoIdleReleaseMs, 12_500);
  const cfgIdleZero = loadConfig({ ...baseOpts, env: { ...baseOpts.env, FLOW_EGO_IDLE_RELEASE_SECONDS: "0" } });
  assert.equal(cfgIdleZero.egoIdleReleaseMs, 0);
  const cfgIdleOff = loadConfig({ ...baseOpts, env: { ...baseOpts.env, FLOW_EGO_IDLE_RELEASE_SECONDS: "off" } });
  assert.equal(cfgIdleOff.egoIdleReleaseMs, 0);

  // Explicit CDP backend still prefers ego.exe over Chrome/Edge
  const cfgCdp = loadConfig({ ...baseOpts, env: { ...baseOpts.env, FLOW_BROWSER_BACKEND: "cdp" } });
  assert.equal(cfgCdp.resolvedBackend, "cdp");
  assert.equal(cfgCdp.browserPath, winEgoApp);
  assert.match(cfgCdp.sharedLockPath, /flow-cdp-9333\.lock$/);

  // Explicit Chrome path in auto mode switches to CDP and uses Chrome
  const cfgChromeOverride = loadConfig({ ...baseOpts, env: { ...baseOpts.env, FLOW_CHROME_PATH: winChrome } });
  assert.equal(cfgChromeOverride.resolvedBackend, "cdp");
  assert.equal(cfgChromeOverride.browserPath, winChrome);
  assert.equal(inferBrowserLabel("cdp", winChrome), "Google Chrome (CDP)");

  // When ego-browser is absent, auto falls back to CDP (and chrome -> edge when ego.exe absent)
  const noEgoFs = new Set([winChrome, winEdge]);
  const cfgFallback = loadConfig({ ...baseOpts, existsSync: (p) => noEgoFs.has(p) });
  assert.equal(cfgFallback.resolvedBackend, "cdp");
  assert.equal(cfgFallback.browserPath, winChrome);

  // Version directory sorting picks highest version when Current symlink is absent
  const verFs = new Set([
    "C:\\Program Files\\Citro Labs\\ego lite\\Application\\0.6.4.10\\ego-browser.exe",
    "C:\\Program Files\\Citro Labs\\ego lite\\Application\\0.6.12.1\\ego-browser.exe",
    "C:\\Program Files\\Citro Labs\\ego lite\\Application\\0.6.5.32\\ego-browser.exe",
  ]);
  const detectedVer = detectEgoBrowserPath({
    ...baseOpts,
    existsSync: (p) => verFs.has(p),
    readdirSync: (dir) =>
      dir.endsWith("Application") ? ["0.6.4.10", "0.6.12.1", "0.6.5.32", "SetupMetrics"] : [],
  });
  assert.equal(detectedVer, "C:\\Program Files\\Citro Labs\\ego lite\\Application\\0.6.12.1\\ego-browser.exe");

  // Explicit FLOW_BROWSER_BACKEND=ego errors when ego-browser is missing
  assert.throws(
    () => loadConfig({ ...baseOpts, env: { ...baseOpts.env, FLOW_BROWSER_BACKEND: "ego" }, existsSync: (p) => noEgoFs.has(p) }),
    /ego-browser executable was not found/,
  );

  assert.equal(resolveBackend("auto", winEgoBrowser, undefined), "ego");
  assert.equal(resolveBackend("auto", winEgoBrowser, winEgoApp), "ego");
  assert.equal(resolveBackend("auto", winEgoBrowser, winChrome), "cdp");
});

test("EgoLocator DOM step resolver supports Flow CSS, :visible, :has-text, :has, xpath, filter, and, nth", async (t) => {
  const cfg = loadConfig();
  if (!cfg.browserPath || !fs.existsSync(cfg.browserPath)) {
    t.skip("No local browser executable available for headless DOM resolver test.");
    return;
  }

  const launchArgs = isEgoExecutablePath(cfg.browserPath) ? [`--ego-server-name=flow-test-dom-${process.pid}`] : [];
  const browser = await chromium.launch({ executablePath: cfg.browserPath, headless: true, args: launchArgs });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`
    <div class="project-card" data-id="p1">
      <a class="project-thumbnail-container" href="/project/aaa">Alpha</a>
      <button aria-label="Delete project">delete</button>
    </div>
    <div class="project-card" data-id="p2" style="display:none">
      <a class="project-thumbnail-container" href="/project/bbb">Hidden Beta</a>
    </div>
    <flow-grid-tile-container data-tile="t1">
      <flow-video-tile>
        <button role="radio" aria-checked="true">Image   Mode</button>
        <button role="radio" aria-checked="false">Video Mode</button>
      </flow-video-tile>
    </flow-grid-tile-container>
  `);

  const runSteps = (steps) =>
    page.evaluate(
      ({ resolverSource, steps }) => {
        const resolver = eval(`(${resolverSource})`);
        return resolver(steps).map((el) => ({
          tag: el.tagName.toLowerCase(),
          text: (el.textContent || "").replace(/\s+/g, " ").trim(),
          dataId: el.getAttribute("data-id") || el.getAttribute("data-tile") || el.getAttribute("aria-checked"),
        }));
      },
      { resolverSource: resolveLocatorStepsInDom.toString(), steps },
    );

  // :visible + comma selector
  const visLinks = await runSteps([{ kind: "selector", selector: "a.project-thumbnail-container:visible, button.missing:visible" }]);
  assert.equal(visLinks.length, 1);
  assert.equal(visLinks[0].text, "Alpha");

  // native :has(...) + chained :has-text("delete")
  const delBtns = await runSteps([
    { kind: "selector", selector: '.project-card:has(a.project-thumbnail-container[href*="aaa"])' },
    { kind: "selector", selector: 'button:has-text("DELETE")' },
  ]);
  assert.equal(delBtns.length, 1);
  assert.equal(delBtns[0].tag, "button");

  // .filter({ hasTextRegex }) + .and(...)
  const checkedRadio = await runSteps([
    { kind: "selector", selector: 'button[role="radio"]' },
    { kind: "filter", hasTextRegex: { source: "image\\s+mode", flags: "i" } },
    { kind: "and", steps: [{ kind: "selector", selector: '[aria-checked="true"]' }] },
  ]);
  assert.equal(checkedRadio.length, 1);
  assert.equal(checkedRadio[0].dataId, "true");

  // xpath=ancestor::...
  const ancestor = await runSteps([
    { kind: "selector", selector: "flow-video-tile" },
    { kind: "selector", selector: "xpath=ancestor::flow-grid-tile-container[1]" },
  ]);
  assert.equal(ancestor.length, 1);
  assert.equal(ancestor[0].dataId, "t1");

  // .nth(-1)
  const lastRadio = await runSteps([
    { kind: "selector", selector: 'button[role="radio"]' },
    { kind: "nth", index: -1 },
  ]);
  assert.equal(lastRadio.length, 1);
  assert.equal(lastRadio[0].text, "Video Mode");
});

test("live Ego-native bridge, EgoPage, EgoLocator, screenshot, and native download", async (t) => {
  const cfg = loadConfig();
  if (cfg.resolvedBackend !== "ego" || !cfg.egoBrowserPath) {
    t.skip("ego-browser not installed on this machine.");
    return;
  }

  // Verify ego lite service is reachable without auto-launching during automated test
  const probeBridge = new EgoBridge(cfg);
  try {
    await probeBridge.ensureConnected(false);
  } catch {
    await probeBridge.close().catch(() => {});
    t.skip("ego lite is not currently running.");
    return;
  }
  await probeBridge.close();

  // Start a local test HTTP server so we never touch external networks or Google Flow credits
  const httpServer = http.createServer((req, res) => {
    if (req.url === "/download") {
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Disposition": 'attachment; filename="ego-test-sample.txt"',
        Connection: "close",
      });
      res.end("hello-from-ego-native-download");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
    res.end(`<!doctype html>
      <html>
        <head><title>Ego Architecture Test</title></head>
        <body>
          <h1 id="title">Ego Native Works</h1>
          <input class="editable-text-input" value="initial" />
          <button id="counter" onclick="this.dataset.count = String(Number(this.dataset.count || 0) + 1); this.textContent = 'Clicked ' + this.dataset.count;">Clicked 0</button>
          <a id="dl" href="/download">Download Sample</a>
        </body>
      </html>`);
  });
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = httpServer.address().port;
  t.after(
    () =>
      new Promise((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      }),
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-ego-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const testSpaceName = `__flow_mcp_test_${Date.now()}__`;
  const testConfig = {
    ...cfg,
    backend: "ego",
    resolvedBackend: "ego",
    egoSpaceName: testSpaceName,
    flowUrl: `http://127.0.0.1:${port}/`,
    downloadDir: path.join(tmpDir, "downloads"),
    debugDir: path.join(tmpDir, "debug"),
    sharedLockEnabled: false,
  };

  const manager = new FlowBrowserManager(testConfig);
  const cleanupSpace = async () => {
    try {
      const bridge = new EgoBridge(testConfig);
      await bridge.call("ensureSpace", { spaceName: testSpaceName, createIfMissing: false }, { autoLaunch: false });
      await bridge.call("finishSpace", { keep: [] }, { autoLaunch: false });
      await bridge.close();
    } catch {
      // Space may already be closed
    }
  };

  try {
    const page = await manager.getFlowPage({ autoLaunch: true, navigate: true });
    assert.ok(page instanceof EgoPage, "expected EgoPage when running Ego-native backend");
    assert.equal(manager.getActiveBackend(), "ego");

    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "load" });
    assert.equal(await page.title(), "Ego Architecture Test");
    assert.equal(await page.locator("#title").innerText(), "Ego Native Works");

    // Locator fill + inputValue + click
    const input = page.locator("input.editable-text-input").first();
    await input.fill("ego-updated-title");
    assert.equal(await input.inputValue(), "ego-updated-title");

    const btn = page.locator("#counter").first();
    await btn.click();
    assert.equal(await btn.innerText(), "Clicked 1");

    // Window state check via Ego CDP
    const fast = await manager.useFastControls(page);
    assert.equal(typeof fast, "boolean");

    // Screenshot via Ego native screenshot
    const shotPath = await manager.captureScreenshot(path.join(tmpDir, "shot.png"));
    assert.ok(fs.existsSync(shotPath), "screenshot file should exist");
    assert.ok(fs.statSync(shotPath).size > 500, "screenshot PNG should be non-empty");

    // Native Ego download via manager.downloadMedia / downloadViaCdp
    const dl = await manager.downloadMedia(async () => {
      await page.locator("#dl").first().click();
    });
    assert.equal(dl.suggestedFilename, "ego-test-sample.txt");
    assert.equal(fs.readFileSync(dl.filePath, "utf8"), "hello-from-ego-native-download");

    const runtime = manager.getRuntimeInfo();
    assert.equal(runtime.backend, "ego");
    assert.equal(runtime.ego?.spaceName, testSpaceName);
    assert.ok((runtime.ego?.availableProfiles?.length ?? 0) >= 1);
  } finally {
    await manager.close().catch(() => {});
    await cleanupSpace();
  }
});

test("watcher lease lifecycle tracks active watchers and prunes stale PIDs", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-lease-test-"));
  try {
    const lockPath = path.join(tmpDir, "flow-ego-test.lock");
    const fakeCfg = {
      ...loadConfig(),
      egoSpaceName: "Test Space",
      sharedLockPath: lockPath,
      sharedLockEnabled: true,
    };
    const mgr = new FlowBrowserManager(fakeCfg, { enableIdleTimer: false });
    assert.equal(mgr.hasActiveWatcherLeases(), false);

    const release = mgr.acquireWatcherLease({ jobId: "job-1", projectId: "proj-1" });
    assert.equal(mgr.hasActiveWatcherLeases(), true);
    assert.equal(mgr.hasActiveWatcherLeases(true), false);

    release();
    assert.equal(mgr.hasActiveWatcherLeases(), false);

    // Stale lease from dead PID should be pruned automatically
    const leaseDir = `${lockPath}.watchers`;
    fs.mkdirSync(leaseDir, { recursive: true });
    const staleFile = path.join(leaseDir, "pid-99999999-dead.json");
    fs.writeFileSync(
      staleFile,
      JSON.stringify({ pid: 99999999, spaceName: "Test Space", startedAt: Date.now() - 120_000, heartbeatAt: Date.now() - 120_000 }),
      "utf8",
    );
    assert.equal(mgr.hasActiveWatcherLeases(), false);
    assert.equal(fs.existsSync(staleFile), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("live Ego auto idle release, watcher lease deferral, warm re-claim, handOff safety, and explicit finish", async (t) => {
  const cfg = loadConfig();
  if (cfg.resolvedBackend !== "ego" || !cfg.egoBrowserPath) {
    t.skip("ego-browser not installed on this machine.");
    return;
  }

  const probeBridge = new EgoBridge(cfg);
  try {
    await probeBridge.ensureConnected(false);
  } catch {
    await probeBridge.close().catch(() => {});
    t.skip("ego lite is not currently running.");
    return;
  }
  await probeBridge.close();

  let pageHits = 0;
  const httpServer = http.createServer((req, res) => {
    if (req.url === "/warm") pageHits += 1;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
    res.end(`<!doctype html><html><head><title>Warm Lifecycle</title></head><body><h1>Hit ${pageHits}</h1><script>window.__hit = ${pageHits};</script></body></html>`);
  });
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = httpServer.address().port;
  t.after(
    () =>
      new Promise((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      }),
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-ego-lifecycle-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const testSpaceName = `__flow_mcp_lifecycle_${Date.now()}__`;
  const testConfig = {
    ...cfg,
    backend: "ego",
    resolvedBackend: "ego",
    egoSpaceName: testSpaceName,
    egoIdleReleaseMs: 350,
    flowUrl: `http://127.0.0.1:${port}/warm`,
    downloadDir: path.join(tmpDir, "downloads"),
    debugDir: path.join(tmpDir, "debug"),
    sharedLockEnabled: true,
    sharedLockPath: path.join(tmpDir, "flow-ego-lifecycle.lock"),
  };

  const getSpaceState = async () => {
    const b = new EgoBridge(testConfig);
    try {
      const spaces = await b.call("listSpaces", {}, { autoLaunch: false });
      const found = spaces.find((s) => s.name === testSpaceName);
      return { ownership: found?.ownership ?? null, found, allSpaces: spaces.map((s) => ({ id: s.id, name: s.name, ownership: s.ownership })) };
    } finally {
      await b.close().catch(() => {});
    }
  };
  const getSpaceOwnership = async () => (await getSpaceState()).ownership;

  const manager = new FlowBrowserManager(testConfig);
  const watcher = new FlowBrowserManager(testConfig, { enableIdleTimer: false });

  try {
    // 1. Open space and mark JS state inside page; hold a watcher lease to defer idle release
    const releaseLease = watcher.acquireWatcherLease({ jobId: "test-watch" });
    try {
      await manager.withLock(async () => {
        const page = await manager.getFlowPage({ autoLaunch: true, navigate: true });
        await page.goto(`http://127.0.0.1:${port}/warm`, { waitUntil: "load" });
        await page.evaluate(() => {
          window.__warmMarker = "preserved-across-idle";
        });
      });

      const s1 = await getSpaceState();
      assert.equal(
        s1.ownership,
        "agent",
        `expected agent ownership for ${testSpaceName}; runtime=${JSON.stringify(manager.getRuntimeInfo())}; spaces=${JSON.stringify(s1.allSpaces)}`,
      );
      // Wait longer than egoIdleReleaseMs while watcher lease is held -> must stay "agent"
      await new Promise((r) => setTimeout(r, 700));
      assert.equal(await getSpaceOwnership(), "agent", "watcher lease should defer idle auto-release");
    } finally {
      releaseLease();
    }

    // 2. After watcher lease is released, idle timer should automatically transition ownership -> "user"
    const waitDeadline = Date.now() + 4000;
    let ownershipAfterIdle = await getSpaceOwnership();
    while (ownershipAfterIdle === "agent" && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 150));
      ownershipAfterIdle = await getSpaceOwnership();
    }
    assert.equal(ownershipAfterIdle, "user", "idle timer should release Running state back to user ownership");

    // 3. Next operation re-claims the warm Space without reloading the page
    const hitsBeforeReclaim = pageHits;
    const warmState = await manager.withLock(async () => {
      const page = await manager.getFlowPage({ autoLaunch: false, navigate: false });
      return page.evaluate(() => ({
        marker: window.__warmMarker,
        hit: window.__hit,
      }));
    });
    assert.equal(warmState.marker, "preserved-across-idle");
    assert.equal(pageHits, hitsBeforeReclaim, "warm re-claim should not reload the page");
    assert.equal(await getSpaceOwnership(), "agent");

    // 4. Hand-off protection: handed-off Space must NOT be reclaimed or altered by idle release
    const handedOff = await manager.handOffEgoControl();
    assert.equal(handedOff, true);
    assert.equal(await getSpaceOwnership(), "agentDelegatedToUser");
    await new Promise((r) => setTimeout(r, 550));
    await manager.releaseEgoSpaceIfIdle();
    assert.equal(await getSpaceOwnership(), "agentDelegatedToUser");

    // 5. Explicit flow_finish(keepTabs=false) closes the Space completely
    const finishRes = await manager.finishEgoSpace({ keepTabs: false });
    assert.equal(finishRes.finished, true);
    assert.equal(finishRes.closed, true);
    assert.equal(await getSpaceOwnership(), null);
  } finally {
    await manager.close().catch(() => {});
    await watcher.close().catch(() => {});
    // Best-effort cleanup if any earlier assertion failed
    const b = new EgoBridge(testConfig);
    try {
      await b.call("finishSpace", { spaceName: testSpaceName, keep: [] }, { autoLaunch: false });
    } catch {
      // ignore
    } finally {
      await b.close().catch(() => {});
    }
  }
});

test("live Ego fileChooser sequencing, lockup recovery, and canceled download lock recovery", async (t) => {
  const cfg = loadConfig();
  if (cfg.resolvedBackend !== "ego" || !cfg.egoBrowserPath) {
    t.skip("ego-browser not installed on this machine.");
    return;
  }

  const probeBridge = new EgoBridge(cfg);
  try {
    await probeBridge.ensureConnected(false);
  } catch {
    await probeBridge.close().catch(() => {});
    t.skip("ego lite is not currently running.");
    return;
  }
  await probeBridge.close();

  const httpServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
    res.end(`<!doctype html>
      <html>
        <head><title>Ego FileChooser & Blob Download Test</title></head>
        <body>
          <input id="file-input" type="file" />
          <button id="upload-btn" onclick="document.getElementById('file-input').click()">Upload</button>
          <div id="upload-result">none</div>
          <button id="blob-dl">Download Blob</button>
          <script>
            document.getElementById("file-input").addEventListener("change", (e) => {
              const files = Array.from(e.target.files || []).map((f) => f.name).join(",");
              document.getElementById("upload-result").textContent = files || "empty";
            });
            document.getElementById("blob-dl").addEventListener("click", (e) => {
              window.__dlTrusted = e.isTrusted;
              const blob = new Blob(["trusted-blob-payload"], { type: "text/plain" });
              const u = URL.createObjectURL(blob);
              const a = document.createElement("a");
              a.href = u;
              a.download = "trusted-blob.txt";
              document.body.appendChild(a);
              a.click();
              a.remove();
            });
          </script>
        </body>
      </html>`);
  });
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = httpServer.address().port;
  t.after(
    () =>
      new Promise((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      }),
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-ego-fc-dl-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const sampleFile1 = path.join(tmpDir, "ref-alpha.txt");
  const sampleFile2 = path.join(tmpDir, "ref-beta.txt");
  fs.writeFileSync(sampleFile1, "alpha", "utf8");
  fs.writeFileSync(sampleFile2, "beta", "utf8");

  const testSpaceName = `__flow_mcp_fc_dl_${Date.now()}__`;
  const testConfig = {
    ...cfg,
    backend: "ego",
    resolvedBackend: "ego",
    egoSpaceName: testSpaceName,
    egoIdleReleaseMs: 0,
    flowUrl: `http://127.0.0.1:${port}/`,
    downloadDir: path.join(tmpDir, "downloads"),
    debugDir: path.join(tmpDir, "debug"),
    sharedLockEnabled: false,
  };

  const manager = new FlowBrowserManager(testConfig, { enableIdleTimer: false });
  try {
    const page = await manager.getFlowPage({ autoLaunch: true, navigate: true });
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "load" });

    // 1. Clean sequential arm-before-click upload works on first try
    await manager.uploadWithFileChooser(
      page,
      async () => {
        await page.locator("#upload-btn").first().click();
      },
      sampleFile1,
      8000,
    );
    assert.equal(await page.locator("#upload-result").innerText(), "ref-alpha.txt");

    // 2. Aborted trigger mid-upload does NOT leave "this Page is already waiting for a file chooser"
    await assert.rejects(
      manager.uploadWithFileChooser(
        page,
        async () => {
          throw new Error("simulated-click-abort");
        },
        sampleFile2,
        10_000,
      ),
      /simulated-click-abort/,
    );

    // Immediate retry must succeed cleanly without waiting for the old 10s timeout
    await manager.uploadWithFileChooser(
      page,
      async () => {
        await page.locator("#upload-btn").first().click();
      },
      sampleFile2,
      8000,
    );
    assert.equal(await page.locator("#upload-result").innerText(), "ref-beta.txt");

    // 3. Aborted download trigger does NOT leave a dangling 30s Ego download wait lock
    await assert.rejects(
      manager.downloadMedia(
        async () => {
          throw new Error("simulated-download-menu-abort");
        },
        { outputDir: path.join(tmpDir, "downloads"), timeoutMs: 30_000 },
      ),
      /simulated-download-menu-abort/,
    );

    // Immediate next blob download must succeed with isTrusted === true
    const dl = await manager.downloadMedia(
      async () => {
        await page.locator("#blob-dl").first().click();
      },
      { outputDir: path.join(tmpDir, "downloads"), timeoutMs: 15_000 },
    );
    assert.equal(dl.suggestedFilename, "trusted-blob.txt");
    assert.equal(fs.readFileSync(dl.filePath, "utf8"), "trusted-blob-payload");
    assert.equal(await page.evaluate(() => window.__dlTrusted), true);

    await manager.finishEgoSpace({ keepTabs: false });
  } finally {
    await manager.close().catch(() => {});
    const b = new EgoBridge(testConfig);
    try {
      await b.call("finishSpace", { spaceName: testSpaceName, keep: [] }, { autoLaunch: false });
    } catch {
      // ignore
    } finally {
      await b.close().catch(() => {});
    }
  }
});

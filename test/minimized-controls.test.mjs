import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { chromium } from "playwright-core";
import { FlowBrowserManager } from "../dist/browser.js";
import { FlowClient } from "../dist/flow-client.js";
import { loadConfig } from "../dist/config.js";

const config = { ...loadConfig(), sharedLockEnabled: false, fastMinimizedControls: true };
let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: config.chromePath, headless: true });
});
after(async () => browser?.close());

async function fixture(t, html) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: html }));
  await page.goto("https://flow.google.com/u/1/project/abc");
  const manager = new FlowBrowserManager(config);
  manager.getFlowPage = async () => page;
  manager.useFastControls = async () => true;
  return { manager, page, client: new FlowClient(manager) };
}

test("window detection is scoped to one operation and fails back to Playwright", async () => {
  let state = "minimized", detached = 0;
  const session = {
    send: async () => {
      if (!state) throw Error("CDP unavailable");
      return { bounds: { windowState: state } };
    },
    detach: async () => { detached++; },
  };
  const page = { context: () => ({ newCDPSession: async () => session }) };
  const manager = new FlowBrowserManager(config);
  const read = () => manager.useFastControls(page);
  await manager.withLock(async () => {
    assert.ok(await read());
    assert.ok(await read());
    assert.equal(detached, 1);
  });
  state = "normal";
  assert.equal(await manager.withLock(read), false);
  state = null;
  assert.equal(await manager.withLock(read), false);
  assert.equal(detached, 3);
  const off = new FlowBrowserManager({ ...config, fastMinimizedControls: false });
  assert.equal(await off.useFastControls(page), false);
  assert.equal(detached, 3);
});

test("only enabled, visible buttons get direct activation, normal input fires once", async (t) => {
  const { page, manager, client } = await fixture(t, `
    <button id="ok" onclick="this.textContent += event.isTrusted ? 'P' : 'D'">X</button>
    <button disabled>Disabled</button><button aria-disabled="true">Blocked</button>
    <button hidden>Hidden</button><form><button>Submit</button></form>`);
  const ok = page.locator("#ok");
  await client.clickControl(ok);
  for (const btn of await page.locator("button:not(#ok)").all()) {
    assert.equal(await client.tryControlClick(btn), false);
  }
  manager.useFastControls = async () => false;
  await client.clickControl(ok);
  assert.equal(await ok.innerText(), "XDP");
});

test("preview waits for async radio selection and honors the screenshot option", async (t) => {
  const { page, manager, client } = await fixture(t, `
    <flow-project-shell><flow-base-prompt-box>
      <button class="settings-trigger-button" onclick="document.querySelector('.cdk-overlay-container').hidden=false">Settings</button>
      <div class="ProseMirror" role="textbox" contenteditable="true">Old</div>
      <button class="generate-icon-button" onclick="this.textContent='Submitted'">Generate</button>
    </flow-base-prompt-box></flow-project-shell>
    <div class="cdk-overlay-container" hidden>
      <button role="radio" aria-checked="false" onclick="setTimeout(()=>{this.setAttribute('aria-checked','true');document.querySelector('p').innerText='4 credits'},80)">Image</button>
      <button id="count-one" role="radio" aria-checked="false" onclick="this.setAttribute('aria-checked','true');document.querySelector('#count-four').setAttribute('aria-checked','false')">x1</button>
      <button id="count-four" role="radio" aria-checked="true">x4</button>
      <p>20 credits</p>
    </div>`);
  let captures = 0;
  manager.captureScreenshot = async () => { captures++; return "test.png"; };
  const preview = await client.generateImage({ prompt: "New", dryRun: true, dryRunScreenshot: false });
  assert.equal(preview.estimatedCredits, 4);
  assert.equal(await page.locator("#count-one").getAttribute("aria-checked"), "true");
  assert.equal(await page.locator("#count-four").getAttribute("aria-checked"), "false");
  assert.equal(preview.screenshotPath, undefined);
  assert.equal(captures, 0);
  assert.equal(await page.locator(".ProseMirror").innerText(), "New");
  const again = await client.generateImage({ prompt: "Again", dryRun: true });
  assert.equal(again.screenshotPath, "test.png");
  assert.equal(captures, 1);
  assert.equal(await page.locator(".generate-icon-button").innerText(), "Generate");
});

test("download opens the submenu and selects the requested quality only once with real user input", async (t) => {
  const { page, manager, client } = await fixture(t, `
    <div class="cdk-overlay-container"><div class="cdk-overlay-pane">
      <div class="mat-mdc-menu-panel">
        <button id="dl" aria-haspopup="menu" onclick="document.querySelector('template').after(document.querySelector('template').content.cloneNode(true))">Download</button>
      </div>
      <template><div class="mat-mdc-menu-panel">
        <button role="menuitem" onclick="document.title += (event.isTrusted ? 'A' : 'X')">Original</button>
        <button role="menuitem" onclick="document.title += (event.isTrusted ? 'B' : 'Y')">2K</button>
        <button role="menuitem" disabled>4K</button>
      </div></template>
    </div></div>`);
  manager.downloadViaCdp = async (trigger) => trigger();
  const download = (quality) => client.downloadFromOpenMenuInternal(page, page.locator("#dl"), "image", { quality });
  await download("2k");
  assert.equal(await page.title(), "B", "final download quality click must use trusted pointer input even when fast controls are enabled");
  await page.locator(".mat-mdc-menu-panel").last().evaluate((el) => el.remove());
  await assert.rejects(download("4k"), /disabled/);
  assert.equal(await page.title(), "B");
});

test("downloadNewAssetsInternal spaces consecutive downloads and deduplicates already-downloaded project assets", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-dedupe-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const outDir = path.join(tmpDir, "out");
  fs.mkdirSync(outDir, { recursive: true });
  const testCfg = { ...config, jobsDir: path.join(tmpDir, "jobs"), downloadDir: outDir };
  const manager = new FlowBrowserManager(testCfg, { enableIdleTimer: false });
  const client = new FlowClient(manager);

  const waits = [];
  const fakePage = {
    waitForTimeout: async (ms) => {
      waits.push(ms);
    },
  };

  let downloadCalls = 0;
  client.downloadAssetInternal = async (_page, opts) => {
    downloadCalls += 1;
    const filename = `${opts.mediaId || "asset"}-${downloadCalls}.png`;
    const filePath = path.join(opts.outputDir || outDir, filename);
    fs.writeFileSync(filePath, "fake-image-bytes");
    return { filePath, filename, bytes: 16, suggestedFilename: filename, url: "blob:test" };
  };

  const assets = [
    { index: 0, type: "image", title: "Img 1", mediaId: "11111111-1111-1111-1111-111111111111", isGenerating: false },
    { index: 1, type: "image", title: "Img 2", mediaId: "22222222-2222-2222-2222-222222222222", isGenerating: false },
  ];

  // First watch-job downloads both with spacing between #1 and #2
  const r1 = await client.downloadNewAssetsInternal(fakePage, assets, {
    expectedType: "image",
    downloadQuality: "original",
    outputDir: outDir,
    projectId: "proj-dedupe-test",
    dedupe: true,
    spacingMs: 600,
  });
  assert.equal(r1.downloads.length, 2);
  assert.equal(r1.skippedDuplicates.length, 0);
  assert.deepEqual(waits, [600]);

  // Second concurrent watch-job with same outputDir & quality skips both duplicates with 0 extra downloads
  waits.length = 0;
  const r2 = await client.downloadNewAssetsInternal(fakePage, assets, {
    expectedType: "image",
    downloadQuality: "original",
    outputDir: outDir,
    projectId: "proj-dedupe-test",
    dedupe: true,
    spacingMs: 600,
  });
  assert.equal(r2.downloads.length, 0);
  assert.equal(r2.skippedDuplicates.length, 2);
  assert.equal(downloadCalls, 2);
  assert.deepEqual(waits, []);

  // Different quality or deleted local file triggers a fresh download
  fs.unlinkSync(r1.downloads[0].filePath);
  const r3 = await client.downloadNewAssetsInternal(fakePage, assets, {
    expectedType: "image",
    downloadQuality: "original",
    outputDir: outDir,
    projectId: "proj-dedupe-test",
    dedupe: true,
    spacingMs: 600,
  });
  assert.equal(r3.downloads.length, 1);
  assert.equal(r3.skippedDuplicates.length, 1);
  assert.equal(downloadCalls, 3);
});

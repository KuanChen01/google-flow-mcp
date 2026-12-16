import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium } from "playwright-core";
import { FlowBrowserManager } from "../dist/browser.js";
import { isEgoExecutablePath, loadConfig } from "../dist/config.js";
import { buildAssetBaseline, FlowClient } from "../dist/flow-client.js";

const origin = "https://flow.google.com";
const config = { ...loadConfig(), flowUrl: origin + "/", sharedLockEnabled: false };
let browser;

before(async () => {
  const args = isEgoExecutablePath(config.chromePath) ? [`--ego-server-name=flow-test-acct-${process.pid}`] : [];
  browser = await chromium.launch({ executablePath: config.chromePath, headless: true, args });
});
after(async () => browser?.close());

// Use a fresh browser context with all requests intercepted. No Google session or CDP required.
async function fixture(t, path) {
  const page = await browser.newPage();
  t.after(() => page.close());
  const manager = new FlowBrowserManager(config);
  manager.getFlowPage = async () => page;
  const requests = [];
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    requests.push(url.pathname);
    const prefix = url.pathname.match(/^\/u\/\d+/)?.[0] ?? "";
    const body = url.pathname.includes("/project/")
      ? `<flow-project-shell>
           <input class="editable-text-input" value="Sample">
           <flow-project-nav-list>
             <div class="nested-list-row" data-item-id="ccc">Folder</div>
           </flow-project-nav-list>
         </flow-project-shell>`
      : `<button class="new-project-button" onclick="location.href='${prefix}/project/aaa'">New</button>
         <div class="project-card"><a class="project-thumbnail-container" href="/project/bbb">Sample</a></div>`;
    return route.fulfill({ contentType: "text/html", body });
  });
  await page.goto(origin + path);
  return { client: new FlowClient(manager), page, requests };
}

test("listing follows manual account switches without reloading the home page", async (t) => {
  const { client, page, requests } = await fixture(t, "/u/1/?pli=1");
  for (const prefix of ["/u/1", "/u/12", "/u/0", ""]) {
    const home = origin + prefix + "/?pli=1";
    if (page.url() !== home) await page.goto(home);
    const before = requests.length;
    const [project] = await client.listProjects();
    assert.equal(project.url, origin + prefix + "/project/bbb");
    assert.equal(page.url(), home);
    assert.equal(requests.length, before);
  }
});

test("direct navigation, collection fallback and return from a subpage keep the account", async (t) => {
  const { client, page, requests } = await fixture(t, "/u/1/");
  const project = await client.openProject({ projectId: "aaa" });
  assert.equal(project.url, origin + "/u/1/project/aaa");
  await client.listCollections();
  assert.equal(requests.length, 2, "a scoped project root needs no reload");
  const { collection } = await client.listAssets({ collectionId: "ccc" });
  assert.equal(collection.url, project.url + "/collection/ccc");
  assert.equal(page.url(), collection.url);
  await client.openProject({ url: project.url });
  assert.equal(page.url(), project.url);
  const byTitle = await client.openProject({ title: "sample" });
  assert.equal(byTitle.url, origin + "/u/1/project/bbb");
  assert.ok(requests.every((path) => path.startsWith("/u/1/")));
});

test("creation from an editor returns to the same account before clicking New", async (t) => {
  const { client, requests } = await fixture(t, "/u/1/project/bbb/edit/ccc");
  const project = await client.createProject({ title: "New project" });
  assert.equal(project.title, "New project");
  assert.deepEqual(requests, ["/u/1/project/bbb/edit/ccc", "/u/1/", "/u/1/project/aaa"]);
});

test("an unexpected switch after creation stops before renaming the wrong project", async (t) => {
  const { client, page } = await fixture(t, "/u/1/?pli=1");
  await page.locator("button.new-project-button").evaluate((button) => {
    button.onclick = () => location.assign("/project/aaa");
  });
  await assert.rejects(client.createProject({ title: "Wrong account" }), /switched accounts/);
  assert.equal(await page.locator("input").inputValue(), "Sample");
});

test("a saved job cannot navigate to its project under another account", async (t) => {
  const { client, requests } = await fixture(t, "/u/0/");
  const job = {
    projectId: "aaa",
    projectUrl: origin + "/u/1/project/aaa",
    expectedType: "image",
    expectedCount: 1,
    baseline: buildAssetBaseline([], "image"),
  };
  for (const timeoutSeconds of [1, 0]) {
    await assert.rejects(client.watchGenerationJob({ ...job, timeoutSeconds }), /switched accounts/);
  }
  assert.deepEqual(requests, ["/u/0/"]);
});

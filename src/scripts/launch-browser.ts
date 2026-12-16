import { FlowBrowserManager } from "../browser.js";
import { loadConfig } from "../config.js";

export async function runLaunchBrowser(): Promise<void> {
  const config = loadConfig();
  const manager = new FlowBrowserManager(config);
  const keepAlive = process.argv.includes("--keep-alive");

  console.log(`Launching/connecting via ${manager.getBrowserDisplayName()}...`);
  console.log("  Backend:", config.resolvedBackend, `(requested: ${config.backend})`);
  if (config.resolvedBackend === "ego") {
    console.log("  ego-browser:", config.egoBrowserPath);
    console.log("  Ego app:", config.egoAppPath || "(auto)");
    console.log("  TaskSpace:", config.egoSpaceName);
    console.log("  Profile:", config.egoProfile || "(Ego default)");
  } else {
    console.log("  Browser:", config.browserPath);
    console.log("  Profile:", config.profileDir);
    console.log("  CDP URL:", config.cdpUrl);
    console.log("  Proxy:", config.proxyServer || "(none)");
  }
  console.log("  Flow URL:", config.flowUrl);

  const page = await manager.getFlowPage({ autoLaunch: true, navigate: true });
  await page.waitForTimeout(2000);
  const health = await manager.inspectHealth(page);
  console.log("Runtime:", JSON.stringify(manager.getRuntimeInfo(), null, 2));
  console.log("Current page state:", JSON.stringify(health, null, 2));

  if (!keepAlive) {
    await manager.close().catch(() => {});
    process.exit(0);
  }
}

runLaunchBrowser().catch((err) => {
  console.error(err);
  process.exit(1);
});

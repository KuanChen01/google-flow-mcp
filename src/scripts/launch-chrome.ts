import { FlowBrowserManager } from "../browser.js";
import { loadConfig } from "../config.js";

async function main() {
  const config = loadConfig();
  const manager = new FlowBrowserManager(config);
  const keepAlive = process.argv.includes("--keep-alive");

  console.log("Launching/connecting to Chrome...");
  console.log("  Chrome:", config.chromePath);
  console.log("  Profile:", config.profileDir);
  console.log("  CDP URL:", config.cdpUrl);
  console.log("  Proxy:", config.proxyServer || "(none)");
  console.log("  Flow URL:", config.flowUrl);

  const page = await manager.getFlowPage({ autoLaunch: true, navigate: true });
  await page.waitForTimeout(2000);
  const health = await manager.inspectHealth(page);
  console.log("Current page state:", JSON.stringify(health, null, 2));

  if (!keepAlive) {
    process.exit(0);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

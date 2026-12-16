import { FlowBrowserManager } from "../browser.js";
import { loadConfig } from "../config.js";

async function main() {
  const config = loadConfig();
  const manager = new FlowBrowserManager(config);
  const page = await manager.getFlowPage({ autoLaunch: false, navigate: false });
  const health = await manager.inspectHealth(page);
  const screenshotPath = await manager.captureScreenshot();

  const domSummary = await page.evaluate(() => {
    const visible = (el: Element): boolean => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
    };

    const serialize = (el: Element) => {
      const rect = el.getBoundingClientRect();
      return {
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute("role"),
        ariaLabel: el.getAttribute("aria-label"),
        ariaExpanded: el.getAttribute("aria-expanded"),
        ariaHaspopup: el.getAttribute("aria-haspopup"),
        ariaSelected: el.getAttribute("aria-selected"),
        dataTestId: el.getAttribute("data-testid"),
        placeholder: el.getAttribute("placeholder"),
        type: el.getAttribute("type"),
        href: el.getAttribute("href"),
        text: (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 140),
        classes: (el.getAttribute("class") || "").slice(0, 120),
        rect: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          w: Math.round(rect.width),
          h: Math.round(rect.height),
        },
      };
    };

    const interactive = Array.from(
      document.querySelectorAll(
        'button, a, textarea, input, select, [role="button"], [role="tab"], [role="combobox"], [role="menuitem"], [role="option"], [role="textbox"], [contenteditable="true"]',
      ),
    )
      .filter(visible)
      .map(serialize);

    const media = Array.from(document.querySelectorAll("video, img, canvas"))
      .filter(visible)
      .slice(0, 60)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        src: el.getAttribute("src")?.slice(0, 180) || null,
        alt: el.getAttribute("alt"),
        rect: (() => {
          const r = el.getBoundingClientRect();
          return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
        })(),
      }));

    return {
      url: location.href,
      title: document.title,
      lang: document.documentElement.lang,
      interactiveCount: interactive.length,
      interactive: interactive.slice(0, 180),
      mediaCount: media.length,
      media,
      headings: Array.from(document.querySelectorAll("h1, h2, h3"))
        .filter(visible)
        .map((h) => (h.textContent || "").trim())
        .slice(0, 30),
    };
  });

  const dumpPath = await manager.writeJsonDebug("dom-inspect", {
    runtime: manager.getRuntimeInfo(),
    health,
    domSummary,
  });
  console.log(
    JSON.stringify(
      { runtime: manager.getRuntimeInfo(), health, screenshotPath, dumpPath, interactiveCount: domSummary.interactiveCount },
      null,
      2,
    ),
  );
  await manager.close().catch(() => {});
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

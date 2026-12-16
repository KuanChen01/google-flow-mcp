import type { BoundingBox, FlowFileChooser, FlowKeyboard, FlowLocator, FlowMouse, FlowPage } from "../page-types.js";
import type { EgoBridge } from "./bridge.js";

export type LocatorStep =
  | { kind: "selector"; selector: string }
  | { kind: "filter"; hasText?: string; hasTextRegex?: { source: string; flags: string } }
  | { kind: "and"; steps: LocatorStep[] }
  | { kind: "nth"; index: number };

/**
 * Pure DOM locator resolver that runs inside the target browser page via evaluate().
 * Supports standard CSS (including native :has() and :not()), Playwright :visible,
 * Playwright :has-text("..."), comma-separated selector lists, xpath=... selectors,
 * chained .locator(), .filter({ hasText }), .and(), .first(), .nth(), and .last().
 */
export function resolveLocatorStepsInDom(steps: LocatorStep[]): Element[] {
  const isVisible = (el: Element): boolean => {
    if (!el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  const normalizeText = (el: Element): string => {
    const raw = (el as HTMLElement).innerText ?? el.textContent ?? "";
    return raw.replace(/\s+/g, " ").trim();
  };

  const splitTopLevelCommas = (sel: string): string[] => {
    const parts: string[] = [];
    let cur = "";
    let depthParen = 0;
    let depthBracket = 0;
    let quote: string | null = null;
    for (let i = 0; i < sel.length; i++) {
      const ch = sel[i];
      if (quote) {
        cur += ch;
        if (ch === "\\" && i + 1 < sel.length) {
          cur += sel[++i];
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        cur += ch;
      } else if (ch === "(") {
        depthParen++;
        cur += ch;
      } else if (ch === ")") {
        if (depthParen > 0) depthParen--;
        cur += ch;
      } else if (ch === "[") {
        depthBracket++;
        cur += ch;
      } else if (ch === "]") {
        if (depthBracket > 0) depthBracket--;
        cur += ch;
      } else if (ch === "," && depthParen === 0 && depthBracket === 0) {
        if (cur.trim()) parts.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) parts.push(cur.trim());
    return parts;
  };

  const parseBranch = (branch: string): { css: string; requireVisible: boolean; hasTexts: string[] } => {
    let requireVisible = false;
    const hasTexts: string[] = [];
    let out = "";
    let i = 0;
    let quote: string | null = null;

    while (i < branch.length) {
      const ch = branch[i];
      if (quote) {
        out += ch;
        if (ch === "\\" && i + 1 < branch.length) {
          out += branch[++i];
        } else if (ch === quote) {
          quote = null;
        }
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        out += ch;
        i++;
        continue;
      }
      if (branch.startsWith(":visible", i)) {
        const after = branch[i + 8];
        if (!after || !/[a-zA-Z0-9_-]/.test(after)) {
          requireVisible = true;
          i += 8;
          continue;
        }
      }
      if (branch.startsWith(":has-text(", i)) {
        let j = i + 10;
        let innerQuote: string | null = null;
        let depth = 1;
        let rawArg = "";
        while (j < branch.length && depth > 0) {
          const c = branch[j];
          if (innerQuote) {
            if (c === "\\" && j + 1 < branch.length) {
              rawArg += branch[j + 1];
              j += 2;
              continue;
            }
            if (c === innerQuote) {
              innerQuote = null;
            } else {
              rawArg += c;
            }
            j++;
            continue;
          }
          if (c === '"' || c === "'") {
            innerQuote = c;
            j++;
            continue;
          }
          if (c === "(") depth++;
          else if (c === ")") {
            depth--;
            if (depth === 0) {
              j++;
              break;
            }
          }
          rawArg += c;
          j++;
        }
        hasTexts.push(rawArg.replace(/\s+/g, " ").trim().toLowerCase());
        i = j;
        continue;
      }
      out += ch;
      i++;
    }

    return { css: out.trim() || "*", requireVisible, hasTexts };
  };

  const sortDocOrder = (els: Element[]): Element[] => {
    if (els.length <= 1) return els;
    return els.sort((a, b) => {
      if (a === b) return 0;
      const pos = a.compareDocumentPosition(b);
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
      if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
      return 0;
    });
  };

  const querySelectorAcrossRoots = (roots: ParentNode[], selector: string): Element[] => {
    const trimmed = selector.trim();
    if (trimmed.startsWith("xpath=")) {
      const expr = trimmed.slice(6);
      const found = new Set<Element>();
      for (const root of roots) {
        try {
          const snap = document.evaluate(expr, root, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
          for (let k = 0; k < snap.snapshotLength; k++) {
            const node = snap.snapshotItem(k);
            if (node && node.nodeType === Node.ELEMENT_NODE) {
              found.add(node as Element);
            }
          }
        } catch {
          // Invalid XPath for this root
        }
      }
      return sortDocOrder(Array.from(found));
    }

    const branches = splitTopLevelCommas(trimmed);
    const found = new Set<Element>();
    for (const branch of branches) {
      const parsed = parseBranch(branch);
      for (const root of roots) {
        let matched: NodeListOf<Element>;
        try {
          matched = root.querySelectorAll(parsed.css);
        } catch {
          continue;
        }
        for (const el of Array.from(matched)) {
          if (parsed.requireVisible && !isVisible(el)) continue;
          if (parsed.hasTexts.length > 0) {
            const txt = normalizeText(el).toLowerCase();
            if (!parsed.hasTexts.every((needle) => txt.includes(needle))) continue;
          }
          found.add(el);
        }
      }
    }
    return sortDocOrder(Array.from(found));
  };

  const evalChain = (chain: LocatorStep[], initialRoots: ParentNode[]): Element[] => {
    let currentRoots: ParentNode[] = initialRoots;
    let currentEls: Element[] = [];
    let hasElements = false;

    for (const step of chain) {
      if (step.kind === "selector") {
        currentEls = querySelectorAcrossRoots(hasElements ? currentEls : currentRoots, step.selector);
        hasElements = true;
      } else if (step.kind === "filter") {
        if (!hasElements) continue;
        if (step.hasTextRegex) {
          const safeFlags = step.hasTextRegex.flags.replace(/[gy]/g, "");
          const re = new RegExp(step.hasTextRegex.source, safeFlags);
          currentEls = currentEls.filter((el) => re.test(normalizeText(el)));
        } else if (step.hasText !== undefined) {
          const needle = step.hasText.replace(/\s+/g, " ").trim().toLowerCase();
          currentEls = currentEls.filter((el) => normalizeText(el).toLowerCase().includes(needle));
        }
      } else if (step.kind === "and") {
        if (!hasElements) continue;
        const otherSet = new Set(evalChain(step.steps, [document]));
        currentEls = currentEls.filter((el) => otherSet.has(el));
      } else if (step.kind === "nth") {
        if (!hasElements) continue;
        const idx = step.index < 0 ? currentEls.length + step.index : step.index;
        currentEls = idx >= 0 && idx < currentEls.length ? [currentEls[idx]] : [];
      }
    }
    return currentEls;
  };

  return evalChain(steps, [document]);
}

// Inline function source wrapper so page.evaluate receives a self-contained pure JS function
function buildResolveAndRunSource(bodyJs: string): string {
  return `(function(payload) {
    const resolveLocatorStepsInDom = ${resolveLocatorStepsInDom.toString()};
    const isVisible = (el) => {
      if (!el || !el.isConnected) return false;
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const elements = resolveLocatorStepsInDom(payload.steps);
    ${bodyJs}
  })`;
}

export class EgoLocator implements FlowLocator {
  constructor(
    private readonly egoPage: EgoPage,
    public readonly steps: LocatorStep[],
  ) {}

  private describe(): string {
    return this.steps
      .map((s) => {
        if (s.kind === "selector") return s.selector;
        if (s.kind === "nth") return `nth(${s.index})`;
        if (s.kind === "filter") return `filter(${s.hasTextRegex ? `/${s.hasTextRegex.source}/${s.hasTextRegex.flags}` : JSON.stringify(s.hasText)})`;
        return "and(...)";
      })
      .join(" >> ");
  }

  private async runOnDom<R>(bodyJs: string, extra: Record<string, unknown> = {}): Promise<R> {
    const fnSource = buildResolveAndRunSource(bodyJs);
    return this.egoPage.evaluateSource<R>(fnSource, { steps: this.steps, ...extra }, true);
  }

  locator(selector: string): FlowLocator {
    return new EgoLocator(this.egoPage, [...this.steps, { kind: "selector", selector }]);
  }

  filter(options: { hasText?: string | RegExp }): FlowLocator {
    if (options.hasText instanceof RegExp) {
      return new EgoLocator(this.egoPage, [
        ...this.steps,
        { kind: "filter", hasTextRegex: { source: options.hasText.source, flags: options.hasText.flags } },
      ]);
    }
    return new EgoLocator(this.egoPage, [...this.steps, { kind: "filter", hasText: options.hasText }]);
  }

  and(other: FlowLocator): FlowLocator {
    const otherSteps = other instanceof EgoLocator ? other.steps : [];
    return new EgoLocator(this.egoPage, [...this.steps, { kind: "and", steps: otherSteps }]);
  }

  first(): FlowLocator {
    return this.nth(0);
  }

  last(): FlowLocator {
    return this.nth(-1);
  }

  nth(index: number): FlowLocator {
    return new EgoLocator(this.egoPage, [...this.steps, { kind: "nth", index }]);
  }

  page(): FlowPage {
    return this.egoPage;
  }

  async count(): Promise<number> {
    return this.runOnDom<number>("return elements.length;");
  }

  async isVisible(): Promise<boolean> {
    return this.runOnDom<boolean>("return elements.length > 0 && isVisible(elements[0]);");
  }

  async isDisabled(): Promise<boolean> {
    return this.runOnDom<boolean>(`
      const el = elements[0];
      if (!el) return true;
      return Boolean(el.disabled || el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true");
    `);
  }

  async waitFor(options: { state?: "attached" | "detached" | "visible" | "hidden"; timeout?: number } = {}): Promise<void> {
    const state = options.state ?? "visible";
    const timeout = options.timeout ?? 30_000;
    const deadline = Date.now() + timeout;

    while (true) {
      const check = await this.runOnDom<{ attached: boolean; visible: boolean }>(`
        const el = elements[0];
        return { attached: Boolean(el && el.isConnected), visible: Boolean(el && isVisible(el)) };
      `).catch(() => ({ attached: false, visible: false }));

      const satisfied =
        (state === "attached" && check.attached) ||
        (state === "detached" && !check.attached) ||
        (state === "visible" && check.visible) ||
        (state === "hidden" && !check.visible);

      if (satisfied) {
        await this.egoPage.syncUrl().catch(() => {});
        return;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out after ${timeout}ms waiting for locator (${this.describe()}) to be ${state}.`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  async scrollIntoViewIfNeeded(options?: { timeout?: number }): Promise<void> {
    await this.waitFor({ state: "attached", timeout: options?.timeout ?? 10_000 });
    await this.runOnDom<void>(`
      const el = elements[0];
      if (el) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    `);
  }

  async boundingBox(options?: { timeout?: number }): Promise<BoundingBox | null> {
    const timeout = options?.timeout ?? 5_000;
    const deadline = Date.now() + timeout;
    while (true) {
      const box = await this.runOnDom<BoundingBox | null>(`
        const el = elements[0];
        if (!el || !el.isConnected) return null;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      `);
      if (box) return box;
      if (Date.now() >= deadline) return null;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  private async resolveClickPoint(options: { force?: boolean; timeout?: number }): Promise<{ x: number; y: number }> {
    const timeout = options.timeout ?? 15_000;
    await this.waitFor({ state: options.force ? "attached" : "visible", timeout });
    const pt = await this.runOnDom<{ x: number; y: number } | null>(`
      const el = elements[0];
      if (!el) return null;
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      const vw = window.innerWidth || 1440;
      const vh = window.innerHeight || 960;
      const x = Math.max(1, Math.min(vw - 1, r.left + r.width / 2));
      const y = Math.max(1, Math.min(vh - 1, r.top + r.height / 2));
      return { x, y };
    `);
    if (!pt) {
      throw new Error(`Element (${this.describe()}) has zero bounding box and cannot be clicked.`);
    }
    return pt;
  }

  async click(options: { force?: boolean; timeout?: number } = {}): Promise<void> {
    const pt = await this.resolveClickPoint(options);
    await this.egoPage.mouse.click(pt.x, pt.y);
  }

  async hover(options: { force?: boolean; timeout?: number } = {}): Promise<void> {
    const pt = await this.resolveClickPoint(options);
    await this.egoPage.mouse.move(pt.x, pt.y);
  }

  async focus(options: { timeout?: number } = {}): Promise<void> {
    await this.waitFor({ state: "visible", timeout: options.timeout ?? 10_000 });
    await this.runOnDom<void>(`
      const el = elements[0];
      if (el) {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        if (typeof el.focus === "function") el.focus();
      }
    `);
  }

  async fill(value: string, options: { timeout?: number } = {}): Promise<void> {
    await this.waitFor({ state: "visible", timeout: options.timeout ?? 10_000 });
    await this.runOnDom<void>(`
      const el = elements[0];
      if (!el) throw new Error("Target element not found for fill.");
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      if (typeof el.focus === "function") el.focus();
      if (typeof el.select === "function") {
        el.select();
      } else if (el.isContentEditable) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
    `);
    await this.egoPage.keyboard.press("Control+A").catch(() => {});
    await this.egoPage.keyboard.press("Backspace");
    if (value.length > 0) {
      await this.egoPage.keyboard.insertText(value);
    }
  }

  async press(key: string, options: { timeout?: number } = {}): Promise<void> {
    await this.focus(options);
    await this.egoPage.keyboard.press(key);
  }

  async inputValue(options: { timeout?: number } = {}): Promise<string> {
    await this.waitFor({ state: "attached", timeout: options.timeout ?? 10_000 });
    return this.runOnDom<string>(`
      const el = elements[0];
      if (!el) throw new Error("Element not found for inputValue.");
      return typeof el.value === "string" ? el.value : "";
    `);
  }

  async innerText(options: { timeout?: number } = {}): Promise<string> {
    await this.waitFor({ state: "attached", timeout: options.timeout ?? 10_000 });
    return this.runOnDom<string>(`
      const el = elements[0];
      if (!el) throw new Error("Element not found for innerText.");
      return el.innerText ?? el.textContent ?? "";
    `);
  }

  async textContent(options: { timeout?: number } = {}): Promise<string | null> {
    await this.waitFor({ state: "attached", timeout: options.timeout ?? 10_000 });
    return this.runOnDom<string | null>(`
      const el = elements[0];
      return el ? el.textContent : null;
    `);
  }

  async allTextContents(): Promise<string[]> {
    return this.runOnDom<string[]>(`
      return elements.map((el) => el.textContent ?? "");
    `);
  }

  async getAttribute(name: string, options: { timeout?: number } = {}): Promise<string | null> {
    await this.waitFor({ state: "attached", timeout: options.timeout ?? 10_000 });
    return this.runOnDom<string | null>(
      `
      const el = elements[0];
      return el ? el.getAttribute(payload.attrName) : null;
    `,
      { attrName: name },
    );
  }

  async dragTo(target: FlowLocator, options: { timeout?: number } = {}): Promise<void> {
    const timeout = options.timeout ?? 8_000;
    await this.scrollIntoViewIfNeeded({ timeout }).catch(() => {});
    await target.scrollIntoViewIfNeeded({ timeout }).catch(() => {});
    const srcBox = await this.boundingBox({ timeout });
    const dstBox = await target.boundingBox({ timeout });
    if (!srcBox || !dstBox) {
      throw new Error(`Could not compute bounding boxes for dragTo (${this.describe()}).`);
    }
    const sx = srcBox.x + srcBox.width / 2;
    const sy = srcBox.y + srcBox.height / 2;
    const dx = dstBox.x + dstBox.width / 2;
    const dy = dstBox.y + dstBox.height / 2;
    await this.egoPage.mouse.move(sx, sy);
    await this.egoPage.mouse.down();
    await this.egoPage.mouse.move(sx + 16, sy + 16, { steps: 4 });
    await this.egoPage.mouse.move(dx, dy, { steps: 12 });
    await this.egoPage.mouse.up();
  }

  async evaluate<R, Arg = unknown>(
    fn: (el: Element, arg: Arg) => R | Promise<R>,
    arg?: Arg,
    options?: { timeout?: number },
  ): Promise<R> {
    await this.waitFor({ state: "attached", timeout: options?.timeout ?? 10_000 });
    const fnSource = `(async function(payload) {
      const resolveLocatorStepsInDom = ${resolveLocatorStepsInDom.toString()};
      const elements = resolveLocatorStepsInDom(payload.steps);
      if (!elements[0]) throw new Error("Element not found for locator.evaluate.");
      const userFn = ${fn.toString()};
      return await userFn(elements[0], payload.userArg);
    })`;
    return this.egoPage.evaluateSource<R>(fnSource, { steps: this.steps, userArg: arg }, true);
  }

  async evaluateAll<R, Arg = unknown>(fn: (els: Element[], arg: Arg) => R | Promise<R>, arg?: Arg): Promise<R> {
    const fnSource = `(async function(payload) {
      const resolveLocatorStepsInDom = ${resolveLocatorStepsInDom.toString()};
      const elements = resolveLocatorStepsInDom(payload.steps);
      const userFn = ${fn.toString()};
      return await userFn(elements, payload.userArg);
    })`;
    return this.egoPage.evaluateSource<R>(fnSource, { steps: this.steps, userArg: arg }, true);
  }
}

export class EgoPage implements FlowPage {
  private cachedUrl: string;
  private closed = false;
  public readonly mouse: FlowMouse;
  public readonly keyboard: FlowKeyboard;

  constructor(
    private readonly bridge: EgoBridge,
    public readonly label: string,
    public readonly targetId: string,
    initialUrl: string,
  ) {
    this.cachedUrl = initialUrl;

    this.mouse = {
      click: async (x, y, options) => {
        const res = await this.bridge.call<{ url?: string }>("page.mouse.click", {
          pageLabel: this.label,
          x,
          y,
          options,
        });
        if (res.url) this.cachedUrl = res.url;
      },
      move: async (x, y, options) => {
        await this.bridge.call("page.mouse.move", {
          pageLabel: this.label,
          x,
          y,
          options,
        });
      },
      down: async (options) => {
        await this.bridge.call("page.mouse.down", {
          pageLabel: this.label,
          options,
        });
      },
      up: async (options) => {
        const res = await this.bridge.call<{ url?: string }>("page.mouse.up", {
          pageLabel: this.label,
          options,
        });
        if (res.url) this.cachedUrl = res.url;
      },
      wheel: async (deltaX, deltaY) => {
        await this.bridge.call("page.mouse.wheel", {
          pageLabel: this.label,
          deltaX,
          deltaY,
        });
      },
    };

    this.keyboard = {
      down: async (key) => {
        await this.bridge.call("page.keyboard.down", { pageLabel: this.label, key });
      },
      up: async (key) => {
        await this.bridge.call("page.keyboard.up", { pageLabel: this.label, key });
      },
      press: async (key, options) => {
        const res = await this.bridge.call<{ url?: string }>("page.keyboard.press", {
          pageLabel: this.label,
          key,
          options,
        });
        if (res.url) this.cachedUrl = res.url;
      },
      type: async (text, options) => {
        await this.bridge.call("page.keyboard.type", { pageLabel: this.label, text, options });
      },
      insertText: async (text) => {
        await this.bridge.call("page.keyboard.insertText", { pageLabel: this.label, text });
      },
    };
  }

  url(): string {
    return this.cachedUrl;
  }

  async syncUrl(): Promise<string> {
    const res = await this.bridge.call<{ url: string }>("page.url", { pageLabel: this.label });
    this.cachedUrl = res.url;
    return res.url;
  }

  async title(): Promise<string> {
    const res = await this.bridge.call<{ title: string }>("page.title", { pageLabel: this.label });
    return res.title;
  }

  isClosed(): boolean {
    return this.closed || !this.bridge.isConnected();
  }

  markClosed(): void {
    this.closed = true;
  }

  async goto(
    url: string,
    options?: { waitUntil?: "commit" | "domcontentloaded" | "load" | "networkidle"; timeout?: number },
  ): Promise<unknown> {
    const timeout = options?.timeout ?? 45_000;
    const res = await this.bridge.call<{ url: string }>(
      "page.goto",
      {
        pageLabel: this.label,
        url,
        waitUntil: options?.waitUntil || "domcontentloaded",
        timeout,
      },
      { timeoutMs: timeout + 10_000 },
    );
    this.cachedUrl = res.url;
    return res;
  }

  async reload(
    options?: { waitUntil?: "commit" | "domcontentloaded" | "load" | "networkidle"; timeout?: number },
  ): Promise<unknown> {
    const timeout = options?.timeout ?? 45_000;
    const res = await this.bridge.call<{ url: string }>(
      "page.reload",
      {
        pageLabel: this.label,
        waitUntil: options?.waitUntil || "domcontentloaded",
        timeout,
      },
      { timeoutMs: timeout + 10_000 },
    );
    this.cachedUrl = res.url;
    return res;
  }

  async waitForURL(
    matcher: string | RegExp | ((url: URL) => boolean),
    options?: { timeout?: number },
  ): Promise<void> {
    const timeout = options?.timeout ?? 30_000;
    const deadline = Date.now() + timeout;
    const matches = (rawUrl: string): boolean => {
      if (typeof matcher === "string") return rawUrl === matcher;
      if (matcher instanceof RegExp) return matcher.test(rawUrl);
      try {
        return matcher(new URL(rawUrl));
      } catch {
        return false;
      }
    };

    while (true) {
      const current = await this.syncUrl();
      if (matches(current)) return;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out after ${timeout}ms waiting for URL (current: ${current}).`);
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  async waitForTimeout(timeout: number): Promise<void> {
    const res = await this.bridge.call<{ url?: string }>(
      "page.waitForTimeout",
      { pageLabel: this.label, timeout },
      { timeoutMs: timeout + 15_000 },
    );
    if (res.url) this.cachedUrl = res.url;
  }

  async waitForEvent(event: "filechooser", options?: { timeout?: number }): Promise<FlowFileChooser> {
    if (event !== "filechooser") {
      throw new Error(`Unsupported EgoPage event: ${event}`);
    }
    const timeout = options?.timeout ?? 10_000;
    // Prefer FlowBrowserManager.uploadWithFileChooser() for strict arm-before-click sequencing.
    const armed = await this.bridge.call<{ id: string }>("fileChooser.arm", {
      pageLabel: this.label,
      timeout,
    });
    try {
      await this.bridge.call(
        "fileChooser.wait",
        { id: armed.id },
        { timeoutMs: timeout + 10_000 },
      );
    } catch (err) {
      await this.bridge.call("fileChooser.cancel", { id: armed.id }, { autoLaunch: false }).catch(() => {});
      throw err;
    }
    return {
      setFiles: async (files: string | string[]) => {
        await this.bridge.call("fileChooser.setFiles", { id: armed.id, files }, { timeoutMs: 30_000 });
      },
    };
  }

  async evaluateSource<R>(fnSource: string, arg?: unknown, hasArg = false): Promise<R> {
    const res = await this.bridge.call<{ value: R }>(
      "page.evaluate",
      {
        pageLabel: this.label,
        fnSource,
        isFunction: true,
        hasArg,
        arg,
      },
      { timeoutMs: 45_000 },
    );
    return res.value;
  }

  async evaluate<R>(fn: (() => R | Promise<R>) | string): Promise<R>;
  async evaluate<R, Arg>(fn: (arg: Arg) => R | Promise<R>, arg: Arg): Promise<R>;
  async evaluate<R, Arg = unknown>(fn: ((arg: Arg) => R | Promise<R>) | string, arg?: Arg): Promise<R> {
    const hasArg = arguments.length >= 2;
    if (typeof fn === "string") {
      const res = await this.bridge.call<{ value: R }>(
        "page.evaluate",
        { pageLabel: this.label, fnSource: fn, isFunction: false, hasArg: false },
        { timeoutMs: 45_000 },
      );
      return res.value;
    }
    return this.evaluateSource<R>(fn.toString(), arg, hasArg);
  }

  locator(selector: string): FlowLocator {
    return new EgoLocator(this, [{ kind: "selector", selector }]);
  }

  async screenshot(outPath: string, fullPage = false): Promise<string> {
    const res = await this.bridge.call<{ path: string }>(
      "page.screenshot",
      { pageLabel: this.label, path: outPath, fullPage },
      { timeoutMs: 25_000 },
    );
    return res.path || outPath;
  }

  async cdp<T = unknown>(method: string, cdpParams?: Record<string, unknown>, timeout?: number): Promise<T> {
    return this.bridge.call<T>(
      "page.cdp",
      { pageLabel: this.label, method, cdpParams, timeout },
      { timeoutMs: (timeout ?? 15_000) + 5_000 },
    );
  }

  async drainBatchExecute(): Promise<string[]> {
    const res = await this.bridge.call<{ texts: string[] }>(
      "page.drainBatchExecute",
      { pageLabel: this.label },
      { timeoutMs: 15_000 },
    );
    return res.texts || [];
  }
}

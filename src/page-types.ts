export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FlowFileChooser {
  setFiles(files: string | string[]): Promise<void>;
}

export interface FlowMouse {
  click(x: number, y: number, options?: { button?: "left" | "middle" | "right"; clickCount?: number; delay?: number }): Promise<void>;
  move(x: number, y: number, options?: { steps?: number }): Promise<void>;
  down(options?: { button?: "left" | "middle" | "right"; clickCount?: number }): Promise<void>;
  up(options?: { button?: "left" | "middle" | "right"; clickCount?: number }): Promise<void>;
  wheel(deltaX: number, deltaY: number): Promise<void>;
}

export interface FlowKeyboard {
  down(key: string): Promise<void>;
  up(key: string): Promise<void>;
  press(key: string, options?: { delay?: number }): Promise<void>;
  type(text: string, options?: { delay?: number }): Promise<void>;
  insertText(text: string): Promise<void>;
}

export interface FlowLocator {
  locator(selector: string): FlowLocator;
  filter(options: { hasText?: string | RegExp }): FlowLocator;
  and(other: FlowLocator): FlowLocator;
  first(): FlowLocator;
  last(): FlowLocator;
  nth(index: number): FlowLocator;
  count(): Promise<number>;
  isVisible(options?: { timeout?: number }): Promise<boolean>;
  isDisabled(options?: { timeout?: number }): Promise<boolean>;
  waitFor(options?: { state?: "attached" | "detached" | "visible" | "hidden"; timeout?: number }): Promise<void>;
  click(options?: { force?: boolean; timeout?: number }): Promise<void>;
  hover(options?: { force?: boolean; timeout?: number }): Promise<void>;
  fill(value: string, options?: { timeout?: number }): Promise<void>;
  press(key: string, options?: { timeout?: number }): Promise<void>;
  focus(options?: { timeout?: number }): Promise<void>;
  inputValue(options?: { timeout?: number }): Promise<string>;
  innerText(options?: { timeout?: number }): Promise<string>;
  textContent(options?: { timeout?: number }): Promise<string | null>;
  allTextContents(): Promise<string[]>;
  getAttribute(name: string, options?: { timeout?: number }): Promise<string | null>;
  scrollIntoViewIfNeeded(options?: { timeout?: number }): Promise<void>;
  boundingBox(options?: { timeout?: number }): Promise<BoundingBox | null>;
  dragTo(target: FlowLocator, options?: { timeout?: number }): Promise<void>;
  evaluate<R, Arg = unknown>(
    fn: (el: Element, arg: Arg) => R | Promise<R>,
    arg?: Arg,
    options?: { timeout?: number },
  ): Promise<R>;
  evaluateAll<R, Arg = unknown>(fn: (els: Element[], arg: Arg) => R | Promise<R>, arg?: Arg): Promise<R>;
  page(): FlowPage;
}

export interface FlowPage {
  url(): string;
  syncUrl?(): Promise<string>;
  title(): Promise<string>;
  isClosed(): boolean;
  goto(
    url: string,
    options?: { waitUntil?: "commit" | "domcontentloaded" | "load" | "networkidle"; timeout?: number },
  ): Promise<unknown>;
  reload(options?: { waitUntil?: "commit" | "domcontentloaded" | "load" | "networkidle"; timeout?: number }): Promise<unknown>;
  waitForURL(url: string | RegExp | ((url: URL) => boolean), options?: { timeout?: number }): Promise<void>;
  waitForTimeout(timeout: number): Promise<void>;
  waitForEvent(event: "filechooser", options?: { timeout?: number }): Promise<FlowFileChooser>;
  evaluate<R>(fn: (() => R | Promise<R>) | string): Promise<R>;
  evaluate<R, Arg>(fn: (arg: Arg) => R | Promise<R>, arg: Arg): Promise<R>;
  locator(selector: string): FlowLocator;
  mouse: FlowMouse;
  keyboard: FlowKeyboard;
}

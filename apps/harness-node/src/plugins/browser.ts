import { access } from "node:fs/promises";
import { chromium } from "playwright-core";
import type { Browser, Page } from "playwright-core";
import { z } from "zod";

const launchCandidates = () => [
  process.env.CLOUD_WEAVE_CHROME_PATH,
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/opt/google/chrome/chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  process.env.ProgramFiles && `${process.env.ProgramFiles}/Google/Chrome/Application/chrome.exe`,
];

export const browserEmptyInputSchema = z.strictObject({});
export const browserNavigateInputSchema = z.strictObject({
  url: z.url({ protocol: /^https?$/ }).max(4096),
});
export const browserClickInputSchema = z.strictObject({
  selector: z.string().min(1).max(500),
});

export function parseBrowserNavigateUrl(input: unknown): string {
  const { url } = browserNavigateInputSchema.parse(input);
  const parsed = new URL(url);
  if (parsed.username || parsed.password) throw new Error("Embedded browser credentials are unsupported");
  return url;
}

export class BrowserPlugin {
  private browser?: Browser;
  private page?: Promise<Page>;

  private async launch(): Promise<Page> {
    let executablePath: string | undefined;
    for (const candidate of launchCandidates()) {
      if (candidate && await access(candidate).then(() => true, () => false)) {
        executablePath = candidate;
        break;
      }
    }
    this.browser = await chromium.launch({ executablePath, chromiumSandbox: process.platform === "linux", timeout: 12_000 });
    this.browser.once("disconnected", () => { this.page = undefined; });
    const page = await this.browser.newPage({ acceptDownloads: false, viewport: { width: 1024, height: 768 } });
    page.setDefaultTimeout(10_000);
    await page.route("**/*", (route) => {
      const { protocol } = new URL(route.request().url());
      return ["http:", "https:", "data:", "blob:"].includes(protocol) ? route.continue() : route.abort();
    });
    return page;
  }

  private getPage(): Promise<Page> {
    this.page ??= this.launch().catch((error: unknown) => {
      this.page = undefined;
      throw error;
    });
    return this.page;
  }

  async close(): Promise<void> {
    await this.browser?.close();
  }

  async invoke(name: string, input: unknown, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const abort = () => { void this.close().catch(() => undefined); };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      switch (name) {
        case "browser.navigate": {
          const url = parseBrowserNavigateUrl(input);
          const page = await this.getPage();
          signal?.throwIfAborted();
          await page.goto(url, { waitUntil: "domcontentloaded" });
          return { url: page.url(), title: await page.title() };
        }
        case "browser.snapshot": {
          browserEmptyInputSchema.parse(input);
          const page = await this.getPage();
          signal?.throwIfAborted();
          return { url: page.url(), snapshot: (await page.locator("body").ariaSnapshot()).slice(0, 64_000) };
        }
        case "browser.screenshot": {
          browserEmptyInputSchema.parse(input);
          const page = await this.getPage();
          signal?.throwIfAborted();
          const data = await page.screenshot({ type: "jpeg", quality: 60, timeout: 10_000 });
          return { mimeType: "image/jpeg", base64: data.toString("base64") };
        }
        case "browser.click": {
          const { selector } = browserClickInputSchema.parse(input);
          const page = await this.getPage();
          signal?.throwIfAborted();
          await page.locator(selector).click();
          return { clicked: selector };
        }
        default:
          throw new Error("Unknown browser tool");
      }
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }
}

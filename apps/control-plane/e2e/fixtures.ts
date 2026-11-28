import type { AppRoute } from "@cloud-weave/protocol";
import { expect, test as base } from "@playwright/test";
import type { Page } from "@playwright/test";
import { E2E_EPOCH, E2E_EPOCH_MS } from "./constants.js";

export type Route = AppRoute;

interface Vitals {
  cls: number;
  maxInteractionMs: number;
  interactions: number;
  /** The elements behind each counted layout shift, so a CLS failure names its cause. */
  shifts: { value: number; at: number; sources: string[] }[];
  slowest: string;
}

interface Quality {
  /** Problems collected while the test ran: console errors, uncaught exceptions and 5xx responses. */
  problems: string[];
}

/** Slowest acceptable click-to-next-paint, the Core Web Vitals "good" INP bound. */
export const MAX_INTERACTION_MS = 200;
export const MAX_CLS = 0.01;

declare global {
  interface Window { __cloudWeaveVitals?: Vitals }
}

function observeVitals() {
  const vitals: Vitals = { cls: 0, maxInteractionMs: 0, interactions: 0, shifts: [], slowest: "" };
  const describe = (node: Node | null) => {
    if (!(node instanceof Element)) return node?.nodeName ?? "unknown";
    const id = node.getAttribute("data-testid");
    return `${node.tagName.toLowerCase()}${id ? `[data-testid=${id}]` : ""}${node.className && typeof node.className === "string" ? `.${node.className.split(" ").join(".")}` : ""}`;
  };
  window.__cloudWeaveVitals = vitals;
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      const shift = entry as PerformanceEntry & {
        value?: number; hadRecentInput?: boolean; sources?: { node: Node | null; previousRect: DOMRectReadOnly; currentRect: DOMRectReadOnly }[];
      };
      if (shift.hadRecentInput) continue;
      vitals.cls += shift.value ?? 0;
      const rect = ({ x, y, width, height }: DOMRectReadOnly) => `${Math.round(x)},${Math.round(y)} ${Math.round(width)}x${Math.round(height)}`;
      vitals.shifts.push({
        value: shift.value ?? 0, at: Math.round(entry.startTime),
        sources: (shift.sources ?? []).map(({ node, previousRect, currentRect }) => `${describe(node)} ${rect(previousRect)} -> ${rect(currentRect)}`),
      });
    }
  }).observe({ type: "layout-shift", buffered: true });
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      const timing = entry as PerformanceEntry & { interactionId?: number; target?: Node | null };
      if (!timing.interactionId) continue;
      vitals.interactions += 1;
      if (entry.duration > vitals.maxInteractionMs) {
        vitals.maxInteractionMs = entry.duration;
        vitals.slowest = `${entry.name} on ${describe(timing.target ?? null)}`;
      }
    }
  }).observe({ type: "event", durationThreshold: 16, buffered: true } as PerformanceObserverInit);
}

export async function vitals(page: Page): Promise<Vitals> {
  return page.evaluate(() => window.__cloudWeaveVitals ?? { cls: 0, maxInteractionMs: 0, interactions: 0, shifts: [], slowest: "" });
}

export async function expectNoHorizontalOverflow(page: Page) {
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth, "document must not scroll horizontally").toBeLessThanOrEqual(clientWidth);
}

export const test = base.extend<{ quality: Quality }>({
  quality: [async ({ page, request }, use) => {
    const problems: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") problems.push(`console.error: ${message.text()}`);
    });
    page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
    page.on("response", (response) => {
      if (response.status() >= 500) problems.push(`HTTP ${response.status()} ${response.request().method()} ${response.url()}`);
    });
    // Seed the deterministic workspace fixture before the app opens. User flows then run through the UI only.
    const seeded = await request.post("/api/seed", { data: { nowMs: E2E_EPOCH_MS } });
    expect(seeded.ok()).toBe(true);
    await page.clock.install({ time: new Date(E2E_EPOCH) });
    await page.addInitScript(observeVitals);

    await use({ problems });

    if (page.isClosed()) return;
    expect(problems, "console errors, page errors or 5xx responses").toEqual([]);
    await expectGoodVitals(page, "end of test");
  }, { auto: true }],
});

/**
 * Asserts layout stability, interaction latency and overflow for the current document. Call it before a
 * reload too, since the observers restart with each document.
 */
export async function expectGoodVitals(page: Page, label: string) {
  await expectNoHorizontalOverflow(page);
  const measured = await vitals(page);
  const info = test.info();
  console.log(`[vitals] ${info.project.name} ${info.titlePath.at(-1)?.slice(0, 32)} (${label}): CLS ${measured.cls.toFixed(4)}, ` +
    `slowest interaction ${Math.round(measured.maxInteractionMs)} ms of ${measured.interactions}`);
  await info.attach(`web-vitals ${label}`, { body: JSON.stringify(measured, null, 2), contentType: "application/json" });
  expect(measured.cls, `cumulative layout shift from ${JSON.stringify(measured.shifts)}`).toBeLessThan(MAX_CLS);
  expect(measured.maxInteractionMs, `slowest interaction (${measured.slowest})`).toBeLessThanOrEqual(MAX_INTERACTION_MS);
}

export { expect };

export async function openApp(page: Page, route: Route) {
  await page.goto(`/${route}`);
  await expect(page.getByTestId(`view-${route}`)).toBeVisible();
  await expect(page.getByTestId("clock")).toContainText("2026-11-27 10:0");
  await expectNoHorizontalOverflow(page);
}

export async function navigate(page: Page, route: Route) {
  await page.getByTestId(`nav-${route}`).click();
  await expect(page.getByTestId(`view-${route}`)).toBeVisible();
  await expect(page.getByTestId(`nav-${route}`)).toHaveAttribute("aria-current", "page");
  await expectNoHorizontalOverflow(page);
}

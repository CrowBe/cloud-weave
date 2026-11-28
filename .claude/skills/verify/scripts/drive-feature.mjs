#!/usr/bin/env node
// Drive one mapped feature through the real browser UI (Playwright Chromium) against a launched run,
// recording every action with its observed result, before/after screenshots, an ARIA snapshot, and side effects.
// Usage: node .claude/skills/verify/scripts/drive-feature.mjs --run-id <id> --feature <name> [--viewport desktop|mobile|both] [--headed]
//   features: fleet-and-leases | provider-auth-and-routing | agent-console-and-tools | trace-explorer-and-audit
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { api, args, E2E_EPOCH, importFromControlPlane, main, readRun } from "./lib.mjs";

const viewports = {
  desktop: { viewport: { width: 1440, height: 900 } },
  mobile: { viewport: { width: 390, height: 844 }, screen: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2.625 },
};

class Journey {
  constructor(page, expect, dir, viewport) {
    Object.assign(this, { page, expect, dir, viewport, steps: [] });
  }

  /** Runs one user action, then records what the UI shows afterwards. A failed observation fails the journey. */
  async step(label, action, observe) {
    const entry = { step: label, at: new Date().toISOString() };
    this.steps.push(entry);
    try {
      if (action) await action();
      entry.observed = observe ? await observe() : "ok";
      entry.ok = true;
    } catch (error) {
      entry.ok = false;
      entry.error = error.message.split("\n").slice(0, 6).join("\n");
      await this.page.screenshot({ path: join(this.dir, "failure.png"), fullPage: true }).catch(() => {});
      throw new Error(`${this.viewport}: step "${label}" failed: ${entry.error}`);
    }
  }

  text(testId) { return this.page.getByTestId(testId).innerText(); }
  async shot(name) { await this.page.screenshot({ path: join(this.dir, `${name}.png`), fullPage: true }); }
}

async function openRoute(journey, route) {
  const { page, expect } = journey;
  await journey.step(`open /${route}`, () => page.goto(`/${route}`), async () => {
    await expect(page.getByTestId(`view-${route}`)).toBeVisible();
    await expect(page.getByTestId("clock")).toContainText("2026-11-27 10:0");
    return { view: `view-${route}`, clock: await journey.text("clock"), nodes: await journey.text("node-count") };
  });
}

async function requestLease(journey, deviceId, scope, durationMs, reason) {
  const { page, expect } = journey;
  const dialog = page.getByTestId("grant-dialog");
  await journey.step(`request ${scope} on ${deviceId} (${durationMs / 1000}s) via grant-dialog`, async () => {
    await page.getByTestId("open-grant-dialog").click();
    await expect(dialog).toBeVisible();
    await dialog.getByTestId("grant-device").selectOption(deviceId);
    await dialog.getByTestId(`grant-scope-${scope}`).check();
    await dialog.getByTestId("grant-duration").selectOption(String(durationMs));
    await dialog.getByTestId("grant-reason").pressSequentially(reason);
    await dialog.getByTestId("grant-submit").click();
  }, async () => {
    await expect(dialog).toBeHidden();
    const request = page.locator('[data-testid^="lease-request-"]').filter({ hasText: reason });
    await expect(request).toHaveAttribute("data-status", "pending");
    return { request: await request.getAttribute("data-testid"), status: "pending" };
  });
  return page.locator('[data-testid^="lease-request-"]').filter({ hasText: reason });
}

const journeys = {
  async "fleet-and-leases"(journey, run) {
    const { page, expect, viewport } = journey;
    await openRoute(journey, "fleet");
    await journey.step("observe live fleet cards", null, async () => {
      await expect(page.getByTestId("node-count")).toHaveText("2/2");
      for (const id of ["arch-hypr-gpu01", "macbook-m4-max"]) await expect(page.getByTestId(`node-status-${id}`)).toHaveText("online");
      await expect(page.getByTestId("node-card-arch-hypr-gpu01")).toContainText("NVIDIA GeForce RTX 4090");
      await expect(page.getByTestId("node-fingerprint-arch-hypr-gpu01")).toHaveText(/Ed25519 ([0-9a-f]{2}:){7}[0-9a-f]{2}/);
      return {
        archGpu: await journey.text("node-gpu-arch-hypr-gpu01"), archVram: await journey.text("node-vram-pct-arch-hypr-gpu01"),
        archFingerprint: await journey.text("node-fingerprint-arch-hypr-gpu01"), macPower: await journey.text("node-power-macbook-m4-max"),
      };
    });
    await journey.shot("before");

    const admin = page.getByTestId("grant-toggle-macbook-m4-max-device:admin");
    await journey.step("toggle macbook device:admin grant off then on", async () => {
      await admin.uncheck();
      await expect(admin).not.toBeChecked();
      await admin.check();
    }, async () => { await expect(admin).toBeChecked(); return { "device:admin": "checked" }; });

    const reason = `verify ${run.runId} ${viewport} exec lease`;
    const request = await requestLease(journey, "arch-hypr-gpu01", "device:exec", 300_000, reason);
    const lease = page.locator("[data-request-id]").filter({ hasText: reason });
    await journey.step("approve the pending request", () => request.getByRole("button", { name: "Approve" }).click(), async () => {
      await expect(request).toHaveAttribute("data-status", "approved");
      await expect(lease).toHaveAttribute("data-status", "active");
      await expect(lease.locator('[data-testid^="lease-ttl-"]')).toHaveText(/^(4:5\d|5:00)$/);
      return { lease: await lease.getAttribute("data-testid"), ttl: await lease.locator('[data-testid^="lease-ttl-"]').innerText() };
    });
    const leaseId = (await lease.getAttribute("data-testid")).replace(/^lease-/, "");
    await journey.step("revoke the active lease", () => lease.getByRole("button", { name: "Revoke" }).click(), async () => {
      await expect(lease).toHaveAttribute("data-status", "revoked");
      return { status: "revoked" };
    });

    const denied = await requestLease(journey, "macbook-m4-max", "device:inference", 60_000, `verify ${run.runId} ${viewport} denied`);
    await journey.step("deny a request", () => denied.getByRole("button", { name: "Deny" }).click(), async () => {
      await expect(denied).toHaveAttribute("data-status", "denied");
      return { status: "denied" };
    });

    const shortReason = `verify ${run.runId} ${viewport} short lease`;
    const short = await requestLease(journey, "macbook-m4-max", "device:inference", 60_000, shortReason);
    const shortLease = page.locator("[data-request-id]").filter({ hasText: shortReason });
    await journey.step("approve a 60s lease and fast-forward the clock 01:05", async () => {
      await short.getByRole("button", { name: "Approve" }).click();
      await expect(shortLease).toHaveAttribute("data-status", "active");
      await page.clock.fastForward("01:05");
    }, async () => {
      await expect(shortLease).toHaveAttribute("data-status", "expired");
      return { status: "expired", ttl: await shortLease.locator('[data-testid^="lease-ttl-"]').innerText() };
    });

    await journey.step("revoke all leases", () => page.getByTestId("lease-revoke-all").click(), async () => {
      await expect(page.getByTestId("notice-status")).toContainText("Revoked");
      return { notice: await journey.text("notice-status") };
    });

    const mutations = [];
    await journey.step("switch role to viewer and force-click locked controls", async () => {
      await page.getByTestId("role-switcher").selectOption("viewer");
      await expect(page.getByTestId("permission-note")).toHaveAttribute("data-locked", "true");
      page.on("request", (sent) => { if (sent.method() !== "GET") mutations.push(`${sent.method()} ${sent.url()}`); });
      await page.getByTestId("lease-revoke-all").click({ force: true });
      await page.getByTestId("open-grant-dialog").click({ force: true });
    }, async () => {
      await expect(page.getByTestId("grant-dialog")).toBeHidden();
      await expect(page.getByTestId("grant-toggle-arch-hypr-gpu01-device:exec")).toBeDisabled();
      if (mutations.length) throw new Error(`viewer sent mutations: ${mutations.join(", ")}`);
      return { permissionNote: await journey.text("permission-note"), mutations };
    });
    await journey.shot("after");
    await page.getByTestId("role-switcher").selectOption("owner");

    // Side effects: read the stored state back through the API, a second view the browser did not render.
    const leases = await api(run.baseUrl, "/api/fleet/leases?deviceId=arch-hypr-gpu01");
    const audit = await api(run.baseUrl, "/api/traces/audit?permission=fleet:approve_lease");
    const stored = leases.json.find((entry) => entry.id === leaseId);
    if (stored?.status !== "revoked") throw new Error(`lease ${leaseId} is ${stored?.status} in /api/fleet/leases, expected revoked`);
    if (!audit.json.length) throw new Error("no fleet:approve_lease audit rows");
    return { leaseId, storedLeaseStatus: stored.status, approveAuditRows: audit.json.length };
  },

  async "provider-auth-and-routing"(journey) {
    const { page, expect, viewport } = journey;
    await openRoute(journey, "providers");
    await journey.shot("before");
    for (const provider of ["codex", "gemini"]) {
      const card = page.getByTestId(`provider-card-${provider}`);
      const vault = card.getByTestId(`provider-vault-${provider}`);
      if (await vault.getAttribute("data-encrypted") === "true") {
        await journey.step(`disconnect ${provider}`, () => card.getByTestId(`provider-disconnect-${provider}`).click(),
          async () => { await expect(vault).toHaveAttribute("data-encrypted", "false"); return { encrypted: false }; });
      }
      const dialog = page.getByTestId("oauth-dialog");
      await journey.step(`connect ${provider} through PKCE dialog`, async () => {
        await card.getByTestId(`provider-connect-${provider}`).click();
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId("oauth-challenge")).toHaveText(/^[A-Za-z0-9_-]{43}$/);
        await dialog.getByTestId("oauth-authorize").click();
      }, async () => {
        await expect(dialog).toBeHidden();
        await expect(card.getByTestId(`provider-status-${provider}`)).toHaveText("connected");
        await expect(vault).toHaveAttribute("data-encrypted", "true");
        return { status: "connected", authMode: await journey.text(`provider-auth-mode-${provider}`), vault: await vault.innerText() };
      });
      await journey.step(`test ${provider}`, () => card.getByTestId(`provider-test-${provider}`).click(), async () => {
        await expect(card.getByTestId(`provider-test-status-${provider}`)).toHaveText("ok");
        return { test: "ok", validated: await journey.text(`provider-validated-${provider}`) };
      });
    }
    const mode = viewport === "desktop" ? "latency_first" : "cost_first";
    const form = page.getByTestId("routing-policy-form");
    await journey.step(`save routing policy ${mode}`, async () => {
      await form.getByTestId(`policy-mode-${mode}`).check();
      await form.getByTestId("policy-allow-local-gpu").check();
      await form.getByTestId("policy-threshold").fill("2");
      await page.getByTestId("save-routing-policy").click();
    }, async () => {
      await expect(page.getByTestId("policy-dirty")).toHaveText("saved");
      return { notice: await journey.text("notice-status") };
    });
    await journey.step("reload and confirm the policy persisted", () => page.reload(), async () => {
      await expect(form.getByTestId(`policy-mode-${mode}`)).toBeChecked();
      await expect(form.getByTestId("policy-threshold-value")).toHaveText("high");
      return { mode, threshold: "high" };
    });
    await journey.shot("after");
    const policy = await api(journey.run.baseUrl, "/api/providers/routing-policy");
    if (policy.json.mode !== mode) throw new Error(`stored routing policy mode is ${policy.json.mode}`);
    return { storedPolicy: policy.json };
  },

  async "agent-console-and-tools"(journey, run) {
    const { page, expect } = journey;
    await openRoute(journey, "fleet");
    await journey.step("revoke leftover leases so the guardrail pauses", () => page.getByTestId("lease-revoke-all").click(),
      async () => { await expect(page.getByTestId("notice-status")).toContainText("Revoked"); return { notice: await journey.text("notice-status") }; });
    await journey.step("navigate to Console", () => page.getByTestId("nav-console").click(), async () => {
      await expect(page.getByTestId("view-console")).toBeVisible();
      return { ariaCurrent: await page.getByTestId("nav-console").getAttribute("aria-current") };
    });
    const switcher = page.getByTestId("session-switcher");
    const previous = await switcher.inputValue();
    await journey.step("start a new session", () => page.getByTestId("console-new-session").click(), async () => {
      await expect(switcher).not.toHaveValue(previous);
      await expect(page.getByTestId("console-socket-status")).toHaveText("ws open");
      return { session: await switcher.inputValue(), socket: "ws open" };
    });
    await journey.shot("before");
    await journey.step("pick the fs.write preset and send", async () => {
      await page.getByTestId("console-preset-0").click();
      await expect(page.getByTestId("console-input")).toHaveValue("Write the Cloud Weave demo file using fs.write.");
      await page.getByTestId("console-send").click();
    }, async () => {
      const banner = page.getByTestId("guardrail-approval-banner");
      await expect(page.getByTestId("thought-block")).toContainText("Checking capability access.");
      await expect(page.getByTestId("routing-badge")).toContainText("arch-hypr-gpu01");
      await expect(page.getByTestId("node-schedule-panel")).toContainText("macbook-m4-max");
      await expect(page.getByTestId("lint-repair-badge")).toContainText("auto-repaired 3 fields");
      await expect(banner).toHaveAttribute("data-status", "pending");
      await expect(banner).toContainText("high risk");
      await expect(page.getByTestId("run-status")).toContainText("awaiting approval");
      return {
        routing: await journey.text("routing-badge"), pinned: await page.getByTestId("pinned-tools").locator("li").allInnerTexts(),
        lint: (await journey.text("lint-repair-badge")).split("\n")[0], banner: await banner.innerText(),
      };
    });
    await journey.shot("paused");
    await journey.step("approve & execute from the guardrail banner", () => page.getByTestId("guardrail-approve").click(), async () => {
      await expect(page.getByTestId("guardrail-approval-banner")).toHaveAttribute("data-status", "approved");
      await expect(page.getByTestId("tool-result")).toHaveAttribute("data-status", "ok");
      await expect(page.getByTestId("console-run")).toHaveAttribute("data-status", "done");
      return { output: await journey.text("tool-output-panel"), runStatus: await journey.text("run-status") };
    });
    await journey.shot("after");
    const file = join(run.fleetDir, "arch-hypr-gpu01", "files", "cloud-weave-demo.txt");
    const content = await readFile(file, "utf8");
    if (content !== "Cloud Weave verified") throw new Error(`${file} contains ${JSON.stringify(content)}`);
    await page.getByTestId("nav-fleet").click();
    await page.getByTestId("lease-revoke-all").click();
    await expect(page.getByTestId("notice-status")).toContainText("Revoked 1 active lease");
    return { nodeFile: file, nodeFileContent: content, postRunRevoke: await journey.text("notice-status") };
  },

  async "trace-explorer-and-audit"(journey) {
    const { page, expect } = journey;
    await openRoute(journey, "traces");
    await journey.shot("before");
    await journey.step("read the KPI strip", null, async () => {
      await expect(page.getByTestId("kpi-spans").locator("strong")).not.toHaveText("0");
      return { kpis: await journey.text("trace-kpis") };
    });
    const rows = page.getByTestId("span-table").locator("tbody tr");
    await journey.step("type device.invoke into trace search", () => page.getByTestId("trace-search").pressSequentially("device.invoke"), async () => {
      await expect(rows.first()).toHaveAttribute("data-span-name", "device.invoke");
      const names = await rows.evaluateAll((elements) => elements.map((element) => element.getAttribute("data-span-name")));
      if (names.some((name) => name !== "device.invoke")) throw new Error(`unfiltered rows: ${names}`);
      return { rows: names.length };
    });
    await journey.step("open the device.invoke span detail dialog", () => rows.first().getByRole("button").click(), async () => {
      const dialog = page.getByTestId("span-detail-dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText("arch-hypr-gpu01");
      return { heading: await dialog.getByRole("heading", { level: 1 }).innerText() };
    });
    await journey.shot("span-dialog");
    await journey.step("close with Escape", () => page.keyboard.press("Escape"), async () => {
      await expect(page.getByTestId("span-detail-dialog")).toBeHidden();
      return { dialog: "hidden" };
    });
    await journey.step("open the Repairs tab", () => page.getByTestId("tab-repairs").click(), async () => {
      const paths = await page.getByTestId("repair-list").getByTestId("repair-path").allTextContents();
      for (const path of ["$tool", "$arguments", "$arguments.pth"]) if (!paths.includes(path)) throw new Error(`missing repair ${path}`);
      return { repairPaths: [...new Set(paths)] };
    });
    await journey.step("open the Audit tab", () => page.getByTestId("tab-audit").click(), async () => {
      await expect(page.getByTestId("audit-table")).toContainText("device:register");
      return { auditRows: await page.getByTestId("audit-row").count() };
    });
    await journey.shot("after");
    return {};
  },
};

await main(async () => {
  const { runId, values } = args({ feature: { type: "string" }, viewport: { type: "string" }, headed: { type: "boolean" } });
  const feature = values.feature;
  if (!Object.hasOwn(journeys, feature)) throw new Error(`--feature must be one of ${Object.keys(journeys).join(", ")}`);
  const which = values.viewport ?? "both";
  const selected = which === "both" ? ["desktop", "mobile"] : [which];
  if (!selected.every((name) => Object.hasOwn(viewports, name))) throw new Error("--viewport must be desktop, mobile, or both");
  const run = await readRun(runId);
  if (!run?.readyAt) throw new Error(`Run ${runId} is not launched. Run launch.mjs and doctor.mjs first.`);

  const playwright = await importFromControlPlane("@playwright/test");
  const { chromium, expect } = playwright.chromium ? playwright : playwright.default;
  expect.configure?.({ timeout: 15_000 });
  const browser = await chromium.launch({ headless: !values.headed });
  const summary = { runId, feature, baseUrl: run.baseUrl, results: [] };
  try {
    for (const viewport of selected) {
      const dir = join(run.evidenceDir, feature, viewport);
      await mkdir(dir, { recursive: true });
      const context = await browser.newContext({ ...viewports[viewport], baseURL: run.baseUrl, colorScheme: "dark", reducedMotion: "reduce" });
      const page = await context.newPage();
      const problems = [];
      page.on("console", (message) => { if (message.type() === "error") problems.push(`console.error: ${message.text()}`); });
      page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
      page.on("response", (response) => { if (response.status() >= 500) problems.push(`HTTP ${response.status()} ${response.url()}`); });
      await page.clock.install({ time: new Date(E2E_EPOCH) });
      const journey = new Journey(page, expect, dir, viewport);
      journey.run = run;
      let sideEffects;
      let failure;
      try {
        sideEffects = await journeys[feature](journey, run);
        await writeFile(join(dir, "aria.yml"), await page.locator("body").ariaSnapshot());
        if (problems.length) throw new Error(`browser problems: ${problems.join(" | ")}`);
      } catch (error) {
        failure = error.message;
      } finally {
        await writeFile(join(dir, "steps.json"), JSON.stringify({ feature, viewport, ok: !failure, failure, problems, steps: journey.steps, sideEffects }, null, 2) + "\n");
        await context.close();
      }
      summary.results.push({ viewport, ok: !failure, failure, steps: journey.steps.length, sideEffects, evidence: dir });
      console.log(`${failure ? "FAIL" : "PASS"}  ${feature} @ ${viewport}: ${journey.steps.length} steps${failure ? ` — ${failure}` : ""}`);
    }
  } finally {
    await browser.close();
  }
  await writeFile(join(run.evidenceDir, feature, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  if (summary.results.some(({ ok }) => !ok)) process.exitCode = 1;
});

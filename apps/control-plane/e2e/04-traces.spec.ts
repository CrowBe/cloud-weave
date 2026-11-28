import {
  LintRepairEntrySchema, LintRepairRecordSchema, SessionSummarySchema, TraceSpanSchema, TurnResultSchema,
} from "@cloud-weave/protocol";
import { z } from "zod";
import { expect, openApp, test } from "./fixtures.js";

const requiredSpans = ["session.turn", "session.route", "session.lint", "session.guardrail", "device.invoke"] as const;
const repairsResponseSchema = z.array(z.union([LintRepairEntrySchema, LintRepairRecordSchema]));

test.beforeEach(async ({ request }) => {
  const [spansRes, repairsRes] = await Promise.all([
    request.get("/api/traces"),
    request.get("/api/traces/repairs"),
  ]);
  expect(spansRes.ok()).toBe(true);
  expect(repairsRes.ok()).toBe(true);
  const existingSpans = z.array(TraceSpanSchema).parse(await spansRes.json());
  const existingRepairs = repairsResponseSchema.parse(await repairsRes.json());
  const spanNames = new Set(existingSpans.map((span) => span.name));
  if (requiredSpans.every((name) => spanNames.has(name)) && existingRepairs.length >= 3) return;

  // Standalone run: execute one deterministic guarded fs.write turn so traces, repairs and IAM audit logs exist.
  expect((await request.post("/api/fleet/leases/revoke-all", { data: {} })).ok()).toBe(true);
  const created = await request.post("/api/sessions", { data: { title: "Traces standalone setup" } });
  expect(created.ok()).toBe(true);
  const session = SessionSummarySchema.parse(await created.json());

  const turnRes = await request.post(`/api/sessions/${session.id}/turns`, {
    data: { prompt: "Write the Cloud Weave demo file using fs.write." },
  });
  expect(turnRes.ok()).toBe(true);
  const turn = TurnResultSchema.parse(await turnRes.json());
  const approval = turn.events.find((event) => event.type === "guardrail_approval_required");
  expect(approval, "deterministic fs.write turn must pause for guardrail approval").toBeDefined();
  if (approval && approval.type === "guardrail_approval_required") {
    const approved = await request.post(`/api/fleet/leases/${approval.approvalId}/approve`, { data: {} });
    expect(approved.ok()).toBe(true);
  }

  await expect.poll(async () => {
    const response = await request.get("/api/traces");
    if (!response.ok()) return false;
    const spans = z.array(TraceSpanSchema).parse(await response.json());
    const names = new Set(spans.map((span) => span.name));
    return requiredSpans.every((name) => names.has(name));
  }, { timeout: 15_000 }).toBe(true);

  expect((await request.post("/api/fleet/leases/revoke-all", { data: {} })).ok()).toBe(true);
});

test("trace explorer filters the span waterfall, opens span details, and lists repairs and audit logs", async ({ page }) => {
  await openApp(page, "traces");

  const kpi = async (id: string) => Number((await page.getByTestId(id).locator("strong").textContent())?.replaceAll(",", ""));
  await expect(page.getByTestId("kpi-spans").locator("strong")).not.toHaveText("0");
  expect(await kpi("kpi-repairs")).toBeGreaterThanOrEqual(3);
  expect(await kpi("kpi-audit")).toBeGreaterThan(0);
  expect(await kpi("kpi-tokens")).toBeGreaterThan(0);
  await expect(page.getByTestId("kpi-p95")).toContainText(/\d+ (ms|s)/);

  const table = page.getByTestId("span-table");
  for (const name of requiredSpans) {
    await expect(table.locator(`tr[data-span-name="${name}"]`).first()).toBeVisible();
  }

  const rows = table.locator("tbody tr");
  // Type with real key events, as a user would; `fill()` skips them, so the browser would not treat the re-render as user-initiated.
  const search = page.getByTestId("trace-search");
  await search.pressSequentially("device.invoke");
  await expect(rows.first()).toHaveAttribute("data-span-name", "device.invoke");
  for (const name of await rows.evaluateAll((elements) => elements.map((element) => element.getAttribute("data-span-name")))) {
    expect(name).toBe("device.invoke");
  }
  await search.press("ControlOrMeta+a");
  await search.press("Backspace");
  await expect(search).toHaveValue("");
  await page.getByTestId("trace-repaired-only").check();
  for (const name of await rows.evaluateAll((elements) => elements.map((element) => element.getAttribute("data-span-name")))) {
    expect(name).toBe("session.lint");
  }
  expect(await kpi("kpi-spans")).toBe(await rows.count());
  await page.getByTestId("trace-repaired-only").uncheck();
  await page.getByTestId("trace-status-filter").selectOption("ok");
  await page.getByTestId("trace-service-filter").selectOption("control-plane");
  await expect(rows.first()).toBeVisible();

  const lintRow = table.locator('tr[data-span-name="session.lint"]').first();
  await lintRow.getByRole("button").click();
  const dialog = page.getByTestId("span-detail-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading", { level: 1 })).toHaveText("session.lint");
  await expect(dialog).toContainText("$arguments.pth");
  await expect(dialog).toContainText("fs.write");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  const deviceRow = table.locator('tr[data-span-name="device.invoke"]').first();
  await deviceRow.getByRole("button").click();
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("arch-hypr-gpu01");
  await dialog.getByTestId("span-detail-dialog-close").click();
  await expect(dialog).toBeHidden();

  await page.getByTestId("tab-repairs").click();
  await expect(page.getByTestId("tab-repairs")).toHaveAttribute("aria-selected", "true");
  const repairs = page.getByTestId("repair-list").locator('[data-testid^="repair-item-"]');
  expect(await repairs.count()).toBeGreaterThanOrEqual(3);
  const paths = await page.getByTestId("repair-list").getByTestId("repair-path").allTextContents();
  for (const path of ["$tool", "$arguments", "$arguments.pth"]) expect(paths).toContain(path);
  const renamed = repairs.filter({ has: page.getByTestId("repair-path").getByText("$arguments.pth", { exact: true }) }).first();
  await expect(renamed).toContainText("original");
  await expect(renamed).toContainText("repaired");

  await page.getByTestId("tab-audit").click();
  await expect(page.getByTestId("tab-audit")).toHaveAttribute("aria-selected", "true");
  const audit = page.getByTestId("audit-table");
  await expect(audit.getByTestId("audit-row").first()).toBeVisible();
  await expect(audit).toContainText("fleet:approve_lease");
  await expect(audit).toContainText("device:register");
});

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, navigate, openApp, test } from "./fixtures.js";

test("console streams a guarded fs.write turn and executes it on the real mock harness after approval", async ({ page }) => {
  await openApp(page, "fleet");
  // Earlier specs may have left a lease; without revoking it the turn would run without a guardrail pause.
  await page.getByTestId("lease-revoke-all").click();
  await expect(page.getByTestId("notice-status")).toContainText("Revoked");

  await navigate(page, "console");
  const switcher = page.getByTestId("session-switcher");
  const before = await switcher.inputValue();
  await page.getByTestId("console-new-session").click();
  await expect(switcher).not.toHaveValue(before);
  await expect(page.getByTestId("console-socket-status")).toHaveText("ws open");

  await page.getByTestId("console-preset-0").click();
  await expect(page.getByTestId("console-input")).toHaveValue("Write the Cloud Weave demo file using fs.write.");
  await page.getByTestId("console-send").click();

  const transcript = page.getByTestId("console-transcript");
  await expect(transcript).toHaveAttribute("aria-live", "polite");
  await expect(transcript.getByTestId("message-user")).toContainText("fs.write");
  await expect(page.getByTestId("thought-block")).toContainText("Inspecting the selected node.");
  await expect(page.getByTestId("thought-block")).toContainText("Checking capability access.");
  await expect(page.getByTestId("routing-badge")).toContainText("local_node");
  await expect(page.getByTestId("routing-badge")).toContainText("arch-hypr-gpu01");
  const schedule = page.getByTestId("node-schedule-panel");
  await expect(schedule).toContainText("arch-hypr-gpu01");
  await expect(schedule).toContainText("macbook-m4-max");
  await expect(schedule).toContainText("loadedInVram");
  const pinned = page.getByTestId("pinned-tools").locator("li");
  await expect(pinned.first()).toBeVisible();
  const pinnedCount = await pinned.count();
  expect(pinnedCount).toBeGreaterThanOrEqual(3);
  expect(pinnedCount).toBeLessThanOrEqual(6);
  await expect(page.getByTestId("pinned-tools")).toContainText("fs.write");
  await expect(page.getByTestId("lint-repair-badge")).toContainText("auto-repaired 3 fields");

  const banner = page.getByTestId("guardrail-approval-banner");
  await expect(banner).toHaveAttribute("data-status", "pending");
  await expect(banner).toContainText("fs.write");
  await expect(banner).toContainText("high risk");
  await expect(banner).toContainText("cloud-weave-demo.txt");
  await expect(page.getByTestId("run-status")).toContainText("awaiting approval");

  await banner.getByTestId("guardrail-approve").click();
  await expect(banner).toHaveAttribute("data-status", "approved");
  await expect(page.getByTestId("tool-result")).toHaveAttribute("data-status", "ok");
  const output = page.getByTestId("tool-output-panel");
  await expect(output).toContainText("bytesWritten");
  await expect(output).toContainText("cloud-weave-demo.txt");
  await expect(page.getByTestId("run-status")).toContainText("done");
  await expect(page.getByTestId("console-run")).toHaveAttribute("data-status", "done");

  const fleetDir = process.env.CLOUD_WEAVE_E2E_FLEET_DIR;
  expect(fleetDir, "global setup exports the mock fleet directory").toBeTruthy();
  expect(await readFile(join(fleetDir ?? "", "arch-hypr-gpu01", "files", "cloud-weave-demo.txt"), "utf8")).toBe("Cloud Weave verified");

  await navigate(page, "fleet");
  await page.getByTestId("lease-revoke-all").click();
  await expect(page.getByTestId("notice-status")).toContainText("Revoked 1 active lease");
});

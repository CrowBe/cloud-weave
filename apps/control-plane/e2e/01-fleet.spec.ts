import type { Page } from "@playwright/test";
import { expect, openApp, test } from "./fixtures.js";

async function requestLease(page: Page, deviceId: string, scope: string, durationMs: number, reason: string) {
  await page.getByTestId("open-grant-dialog").click();
  const dialog = page.getByTestId("grant-dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByTestId("grant-device").selectOption(deviceId);
  await dialog.getByTestId(`grant-scope-${scope}`).check();
  await dialog.getByTestId("grant-duration").selectOption(String(durationMs));
  await dialog.getByTestId("grant-reason").fill(reason);
  await dialog.getByTestId("grant-submit").click();
  await expect(dialog).toBeHidden();
  const request = page.locator('[data-testid^="lease-request-"]').filter({ hasText: reason });
  await expect(request).toHaveAttribute("data-status", "pending");
  return request;
}

test("fleet view shows the live mock fleet, runs a JIT lease lifecycle and locks for viewers", async ({ page }, testInfo) => {
  await openApp(page, "fleet");

  const arch = page.getByTestId("node-card-arch-hypr-gpu01");
  const mac = page.getByTestId("node-card-macbook-m4-max");
  await expect(page.getByTestId("node-count")).toHaveText("2/2");
  await expect(page.getByTestId("node-status-arch-hypr-gpu01")).toHaveText("online");
  await expect(page.getByTestId("node-status-macbook-m4-max")).toHaveText("online");
  await expect(arch).toContainText("Wayland");
  await expect(arch).toContainText("Hyprland");
  await expect(arch).toContainText("NVIDIA GeForce RTX 4090");
  await expect(page.getByTestId("node-vram-pct-arch-hypr-gpu01")).toHaveText(/^\d{1,3}%$/);
  await expect(mac).toContainText("MLX");
  await expect(mac).toContainText("Apple M4 Max 40-core GPU");
  await expect(page.getByTestId("node-power-macbook-m4-max")).toContainText("Battery");
  for (const card of [arch, mac]) {
    await expect(card).toContainText("gemini");
    await expect(card).toContainText("codex");
  }
  await expect(page.getByTestId("node-fingerprint-arch-hypr-gpu01")).toHaveText(/Ed25519 ([0-9a-f]{2}:){7}[0-9a-f]{2}/);
  await expect(page.getByTestId("grant-toggle-arch-hypr-gpu01-device:exec")).toBeChecked();

  // Grant edit round trip on the Mac.
  const adminGrant = page.getByTestId("grant-toggle-macbook-m4-max-device:admin");
  await adminGrant.uncheck();
  await expect(adminGrant).not.toBeChecked();
  await adminGrant.check();
  await expect(adminGrant).toBeChecked();

  // Request -> approve -> TTL countdown -> revoke.
  const reason = `e2e ${testInfo.project.name} exec lease`;
  const request = await requestLease(page, "arch-hypr-gpu01", "device:exec", 300_000, reason);
  await request.getByRole("button", { name: "Approve" }).click();
  await expect(request).toHaveAttribute("data-status", "approved");
  const lease = page.locator("[data-request-id]").filter({ hasText: reason });
  await expect(lease).toHaveAttribute("data-status", "active");
  await expect(lease.locator('[data-testid^="lease-ttl-"]')).toHaveText(/^(4:5\d|5:00)$/);
  await lease.getByRole("button", { name: "Revoke" }).click();
  await expect(lease).toHaveAttribute("data-status", "revoked");

  // Deny path.
  const denied = await requestLease(page, "macbook-m4-max", "device:inference", 60_000, `e2e ${testInfo.project.name} denied lease`);
  await denied.getByRole("button", { name: "Deny" }).click();
  await expect(denied).toHaveAttribute("data-status", "denied");

  // A one-minute lease expires on the installed clock without any polling.
  const shortReason = `e2e ${testInfo.project.name} short lease`;
  const short = await requestLease(page, "macbook-m4-max", "device:inference", 60_000, shortReason);
  await short.getByRole("button", { name: "Approve" }).click();
  const shortLease = page.locator("[data-request-id]").filter({ hasText: shortReason });
  await expect(shortLease).toHaveAttribute("data-status", "active");
  await page.clock.fastForward("01:05");
  await expect(shortLease).toHaveAttribute("data-status", "expired");
  await expect(shortLease.locator('[data-testid^="lease-ttl-"]')).toHaveText("—");

  // Clear any server-side lease that is still active, then lock the view as a viewer.
  await page.getByTestId("lease-revoke-all").click();
  await expect(page.getByTestId("notice-status")).toContainText("Revoked");

  await page.getByTestId("role-switcher").selectOption("viewer");
  await expect(page.getByTestId("permission-note")).toHaveAttribute("data-locked", "true");
  await expect(page.getByTestId("permission-note")).toContainText("viewer");
  await expect(page.getByTestId("lease-revoke-all")).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByTestId("open-grant-dialog")).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByTestId("grant-toggle-arch-hypr-gpu01-device:exec")).toBeDisabled();
  await expect(page.getByTestId("node-count")).toHaveText("2/2");

  const mutations: string[] = [];
  page.on("request", (sent) => {
    if (sent.method() !== "GET") mutations.push(`${sent.method()} ${sent.url()}`);
  });
  // Locked controls stay focusable; forcing a click proves they send nothing.
  await page.getByTestId("lease-revoke-all").click({ force: true });
  await page.getByTestId("open-grant-dialog").click({ force: true });
  await expect(page.getByTestId("grant-dialog")).toBeHidden();
  expect(mutations).toEqual([]);

  await page.getByTestId("role-switcher").selectOption("owner");
  await expect(page.getByTestId("permission-note")).toHaveAttribute("data-locked", "false");
});

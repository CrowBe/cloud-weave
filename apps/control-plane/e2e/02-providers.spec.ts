import { expect, expectGoodVitals, openApp, test } from "./fixtures.js";

test("providers view runs PKCE connect and test, then persists a routing policy across reloads", async ({ page }, testInfo) => {
  await openApp(page, "providers");
  for (const id of ["codex", "gemini", "workers_ai", "local_node"]) await expect(page.getByTestId(`provider-card-${id}`)).toBeVisible();

  for (const provider of ["codex", "gemini"] as const) {
    const card = page.getByTestId(`provider-card-${provider}`);
    const authMode = card.getByTestId(`provider-auth-mode-${provider}`);
    const vault = card.getByTestId(`provider-vault-${provider}`);
    // A previous project may have connected this provider already; start each run from a fresh grant.
    if (await vault.getAttribute("data-encrypted") === "true") {
      await card.getByTestId(`provider-disconnect-${provider}`).click();
      await expect(vault).toHaveAttribute("data-encrypted", "false");
    }
    await card.getByTestId(`provider-connect-${provider}`).click();
    const dialog = page.getByTestId("oauth-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("oauth-challenge")).toHaveText(/^[A-Za-z0-9_-]{43}$/);
    await expect(dialog).toContainText("S256");
    await dialog.getByTestId("oauth-authorize").click();
    await expect(dialog).toBeHidden();
    await expect(card.getByTestId(`provider-status-${provider}`)).toHaveText("connected");
    await expect(authMode).toHaveText("oauth_pkce");
    await expect(card.getByTestId(`provider-account-${provider}`)).toHaveText(`${provider}@loopback.local`);
    await expect(card.getByTestId(`provider-vault-${provider}`)).toHaveAttribute("data-encrypted", "true");
    await expect(card.getByTestId(`provider-vault-${provider}`)).toContainText("AES-GCM");
    await card.getByTestId(`provider-test-${provider}`).click();
    await expect(card.getByTestId(`provider-test-status-${provider}`)).toHaveText("ok");
    await expect(card.getByTestId(`provider-validated-${provider}`)).not.toHaveText("never");
  }

  const desktop = testInfo.project.name === "desktop";
  const mode = desktop ? "latency_first" : "cost_first";
  const allowFrontier = !desktop;
  const threshold = desktop ? { index: "1", label: "medium" } : { index: "2", label: "high" };
  const frontier = desktop ? "gemini" : "codex";
  const micro = desktop ? "@cf/meta/llama-3.2-1b-instruct" : "@cf/meta/llama-3.2-3b-instruct";

  const form = page.getByTestId("routing-policy-form");
  await form.getByTestId(`policy-mode-${mode}`).check();
  await form.getByTestId("policy-allow-local-gpu").check();
  await form.getByTestId("policy-allow-frontier").setChecked(allowFrontier);
  await form.getByTestId("policy-threshold").fill(threshold.index);
  await expect(form.getByTestId("policy-threshold-value")).toHaveText(threshold.label);
  await form.getByTestId("policy-frontier-provider").selectOption(frontier);
  await form.getByTestId("policy-micro-slm").fill(micro);
  await expect(page.getByTestId("policy-dirty")).toHaveText("unsaved changes");
  await page.getByTestId("save-routing-policy").click();
  await expect(page.getByTestId("policy-dirty")).toHaveText("saved");
  await expect(page.getByTestId("notice-status")).toContainText("Routing policy saved");

  await expectGoodVitals(page, "before reload");
  await page.reload();
  await expect(page.getByTestId("view-providers")).toBeVisible();
  await expect(form.getByTestId(`policy-mode-${mode}`)).toBeChecked();
  await expect(form.getByTestId("policy-allow-local-gpu")).toBeChecked();
  if (allowFrontier) await expect(form.getByTestId("policy-allow-frontier")).toBeChecked();
  else await expect(form.getByTestId("policy-allow-frontier")).not.toBeChecked();
  await expect(form.getByTestId("policy-threshold-value")).toHaveText(threshold.label);
  await expect(form.getByTestId("policy-frontier-provider")).toHaveValue(frontier);
  await expect(form.getByTestId("policy-micro-slm")).toHaveValue(micro);
  await expect(page.getByTestId("policy-dirty")).toHaveText("saved");
  await expect(page.getByTestId("provider-auth-mode-codex")).toHaveText("oauth_pkce");
  await expect(page.getByTestId("provider-vault-gemini")).toHaveAttribute("data-encrypted", "true");
});

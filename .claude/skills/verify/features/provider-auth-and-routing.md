# Provider auth and routing

The Providers view (`/providers`) lets an owner connect frontier model providers through an OAuth PKCE (S256) flow, test the stored credential, and disconnect it. A vault badge shows that the credential is stored AES-GCM encrypted. The same view edits the workspace routing policy (mode, local GPU and frontier switches, escalation threshold, frontier provider, and micro-SLM), which persists across reloads.

## Sub-features

- `providers-cards`: cards for `codex`, `gemini`, `workers_ai`, and `local_node`.
- `providers-pkce-connect`: Connect opens `oauth-dialog` with a 43-char S256 challenge. Authorize marks the card `connected` with `oauth_pkce` auth.
- `providers-vault-badge`: `provider-vault-<id>` turns `data-encrypted="true"` and mentions `AES-GCM`.
- `providers-test`: Test sets `provider-test-status-<id>` to `ok` and updates `provider-validated-<id>`.
- `providers-disconnect`: Disconnect clears the vault (`data-encrypted="false"`).
- `routing-policy-save`: editing the form shows `unsaved changes`. Save shows `saved` and a `Routing policy saved` notice.
- `routing-policy-persist`: values survive a full page reload and read back from the API.

## How to get to it (user POV)

- Open `/providers`, or choose **Providers** in the primary nav (`nav-providers`).
- On a provider card, choose Connect (`provider-connect-<id>`), Test (`provider-test-<id>`), or Disconnect (`provider-disconnect-<id>`).
- Edit the routing policy form (`routing-policy-form`) and choose Save (`save-routing-policy`).

## Driving it with drive-feature.mjs

Preconditions:

- Baseline state, and the run was launched by `launch.mjs` (`CLOUD_WEAVE_ENABLE_TEST_SEED=1` enables the loopback OAuth authorize endpoint).
- The role is `owner`.

- **Open Providers.** Run `node .claude/skills/verify/scripts/drive-feature.mjs --run-id "$RUN" --feature provider-auth-and-routing`. `view-providers` is visible with all four `provider-card-<id>` cards.
- **Reset if connected.** If `provider-vault-<id>` already has `data-encrypted="true"`, the journey clicks `provider-disconnect-<id>`. The vault reads `data-encrypted="false"`.
- **Connect via PKCE.** The journey clicks `provider-connect-codex`. `oauth-dialog` opens, and `oauth-challenge` matches `^[A-Za-z0-9_-]{43}$`. It clicks `oauth-authorize`. The dialog closes, `provider-status-codex` reads `connected`, `provider-auth-mode-codex` reads `oauth_pkce`, and `provider-vault-codex` is encrypted with `AES-GCM`. The journey repeats this for `gemini`.
- **Test.** The journey clicks `provider-test-codex`. `provider-test-status-codex` reads `ok`, and `provider-validated-codex` is no longer `never`. It repeats this for `gemini`.
- **Save policy.** The journey checks `policy-mode-latency_first` (desktop) or `policy-mode-cost_first` (mobile) and `policy-allow-local-gpu`, fills `policy-threshold` with `2`, and clicks `save-routing-policy`. `policy-dirty` reads `saved`.
- **Persist.** The journey reloads the page. The same mode radio is checked and `policy-threshold-value` reads `high`.
- **Side effect.** `GET /api/providers/routing-policy` returns the chosen `mode`.
- **Proof.** Check `.verify-evidence/verify-skill-proof/$RUN/provider-auth-and-routing/{desktop,mobile}/`, which holds the before and after screenshots, `aria.yml`, and a `steps.json` with `storedPolicy`.

## Gotchas

- The OAuth authorize step hits `/api/oauth/:provider/loopback/authorize`, which exists only on loopback with `CLOUD_WEAVE_ENABLE_TEST_SEED=1`. On a deployed Worker, Connect goes to the real provider, and this journey cannot run unattended. Report it as skipped with that reason.
- A run that already connected a provider (for example, the desktop pass before mobile) must disconnect first, or the dialog assertion fails. The journey handles this, so the mobile pass has two extra steps.
- `policy-threshold` is a range input. Use `fill("<index>")` and assert the label in `policy-threshold-value` (`low`, `medium`, `high`), not the raw number.
- The `workers_ai` card's status drives the header `gateway-health` pill. Do not disconnect it during a proof.

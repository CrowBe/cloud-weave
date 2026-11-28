import { RoutingPolicySchema, ToolRiskLevelSchema } from "@cloud-weave/protocol";
import type { OAuthProvider, ProviderId, ProvidersState, Role, RoutingPolicy } from "@cloud-weave/protocol";
import { useId } from "react";
import { formatUtc, GatedButton, ModalDialog, PermissionNote, StatusPill } from "../components/primitives.js";
import type { ControlPlaneCommands, PendingOAuth, PendingOp } from "../state/controller.js";

const providerOrder: readonly ProviderId[] = ["codex", "gemini", "workers_ai", "local_node"];
const titles: Record<ProviderId, { name: string; blurb: string }> = {
  codex: { name: "OpenAI Codex", blurb: "Frontier coding model over ChatGPT OAuth" },
  gemini: { name: "Google Gemini", blurb: "Gemini via Google OAuth or a node's local CLI" },
  workers_ai: { name: "Workers AI", blurb: "Edge inference through the AI Gateway binding" },
  local_node: { name: "Local node GPU", blurb: "Leased inference on enrolled fleet hardware" },
};
const modes = RoutingPolicySchema.shape.mode.options;
const risks = ToolRiskLevelSchema.options;
const modeLabels: Record<RoutingPolicy["mode"], string> = {
  balanced: "Balanced", privacy_first: "Privacy first", latency_first: "Latency first", cost_first: "Cost first",
};

function isOAuth(id: ProviderId): id is OAuthProvider {
  return id === "codex" || id === "gemini";
}

interface ProviderCardProps {
  id: ProviderId;
  entry: ProvidersState["entries"][ProviderId];
  canConfigure: boolean;
  reasonId: string;
  oauthBusy: boolean;
  testBusy: boolean;
  disconnectBusy: boolean;
  onConnect: (providerId: OAuthProvider) => void;
  onTest: (providerId: ProviderId) => void;
  onDisconnect: (providerId: OAuthProvider) => void;
}

function ProviderCard({
  id, entry, canConfigure, reasonId, oauthBusy, testBusy, disconnectBusy,
  onConnect, onTest, onDisconnect,
}: ProviderCardProps) {
  const { connection } = entry;
  const connected = connection.status === "connected";
  const tone = connected ? "emerald" : connection.status === "connecting" ? "amber" : connection.status === "error" ? "crimson" : "muted";
  return (
    <article className="provider-card panel" data-testid={`provider-card-${id}`} aria-labelledby={`provider-${id}`}>
      <header className="panel-head">
        <div>
          <h2 id={`provider-${id}`}>{titles[id].name}</h2>
          <p className="dim">{titles[id].blurb}</p>
        </div>
        <StatusPill tone={tone} testId={`provider-status-${id}`}>{connection.status}</StatusPill>
      </header>
      <dl className="kv">
        <div><dt>Auth mode</dt><dd className="mono" data-testid={`provider-auth-mode-${id}`}>{connection.authMode}</dd></div>
        <div><dt>Account</dt><dd className="mono" data-testid={`provider-account-${id}`}>{connection.accountLabel ?? "—"}</dd></div>
        <div><dt>Validated</dt><dd className="mono" data-testid={`provider-validated-${id}`}>{connection.lastValidatedAt ? formatUtc(Date.parse(connection.lastValidatedAt)) : "never"}</dd></div>
        <div><dt>Test</dt><dd className="mono" data-testid={`provider-test-status-${id}`}>{entry.testStatus}{entry.error ? `: ${entry.error}` : ""}</dd></div>
      </dl>
      <ul className="tag-row scopes" aria-label="Granted scopes" data-testid={`provider-scopes-${id}`}>
        {connection.scopes.map((scope) => <li key={scope} className="tag mono">{scope}</li>)}
        {connection.scopes.length === 0 ? <li className="dim">No delegated scopes</li> : null}
      </ul>
      <p className="vault" data-testid={`provider-vault-${id}`} data-encrypted={connection.encryptedAtRest}>
        {connection.encryptedAtRest
          ? <StatusPill tone="violet">AES-GCM vault · encrypted at rest</StatusPill>
          : <StatusPill tone="muted">{connection.authMode === "binding" ? "Platform binding · no secret" : connection.authMode === "device" ? "Device-held credential" : "No stored credential"}</StatusPill>}
      </p>
      <div className="card-actions">
        {isOAuth(id) ? (
          <GatedButton variant="primary" allowed={canConfigure} reasonId={reasonId} busy={oauthBusy}
            testId={`provider-connect-${id}`} onPress={() => onConnect(id)}>
            {connection.authMode === "oauth_pkce" && connected ? "Reconnect" : "Connect"}
          </GatedButton>
        ) : null}
        <GatedButton allowed={canConfigure && connected} reasonId={reasonId} busy={testBusy}
          testId={`provider-test-${id}`} onPress={() => onTest(id)}>Test</GatedButton>
        {isOAuth(id) ? (
          <GatedButton variant="danger" allowed={canConfigure && connection.authMode === "oauth_pkce" && connected} reasonId={reasonId}
            busy={disconnectBusy} testId={`provider-disconnect-${id}`}
            onPress={() => onDisconnect(id)}>Disconnect</GatedButton>
        ) : null}
      </div>
    </article>
  );
}

interface OAuthDialogProps {
  pending: PendingOAuth | null;
  busy: boolean;
  onCancel: () => void;
  onAuthorize: () => void;
}

function OAuthDialog({ pending, busy, onCancel, onAuthorize }: OAuthDialogProps) {
  const open = pending?.mode === "loopback";
  return (
    <ModalDialog open={open} onClose={onCancel} title="Authorize with PKCE" testId="oauth-dialog">
      {pending && open ? (
        <>
          <p>
            The local loopback authorization server is standing in for <strong>{titles[pending.providerId].name}</strong>.
            Approving issues a code bound to this S256 challenge; the vault redeems it with the verifier it sealed with AES-GCM.
          </p>
          <dl className="kv kv-stack">
            <div><dt>Client</dt><dd className="mono">{pending.preview.clientId}</dd></div>
            <div><dt>Scopes</dt><dd className="mono">{pending.preview.scope}</dd></div>
            <div><dt>Challenge ({pending.preview.codeChallengeMethod})</dt><dd className="mono wrap" data-testid="oauth-challenge">{pending.preview.codeChallenge}</dd></div>
            <div><dt>Redirect</dt><dd className="mono wrap">{pending.preview.redirectUri}</dd></div>
          </dl>
          <div className="modal-actions">
            <button type="button" className="btn btn-ghost" onClick={onCancel}>Cancel</button>
            <GatedButton variant="primary" allowed busy={busy} testId="oauth-authorize" onPress={onAuthorize}>
              Authorize
            </GatedButton>
          </div>
        </>
      ) : null}
    </ModalDialog>
  );
}

interface RoutingPolicyFormProps {
  policy: RoutingPolicy;
  dirty: boolean;
  canConfigure: boolean;
  saving: boolean;
  reasonId: string;
  onUpdate: (patch: Partial<RoutingPolicy>) => void;
  onReset: () => void;
  onSave: () => void;
}

function RoutingPolicyForm({
  policy, dirty, canConfigure, saving, reasonId, onUpdate, onReset, onSave,
}: RoutingPolicyFormProps) {
  const threshold = risks.indexOf(policy.guardrailApprovalThreshold);
  return (
    <section className="panel" aria-labelledby="policy-title">
      <header className="panel-head">
        <div>
          <h2 id="policy-title">Routing policy</h2>
          <p className="dim">ModelRouter and GuardrailScorer read this policy on every turn.</p>
        </div>
        <StatusPill tone={dirty ? "amber" : "emerald"} testId="policy-dirty">{dirty ? "unsaved changes" : "saved"}</StatusPill>
      </header>
      <form className="form policy-form" data-testid="routing-policy-form" onSubmit={(event) => { event.preventDefault(); if (canConfigure) onSave(); }}>
        <fieldset className="field mode-field" disabled={!canConfigure}>
          <legend>Routing mode</legend>
          <div className="segmented">
            {modes.map((mode) => (
              <label key={mode} className="segment">
                <input type="radio" name="mode" value={mode} data-testid={`policy-mode-${mode}`} checked={policy.mode === mode}
                  onChange={() => onUpdate({ mode })} />
                <span>{modeLabels[mode]}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="policy-grid">
          <label className="switch">
            <input type="checkbox" role="switch" data-testid="policy-allow-local-gpu" disabled={!canConfigure} checked={policy.allowLocalGpu}
              onChange={(event) => onUpdate({ allowLocalGpu: event.currentTarget.checked })} />
            <span>Allow local GPU nodes</span>
          </label>
          <label className="switch">
            <input type="checkbox" role="switch" data-testid="policy-allow-frontier" disabled={!canConfigure} checked={policy.allowFrontierFallback}
              onChange={(event) => onUpdate({ allowFrontierFallback: event.currentTarget.checked })} />
            <span>Allow frontier fallback</span>
          </label>
          <label className="field">
            <span>Guardrail approval threshold: <output className="mono" data-testid="policy-threshold-value">{policy.guardrailApprovalThreshold}</output></span>
            <input type="range" min={0} max={risks.length - 1} step={1} value={threshold} data-testid="policy-threshold" disabled={!canConfigure}
              aria-valuetext={policy.guardrailApprovalThreshold}
              onChange={(event) => onUpdate({ guardrailApprovalThreshold: risks[Number(event.currentTarget.value)] ?? policy.guardrailApprovalThreshold })} />
          </label>
          <label className="field">
            <span>Preferred frontier provider</span>
            <select data-testid="policy-frontier-provider" disabled={!canConfigure} value={policy.preferredFrontierProvider ?? ""}
              onChange={(event) => {
                const value = event.currentTarget.value;
                onUpdate({ preferredFrontierProvider: value === "codex" || value === "gemini" ? value : null });
              }}>
              <option value="">None</option>
              <option value="codex">Codex</option>
              <option value="gemini">Gemini</option>
            </select>
          </label>
          <label className="field">
            <span>Micro-SLM model</span>
            <input data-testid="policy-micro-slm" disabled={!canConfigure} value={policy.microSlmModel ?? ""} placeholder="@cf/meta/llama-3.2-1b-instruct"
              onChange={(event) => onUpdate({ microSlmModel: event.currentTarget.value.trim() ? event.currentTarget.value : null })} />
          </label>
        </div>
        <div className="card-actions">
          <button type="button" className="btn btn-ghost" disabled={!dirty} onClick={onReset}>Discard</button>
          <GatedButton type="submit" variant="primary" allowed={canConfigure} reasonId={reasonId} busy={saving} testId="save-routing-policy">
            Save policy
          </GatedButton>
        </div>
      </form>
    </section>
  );
}

export interface ProvidersViewProps {
  providers: ProvidersState;
  activeRole: Role | null;
  pendingOAuth: PendingOAuth | null;
  canConfigure: boolean;
  isPending: (op: PendingOp) => boolean;
  commands: ControlPlaneCommands["providers"];
}

export function ProvidersView({
  providers, activeRole, pendingOAuth, canConfigure, isPending, commands,
}: ProvidersViewProps) {
  const reasonId = useId();
  return (
    <section className="view" data-testid="view-providers" aria-labelledby="providers-title">
      <header className="view-head">
        <div>
          <h1 id="providers-title">Provider auth connections</h1>
          <p className="dim">OAuth tokens are sealed with AES-GCM inside the WorkspaceDO vault.</p>
        </div>
      </header>
      <PermissionNote id={reasonId} locked={!canConfigure}
        lockedText={<><strong>{activeRole ?? "anonymous"}</strong>: read-only. Needs <span className="mono">provider:configure</span>.</>}
        allowedText={<><strong>{activeRole}</strong>: may connect providers and edit routing.</>} />
      <div className="provider-grid">
        {providerOrder.map((id) => (
          <ProviderCard
            key={id}
            id={id}
            entry={providers.entries[id]}
            canConfigure={canConfigure}
            reasonId={reasonId}
            oauthBusy={isOAuth(id) && isPending({ kind: "oauth", providerId: id })}
            testBusy={isPending({ kind: "testProvider", providerId: id })}
            disconnectBusy={isOAuth(id) && isPending({ kind: "disconnectProvider", providerId: id })}
            onConnect={(providerId) => void commands.connect(providerId)}
            onTest={(providerId) => void commands.test(providerId)}
            onDisconnect={(providerId) => void commands.disconnect(providerId)}
          />
        ))}
      </div>
      <RoutingPolicyForm
        policy={providers.routingPolicy}
        dirty={providers.dirty}
        canConfigure={canConfigure}
        saving={isPending({ kind: "savePolicy" })}
        reasonId={reasonId}
        onUpdate={commands.updatePolicy}
        onReset={commands.resetPolicy}
        onSave={() => void commands.savePolicy()}
      />
      <OAuthDialog
        pending={pendingOAuth}
        busy={pendingOAuth ? isPending({ kind: "oauth", providerId: pendingOAuth.providerId }) : false}
        onCancel={commands.cancelOAuth}
        onAuthorize={() => void commands.completeOAuth()}
      />
    </section>
  );
}

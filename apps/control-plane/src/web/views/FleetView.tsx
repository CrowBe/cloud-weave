import { DeviceGrantScopeSchema, selectActiveLeases, selectFleetNodes } from "@cloud-weave/protocol";
import type {
  CapabilityLease, CapabilityLeaseRequest, DeviceGrantScope, DeviceNodeRecord, FleetLeaseRequest, FleetState, Role,
} from "@cloud-weave/protocol";
import { useEffect, useId, useState } from "react";
import type { FormEvent } from "react";
import { formatCountdown, formatMb, formatUtc, GatedButton, ModalDialog, PermissionNote, StatusPill, useNow } from "../components/primitives.js";
import type { ControlPlaneCommands, PendingOp } from "../state/controller.js";
import type { LeaseRequestInput } from "../transport.js";

const scopes = DeviceGrantScopeSchema.options;
const durations = [[60_000, "1 minute"], [300_000, "5 minutes"], [900_000, "15 minutes"], [3_600_000, "1 hour"]] as const;

function useFingerprint(publicKey: string | undefined): string | null {
  const [value, setValue] = useState<string | null>(null);
  useEffect(() => {
    if (!publicKey) return;
    let live = true;
    void crypto.subtle.digest("SHA-256", new TextEncoder().encode(publicKey)).then((digest) => {
      const hex = [...new Uint8Array(digest)].slice(0, 8).map((byte) => byte.toString(16).padStart(2, "0"));
      if (live) setValue(hex.join(":"));
    });
    return () => { live = false; };
  }, [publicKey]);
  return publicKey ? value : null;
}

function platformTags(node: DeviceNodeRecord): string[] {
  const hardware = node.hardware;
  if (!hardware) return [];
  const tags: string[] = [];
  const os = hardware.os.toLowerCase();
  if (os.includes("wayland")) tags.push("Wayland");
  if (os.includes("hyprland")) tags.push("Hyprland");
  if (hardware.localClis.includes("mlx") || hardware.localModels.some((model) => model.toLowerCase().includes("mlx"))) tags.push("MLX");
  if (hardware.localClis.includes("ollama")) tags.push("Ollama");
  return tags;
}

interface NodeCardProps {
  node: DeviceNodeRecord;
  canEdit: boolean;
  busy: boolean;
  reasonId: string;
  onSetGrants: (deviceId: string, grants: DeviceGrantScope[]) => void;
}

function NodeCard({ node, canEdit, busy, reasonId, onSetGrants }: NodeCardProps) {
  const fingerprint = useFingerprint(node.publicKey);
  const hardware = node.hardware;
  const online = node.status === "online";
  const toggle = (scope: DeviceGrantScope, enabled: boolean) => {
    const next = enabled ? [...new Set([...node.grants, scope])] : node.grants.filter((grant) => grant !== scope);
    onSetGrants(node.id, next);
  };
  return (
    <article className="node-card panel" data-testid={`node-card-${node.id}`} aria-labelledby={`node-${node.id}-name`}>
      <header className="node-head">
        <div>
          <h2 id={`node-${node.id}-name`}>{node.name}</h2>
          <p className="mono dim">{node.id}</p>
        </div>
        <StatusPill tone={online ? "emerald" : "muted"} testId={`node-status-${node.id}`}>
          <span className={`dot${online ? " dot-live" : ""}`} aria-hidden="true" />{node.status}
        </StatusPill>
      </header>
      <dl className="node-meta">
        <div><dt>OS</dt><dd data-testid={`node-os-${node.id}`}>{hardware?.os ?? "Awaiting telemetry"}</dd></div>
        <div><dt>Arch · CPU</dt><dd className="mono">{hardware ? `${hardware.arch} · ${hardware.cpuCores} cores` : "—"}</dd></div>
        <div><dt>Memory</dt><dd className="mono">{hardware ? `${formatMb(hardware.ramTotalMb - hardware.ramFreeMb)} / ${formatMb(hardware.ramTotalMb)}` : "—"}</dd></div>
        <div>
          <dt>Power · Thermal</dt>
          <dd className="mono" data-testid={`node-power-${node.id}`}>
            {hardware ? `${hardware.batteryPct === null ? "AC power" : `Battery ${hardware.batteryPct}%`} · ${hardware.thermalState}` : "—"}
          </dd>
        </div>
      </dl>
      <ul className="tag-row" aria-label="Platform">
        {platformTags(node).map((tag) => <li key={tag} className="tag tag-violet">{tag}</li>)}
      </ul>
      {(hardware?.gpus ?? []).map((gpu) => {
        const used = gpu.vramTotalMb - gpu.vramFreeMb;
        const pct = gpu.vramTotalMb ? Math.round((used / gpu.vramTotalMb) * 100) : 0;
        return (
          <div className="gpu" key={gpu.gpuName} data-testid={`node-gpu-${node.id}`}>
            <div className="gpu-head">
              <span>{gpu.gpuName}</span>
              <span className="mono">load {gpu.gpuLoadPct}%{gpu.temperatureC === null ? "" : ` · ${gpu.temperatureC}°C`}</span>
            </div>
            <label className="meter-label">
              <span className="visually-hidden">VRAM in use for {gpu.gpuName}</span>
              <meter min={0} max={gpu.vramTotalMb} low={gpu.vramTotalMb * 0.7} high={gpu.vramTotalMb * 0.9} optimum={0} value={used} />
            </label>
            <p className="mono dim gpu-foot"><span data-testid={`node-vram-pct-${node.id}`}>{pct}%</span> VRAM · {formatMb(used)} / {formatMb(gpu.vramTotalMb)}</p>
          </div>
        );
      })}
      <div className="node-lists">
        <div>
          <h3>Loaded models</h3>
          <ul className="tag-row">{(hardware?.localModels ?? []).map((model) => <li key={model} className="tag mono">{model}</li>)}</ul>
        </div>
        <div>
          <h3>Local CLIs</h3>
          <ul className="tag-row">{(hardware?.localClis ?? []).map((cli) => <li key={cli} className="tag tag-cyan mono">{cli}</li>)}</ul>
        </div>
      </div>
      <p className="fingerprint mono" data-testid={`node-fingerprint-${node.id}`}>
        <span className="dim">Ed25519</span> {node.publicKey ? fingerprint ?? "computing…" : "unregistered"}
      </p>
      <fieldset className="grants" aria-describedby={canEdit ? undefined : reasonId}>
        <legend>Device grants</legend>
        {scopes.map((scope) => (
          <label key={scope} className="switch">
            <input
              type="checkbox" role="switch" data-testid={`grant-toggle-${node.id}-${scope}`}
              checked={node.grants.includes(scope)} disabled={!canEdit || busy}
              onChange={(event) => toggle(scope, event.currentTarget.checked)}
            />
            <span className="mono">{scope}</span>
          </label>
        ))}
      </fieldset>
    </article>
  );
}

interface GrantDialogProps {
  open: boolean;
  onClose: () => void;
  nodes: readonly DeviceNodeRecord[];
  canSubmit: boolean;
  busy: boolean;
  onSubmit: (input: LeaseRequestInput) => Promise<CapabilityLeaseRequest | undefined>;
}

function GrantDialog({ open, onClose, nodes, canSubmit, busy, onSubmit }: GrantDialogProps) {
  const eligible = nodes.filter((node) => node.publicKey);
  const [deviceId, setDeviceId] = useState("");
  const [selected, setSelected] = useState<DeviceGrantScope[]>([]);
  const [duration, setDuration] = useState<number>(300_000);
  const [reason, setReason] = useState("");
  const node = eligible.find(({ id }) => id === deviceId) ?? eligible[0];
  const valid = Boolean(node) && selected.length > 0 && selected.every((scope) => node?.grants.includes(scope));

  useEffect(() => {
    if (!open) return;
    setSelected([]);
    setReason("");
    setDuration(300_000);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const registered = nodes.filter((entry) => entry.publicKey);
    setDeviceId((current) => (registered.some(({ id }) => id === current) ? current : registered[0]?.id ?? ""));
  }, [open, nodes]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!node || !valid) return;
    const request = await onSubmit({ deviceId: node.id, scopes: selected, durationMs: duration, reason: reason.trim() || undefined });
    if (request) onClose();
  };

  return (
    <ModalDialog open={open} onClose={onClose} title="Request a JIT capability lease" testId="grant-dialog">
      <form className="form" onSubmit={(event) => void submit(event)} id="grant-form">
        <label className="field">
          <span>Device</span>
          <select data-testid="grant-device" value={node?.id ?? ""} onChange={(event) => { setDeviceId(event.currentTarget.value); setSelected([]); }} autoFocus>
            {eligible.map((entry) => <option key={entry.id} value={entry.id}>{entry.name} ({entry.status})</option>)}
          </select>
        </label>
        <fieldset className="field">
          <legend>Scopes</legend>
          {scopes.map((scope) => {
            const granted = Boolean(node?.grants.includes(scope));
            return (
              <label key={scope} className="check">
                <input type="checkbox" data-testid={`grant-scope-${scope}`} disabled={!granted} checked={selected.includes(scope)}
                  onChange={(event) => setSelected(event.currentTarget.checked ? [...selected, scope] : selected.filter((item) => item !== scope))} />
                <span className="mono">{scope}</span>{granted ? null : <span className="dim"> (not granted by device)</span>}
              </label>
            );
          })}
        </fieldset>
        <label className="field">
          <span>Lease duration</span>
          <select data-testid="grant-duration" value={duration} onChange={(event) => setDuration(Number(event.currentTarget.value))}>
            {durations.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label className="field">
          <span>Reason</span>
          <input data-testid="grant-reason" value={reason} maxLength={2000} onChange={(event) => setReason(event.currentTarget.value)}
            placeholder="Why does this device need elevated access?" />
        </label>
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <GatedButton type="submit" variant="primary" allowed={valid && canSubmit} busy={busy} testId="grant-submit">
            Request lease
          </GatedButton>
        </div>
      </form>
    </ModalDialog>
  );
}

interface LeaseQueueProps {
  fleet: FleetState;
  serverNow: (localNowMs?: number) => number;
  canApprove: boolean;
  canRevoke: boolean;
  reasonId: string;
  isPending: (op: PendingOp) => boolean;
  onApprove: (requestId: string) => void;
  onDeny: (requestId: string) => void;
  onRevoke: (leaseId: string) => void;
  onRevokeAll: () => void;
}

function LeaseQueue({
  fleet, serverNow, canApprove, canRevoke, reasonId, isPending,
  onApprove, onDeny, onRevoke, onRevokeAll,
}: LeaseQueueProps) {
  const now = useNow();
  const currentServerNow = serverNow(now);
  const { requests, leases } = fleet;
  const reasons = new Map(requests.map(({ request }) => [request.id, request.reason]));
  // Oldest first, so new entries append below existing rows instead of pushing them down.
  const orderedRequests = [...requests].sort((a, b) => a.request.requestedAtMs - b.request.requestedAtMs);
  const orderedLeases = [...leases].sort((a, b) => a.issuedAtMs - b.issuedAtMs);
  const active = selectActiveLeases(fleet, currentServerNow).length;

  const requestRow = ({ request, status }: FleetLeaseRequest) => (
    <li key={request.id} className="queue-item" data-testid={`lease-request-${request.id}`} data-status={status}>
      <div className="queue-main">
        <p><span className="mono">{request.deviceId}</span> <StatusPill tone={status === "pending" ? "amber" : status === "approved" ? "emerald" : "crimson"}>{status}</StatusPill></p>
        <p className="mono dim">{request.scopes.join(", ")} · {formatCountdown(request.durationMs)} · by {request.requestedBy}</p>
        {request.reason ? <p className="queue-reason">{request.reason}</p> : null}
      </div>
      {status === "pending" ? (
        <div className="queue-actions">
          <GatedButton variant="primary" allowed={canApprove} reasonId={reasonId} busy={isPending({ kind: "approveLease", requestId: request.id })}
            testId={`lease-approve-${request.id}`} onPress={() => onApprove(request.id)}>Approve</GatedButton>
          <GatedButton variant="danger" allowed={canApprove} reasonId={reasonId} busy={isPending({ kind: "denyLease", requestId: request.id })}
            testId={`lease-deny-${request.id}`} onPress={() => onDeny(request.id)}>Deny</GatedButton>
        </div>
      ) : null}
    </li>
  );

  const leaseRow = (lease: CapabilityLease) => {
    const remaining = lease.expiresAtMs - currentServerNow;
    const live = lease.status === "active" && remaining > 0;
    return (
      <li key={lease.id} className="queue-item" data-testid={`lease-${lease.id}`} data-status={lease.status} data-request-id={lease.requestId}>
        <div className="queue-main">
          <p>
            <span className="mono">{lease.deviceId}</span>{" "}
            <StatusPill tone={lease.status === "active" ? "emerald" : lease.status === "expired" ? "amber" : "crimson"} testId={`lease-status-${lease.id}`}>{lease.status}</StatusPill>
          </p>
          <p className="mono dim">{lease.scopes.join(", ")} · issued {formatUtc(lease.issuedAtMs)}</p>
          {reasons.get(lease.requestId) ? <p className="queue-reason">{reasons.get(lease.requestId)}</p> : null}
        </div>
        <div className="queue-actions">
          <span className="ttl mono" data-testid={`lease-ttl-${lease.id}`} aria-label="Time remaining">{live ? formatCountdown(remaining) : "—"}</span>
          {lease.status === "active" ? (
            <GatedButton variant="danger" allowed={canRevoke} reasonId={reasonId} busy={isPending({ kind: "revokeLease", leaseId: lease.id })}
              testId={`lease-revoke-${lease.id}`} onPress={() => onRevoke(lease.id)}>Revoke</GatedButton>
          ) : null}
        </div>
      </li>
    );
  };

  return (
    <section className="panel lease-queue" data-testid="lease-queue" aria-labelledby="lease-queue-title">
      <header className="panel-head">
        <h2 id="lease-queue-title">JIT capability lease queue</h2>
        <GatedButton variant="danger" allowed={canRevoke} reasonId={reasonId} busy={isPending({ kind: "revokeAll" })} testId="lease-revoke-all"
          onPress={onRevokeAll}>Revoke all ({active})</GatedButton>
      </header>
      <div className="queue-columns">
        <section aria-labelledby="queue-requests">
          <h3 id="queue-requests">Requests <span className="mono dim">{requests.filter(({ status }) => status === "pending").length} pending</span></h3>
          <ol className="queue-list" tabIndex={0} aria-labelledby="queue-requests">{orderedRequests.map(requestRow)}</ol>
        </section>
        <section aria-labelledby="queue-leases">
          <h3 id="queue-leases">Leases <span className="mono dim">{active} active</span></h3>
          <ol className="queue-list" tabIndex={0} aria-labelledby="queue-leases">{orderedLeases.map(leaseRow)}</ol>
        </section>
      </div>
    </section>
  );
}

export interface FleetViewProps {
  fleet: FleetState;
  activeRole: Role | null;
  serverNow: (localNowMs?: number) => number;
  canApprove: boolean;
  canRevoke: boolean;
  canRequest: boolean;
  isPending: (op: PendingOp) => boolean;
  commands: ControlPlaneCommands["fleet"];
}

export function FleetView({
  fleet, activeRole, serverNow, canApprove, canRevoke, canRequest, isPending, commands,
}: FleetViewProps) {
  const reasonId = useId();
  const [granting, setGranting] = useState(false);
  const nodes = selectFleetNodes(fleet);
  const locked = !canApprove;
  const online = nodes.filter((node) => node.status === "online").length;

  const lockedText = canRequest ? (
    <><strong>{activeRole ?? "anonymous"}</strong>: may request leases (<span className="mono">session:run</span>); approving, revoking and editing grants require <span className="mono">fleet:approve_lease</span>.</>
  ) : (
    <><strong>{activeRole ?? "anonymous"}</strong>: read-only. Requesting leases needs <span className="mono">session:run</span>; managing leases needs <span className="mono">fleet:approve_lease</span>.</>
  );

  return (
    <section className="view" data-testid="view-fleet" aria-labelledby="fleet-title">
      <header className="view-head">
        <div>
          <h1 id="fleet-title">Fleet &amp; capabilities</h1>
          <p className="dim"><span className="mono">{online}</span> of <span className="mono">{nodes.length}</span> nodes online over authenticated WebSockets</p>
        </div>
        <GatedButton variant="primary" allowed={canRequest} reasonId={reasonId} testId="open-grant-dialog"
          onPress={() => setGranting(true)}>Request lease</GatedButton>
      </header>
      <PermissionNote id={reasonId} locked={locked}
        lockedText={lockedText}
        allowedText={<><strong>{activeRole}</strong>: may request, approve, revoke leases and edit device grants.</>} />
      <div className="node-grid">
        {nodes.map((node) => (
          <NodeCard
            key={node.id}
            node={node}
            canEdit={canRevoke}
            busy={isPending({ kind: "setGrants", deviceId: node.id })}
            reasonId={reasonId}
            onSetGrants={(deviceId, grants) => void commands.setGrants(deviceId, grants)}
          />
        ))}
        {nodes.length === 0 ? <p className="empty panel">No devices registered. Run <code>harness login</code> on a node.</p> : null}
      </div>
      <LeaseQueue
        fleet={fleet}
        serverNow={serverNow}
        canApprove={canApprove}
        canRevoke={canRevoke}
        reasonId={reasonId}
        isPending={isPending}
        onApprove={(requestId) => void commands.approveLease(requestId)}
        onDeny={(requestId) => void commands.denyLease(requestId)}
        onRevoke={(leaseId) => void commands.revokeLease(leaseId)}
        onRevokeAll={() => void commands.revokeAll()}
      />
      <GrantDialog
        open={granting}
        onClose={() => setGranting(false)}
        nodes={nodes}
        canSubmit={canRequest}
        busy={isPending({ kind: "leaseRequest" })}
        onSubmit={commands.requestLease}
      />
    </section>
  );
}

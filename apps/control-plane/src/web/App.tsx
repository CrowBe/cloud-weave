import { RoleSchema, selectActiveLeases } from "@cloud-weave/protocol";
import type { AppNotice, AppRoute, BootstrapCapabilities, FleetState, Role } from "@cloud-weave/protocol";
import type { ReactNode } from "react";
import { formatUtc, StatusPill, useNow } from "./components/primitives.js";
import { useControlPlaneStore } from "./state/useControlPlaneStore.js";
import type { SocketStatus } from "./transport.js";
import { ConsoleView } from "./views/ConsoleView.js";
import { FleetView } from "./views/FleetView.js";
import { ProvidersView } from "./views/ProvidersView.js";
import { TracesView } from "./views/TracesView.js";

const routes: readonly { id: AppRoute; label: string; icon: ReactNode }[] = [
  { id: "fleet", label: "Fleet", icon: <path d="M3 4h14v8H3zM7 16h6M10 12v4" /> },
  { id: "providers", label: "Providers", icon: <path d="M10 3l6 3v4c0 4-2.7 6.3-6 7-3.3-.7-6-3-6-7V6z" /> },
  { id: "console", label: "Console", icon: <path d="M3 4h14v12H3zM6 8l3 2-3 2M10.5 12H14" /> },
  { id: "traces", label: "Traces", icon: <path d="M3 5h8M5 9h10M8 13h9M3 17h6" /> },
];

function Clock() {
  const now = useNow();
  return <time className="mono clock" dateTime={new Date(now).toISOString()} data-testid="clock">{formatUtc(now)}</time>;
}

interface StatusBarProps {
  onlineNodes: number;
  totalNodes: number;
  gatewayHealthy: boolean;
  role: Role;
  actorLabel: string;
  capabilities: BootstrapCapabilities;
  canSeed: boolean;
  refreshing: boolean;
  onNavigateHome: () => void;
  onSelectRole: (role: Role) => void;
  onSeed: () => void;
  onRefresh: () => void;
}

function StatusBar({
  onlineNodes, totalNodes, gatewayHealthy, role, actorLabel, capabilities, canSeed, refreshing,
  onNavigateHome, onSelectRole, onSeed, onRefresh,
}: StatusBarProps) {
  return (
    <header className="statusbar">
      <a className="brand" href="/fleet" aria-label="Cloud Weave home" onClick={(event) => { event.preventDefault(); onNavigateHome(); }}>
        <svg viewBox="0 0 32 32" width="28" height="28" aria-hidden="true">
          <path d="M6 20c3-9 7-9 10 0s7 9 10 0" fill="none" stroke="var(--neon-cyan)" strokeWidth="2.4" strokeLinecap="round" />
          <path d="M6 12c3 9 7 9 10 0s7-9 10 0" fill="none" stroke="var(--neon-violet)" strokeWidth="2.4" strokeLinecap="round" />
        </svg>
        <span className="brand-name">Cloud Weave</span>
      </a>
      <dl className="telemetry">
        <div className="telemetry-item hide-compact"><dt>Workspace</dt><dd className="mono" data-testid="workspace-name">default</dd></div>
        <div className="telemetry-item"><dt>Nodes</dt><dd className="mono node-count" data-testid="node-count">{onlineNodes}/{totalNodes}</dd></div>
        <div className="telemetry-item hide-compact">
          <dt>AI Gateway</dt>
          <dd className="gateway" data-testid="gateway-health"><StatusPill tone={gatewayHealthy ? "emerald" : "amber"}>{gatewayHealthy ? "healthy" : "degraded"}</StatusPill></dd>
        </div>
        <div className="telemetry-item hide-compact"><dt>Clock</dt><dd><Clock /></dd></div>
      </dl>
      <div className="statusbar-actions">
        {capabilities.local ? (
          <label className="role-switch">
            <span className="visually-hidden">IAM role</span>
            <select data-testid="role-switcher" value={role} aria-describedby="role-actor"
              onChange={(event) => {
                const parsed = RoleSchema.safeParse(event.currentTarget.value);
                if (parsed.success) onSelectRole(parsed.data);
              }}>
              {RoleSchema.options.map((option) => <option key={option} value={option}>{option}</option>)}
            </select>
            <span id="role-actor" className="visually-hidden">Acting as {actorLabel}</span>
          </label>
        ) : null}
        {capabilities.testSeed ? (
          <button type="button" className="btn btn-ghost hide-compact" data-testid="seed-demo" aria-disabled={!canSeed}
            onClick={() => { if (canSeed) onSeed(); }}>Seed demo</button>
        ) : null}
        <button type="button" className="btn btn-icon" data-testid="refresh" aria-label="Refresh workspace" aria-busy={refreshing}
          onClick={onRefresh}>
          <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M16 10a6 6 0 11-1.8-4.3M16 3.5v3.2h-3.2" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" /></svg>
        </button>
      </div>
    </header>
  );
}

function Navigation({ activeRoute, onNavigate }: { activeRoute: AppRoute; onNavigate: (route: AppRoute) => void }) {
  return (
    <nav className="nav" aria-label="Primary">
      <ul>
        {routes.map((route) => (
          <li key={route.id}>
            <a href={`/${route.id}`} data-testid={`nav-${route.id}`} aria-current={activeRoute === route.id ? "page" : undefined}
              onClick={(event) => {
                event.preventDefault();
                onNavigate(route.id);
              }}>
              <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round">{route.icon}</svg>
              <span>{route.label}</span>
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

interface TelemetryRailProps {
  fleet: FleetState;
  sessionCount: number;
  socketStatus: SocketStatus;
  serverNow: (localNowMs?: number) => number;
}

function TelemetryRail({ fleet, sessionCount, socketStatus, serverNow }: TelemetryRailProps) {
  const now = useNow();
  const active = selectActiveLeases(fleet, serverNow(now));
  const pending = fleet.requests.filter(({ status }) => status === "pending").length;
  return (
    <aside className="rail" aria-label="Fleet telemetry">
      <h2 className="rail-title">Live telemetry</h2>
      <ul className="rail-nodes">
        {fleet.nodes.map((node) => {
          const gpu = node.hardware?.gpus[0];
          return (
            <li key={node.id}>
              <span className={`dot${node.status === "online" ? " dot-live" : ""}`} aria-hidden="true" />
              <span className="mono rail-node">{node.id}</span>
              <span className="mono dim">{gpu ? `${gpu.gpuLoadPct}%` : "—"}</span>
              <span className="visually-hidden">{node.status}</span>
            </li>
          );
        })}
      </ul>
      <dl className="rail-stats">
        <div><dt>Active leases</dt><dd className="mono" data-testid="rail-active-leases">{active.length}</dd></div>
        <div><dt>Pending requests</dt><dd className="mono">{pending}</dd></div>
        <div><dt>Sessions</dt><dd className="mono">{sessionCount}</dd></div>
        <div><dt>Agent socket</dt><dd className="mono">{socketStatus}</dd></div>
      </dl>
    </aside>
  );
}

function Notices({ latest, onDismiss }: { latest: AppNotice | undefined; onDismiss: (id: string) => void }) {
  const error = latest?.severity === "error" ? latest : undefined;
  const info = latest && !error ? latest : undefined;
  return (
    <div className="notices" data-testid="notices" data-severity={latest?.severity}>
      <p aria-live="polite" className={`notice notice-${info?.severity ?? "none"}`} data-testid="notice-status">{info?.message ?? ""}</p>
      <p role="alert" className="notice notice-error" data-testid="notice-alert">{error?.message ?? ""}</p>
      {latest ? (
        <button type="button" className="btn btn-icon notice-dismiss" aria-label="Dismiss notice" onClick={() => onDismiss(latest.id)}>
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3.5 3.5l9 9m0-9l-9 9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
        </button>
      ) : null}
    </div>
  );
}

function Skeleton() {
  return (
    <div className="view skeleton" aria-busy="true" data-testid="view-skeleton">
      <p className="visually-hidden">Loading workspace…</p>
      <div className="sk sk-title" />
      <div className="sk-grid"><div className="sk sk-card" /><div className="sk sk-card" /></div>
      <div className="sk sk-panel" />
    </div>
  );
}

export function App() {
  const {
    state, identity, capabilities, socketStatus, pendingOAuth, sessionTitles, serverNow,
    can, isPending, commands, navigateTo,
  } = useControlPlaneStore();

  const onlineNodes = state.fleet.nodes.filter((node) => node.status === "online").length;
  const gatewayHealthy = state.providers.entries.workers_ai.connection.status === "connected";
  const view = state.activeRoute;

  return (
    <div className="shell" data-bootstrapped={state.bootstrapped}>
      <a className="skip-link" href="#main">Skip to content</a>
      <StatusBar
        onlineNodes={onlineNodes}
        totalNodes={state.fleet.nodes.length}
        gatewayHealthy={gatewayHealthy}
        role={identity.role}
        actorLabel={state.iam.activeUserId ?? identity.actor}
        capabilities={capabilities}
        canSeed={can("iam:manage")}
        refreshing={isPending({ kind: "refresh" })}
        onNavigateHome={() => navigateTo("fleet")}
        onSelectRole={commands.setRole}
        onSeed={() => void commands.seed()}
        onRefresh={() => void commands.refresh()}
      />
      <Navigation activeRoute={view} onNavigate={navigateTo} />
      <TelemetryRail
        fleet={state.fleet}
        sessionCount={state.console.sessions.length}
        socketStatus={socketStatus}
        serverNow={serverNow}
      />
      <main id="main" className="main" tabIndex={-1}>
        <Notices latest={state.notices.at(-1)} onDismiss={commands.dismissNotice} />
        {!state.bootstrapped ? <Skeleton /> : view === "fleet" ? (
          <FleetView
            fleet={state.fleet}
            activeRole={state.iam.activeRole}
            serverNow={serverNow}
            canApprove={can("fleet:approve_lease")}
            canRevoke={can("fleet:revoke_lease")}
            canRequest={can("session:run")}
            isPending={isPending}
            commands={commands.fleet}
          />
        ) : view === "providers" ? (
          <ProvidersView
            providers={state.providers}
            activeRole={state.iam.activeRole}
            pendingOAuth={pendingOAuth}
            canConfigure={can("provider:configure")}
            isPending={isPending}
            commands={commands.providers}
          />
        ) : view === "console" ? (
          <ConsoleView
            consoleState={state.console}
            sessionTitles={sessionTitles}
            socketStatus={socketStatus}
            activeRole={state.iam.activeRole}
            canRun={can("session:run")}
            canApprove={can("fleet:approve_lease")}
            isPending={isPending}
            commands={commands.console}
          />
        ) : (
          <TracesView
            traces={state.traces}
            auditLog={state.iam.auditLog}
            refreshing={isPending({ kind: "traces" })}
            commands={commands.traces}
          />
        )}
      </main>
    </div>
  );
}

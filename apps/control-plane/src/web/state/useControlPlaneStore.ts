import type { AppRoute, Role } from "@cloud-weave/protocol";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { actorForRole, createBrowserTransport } from "../transport.js";
import type { Identity } from "../transport.js";
import { createControlPlaneController } from "./controller.js";
import type { ControlPlaneController } from "./controller.js";

const roleStorageKey = "cloud-weave:role";
const knownRoutes: readonly AppRoute[] = ["fleet", "providers", "console", "traces"];

function routeFromPath(pathname: string): AppRoute {
  const segment = pathname.replace(/^\/+/, "").split("/")[0];
  return knownRoutes.find((route) => route === segment) ?? "fleet";
}

function storedRole(): Role {
  try {
    const value = localStorage.getItem(roleStorageKey);
    if (value === "owner" || value === "admin" || value === "operator" || value === "viewer") return value;
  } catch {
    // Storage can be unavailable; the owner default still renders.
  }
  return "owner";
}

function rememberRole(role: Role) {
  try {
    localStorage.setItem(roleStorageKey, role);
  } catch {
    // Remembering the role is a convenience only.
  }
}

export function useControlPlaneStore() {
  const [controller] = useState<ControlPlaneController>(() => {
    let instance: ControlPlaneController | null = null;
    const role = storedRole();
    const initialIdentity: Identity = { role, actor: actorForRole[role] };
    const transport = createBrowserTransport(() => instance?.getSnapshot().identity ?? initialIdentity);
    instance = createControlPlaneController(transport, { initialIdentity, persistRole: rememberRole });
    return instance;
  });

  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);

  useEffect(() => {
    controller.commands.navigate(routeFromPath(location.pathname), false);
    void controller.commands.refresh();
    const onPop = () => controller.commands.navigate(routeFromPath(location.pathname));
    addEventListener("popstate", onPop);
    return () => {
      removeEventListener("popstate", onPop);
      controller.dispose();
    };
  }, [controller]);

  const navigateTo = useCallback((route: AppRoute) => {
    if (controller.getSnapshot().state.activeRoute !== route) history.pushState(null, "", `/${route}`);
    controller.commands.navigate(route);
  }, [controller]);

  return {
    ...snapshot,
    can: controller.can,
    isPending: controller.isPending,
    commands: controller.commands,
    navigateTo,
  };
}

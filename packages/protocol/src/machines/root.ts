import { iamReducer, initialIamState } from "../iam/reducer.js";
import type { IamAction, IamState } from "../iam/reducer.js";
import { consoleReducer, initialConsoleState } from "./console.js";
import type { ConsoleAction, ConsoleState } from "./console.js";
import { fleetReducer, initialFleetState } from "./fleet.js";
import type { FleetAction, FleetState } from "./fleet.js";
import { initialProvidersState, providersReducer } from "./providers.js";
import type { ProvidersAction, ProvidersState } from "./providers.js";
import { initialTracesState, tracesReducer } from "./traces.js";
import type { TracesAction, TracesState } from "./traces.js";

export type AppRoute = "fleet" | "providers" | "console" | "traces";

export interface AppNotice {
  id: string;
  kind: "toast" | "banner";
  severity: "info" | "success" | "warning" | "error";
  message: string;
}

export interface RootAppState {
  iam: IamState;
  fleet: FleetState;
  providers: ProvidersState;
  console: ConsoleState;
  traces: TracesState;
  activeRoute: AppRoute;
  mobileDrawerOpen: boolean;
  notices: readonly AppNotice[];
  bootstrapped: boolean;
}

export type RootAppAction =
  | { type: "iam"; action: IamAction }
  | { type: "fleet"; action: FleetAction }
  | { type: "providers"; action: ProvidersAction }
  | { type: "console"; action: ConsoleAction }
  | { type: "traces"; action: TracesAction }
  | { type: "root/navigate"; route: AppRoute }
  | { type: "root/setMobileDrawer"; open: boolean }
  | { type: "root/enqueueNotice"; notice: AppNotice }
  | { type: "root/dismissNotice"; id: string }
  | { type: "bootstrap"; state: Partial<Omit<RootAppState, "bootstrapped">> };

export const initialRootAppState: RootAppState = {
  iam: initialIamState, fleet: initialFleetState, providers: initialProvidersState,
  console: initialConsoleState, traces: initialTracesState, activeRoute: "fleet",
  mobileDrawerOpen: false, notices: [], bootstrapped: false,
};

export function rootAppReducer(state: RootAppState, action: RootAppAction): RootAppState {
  switch (action.type) {
    case "iam":
      return { ...state, iam: iamReducer(state.iam, action.action) };
    case "fleet":
      return { ...state, fleet: fleetReducer(state.fleet, action.action) };
    case "providers":
      return { ...state, providers: providersReducer(state.providers, action.action) };
    case "console":
      return { ...state, console: consoleReducer(state.console, action.action) };
    case "traces":
      return { ...state, traces: tracesReducer(state.traces, action.action) };
    case "root/navigate":
      return { ...state, activeRoute: action.route, mobileDrawerOpen: false };
    case "root/setMobileDrawer":
      return { ...state, mobileDrawerOpen: action.open };
    case "root/enqueueNotice": {
      const exists = state.notices.some(({ id }) => id === action.notice.id);
      const notices = exists
        ? state.notices.map((notice) => notice.id === action.notice.id ? action.notice : notice)
        : [...state.notices, action.notice];
      return { ...state, notices };
    }
    case "root/dismissNotice":
      return { ...state, notices: state.notices.filter(({ id }) => id !== action.id) };
    case "bootstrap":
      return { ...state, ...action.state, bootstrapped: true };
  }
}

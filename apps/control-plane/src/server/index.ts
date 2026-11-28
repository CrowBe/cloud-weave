import { routeAgentRequest } from "agents";
import { app, registerAgentRoutes } from "./app.js";

export { WorkspaceDO } from "./durable-objects/workspace-do.js";
export { DeviceNodeDO } from "./durable-objects/device-node-do.js";
export { SessionDO } from "./durable-objects/session-do.js";
registerAgentRoutes(routeAgentRequest);
export default app;

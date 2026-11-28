import { bindings, defineConfig, exports } from "cf/config";

const name = "cloud-weave-control-plane";

export default defineConfig({
  worker: {
    name,
    compatibilityDate: "2026-11-23",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "./src/server/index.ts",
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*", "/ws/*", "/agents/*", "/oauth/*"],
    },
    observability: { enabled: true, logs: { enabled: true }, traces: { enabled: true } },
    exports: {
      WorkspaceDO: exports.durableObject({ storage: "sqlite" }),
      DeviceNodeDO: exports.durableObject({ storage: "sqlite" }),
      SessionDO: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      WORKSPACE_DO: bindings.durableObject({ worker: name, exportName: "WorkspaceDO" }),
      DEVICE_NODE_DO: bindings.durableObject({ worker: name, exportName: "DeviceNodeDO" }),
      SESSION_DO: bindings.durableObject({ worker: name, exportName: "SessionDO" }),
      AI: bindings.ai(),
      TOOL_VECTOR_INDEX: bindings.vectorize({ name: "cloud-weave-tools" }),
      AI_GATEWAY_ID: bindings.text("cloud-weave-gateway"),
      CLOUD_WEAVE_MOCK_INFERENCE: bindings.text(process.env.CLOUD_WEAVE_MOCK_INFERENCE ?? "0"),
      CLOUD_WEAVE_ENABLE_TEST_SEED: bindings.text(process.env.CLOUD_WEAVE_ENABLE_TEST_SEED ?? "0"),
      APP_ORIGIN: bindings.text(process.env.APP_ORIGIN ?? "http://127.0.0.1:8787"),
    },
  },
});

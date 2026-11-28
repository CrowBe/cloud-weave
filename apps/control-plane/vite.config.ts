import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const statePath = process.env.CLOUD_WEAVE_TEST_STATE_DIR;

export default defineConfig({
  plugins: [cloudflare({ persistState: statePath ? { path: statePath } : undefined }), react()],
  server: { host: "127.0.0.1" },
});

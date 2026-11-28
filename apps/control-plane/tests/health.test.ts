import { expect, test } from "vitest";
import { app } from "../src/server/app.js";

test("reports control-plane health", async () => {
  const response = await app.request("/api/health");
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toEqual({ status: "ok" });
});

import { gatewayId, main, runCf, vectorIndex } from "./run-cf.mjs";

await main(async () => {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== "--url" || !args[1])) {
    throw new Error("Usage: pnpm cf:smoke [--url <url>]");
  }
  const options = { json: true };
  const identity = runCf(["whoami"], options);
  if (!identity.authenticated || identity.tokenValid === false) throw new Error("Cloudflare authentication is unavailable.");
  const index = runCf(["vectorize", "get", vectorIndex], options);
  const gateway = runCf(["ai-gateway", "gateways", "get", gatewayId], options);
  if ((index.result ?? index).name !== vectorIndex) throw new Error("Unexpected Vectorize index.");
  if ((gateway.result ?? gateway).id !== gatewayId) throw new Error("Unexpected AI Gateway.");

  const summary = { authenticated: true, vectorize: vectorIndex, aiGateway: gatewayId };
  if (args[1]) {
    const url = new URL("/api/health", args[1]);
    const headers = new Headers();
    const clientId = process.env.CF_ACCESS_CLIENT_ID;
    const clientSecret = process.env.CF_ACCESS_CLIENT_SECRET;
    if (clientId && clientSecret) {
      if (url.protocol !== "https:") throw new Error("Cloudflare Access credentials require an HTTPS smoke URL.");
      headers.set("CF-Access-Client-Id", clientId);
      headers.set("CF-Access-Client-Secret", clientSecret);
    }
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(10_000), redirect: "error" });
    if (!response.ok || (await response.json()).status !== "ok") throw new Error(`Health check failed (HTTP ${response.status}).`);
    summary.health = { url: url.href, status: response.status };
  }
  console.log(JSON.stringify(summary, null, 2));
});

import { gatewayId, main, runCf, vectorIndex } from "./run-cf.mjs";

const options = { json: true };
const gateway = ["ai-gateway", "gateways"];
const gatewayFields = {
  id: gatewayId,
  authentication: true,
  "cache-invalidate-on-update": true,
  "cache-ttl": 300,
  "collect-logs": true,
  "rate-limiting-interval": 60,
  "rate-limiting-limit": 100,
  "rate-limiting-technique": "sliding",
};

function list(args) {
  const data = runCf(args, options);
  const items = data?.result ?? data;
  if (!Array.isArray(items)) throw new Error(`Unexpected list response from cf ${args.join(" ")}`);
  return items;
}

function ensure(find, create) {
  if (find()) return "existing";
  try {
    create();
    return "created";
  } catch (error) {
    // A parallel provisioning run may have created the resource first.
    if (find()) return "existing";
    throw error;
  }
}

await main(() => {
  const vectorize = ensure(
    () => list(["vectorize", "list"]).some((index) => index.name === vectorIndex),
    // The CLI treats flag values beginning with @ as file paths.
    () => runCf(["vectorize", "create", "--body", JSON.stringify({
      name: vectorIndex,
      config: { preset: "@cf/baai/bge-small-en-v1.5" },
      description: "Cloud Weave federated MCP tool embeddings",
    })], options),
  );
  const aiGateway = ensure(
    () => list([...gateway, "list", "--search", gatewayId]).some((entry) => entry.id === gatewayId),
    () => {
      const schema = runCf(["schema", ...gateway, "create"], options);
      for (const field of schema.requestBodyFields) {
        if (field.required && !Object.hasOwn(gatewayFields, field.name)) {
          throw new Error(`cf requires an unconfigured AI Gateway field: ${field.name}`);
        }
      }
      const flags = Object.entries(gatewayFields).flatMap(([name, value]) =>
        typeof value === "boolean" ? [value ? `--${name}` : `--no-${name}`] : [`--${name}`, String(value)],
      );
      runCf([...gateway, "create", ...flags], options);
    },
  );
  console.log(JSON.stringify({ vectorize: { name: vectorIndex, status: vectorize }, aiGateway: { id: gatewayId, status: aiGateway } }, null, 2));
});

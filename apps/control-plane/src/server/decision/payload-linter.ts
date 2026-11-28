import { ToolInvokeRequestSchema } from "@cloud-weave/protocol";
import type { LintRepairRecord, ToolDescriptor, ToolInvokeRequest } from "@cloud-weave/protocol";
import { z } from "zod";

type Json = z.infer<ReturnType<typeof z.json>>;
type MicroSlm = (task: string, data: unknown) => Promise<string | undefined>;

const jsonObject = z.record(z.string(), z.json());
const fieldSchema = z.object({ type: z.string().optional(), enum: z.array(z.json()).optional() });
const metadata = z.object({
  properties: z.record(z.string(), fieldSchema).optional(),
  required: z.array(z.string()).optional(),
  additionalProperties: z.boolean().optional(),
});

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function levenshtein(a: string, b: string): number {
  const letters = [...b];
  let previous = Array.from({ length: letters.length + 1 }, (_, i) => i);
  for (const [index, char] of [...a].entries()) {
    const current = [index + 1];
    for (const [j, other] of letters.entries()) {
      current.push(Math.min(
        (current[j] ?? 0) + 1,
        (previous[j + 1] ?? 0) + 1,
        (previous[j] ?? 0) + Number(char !== other),
      ));
    }
    previous = current;
  }
  return previous.at(-1) ?? 0;
}

function trigramSimilarity(a: string, b: string): number {
  const grams = (value: string) => {
    const text = `  ${value.toLowerCase()}  `;
    return new Set(Array.from({ length: text.length - 2 }, (_, i) => text.slice(i, i + 3)));
  };
  const left = grams(a);
  const right = grams(b);
  return (2 * [...left].filter((gram) => right.has(gram)).length) / (left.size + right.size);
}

function closest(value: string, choices: string[]): string | undefined {
  if (choices.includes(value)) return value;
  if (value.length > 256) return;
  const candidates = choices
    .filter((choice) => choice.length <= 256)
    .map((choice) => ({
      choice,
      distance: levenshtein(value.toLowerCase(), choice.toLowerCase()),
      similarity: trigramSimilarity(value, choice),
    }))
    .sort((a, b) => a.distance - b.distance || b.similarity - a.similarity);
  const [best, second] = candidates;
  if (!best || (second && best.distance === second.distance && best.similarity === second.similarity)) return;
  if (best.distance <= Math.max(1, Math.floor(value.length / 4)) || best.similarity >= 0.58) return best.choice;
}

function repairJson(source: string): unknown {
  try {
    return JSON.parse(source);
  } catch {
    /* Normalize only tokens outside double-quoted strings. */
  }
  const normalized = source.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\b[A-Za-z_$][\w$-]*(?=\s*:)|,(?=\s*[}\]])/gs, (token) => {
    if (token.startsWith('"')) return token;
    if (token === ",") return "";
    if (token.startsWith("'")) {
      const contents = token.slice(1, -1).replace(/\\(['"\\bfnrt]|u[0-9a-f]{4})/gi, (_, value: string) => {
        if (value === "'" || value === '"') return value;
        return String(JSON.parse(`"\\${value}"`));
      });
      return JSON.stringify(contents);
    }
    return JSON.stringify(token);
  });
  return JSON.parse(normalized);
}

function rejectForbiddenKeys(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) rejectForbiddenKeys(item);
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) throw new Error("Invalid argument name");
      rejectForbiddenKeys(nested);
    }
  }
}

function valueMatches(value: Json, type: string): boolean {
  switch (type) {
    case "null": return value === null;
    case "array": return Array.isArray(value);
    case "object": return value !== null && typeof value === "object" && !Array.isArray(value);
    case "integer": return typeof value === "number" && Number.isInteger(value);
    default: return typeof value === type;
  }
}

export class PayloadLinter {
  constructor(private readonly micro?: MicroSlm) {}

  async repair(input: { name: string; args: unknown; id?: string }, tools: readonly ToolDescriptor[]) {
    const name = closest(input.name, [...new Set(tools.map((tool) => tool.name))]);
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) throw new Error("Unknown or ambiguous tool name");
    // A typo must never switch to an unrelated tool namespace.
    if (input.name.split(".")[0] !== tool.name.split(".")[0]) throw new Error("Tool namespace must match");
    const repairs: LintRepairRecord[] = [];
    const save = (path: string, reason: string, before: Json, after: Json) => {
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        repairs.push({ id: crypto.randomUUID(), toolName: tool.name, path, reason, before, after });
      }
    };
    save("$tool", "Corrected tool name", input.name, tool.name);
    let value: unknown = input.args;
    if (typeof value === "string") {
      const original = value;
      if (original.length > 65_536) throw new Error("Tool arguments exceed the size limit");
      let repaired = false;
      try {
        value = JSON.parse(original);
      } catch {
        repaired = true;
      }
      if (repaired) {
        try {
          value = repairJson(original);
        } catch {
          const response = await this.micro?.("Repair the JSON object syntax. Preserve keys and values. Return only JSON.", original);
          if (!response) throw new Error("Malformed tool arguments");
          value = repairJson(response);
        }
        save("$arguments", "Normalized tool arguments JSON", original, jsonObject.parse(value));
      }
    }
    rejectForbiddenKeys(value);
    const args = jsonObject.parse(value);
    rejectForbiddenKeys(args);
    if (tool.inputSchema === false) throw new Error("Tool does not accept input");
    const schema = metadata.safeParse(tool.inputSchema).data;
    const properties = schema?.properties ?? {};
    const cleaned: ToolInvokeRequest["arguments"] = Object.create(null);
    for (const [key, initial] of Object.entries(args)) {
      if (FORBIDDEN_KEYS.has(key)) throw new Error("Invalid argument name");
      const corrected = Object.hasOwn(properties, key) ? key : closest(key, Object.keys(properties)) ?? key;
      if (Object.hasOwn(cleaned, corrected)) throw new Error("Duplicate tool argument");
      const rule = Object.hasOwn(properties, corrected) ? properties[corrected] : undefined;
      if (!rule && schema?.additionalProperties === false) throw new Error(`Unknown tool argument: ${key}`);
      save(`$arguments.${key}`, "Corrected argument path", key, corrected);
      let result = initial;
      if (rule?.enum && !rule.enum.some((item) => JSON.stringify(item) === JSON.stringify(result))) {
        const correctedEnum = typeof result === "string"
          ? closest(result, rule.enum.filter((item) => typeof item === "string"))
          : undefined;
        if (!correctedEnum) throw new Error(`Invalid enum argument: ${corrected}`);
        save(`$arguments.${corrected}`, "Corrected enum value", result, correctedEnum);
        result = correctedEnum;
      }
      if (rule?.type && !valueMatches(result, rule.type)) throw new Error(`Invalid type for argument: ${corrected}`);
      cleaned[corrected] = result;
    }
    for (const key of schema?.required ?? []) {
      if (!Object.hasOwn(cleaned, key)) throw new Error(`Missing tool argument: ${key}`);
    }
    return {
      tool,
      repairs,
      request: ToolInvokeRequestSchema.parse({
        invocationId: input.id ?? crypto.randomUUID(),
        toolName: tool.name,
        arguments: cleaned,
      }),
    };
  }
}

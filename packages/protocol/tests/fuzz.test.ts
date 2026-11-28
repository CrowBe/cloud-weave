import fc from "fast-check";
import { expect, test } from "vitest";
import { z } from "zod";
import {
  CHUNK_MAX_BYTES, FRAME_MAX_BYTES, FrameReassembler, TRANSPORT_ENVELOPE_MAX_BYTES,
  TraceFilterSchema, TraceSpanSchema, WsFrameSchema, createWireToolCodec,
  decodeBase64Url, encodeBase64Url, encodeChunkedFrames, generateEd25519KeyPair,
  initialTracesState, mintCapabilityLeaseJwt, readLines, readNdjson, readSse,
  selectFilteredSpans, selectTraceKpis, tracesReducer, verifyCapabilityLeaseJwt,
} from "../src/index.js";
import type { CapabilityLeaseClaims, ToolDescriptor, TraceSpan, WsFrame } from "../src/index.js";

const options = { numRuns: 200 };
const encoder = new TextEncoder();
const oversizedData = encodeBase64Url(new Uint8Array(CHUNK_MAX_BYTES + 1));
const id = fc.string({ minLength: 1, maxLength: 24 });
const longFrame = fc.record({
  type: fc.constant("inference_chunk" as const),
  streamId: id,
  sequence: fc.nat(),
  delta: fc.tuple(fc.string({ maxLength: 64, unit: "grapheme" }), fc.integer({ min: 1, max: 512 }))
    .map(([text, extra]) => text + "🧵".repeat(9_000 + extra)),
  done: fc.boolean(),
});

function splitByCutPoints(bytes: Uint8Array, cuts: readonly number[]): ReadableStream<Uint8Array> {
  const sorted = [...new Set(cuts.map((c) => c % (bytes.length + 1)))].sort((a, b) => a - b);
  const chunks: Uint8Array[] = [];
  let start = 0;
  for (const end of sorted) {
    if (end > start) chunks.push(bytes.subarray(start, end));
    start = end;
  }
  if (start < bytes.length) chunks.push(bytes.subarray(start));
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks[index++];
      if (next !== undefined) controller.enqueue(next);
      else controller.close();
    },
  });
}

test("parses arbitrary JSON and fuzzed WebSocket discriminants without throwing", () => {
  const frameShapedJson = fc.record({
    type: fc.constantFrom(...WsFrameSchema.options.map((option) => option.shape.type.value), "other"),
    deviceId: fc.oneof(id, fc.jsonValue()),
    streamId: fc.oneof(id, fc.jsonValue()),
    timestampMs: fc.oneof(fc.nat(), fc.jsonValue()),
    content: fc.jsonValue(),
  });
  const heartbeat = fc.record({
    type: fc.constant("heartbeat" as const), deviceId: id, timestampMs: fc.nat(),
  });
  fc.assert(fc.property(fc.oneof(fc.jsonValue(), frameShapedJson, heartbeat), (input) => {
    const wire: unknown = JSON.parse(JSON.stringify(input));
    const parsed = WsFrameSchema.safeParse(wire);
    if (parsed.success) {
      expect(WsFrameSchema.safeParse(JSON.parse(JSON.stringify(parsed.data)))).toEqual(parsed);
    } else {
      expect(parsed.error.issues.length).toBeGreaterThan(0);
    }
  }), options);
  fc.assert(fc.property(heartbeat, (frame) => {
    expect(WsFrameSchema.parse(frame)).toEqual(frame);
    expect(WsFrameSchema.safeParse({ ...frame, timestampMs: -1 }).success).toBe(false);
  }), options);
});

test("reassembles Unicode frames in order while staying within TRANSPORT_ENVELOPE_MAX_BYTES", async () => {
  await fc.assert(fc.asyncProperty(longFrame, id, async (frame, deviceId) => {
    const reassembler = new FrameReassembler();
    const other: WsFrame = { type: "heartbeat", deviceId, timestampMs: 0 };
    const chunks = await encodeChunkedFrames(frame, "main");
    const [otherChunk] = await encodeChunkedFrames(other, "other");
    expect(chunks.length).toBe(3);
    if (otherChunk) {
      expect(JSON.stringify(otherChunk).length).toBeLessThanOrEqual(TRANSPORT_ENVELOPE_MAX_BYTES);
    }
    for (const [sequence, chunk] of chunks.entries()) {
      expect(chunk.sequence).toBe(sequence);
      expect(decodeBase64Url(chunk.data).length).toBeLessThanOrEqual(CHUNK_MAX_BYTES);
      expect(JSON.stringify(chunk).length).toBeLessThanOrEqual(TRANSPORT_ENVELOPE_MAX_BYTES);
      expect(await reassembler.push(JSON.parse(JSON.stringify(chunk)))).toEqual(
        sequence === chunks.length - 1 ? frame : undefined,
      );
      if (sequence === 0) await expect(reassembler.push(otherChunk)).resolves.toEqual(other);
    }
  }), options);
});

test("rejects corrupted, inconsistent, duplicate, out-of-order and oversized chunks", async () => {
  await fc.assert(fc.asyncProperty(longFrame, fc.integer({ min: 0, max: 255 }), async (frame, byte) => {
    const [first, second, last] = await encodeChunkedFrames(frame, "guards");
    if (!first || !second || !last) throw new Error("Expected three chunks");
    const reassembler = new FrameReassembler();
    await expect(reassembler.push(second)).rejects.toThrow(/Out-of-order/);
    await expect(reassembler.push({ ...first, sequence: first.total })).rejects.toThrow(/range/);
    await expect(reassembler.push({ ...first, data: oversizedData })).rejects.toThrow();
    await expect(reassembler.push({ ...first, data: "AA" })).rejects.toThrow(/size/);
    await expect(reassembler.push(first)).resolves.toBeUndefined();
    await expect(reassembler.push(first)).rejects.toThrow(/Duplicate/);
    await expect(reassembler.push(last)).rejects.toThrow(/Out-of-order/);
    await expect(reassembler.push({ ...second, sha256: "A".repeat(43) })).rejects.toThrow(/metadata/);
    await expect(reassembler.push(second)).resolves.toBeUndefined();
    const bytes = decodeBase64Url(last.data);
    bytes[byte % bytes.length] = (bytes[byte % bytes.length] ?? 0) ^ 1;
    await expect(reassembler.push({ ...last, data: encodeBase64Url(bytes) })).rejects.toThrow(/SHA-256/);
    await expect(reassembler.push(last)).rejects.toThrow(/Duplicate/);
  }), options);
});

test("evicts expired transfers and replay markers", async () => {
  await fc.assert(fc.asyncProperty(longFrame, fc.integer({ min: 1, max: 10_000 }), async (frame, ttlMs) => {
    let now = 0;
    const reassembler = new FrameReassembler({ now: () => now, ttlMs });
    const chunks = await encodeChunkedFrames(frame, "ttl");
    const [first, second] = chunks;
    await expect(reassembler.push(first)).resolves.toBeUndefined();
    now = ttlMs - 1;
    expect(reassembler.evictExpired()).toBe(0);
    now++;
    await expect(reassembler.push(second)).rejects.toThrow(/Out-of-order/);
    let output: WsFrame | undefined;
    for (const chunk of chunks) output = await reassembler.push(chunk);
    expect(output).toEqual(frame);
    await expect(reassembler.push(first)).rejects.toThrow(/Duplicate/);
    expect(reassembler.evictExpired(now + ttlMs)).toBe(1);
    await expect(reassembler.push(first)).resolves.toBeUndefined();
  }), options);
});

test("caps the complete frame size and number of tracked transfers", async () => {
  const frame = { type: "error", code: "large", message: "x".repeat(FRAME_MAX_BYTES) } satisfies WsFrame;
  await expect(encodeChunkedFrames(frame)).rejects.toThrow(/maximum size/);
  const short = { ...frame, message: "short" };
  const [chunk] = await encodeChunkedFrames(short);
  const [first] = await encodeChunkedFrames({ ...frame, message: "x".repeat(CHUNK_MAX_BYTES) });
  if (!chunk || !first) throw new Error("Expected encoded chunks");
  const reassembler = new FrameReassembler();
  for (let index = 0; index < 128; index++) {
    await expect(reassembler.push({ ...chunk, frameId: `complete-${index}` }, 0)).resolves.toEqual(short);
  }
  for (let index = 0; index < 64; index++) {
    await expect(reassembler.push({ ...first, frameId: `pending-${index}` }, 0)).resolves.toBeUndefined();
  }
  await expect(reassembler.push(first, 0)).rejects.toThrow(/Too many/);
  await expect(reassembler.push(chunk, 0)).resolves.toEqual(short);
  expect(reassembler.evictExpired(30_000)).toBe(193);
});

const validSpan = fc.record({
  traceId: id, spanId: id, name: id, kind: fc.constantFrom("server" as const, "internal" as const),
  service: fc.constantFrom("worker", "harness", "gateway"),
  status: fc.constantFrom("ok" as const, "error" as const, "unset" as const),
  nodeId: fc.option(id, { nil: undefined }),
  startTimeMs: fc.nat(500), durationMs: fc.nat(500),
  tokensIn: fc.option(fc.nat(100), { nil: undefined }), tokensOut: fc.option(fc.nat(100), { nil: undefined }),
  attributes: fc.dictionary(id, fc.jsonValue(), { maxKeys: 5 }),
  lintRepairs: fc.constant<TraceSpan["lintRepairs"]>([]),
}).map((span) => ({ ...span, endTimeMs: span.startTimeMs + span.durationMs } satisfies TraceSpan));

test("parses arbitrary and malformed OpenTelemetry span JSON", () => {
  const invalid = validSpan.map((span) => ({ ...span, endTimeMs: span.startTimeMs - 1 }));
  fc.assert(fc.property(fc.oneof(fc.jsonValue(), validSpan), (input) => {
    const wire: unknown = JSON.parse(JSON.stringify(input));
    const parsed = TraceSpanSchema.safeParse(wire);
    if (parsed.success) {
      expect(parsed.data.endTimeMs).toBeGreaterThanOrEqual(parsed.data.startTimeMs);
      expect(TraceSpanSchema.parse(JSON.parse(JSON.stringify(parsed.data)))).toEqual(parsed.data);
    }
  }), options);
  fc.assert(fc.property(invalid, (span) => {
    expect(TraceSpanSchema.safeParse(span).success).toBe(false);
  }), options);
});

test("filters ingested spans by identity, status and time without changing aggregate invariants", () => {
  const filterArb = fc.record({
    service: fc.option(fc.constantFrom("worker", "harness", "gateway"), { nil: undefined }),
    status: fc.option(fc.constantFrom("ok" as const, "unset" as const, "error" as const), { nil: undefined }),
    fromMs: fc.option(fc.nat(500), { nil: undefined }),
    toMs: fc.option(fc.integer({ min: 500, max: 1000 }), { nil: undefined }),
  });
  fc.assert(fc.property(fc.array(validSpan, { maxLength: 25 }), filterArb, (spans, rawFilter) => {
    const ingested = tracesReducer(initialTracesState, { type: "traces/ingest", spans: spans.map((span) => TraceSpanSchema.parse(span)) });
    const filter = TraceFilterSchema.parse(rawFilter);
    const state = tracesReducer(ingested, { type: "traces/setFilter", filter });
    const filtered = selectFilteredSpans(state);
    const expected = ingested.spans.filter((span) => {
      if (filter.service && filter.service !== span.service) return false;
      if (filter.status && filter.status !== span.status) return false;
      return span.startTimeMs <= (filter.toMs ?? Infinity) && span.endTimeMs >= (filter.fromMs ?? 0);
    });
    expect(filtered).toEqual(expected);
    expect(new Set(ingested.spans.map(({ traceId, spanId }) => JSON.stringify([traceId, spanId]))).size).toBe(ingested.spans.length);
    const kpis = selectTraceKpis(state);
    expect(kpis.totalTokens).toBe(expected.reduce((sum, span) => sum + (span.tokensIn ?? 0) + (span.tokensOut ?? 0), 0));
    expect(kpis.errorRate).toBeGreaterThanOrEqual(0);
    expect(kpis.errorRate).toBeLessThanOrEqual(1);
    expect(kpis.p95LatencyMs).toBeLessThanOrEqual(Math.max(0, ...expected.map(({ durationMs }) => durationMs)));
  }), options);
});

test("rejects tampered Ed25519 lease payloads and signatures", async () => {
  const { privateKey, publicKey } = await generateEd25519KeyPair();
  await fc.assert(fc.asyncProperty(id, fc.nat(1_000_000), fc.integer({ min: 0, max: 63 }), async (deviceId, nbf, byte) => {
    const claims: CapabilityLeaseClaims = {
      iss: "cloud-weave", aud: "harness", deviceId, nbf, exp: nbf + 60, scope: ["device:inference"],
    };
    const verifyOptions = { issuer: claims.iss, audience: claims.aud, deviceId, nowMs: nbf * 1000, scope: "device:inference" } as const;
    const jwt = await mintCapabilityLeaseJwt(privateKey, claims);
    await expect(verifyCapabilityLeaseJwt(publicKey, jwt, verifyOptions)).resolves.toEqual(claims);
    const [header, payload, signature] = jwt.split(".");
    if (!header || !payload || !signature) throw new Error("Expected signed claims");
    const changedPayload = encodeBase64Url(encoder.encode(JSON.stringify({ ...claims, deviceId: `${deviceId}!` })));
    await expect(verifyCapabilityLeaseJwt(publicKey, `${header}.${changedPayload}.${signature}`, verifyOptions)).rejects.toThrow(/signature/);
    const changedSignature = decodeBase64Url(signature);
    changedSignature[byte] = (changedSignature[byte] ?? 0) ^ 1;
    await expect(verifyCapabilityLeaseJwt(publicKey, `${header}.${payload}.${encodeBase64Url(changedSignature)}`, verifyOptions)).rejects.toThrow(/signature/);
  }), options);
});

test("streams UTF-8 lines, NDJSON records, and SSE events identically under arbitrary byte splits and line endings", async () => {
  const recordSchema = z.object({ seq: z.number().int().nonnegative(), text: z.string() });
  const recordArb = fc.record({
    seq: fc.nat(10_000),
    text: fc.string({ maxLength: 40, unit: "grapheme" }).map((value) => `${value}🧵`),
  });
  const eolArb = fc.constantFrom("\n", "\r\n");

  await fc.assert(
    fc.asyncProperty(
      fc.array(recordArb, { minLength: 1, maxLength: 8 }),
      eolArb,
      fc.array(fc.nat(10_000), { maxLength: 32 }),
      async (records, eol, cuts) => {
        // readLines + readNdjson round-trip
        const ndjsonText = `${records.map((r) => JSON.stringify(r)).join(`${eol}${eol}`)}${eol}`;
        const ndjsonBytes = encoder.encode(ndjsonText);
        const parsedNdjson: z.infer<typeof recordSchema>[] = [];
        for await (const item of readNdjson(splitByCutPoints(ndjsonBytes, cuts), recordSchema)) {
          parsedNdjson.push(item);
        }
        expect(parsedNdjson).toEqual(records);

        const rawLines: string[] = [];
        for await (const line of readLines(splitByCutPoints(ndjsonBytes, cuts))) {
          if (line) rawLines.push(line);
        }
        expect(rawLines).toEqual(records.map((r) => JSON.stringify(r)));

        // readSse round-trip with multi-line data and [DONE]
        const sseEvents = records.map((r) => {
          const pretty = JSON.stringify(r, null, 2).split("\n");
          return pretty.map((line) => `data: ${line}`).join(eol);
        });
        const sseText = `${sseEvents.join(`${eol}${eol}`)}${eol}${eol}data: [DONE]${eol}${eol}data: {"trailing":true}${eol}${eol}`;
        const sseItems: unknown[] = [];
        for await (const item of readSse(splitByCutPoints(encoder.encode(sseText), cuts))) {
          sseItems.push(item);
        }
        expect(sseItems).toEqual(records);
      },
    ),
    options,
  );
});

test("createWireToolCodec round-trips arbitrary tool lists", () => {
  const toolArb = fc.record({
    name: fc.tuple(
      fc.stringMatching(/^[a-z][a-z0-9_-]{0,8}$/),
      fc.stringMatching(/^[a-z][a-z0-9_.-]{1,12}$/),
    ).map(([ns, fn]) => `${ns}.${fn}`),
    description: fc.string({ maxLength: 40 }),
    source: fc.constantFrom("cloud_saas" as const, "edge" as const, "device" as const),
    inputSchema: fc.oneof(fc.boolean(), fc.constant({ type: "object", properties: {} })),
    riskLevel: fc.constantFrom("low" as const, "medium" as const, "high" as const, "critical" as const),
  });

  fc.assert(
    fc.property(fc.array(toolArb, { maxLength: 20 }), (tools: ToolDescriptor[]) => {
      const codec = createWireToolCodec(tools);
      expect(codec.definitions).toHaveLength(tools.length);
      for (const [index, tool] of tools.entries()) {
        const def = codec.definitions[index];
        expect(def?.name).toBe(`cw_tool_${index}`);
        expect(def?.description).toBe(`${tool.name}: ${tool.description}`);
        expect(codec.resolveToolName(`cw_tool_${index}`)).toBe(tool.name);
      }
      expect(codec.resolveToolName("cw_tool_missing")).toBe("cw_tool_missing");
    }),
    options,
  );
});

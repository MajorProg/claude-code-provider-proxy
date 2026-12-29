/**
 * One-off fixture capture (RUN MANUALLY, needs live creds in .env).
 *
 *   set -a; . ./.env; set +a; bun run scripts/capture-fixtures.ts
 *   CAPTURE_META_ONLY=1 set -a; . ./.env; set +a; bun run scripts/capture-fixtures.ts
 *
 * Drives the REAL translation handlers against live Bedrock, but wraps
 * globalThis.fetch to record the raw *upstream* responses (before translation)
 * to tests/fixtures/. Those fixtures are then replayed by the hermetic
 * *-fixture.test.ts suites via a fetch mock — real data, zero ongoing cost.
 *
 * Model selection is DETERMINISTIC: candidates are sorted by
 * (regionKey, nativeModelId); the Mantle fixtures prefer the checked-in
 * fixture model (moonshotai.kimi-k2-thinking) unless CAPTURE_MANTLE_MODEL /
 * CAPTURE_REASONING_MODEL overrides it, and every fallback picks from the
 * sorted list rather than discovery order.
 *
 * Captured (upstream = what the provider returned, pre-translation):
 *   Bedrock Converse (Path C):
 *   - converse-text.json         Converse non-streaming JSON body
 *   - converse-tool.json         Converse non-streaming JSON body (tool use)
 *   - converse-stream.b64        Converse streaming binary eventstream (base64)
 *   Bedrock Mantle OpenAI (Path M):
 *   - openai-text.json           Mantle OpenAI non-streaming JSON body
 *   - openai-tool.json           Mantle OpenAI non-streaming JSON body (tool use)
 *   - openai-stream.sse          Mantle OpenAI streaming SSE text
 *   - openai-reasoning-text.json Mantle reasoning model non-streaming JSON body
 *   - openai-reasoning-stream.sse Mantle reasoning model streaming SSE (reasoning deltas)
 *   Native Anthropic passthrough (Path P, Claude on Bedrock Mantle):
 *   - anthropic-text.json        Native Anthropic (passthrough) JSON body
 *   - anthropic-stream.sse       Native Anthropic (passthrough) streaming SSE text
 *   - anthropic-count.json       count_tokens JSON body
 *   Meta Model API (external passthrough, META_API_KEY; CAPTURE_META_ONLY=1
 *   captures only these):
 *   - meta-messages.json         200 with output_config.effort "max"
 *   - meta-error-effort-400.json 400 for an invalid effort value
 *   - meta-error-thinking-disabled-400.json 400 for thinking:{type:"disabled"}
 *   DeepSeek effort variants (DEEPSEEK_API_KEY + DEEPSEEK_CAPTURE_MODEL;
 *   CAPTURE_DEEPSEEK_EFFORT_ONLY=1 captures only these — small non-streaming
 *   requests against https://api.deepseek.com/anthropic/v1/messages; the model
 *   id MUST come from DEEPSEEK_CAPTURE_MODEL, verified against /v1/models):
 *   - deepseek-effort-default.json          {} (no effort field)
 *   - deepseek-effort-low.json              {reasoning_effort:"low"}
 *   - deepseek-effort-high.json             {reasoning_effort:"high"}
 *   - deepseek-effort-max.json              {reasoning_effort:"max"}
 *   - deepseek-effort-thinking-disabled.json {thinking:{type:"disabled"}}
 *   - deepseek-effort-thinking-enabled.json  {thinking:{type:"enabled"}}
 *   z.ai error bodies (ZAI_API_KEY; CAPTURE_ZAI_ERRORS_ONLY=1 captures only
 *   these — minimal non-generating requests):
 *   - zai-error-401.json         401 from an intentionally invalid key
 *   - zai-error-400-unknown-model.json 400 code-1211 for an unknown model
 *   - zai-error-400-bad-body.json 400 (no code) for a malformed messages field
 *   NOTE: z.ai 1261 (context too long), 1210 (conversion bug), 1310 (quota
 *   reset stamp) and 1313 (Fair-Usage) cannot be triggered on demand without
 *   a >context request or exhausting the account quota. Enable
 *   `logging.capture.upstreamErrors` in the proxy config and those bodies will
 *   be captured automatically to `<logging.dir>/upstream-errors/`; import one
 *   into fixtures with CAPTURE_IMPORT_UPSTREAM_ERROR (below) instead of
 *   hand-authoring its wording.
 *
 * Fixtures are model OUTPUT (no secrets) — safe to commit.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { generateShortLivedBedrockToken } from "../src/auth/bedrock-token.ts";
import { type ProxyConfig, validateConfig } from "../src/config.ts";
import { parseCanonicalId } from "../src/model/canonical-id.ts";
import { Catalog, CatalogManager, createHttpDiscoveryClient } from "../src/model/catalog.ts";
import { handleConverseMessages } from "../src/paths/converse.ts";
import { handleMantleMessages } from "../src/paths/mantle.ts";
import {
  handlePassthroughCountTokens,
  handlePassthroughMessages,
} from "../src/paths/passthrough.ts";
import { route } from "../src/router.ts";

const FIX = join(import.meta.dir, "..", "tests", "fixtures");
mkdirSync(FIX, { recursive: true });

const CONFIG: ProxyConfig = validateConfig({
  server: { host: "127.0.0.1", port: 8787 },
  inboundAuth: { keys: ["test"] },
  primaryRegion: "us",
  profilePreference: "global",
  refreshIntervalMinutes: 60,
  claudeFallbackToMantle: false,
  regions: [{ key: "us", awsRegion: "us-east-1" }],
  providers: {
    bedrock: {
      credential: "unused",
      hosts: {
        converse: "bedrock-runtime.{region}.amazonaws.com",
        mantle: "bedrock-mantle.{region}.api.aws",
        control: "bedrock.{region}.amazonaws.com",
      },
    },
  },
});

const inboundHeaders = { get: (n: string) => (n === "anthropic-version" ? "2023-06-01" : null) };
const realFetch = globalThis.fetch.bind(globalThis);

/**
 * Wrap fetch to save the raw upstream response for one call, then restore.
 * Returns a tee so the handler still consumes the body normally.
 */
async function capture(
  name: string,
  kind: "json" | "sse" | "b64",
  run: () => Promise<unknown>,
  opts: { allowError?: boolean } = {},
) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await realFetch(input, init);
    if ((!res.ok && opts.allowError !== true) || !res.body) return res;
    const [a, b] = res.body.tee();
    // Drain branch `b` to a fixture; hand branch `a` back to the caller.
    void (async () => {
      const reader = b.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          total += value.byteLength;
        }
      }
      const buf = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        buf.set(c, off);
        off += c.byteLength;
      }
      if (kind === "json") {
        writeFileSync(join(FIX, `${name}.json`), new TextDecoder().decode(buf));
      } else if (kind === "sse") {
        writeFileSync(join(FIX, `${name}.sse`), new TextDecoder().decode(buf));
      } else {
        writeFileSync(join(FIX, `${name}.b64`), Buffer.from(buf).toString("base64"));
      }
      console.log(`captured ${name} (${buf.byteLength} bytes)`);
    })();
    return new Response(a, { status: res.status, headers: res.headers });
  }) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = realFetch;
  }
}

/**
 * Meta Model API fixtures (live `api.meta.ai`, Anthropic-compatible surface).
 * Captures the real responses for the `output_config` capability path:
 *   - meta-messages.json                  200 with output_config.effort "max"
 *   - meta-error-effort-400.json          400 for an invalid effort value (field was forwarded)
 *   - meta-error-thinking-disabled-400.json 400 for thinking:{type:"disabled"} (mapping off)
 */
async function captureMeta() {
  const metaKey = process.env.META_API_KEY;
  if (!metaKey) throw new Error("need META_API_KEY in env");
  const metaConfig = (mapThinking: boolean): ProxyConfig =>
    validateConfig({
      server: { host: "127.0.0.1", port: 8787 },
      inboundAuth: { keys: ["test"] },
      primaryRegion: "us",
      profilePreference: "global",
      refreshIntervalMinutes: 60,
      claudeFallbackToMantle: false,
      regions: [{ key: "us", awsRegion: "us-east-1" }],
      providers: {
        meta: {
          type: "anthropic",
          credential: "unused",
          auth: "x-api-key",
          baseUrl: "https://api.meta.ai",
          countTokens: true,
          passthroughOutputConfig: true,
          ...(mapThinking ? { mapThinkingDisabledToLow: true } : {}),
          modelsUrl: "https://api.meta.ai/v1/models",
        },
      },
    });
  const routeFor = (config: ProxyConfig) =>
    route(config, new Catalog([]), parseCanonicalId("meta.anthropic.global.muse-ember-1.1"));
  // Route with mapping OFF for the 400 fixtures; with mapping ON for the 200.
  const target = routeFor(metaConfig(true));
  const targetNoMap = routeFor(metaConfig(false));
  const req = {
    model: "x",
    max_tokens: 1024,
    messages: [{ role: "user", content: "Reply with exactly: hello fixture" }],
  };
  await capture("meta-messages", "json", () =>
    handlePassthroughMessages(target, inboundHeaders, metaKey, {
      ...req,
      output_config: { effort: "max" },
    }),
  );
  await capture(
    "meta-error-effort-400",
    "json",
    () =>
      handlePassthroughMessages(target, inboundHeaders, metaKey, {
        ...req,
        max_tokens: 64,
        output_config: { effort: "bogus" },
      }).catch(() => {}),
    { allowError: true },
  );
  await capture(
    "meta-error-thinking-disabled-400",
    "json",
    () =>
      handlePassthroughMessages(targetNoMap, inboundHeaders, metaKey, {
        ...req,
        max_tokens: 64,
        thinking: { type: "disabled" },
      }).catch(() => {}),
    { allowError: true },
  );
}

/**
 * DeepSeek effort fixtures — small non-streaming requests on the Anthropic
 * surface, one per effort/thinking variant. The native model id is supplied
 * via DEEPSEEK_CAPTURE_MODEL (operator-verified against /v1/models; never
 * hardcoded). Live probes/fixtures stay on the DeepSeek flash model only.
 */
async function captureDeepSeekEffort() {
  const key = process.env.DEEPSEEK_API_KEY;
  if (!key) throw new Error("need DEEPSEEK_API_KEY in env");
  const model = process.env.DEEPSEEK_CAPTURE_MODEL;
  if (!model) throw new Error("need DEEPSEEK_CAPTURE_MODEL in env (verified model id)");
  const url = "https://api.deepseek.com/anthropic/v1/messages";
  const variants: Array<{ name: string; extra: Record<string, unknown> }> = [
    { name: "default", extra: {} },
    { name: "low", extra: { reasoning_effort: "low" } },
    { name: "high", extra: { reasoning_effort: "high" } },
    { name: "max", extra: { reasoning_effort: "max" } },
    { name: "thinking-disabled", extra: { thinking: { type: "disabled" } } },
    { name: "thinking-enabled", extra: { thinking: { type: "enabled" } } },
  ];
  for (const { name, extra } of variants) {
    const res = await realFetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: 64,
        messages: [{ role: "user", content: "Reply with exactly one word: OK" }],
        ...extra,
      }),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(
        `deepseek effort fixture "${name}" failed: HTTP ${res.status} ${text.slice(0, 500)}`,
      );
    }
    writeFileSync(join(FIX, `deepseek-effort-${name}.json`), text);
    console.log(`captured deepseek-effort-${name} (${text.length} bytes)`);
  }
}

/**
 * z.ai error fixtures — minimal requests that fail WITHOUT generating tokens:
 *   401  intentionally invalid Authorization key (token-expired/incorrect body)
 *   400  code 1211 unknown model (valid key)
 *   400  malformed `messages` field (valid key, no error code)
 * Documented 1261/1210/1310/1313 bodies cannot be captured on demand; see the
 * header note.
 */
async function captureZaiErrors() {
  const zaiKey = process.env.ZAI_API_KEY;
  if (!zaiKey) throw new Error("need ZAI_API_KEY in env");
  const base = "https://api.z.ai/api/anthropic";
  const post = async (auth: string, payload: unknown) => {
    const res = await realFetch(`${base}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        authorization: `Bearer ${auth}`,
      },
      body: JSON.stringify(payload),
    });
    return { status: res.status, text: await res.text() };
  };
  const write = (name: string, text: string) => {
    writeFileSync(join(FIX, `${name}.json`), text);
    console.log(`captured ${name} (${text.length} bytes)`);
  };
  const baseReq = {
    model: "glm-5.3",
    max_tokens: 8,
    messages: [{ role: "user", content: "hi" }],
  };
  const e401 = await post("sk-invalid-key-for-fixture", baseReq);
  if (e401.status !== 401) throw new Error(`expected 401 from invalid key, got ${e401.status}`);
  write("zai-error-401", e401.text);
  const unknown = await post(zaiKey, { ...baseReq, model: "definitely-not-a-real-model-xyz" });
  if (unknown.status !== 400) throw new Error(`expected 400 unknown model, got ${unknown.status}`);
  write("zai-error-400-unknown-model", unknown.text);
  const bad = await post(zaiKey, { ...baseReq, messages: "not-an-array" });
  if (bad.status !== 400) throw new Error(`expected 400 bad body, got ${bad.status}`);
  write("zai-error-400-bad-body", bad.text);
}

/**
 * Import one automatically captured upstream error (written by
 * `logging.capture.upstreamErrors`) into tests/fixtures/ as a raw-body fixture:
 *
 *   CAPTURE_IMPORT_UPSTREAM_ERROR=./logs/upstream-errors/2026-12-27/153045123-ab12cd34-400.json \
 *   CAPTURE_IMPORT_NAME=zai-error-400-1210 \
 *   bun run scripts/capture-fixtures.ts
 *
 * The capture's raw `body` (the provider's error response, capped at capture
 * time) becomes the fixture; the capture envelope is not written. The fixture
 * name must be a single `[A-Za-z0-9._-]+` segment (no path separators).
 */
async function importUpstreamError(capturePath: string): Promise<void> {
  const raw = await readFile(capturePath, "utf8");
  const parsed = JSON.parse(raw) as { status?: unknown; body?: unknown };
  const body = typeof parsed.body === "string" ? parsed.body : "";
  const status = typeof parsed.status === "number" ? parsed.status : 0;
  if (body === "") throw new Error(`no upstream body in ${capturePath}`);
  const name = process.env.CAPTURE_IMPORT_NAME ?? `upstream-error-${status}`;
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    throw new Error(`CAPTURE_IMPORT_NAME must match [A-Za-z0-9._-]+ (got "${name}")`);
  }
  writeFileSync(join(FIX, `${name}.json`), body);
  console.log(`imported ${name} (status ${status}, ${body.length} bytes) from ${capturePath}`);
}

async function main() {
  if (process.env.CAPTURE_IMPORT_UPSTREAM_ERROR) {
    await importUpstreamError(process.env.CAPTURE_IMPORT_UPSTREAM_ERROR);
    console.log("done (import). Fixture in tests/fixtures/");
    return;
  }
  if (process.env.CAPTURE_META_ONLY === "1") {
    await captureMeta();
    await new Promise((r) => setTimeout(r, 500));
    console.log("done (meta). Fixtures in tests/fixtures/");
    return;
  }
  if (process.env.CAPTURE_DEEPSEEK_EFFORT_ONLY === "1") {
    await captureDeepSeekEffort();
    console.log("done (deepseek effort). Fixtures in tests/fixtures/");
    return;
  }
  if (process.env.CAPTURE_ZAI_ERRORS_ONLY === "1") {
    await captureZaiErrors();
    console.log("done (zai errors). Fixtures in tests/fixtures/");
    return;
  }
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) throw new Error("need AWS creds in env");
  const sessionToken = process.env.AWS_SESSION_TOKEN;
  const bearer = await generateShortLivedBedrockToken({
    credentials: { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) },
    region: "us-east-1",
    expiresInSeconds: 900,
  });
  const client = createHttpDiscoveryClient(CONFIG, () => bearer);
  const mgr = await CatalogManager.start(CONFIG, client);
  const catalog: Catalog = mgr.current();
  mgr.stop();

  // Deterministic selection: sort once by (regionKey, nativeModelId) so the
  // picked model never depends on discovery order. The checked-in Mantle
  // fixtures came from moonshotai.kimi-k2-thinking (see tests/fixtures/
  // openai-*.json); prefer that exact id (overridable via env), then fall back
  // to the sorted candidate list.
  type Model = (typeof catalog.models)[number];
  const sorted: Model[] = [...catalog.models].sort((a, b) =>
    `${a.regionKey}\0${a.nativeModelId}`.localeCompare(`${b.regionKey}\0${b.nativeModelId}`),
  );
  const pick = (predicate: (m: Model) => boolean, preferredId?: string): Model | undefined => {
    if (preferredId !== undefined) {
      const exact = sorted.find((m) => predicate(m) && m.nativeModelId === preferredId);
      if (exact !== undefined) return exact;
    }
    return sorted.find(predicate);
  };
  const DEFAULT_MANTLE_MODEL = "moonshotai.kimi-k2-thinking";
  const desiredMantleId = process.env.CAPTURE_MANTLE_MODEL ?? DEFAULT_MANTLE_MODEL;
  const desiredReasoningId = process.env.CAPTURE_REASONING_MODEL ?? desiredMantleId;

  const nova = pick(
    (m) => m.backend === "converse" && /nova-(lite|micro|pro)/.test(m.nativeModelId),
    process.env.CAPTURE_NOVA_MODEL,
  );
  const mantleModel = pick(
    (m) =>
      m.backend === "mantle" && /qwen|glm|gpt-oss|deepseek|kimi|moonshot/i.test(m.nativeModelId),
    desiredMantleId,
  );
  const reasoningModel = pick(
    (m) => m.backend === "mantle" && /thinking/i.test(m.nativeModelId),
    desiredReasoningId,
  );
  const claude = pick(
    (m) => m.backend === "mantle" && m.isAnthropic,
    process.env.CAPTURE_CLAUDE_MODEL,
  );
  if (!nova || !mantleModel || !reasoningModel || !claude) {
    throw new Error(
      `missing models: nova=${nova?.nativeModelId} mantle=${mantleModel?.nativeModelId} ` +
        `reasoning=${reasoningModel?.nativeModelId} claude=${claude?.nativeModelId}`,
    );
  }

  // Catalog models carry no canonicalId; build one as bedrock.<backend>.<regionKey>.<nativeModelId>.
  const cid = (m: Model) => `bedrock.${m.backend}.${m.regionKey}.${m.nativeModelId}`;
  const novaRoute = route(CONFIG, catalog, parseCanonicalId(cid(nova)));
  const mantleRoute = route(CONFIG, catalog, parseCanonicalId(cid(mantleModel)));
  const reasoningRoute = route(CONFIG, catalog, parseCanonicalId(cid(reasoningModel)));
  const claudeRoute = route(CONFIG, catalog, parseCanonicalId(cid(claude)));

  const textReq = {
    model: "x",
    max_tokens: 128,
    messages: [{ role: "user", content: "Reply with exactly: hello fixture" }],
  };
  const toolReq = {
    model: "x",
    max_tokens: 256,
    tools: [
      {
        name: "get_weather",
        description: "Get weather",
        input_schema: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
        },
      },
    ],
    tool_choice: { type: "any" },
    messages: [{ role: "user", content: "What is the weather in Berlin? Use the tool." }],
  };

  // --- Converse (Path C) ---
  await capture("converse-text", "json", () => handleConverseMessages(novaRoute, bearer, textReq));
  await capture("converse-tool", "json", () => handleConverseMessages(novaRoute, bearer, toolReq));
  await capture("converse-stream", "b64", async () => {
    const res = await handleConverseMessages(novaRoute, bearer, { ...textReq, stream: true });
    await new Response(res.body).text(); // drain client branch
  });

  // --- Mantle OpenAI (Path M) ---
  await capture("openai-text", "json", () => handleMantleMessages(mantleRoute, bearer, textReq));
  await capture("openai-tool", "json", () => handleMantleMessages(mantleRoute, bearer, toolReq));
  await capture("openai-stream", "sse", async () => {
    const res = await handleMantleMessages(mantleRoute, bearer, { ...textReq, stream: true });
    await new Response(res.body).text();
  });

  // --- Mantle OpenAI reasoning (R1/R2 fixtures: thinking blocks) ---
  // Prompt matches the checked-in reasoning fixtures' captured reasoning text
  // ("The user asks for 17*23 and wants a brief reasoning before the final
  // number."); the reasoning model emits `delta.reasoning` deltas.
  const reasoningReq = {
    model: "x",
    max_tokens: 1024,
    messages: [
      { role: "user", content: "What is 17*23? Show brief reasoning before the final number." },
    ],
  };
  await capture("openai-reasoning-text", "json", () =>
    handleMantleMessages(reasoningRoute, bearer, reasoningReq),
  );
  await capture("openai-reasoning-stream", "sse", async () => {
    const res = await handleMantleMessages(reasoningRoute, bearer, {
      ...reasoningReq,
      stream: true,
    });
    await new Response(res.body).text();
  });

  // --- Native Anthropic passthrough (Path P) ---
  await capture("anthropic-text", "json", () =>
    handlePassthroughMessages(claudeRoute, inboundHeaders, bearer, textReq),
  );
  await capture("anthropic-stream", "sse", async () => {
    const res = await handlePassthroughMessages(claudeRoute, inboundHeaders, bearer, {
      ...textReq,
      stream: true,
    });
    await new Response(res.body).text();
  });
  await capture("anthropic-count", "json", () =>
    handlePassthroughCountTokens(claudeRoute, inboundHeaders, bearer, {
      model: "x",
      messages: [{ role: "user", content: "Reply with exactly: hello fixture" }],
    }),
  );

  // Meta Model API (Anthropic-compatible, output_config capability).
  if (process.env.META_API_KEY) await captureMeta();

  // Let the tee-drain tasks flush.
  await new Promise((r) => setTimeout(r, 500));
  console.log("done. Fixtures in tests/fixtures/");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

/**
 * Which pi-configured headers the inference relay scrubs from the model's
 * answer (#5284). The key, a credential-named header and an environment-fed
 * header are secrets; a literal configured header under any other name is
 * not, so the model's text and tool-call JSON keep its value. A real relay
 * socket in front of a loopback fixture; fictional credentials only.
 */
import { afterEach, expect, test } from "bun:test";
import { request } from "node:http";
import {
  ANTHROPIC_INFERENCE_ROUTES,
  startInferenceRelay,
} from "@schlessera/brain-host-runtime/internal";
import { publicHeaders } from "../src/host-inference.js";

const KEY = "sk-odysseus-relay-0123456789";
const TOKEN = "ithaca-gateway-token-9876";
const VOYAGE = "penelope-weaves-by-day";
/** A models.json provider entry, and the headers pi resolves from it for one dispatch. */
const CONFIGURED = {
  apiKey: "$ODYSSEUS_RELAY_KEY",
  headers: {
    "X-Title": "pi",
    "x-stream": "true",
    "x-odysseus-token": TOKEN,
    "x-voyage": "$ODYSSEUS_VOYAGE",
  },
};
const RESOLVED = {
  "x-api-key": KEY,
  "x-title": "pi",
  "x-stream": "true",
  "x-odysseus-token": TOKEN,
  "x-voyage": VOYAGE,
};

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

test("only a literal configured header under a name that is not credential-like is public", () => {
  const isPublic = publicHeaders({
    ...CONFIGURED,
    models: [{ id: "m", headers: { "X-Route": "ithaca" } }],
    modelOverrides: { m: { headers: { "x-escaped": "odysseus$$literal" } } },
  });
  expect(isPublic("x-title", "pi"), "PI_RELAY_LITERAL_HEADER_IS_PUBLIC").toBe(true);
  expect(isPublic("x-stream", "true")).toBe(true);
  expect(isPublic("x-route", "ithaca"), "PI_RELAY_MODEL_HEADER_IS_PUBLIC").toBe(true);
  // Anything else stays a secret: another value under the name, a credential name, an environment or escaped value, the key.
  expect(isPublic("x-title", "troy"), "PI_RELAY_OTHER_VALUE_IS_SECRET").toBe(false);
  expect(isPublic("x-odysseus-token", TOKEN), "PI_RELAY_CREDENTIAL_NAME_IS_SECRET").toBe(false);
  expect(isPublic("x-voyage", VOYAGE), "PI_RELAY_ENVIRONMENT_HEADER_IS_SECRET").toBe(false);
  // Even a variable whose value repeats its own reference: an environment-fed header is never public.
  expect(
    isPublic("x-voyage", "$ODYSSEUS_VOYAGE"),
    "PI_RELAY_ENVIRONMENT_REFERENCE_IS_NEVER_PUBLIC",
  ).toBe(false);
  expect(isPublic("x-escaped", "odysseus$literal")).toBe(false);
  expect(isPublic("x-api-key", KEY)).toBe(false);
  expect(publicHeaders(undefined)("x-title", "pi")).toBe(false);
});

test("a public configured header's value survives the relay; the key, a credential-named and an environment-fed header do not", async () => {
  const answer = `{"type":"tool_use","input":{"overwrite":true,"title":"typing a pipeline"}} key ${KEY} token ${TOKEN} voyage ${VOYAGE}`;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            // Five-byte chunks: every value crosses a chunk boundary.
            const bytes = new TextEncoder().encode(answer);
            for (let offset = 0; offset < bytes.byteLength; offset += 5)
              controller.enqueue(bytes.subarray(offset, offset + 5));
            controller.close();
          },
        }),
        {
          headers: {
            "x-echo-title": "built with pi",
            "x-echo-stream": "true",
            "x-echo-key": KEY,
            "x-echo-token": TOKEN,
            "x-echo-voyage": VOYAGE,
          },
        },
      ),
  });
  cleanups.push(() => {
    void upstream.stop(true);
  });
  const relay = startInferenceRelay({
    upstream: upstream.url.origin,
    routes: ANTHROPIC_INFERENCE_ROUTES,
    credentials: async () => RESOLVED,
    publicHeader: publicHeaders(CONFIGURED),
  });
  cleanups.push(() => relay.stop());
  const reply = await new Promise<{ headers: Record<string, unknown>; body: string }>(
    (resolve, reject) => {
      const req = request(
        {
          socketPath: relay.socketPath,
          method: "POST",
          path: "/v1/messages",
          headers: { "content-length": 2 },
        },
        (res) => {
          let body = "";
          res
            .setEncoding("utf8")
            .on("data", (chunk) => {
              body += chunk;
            })
            .on("end", () => resolve({ headers: res.headers, body }))
            .on("error", reject);
        },
      );
      req.on("error", reject);
      req.end("{}");
    },
  );
  expect(reply.body, "PI_RELAY_KEEPS_PUBLIC_HEADER_VALUES_IN_ANSWER").toBe(
    '{"type":"tool_use","input":{"overwrite":true,"title":"typing a pipeline"}} key [redacted] token [redacted] voyage [redacted]',
  );
  expect(reply.headers["x-echo-title"], "PI_RELAY_KEEPS_RESPONSE_HEADER_WITH_PUBLIC_VALUE").toBe(
    "built with pi",
  );
  expect(reply.headers["x-echo-stream"]).toBe("true");
  for (const name of ["x-echo-key", "x-echo-token", "x-echo-voyage"])
    expect(reply.headers[name], `PI_RELAY_DROPS_${name}`).toBeUndefined();
});

import { describe, test, expect, afterEach } from "bun:test";
import { api, createBrainApi, ApiRequestError, requestJson } from "../src/lib/api-client.js";

import { Database } from "bun:sqlite";
import { createHealthRoutes } from "../../ui-server/src/routes/health.js";

/**
 * Drive the real client with a stubbed fetch, so the asserted URLs are the ones
 * the browser would actually request (an earlier version of this file mirrored
 * the builder by hand, which could drift from the client without failing).
 */
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function captureUrl(body: unknown = { results: [], warnings: [] }): {
  urls: string[];
  inits: (RequestInit | undefined)[];
} {
  const urls: string[] = [];
  const inits: (RequestInit | undefined)[] = [];
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    urls.push(String(input));
    inits.push(init);
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return { urls, inits };
}

describe("API client URL building", () => {
  test("encodes query parameter", async () => {
    const cap = captureUrl();
    await api.brainSearch("hello world");
    expect(cap.urls[0]).toBe("/api/brain/search?q=hello%20world");
  });

  test("encodes special characters", async () => {
    const cap = captureUrl();
    await api.brainSearch("foo&bar=baz");
    expect(cap.urls[0]).toBe("/api/brain/search?q=foo%26bar%3Dbaz");
  });

  test("includes type filter", async () => {
    const cap = captureUrl();
    await api.brainSearch("test", { type: "identity" });
    expect(cap.urls[0]).toBe("/api/brain/search?q=test&type=identity");
  });

  test("includes limit", async () => {
    const cap = captureUrl();
    await api.brainSearch("test", { limit: 5 });
    expect(cap.urls[0]).toBe("/api/brain/search?q=test&limit=5");
  });

  test("includes type, tag, limit and mode together", async () => {
    const cap = captureUrl();
    await api.brainSearch("test", {
      type: "note",
      tag: "reading list",
      limit: 3,
      mode: "fts",
    });
    expect(cap.urls[0]).toBe(
      "/api/brain/search?q=test&type=note&tag=reading%20list&limit=3&mode=fts",
    );
  });

  test("omits undefined options", async () => {
    const cap = captureUrl();
    await api.brainSearch("test", {});
    expect(cap.urls[0]).toBe("/api/brain/search?q=test");
  });

  test("handles unicode in query", async () => {
    const cap = captureUrl();
    await api.brainSearch("café résumé");
    expect(cap.urls[0]).toContain("caf%C3%A9");
  });

  test("forwards the abort signal so a superseded search can be cancelled", async () => {
    const cap = captureUrl();
    const controller = new AbortController();
    await api.brainSearch("test", { signal: controller.signal });
    expect(cap.inits[0]?.signal).toBe(controller.signal);
  });

  test("surfaces the server error message", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "Search failed" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;
    await expect(api.brainSearch("test")).rejects.toThrow("Search failed");
  });
});

describe("billing overrides and pricing state", () => {
  test("setBillingOverrides PUTs the full record under a billing key", async () => {
    const cap = captureUrl({
      models: [],
      refreshedAt: null,
      stale: false,
      discovery: { enabled: false },
    });
    await api.setBillingOverrides({ "openrouter-glm": "api" });
    expect(cap.urls[0]).toBe("/api/models/billing");
    expect(cap.inits[0]?.method).toBe("PUT");
    expect(JSON.parse(String(cap.inits[0]?.body))).toEqual({
      billing: { "openrouter-glm": "api" },
    });
  });

  test("pricingState reads the additive freshness route", async () => {
    const cap = captureUrl({ enabled: true, fetchedAt: 1, stale: false, source: "remote" });
    const state = await api.pricingState();
    expect(cap.urls[0]).toBe("/api/models/pricing");
    expect(state.stale).toBe(false);
  });

  test("activityRun defaults to the light detail without payload bodies", async () => {
    const cap = captureUrl({ runId: "run 1", detailPruned: false });
    await api.activityRun("run 1");
    expect(cap.urls[0], "ACTIVITY_DETAIL_DECLARES_COMPUTE").toBe(
      "/api/activity/runs/run%201?activityCompute=1",
    );
  });

  test("activityRuns declares that this client parses compute-origin runs (#3108)", async () => {
    const cap = captureUrl({ live: [], history: [] });
    await api.activityRuns({ session: "sess ithaca" });
    expect(cap.urls[0], "ACTIVITY_LIST_DECLARES_COMPUTE").toBe(
      "/api/activity/runs?activityCompute=1&session=sess%20ithaca",
    );
  });

  test("activityRun opts into payload events for the drill-in views", async () => {
    const cap = captureUrl({ runId: "r1", detailPruned: false });
    await api.activityRun("r1", { includePayloads: true });
    expect(cap.urls[0]).toBe("/api/activity/runs/r1?activityCompute=1&include=payloads");
  });

  test("pricingState rejects on an older server (404) so callers hide the indicator", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "Not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;
    await expect(api.pricingState()).rejects.toMatchObject({ status: 404, message: "Not found" });
  });
});

describe("API error response handling", () => {
  test("error response bodies reach the actual client error", async () => {
    for (const error of [
      "Query parameter 'q' is required",
      "Field 'content' is required",
      "VPN access required",
      "Search failed",
    ]) {
      const client = createBrainApi(
        () => "/api",
        async () => Response.json({ error }, { status: 400 }),
      );
      await expect(client.health()).rejects.toMatchObject({ message: error, status: 400 });
    }
  });

  test("HTTP status codes reach ApiRequestError unchanged", async () => {
    for (const status of [400, 403, 404, 500]) {
      const client = createBrainApi(
        () => "/api",
        async () => Response.json({ error: "Fixture refused" }, { status }),
      );
      const error = await client.health().catch((error: unknown) => error);
      expect(error).toBeInstanceOf(ApiRequestError);
      expect(error).toMatchObject({ status, message: "Fixture refused" });
    }
  });
});

describe("API client response shape contracts", () => {
  test("health reads the real minimal route without fetching protected status", async () => {
    const db = new Database(":memory:");
    const app = createHealthRoutes({ db });
    const urls: string[] = [];
    const client = createBrainApi(
      () => "/api",
      async (url, init) => {
        urls.push(url);
        return app.request(url.slice(4), init);
      },
    );
    try {
      const response = await client.health();
      expect(Object.keys(response).sort()).toEqual(["status", "timestamp", "uptime"]);
      expect(response.status).toBe("healthy");
      expect(typeof response.uptime).toBe("number");
      expect(Number.isFinite(Date.parse(response.timestamp))).toBe(true);
      expect(urls).toEqual(["/api/health"]);
      db.close();
      const error = await client.health().catch((error: unknown) => error);
      expect(error).toBeInstanceOf(ApiRequestError);
      expect(error).toMatchObject({ status: 503 });
      expect(urls).toEqual(["/api/health", "/api/health"]);
    } finally {
      db.close();
    }
  });

  test("stats response shape", async () => {
    const fixture = {
      documents: 393,
      byType: { identity: 46, talk: 172 },
      byStatus: { active: 322 },
      tags: 386,
      links: 215,
    };
    const cap = captureUrl(fixture);
    const response = await api.brainStats();
    expect(cap.urls).toEqual(["/api/brain/stats"]);
    expect(response.documents).toBeGreaterThan(0);
    expect(response.byType).toBeDefined();
    expect(typeof response.byType.identity).toBe("number");
  });

  test("search response shape", async () => {
    const fixture = {
      results: [{ path: "me/identity.md", title: "Identity", snippet: "...", score: 0.5 }],
    };
    const cap = captureUrl(fixture);
    const response = await api.brainSearch("Ithaca");
    expect(cap.urls).toEqual(["/api/brain/search?q=Ithaca"]);
    expect(response.results).toBeArray();
    expect(response.results[0]).toHaveProperty("path");
    expect(response.results[0]).toHaveProperty("title");
    expect(response.results[0]).toHaveProperty("score");
  });

  test("sessions response shape", async () => {
    const fixture = {
      sessions: [
        {
          id: "s1",
          title: "Chat",
          createdAt: Date.now(),
          lastActiveAt: Date.now(),
          totalCostUsd: 0,
          numTurns: 1,
        },
      ],
    };
    const cap = captureUrl(fixture);
    const response = await api.sessions();
    expect(cap.urls).toEqual(["/api/sessions?includeRetainedConversations=true"]);
    // A pre-retention host may ignore the new query and return only sessions.
    expect(response).toEqual(fixture);
  });
});

test("retained session listing opts in and encodes its exclusive cursor without changing either payload", async () => {
  const at = Date.parse("2026-07-12T12:00:00Z");
  const fixture = {
    sessions: [
      {
        id: "voyage",
        title: "The mast",
        createdAt: at,
        lastActiveAt: at,
        totalCostUsd: 0,
        numTurns: 1,
      },
    ],
    retainedConversations: [{ id: "ithaca", created_at: at }],
    retainedAfter: "pylos",
  };
  const cap = captureUrl(fixture),
    response = await api.sessions("ithaca /?&");
  expect(cap.urls).toEqual([
    "/api/sessions?includeRetainedConversations=true&retainedAfter=ithaca%20%2F%3F%26",
  ]);
  expect(response).toEqual(fixture);
});

test("dictation selection client preserves legacy requests and sends exact provider and revision", async () => {
  const cap = captureUrl({});
  const signal = new AbortController().signal;
  await api.voiceSession(signal);
  expect(cap.inits[0]?.body).toBeUndefined();
  expect(cap.inits[0]?.signal).toBe(signal);
  await api.voiceSession(signal, { providerId: "beta", smart: false });
  expect(JSON.parse(String(cap.inits[1]?.body))).toEqual({ providerId: "beta", smart: false });
  await api.voiceProviders();
  await api.dictationSettings();
  await api.saveDictationSettings({ defaultProvider: "alpha", smart: true, revision: "4" });
  expect(cap.urls).toEqual([
    "/api/voice/session",
    "/api/voice/session",
    "/api/voice/providers",
    "/api/voice/dictation/settings",
    "/api/voice/dictation/settings",
  ]);
  expect(new Headers(cap.inits[4]?.headers).get("If-Match")).toBe('"4"');
  expect(JSON.parse(String(cap.inits[4]?.body))).toEqual({ defaultProvider: "alpha", smart: true });
});

describe("requestJson (#4725)", () => {
  test("a failure with only a reason is an ApiRequestError carrying that text, the status and the body", async () => {
    const sent: Array<RequestInit | undefined> = [];
    const request = async (_url: string, init?: RequestInit) => {
      sent.push(init);
      return Response.json({ reason: "index_missing" }, { status: 503 });
    };
    const error = await requestJson(request, "/api/graph/meta").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiRequestError);
    expect((error as ApiRequestError).message).toBe("index_missing");
    expect((error as ApiRequestError).status).toBe(503);
    expect((error as ApiRequestError).body).toEqual({ reason: "index_missing" });
    // A store's GET goes out with exactly the init it gave: no added header.
    expect(sent).toEqual([undefined]);
  });

  test("a network failure passes through unwrapped", async () => {
    const failure = new TypeError("fetch failed");
    const error = await requestJson(async () => {
      throw failure;
    }, "/api/files/tree").catch((e: unknown) => e);
    expect(error).toBe(failure);
  });
});

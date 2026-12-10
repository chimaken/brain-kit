import { afterAll, describe, expect, test } from "bun:test";
import { createNativeBrainManagerClient } from "@schlessera/brain-host-runtime/internal";
import { generateSignedCookie } from "hono/cookie";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { globalAgent } from "node:http";
import { createActivityStore } from "../src/activity/store";
import { createPrincipal } from "../src/db/principals";
import { createSessionCatalog } from "../src/ws/session-catalog";
import { CLI_LOG, httpContractApp, type HttpContractApp } from "./helpers/http-contract-app";
import {
  closeHttpMountFixture,
  createHttpMountPool,
  httpMountAgentKey,
} from "./helpers/http-mount-pool";
import { observeMountTimers } from "./helpers/http-mount-timers";
import { mountLifetimes } from "./helpers/http-mount-lifetimes";
import { documentedRoutes, httpCoverageMatrix } from "./helpers/http-spec";
import { completeJsonLines } from "./helpers/json-lines.js";
import { seedServingDb } from "./helpers/serving-seed.js";

const SECRET = "http-contract-fixture-secret-0123456789";
const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
type Check = {
  path?: string;
  init?: RequestInit;
  status?: number;
  body?: object;
  verify?: (response: Response, t: HttpContractApp) => Promise<void>;
};
const safetyReviewBody = {
  version: 1,
  session: {
    sessionId: "fixture-session",
    historyOwnerId: "missing-history",
    historyGeneration: "1",
  },
  occurrenceId: "missing-occurrence",
  expectedEvidenceRevision: "0",
  verdict: "safe",
};
const unavailableSafetyReview: NonNullable<Check["verify"]> = async (response, t) => {
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(t.app.db.query("SELECT COUNT(*) n FROM safety_review_requests").get()).toEqual({ n: 0 });
  expect(t.app.db.query("SELECT COUNT(*) n FROM safety_decisions").get()).toEqual({ n: 0 });
};

// Each supported operation reaches its real handler with a live owner cookie.
// More detailed existing behavior checks are linked by the coverage matrix;
// this map is cross-checked with the spec and the actual Hono mounts.
const checks: Record<string, Check> = {
  "GET /api/storage/history": { body: { version: 1, state: "available", observations: [] } },
  "GET /api/storage/guidance": {
    body: { version: 1, state: "unknown", severity: null, capacities: [] },
  },
  "GET /api/storage/events": { body: { version: 1, since: 0, next: 0, events: [] } },
  "GET /api/storage/removals": {
    verify: async (r) => {
      const value = await r.json();
      expect(value).toHaveProperty("available");
      expect(value.limits.items).toBe(32);
    },
  },
  "POST /api/storage/removals/inspection": {
    init: json("POST", { paths: [] }),
    status: 400,
    body: { error: "Select bounded attachment paths for inspection." },
  },
  "POST /api/storage/removals/reviews": {
    init: json("POST", { id: "odysseus-mounted-review", paths: [] }),
    status: 400,
    body: { error: "Select bounded attachment paths and a new review identity." },
  },
  "POST /api/storage/removals/undo-reviews": {
    init: json("POST", {}),
    status: 400,
    body: { error: "Select retained originals from one removal and a new Undo identity." },
  },
  "POST /api/storage/removals": {
    init: json("POST", { id: "odysseus-mounted-missing", fingerprint: "a".repeat(64) }),
    status: 404,
    body: { error: "Attachment review unavailable." },
  },
  "GET /api/storage/removals/:id": {
    path: "/api/storage/removals/missing",
    status: 404,
    body: { error: "Attachment receipt unavailable." },
  },
  "DELETE /api/storage/removals/:id": {
    path: "/api/storage/removals/missing",
    init: { method: "DELETE" },
    status: 404,
    body: { error: "Attachment receipt unavailable." },
  },
  "GET /api/storage/maintenance": {
    verify: async (r) => {
      const value = await r.json();
      expect(value.operations.map((operation: { id: string }) => operation.id)).toEqual([
        "pack-git",
        "prune-scratch",
        "cleanup-staging",
      ]);
    },
  },
  "POST /api/storage/maintenance": {
    init: json("POST", { id: "odysseus-mounted-001", operation: "pack-git" }),
    status: 202,
    body: { id: "odysseus-mounted-001", operation: "pack-git" },
  },
  "GET /api/storage/maintenance/:id": {
    path: "/api/storage/maintenance/missing",
    status: 404,
    body: { error: "Maintenance receipt unavailable." },
  },
  "DELETE /api/storage/maintenance/:id": {
    path: "/api/storage/maintenance/missing",
    init: { method: "DELETE" },
    status: 404,
    body: { error: "Maintenance receipt unavailable." },
  },
  "GET /api/storage": { body: { version: 1, state: "idle", snapshot: null } },
  "POST /api/storage/scans": {
    init: json("POST", {}),
    status: 202,
    body: { version: 1, state: "scanning" },
  },
  "DELETE /api/storage/scans/:id": {
    path: "/api/storage/scans/missing",
    init: { method: "DELETE" },
    status: 409,
    body: { error: "That scan is no longer active." },
  },
  "GET /api/storage/scans/:id/entries": {
    path: "/api/storage/scans/missing/entries",
    status: 404,
    body: { error: "Storage observation expired or unavailable; refresh." },
  },
  "GET /api/storage/scans/:id/tree": {
    path: "/api/storage/scans/missing/tree",
    status: 404,
    body: { error: "Storage observation expired or unavailable; refresh." },
  },
  "GET /api/storage/scans/:id/entries/:entryId/references": {
    path: "/api/storage/scans/missing/entries/missing/references",
    status: 404,
    body: { error: "Storage observation expired or unavailable; refresh." },
  },
  "GET /api/health": { body: { status: "healthy" } },
  "GET /api/hygiene/review": { body: { review: { version: 1, status: "idle" }, action: null } },
  "POST /api/hygiene/review": {
    init: json("POST", { operation: "pause" }),
    body: { review: { version: 1, status: "paused" }, action: null },
  },
  "GET /api/hygiene/review/details/:itemId": {
    path: "/api/hygiene/review/details/missing",
    body: { status: "gone" },
    verify: async (r) => {
      expect(r.headers.get("cache-control")).toBe("no-store");
    },
  },
  "POST /api/hygiene/review/preview": {
    init: json("POST", {
      itemId: "missing",
      optionId: "link-note",
      expectedVersion: 1,
      input: "notes/arrival.md",
    }),
    status: 409,
    body: { error: "preview_refused" },
  },
  "GET /api/status": {
    body: { healthy: true, version: "dev", software: { sourceCommit: "dev" } },
    // The Google owner's availability (#5124) and a kept disconnect (#5571): no home is configured here.
    verify: async (r) => {
      expect((await r.json()).google).toEqual({
        state: "unavailable",
        reason: "home_unset",
        revocation: null,
        disconnect: null,
      });
    },
  },
  "POST /api/status/safety-recording/recover": {
    init: json("POST", {}),
    verify: async (r) => {
      const b = await r.json();
      expect(b.recovery).toMatchObject({ recovered: false, trigger: "owner" });
      expect(b.safetyRecording.latched).toBe(false);
    },
  },
  "POST /api/status/worker-host": {
    init: { method: "POST" },
    verify: async (r) => {
      const b = await r.json();
      expect(b.ordinary).toMatchObject({ trigger: "check" });
      expect(typeof b.ordinary.available).toBe("boolean");
    },
  },
  "POST /api/auth/login": {
    init: json("POST", { password: "wrong-fixture-password" }),
    status: 401,
    body: { error: "Invalid credentials" },
  },
  "POST /api/auth/logout": { init: { method: "POST" }, body: { ok: true } },
  "GET /api/auth/methods": { body: { password: false, passkey: true } },
  "POST /api/auth/passkey/login-options": {
    init: { method: "POST" },
    verify: async (r) => {
      expect((await r.json()).challenge.length).toBeGreaterThan(0);
    },
  },
  "POST /api/auth/passkey/login-verify": {
    init: json("POST", {}),
    status: 401,
    verify: async (r) => {
      expect((await r.json()).error).toBeString();
    },
  },
  "POST /api/auth/passkey/register-options": {
    init: { method: "POST" },
    verify: async (r) => {
      const b = await r.json();
      expect(b.challenge.length).toBeGreaterThan(0);
      expect(b.excludeCredentials.map((c: { id: string }) => c.id)).toEqual(["fixture-key"]);
    },
  },
  "POST /api/auth/passkey/register-verify": {
    init: json("POST", {}),
    status: 400,
    body: { error: "Invalid request body" },
  },
  "GET /api/auth/passkey/list": {
    body: { credentials: [{ id: "fixture-key", label: "Fixture key", rpId: "localhost" }] },
  },
  "PUT /api/auth/passkey/:id": {
    path: "/api/auth/passkey/fixture-key",
    init: json("PUT", { label: "Renamed fixture" }),
    body: { ok: true },
    verify: async (_, t) => {
      expect(
        t.app.db.query("SELECT label FROM passkey_credentials WHERE id = 'fixture-key'").get(),
      ).toEqual({ label: "Renamed fixture" });
    },
  },
  "DELETE /api/auth/passkey/:id": {
    path: "/api/auth/passkey/fixture-key",
    init: { method: "DELETE" },
    body: { ok: true },
    verify: async (_, t) => {
      expect(t.app.db.query("SELECT id FROM passkey_credentials").all()).toHaveLength(0);
    },
  },
  "GET /api/auth/principals": {
    verify: async (r) => {
      const b = await r.json();
      expect(b.principals).toHaveLength(1);
      expect(b.principals[0]).toMatchObject({ kind: "owner", is_own: true });
      expect(b.principals[0].cookie).toBeUndefined();
    },
  },
  "POST /api/auth/principals": {
    init: json("POST", { label: "Fixture delegate", ttlDays: 1 }),
    verify: async (r, t) => {
      const b = await r.json();
      expect(b.label).toBe("Fixture delegate");
      expect(b.cookie.length).toBeGreaterThan(0);
      expect(t.app.db.query("SELECT kind FROM principals WHERE id = ?").get(b.id)).toEqual({
        kind: "agent",
      });
    },
  },
  "DELETE /api/auth/principals/:id": {
    path: "/api/auth/principals/owner-to-revoke",
    init: { method: "DELETE" },
    body: { ok: true },
  },
  "GET /api/auth/principals/:id/reference-grants": {
    path: "/api/auth/principals/odysseus-grantee/reference-grants",
    body: { grants: [] },
  },
  "POST /api/auth/principals/:id/reference-grants": {
    path: "/api/auth/principals/odysseus-grantee/reference-grants",
    init: json("POST", {
      repositoryPrefix: "https://github.com/odysseus",
      credential: "BRAIN_UI_SYNC_GITHUB_TOKEN",
    }),
    status: 201,
    verify: async (r, t) => {
      const b = await r.json();
      expect(b).toMatchObject({
        principal_id: "odysseus-grantee",
        repository_prefix: "https://github.com/odysseus",
      });
      expect(
        t.app.db.query("SELECT credential FROM reference_grants WHERE id = ?").get(b.id),
      ).toEqual({ credential: "BRAIN_UI_SYNC_GITHUB_TOKEN" });
    },
  },
  "DELETE /api/auth/principals/:id/reference-grants/:grantId": {
    path: "/api/auth/principals/odysseus-grantee/reference-grants/missing",
    init: { method: "DELETE" },
    status: 404,
    body: { error: "Unknown reference grant" },
  },
  "GET /api/brain/search": {
    path: "/api/brain/search?q=harbor&type=note&tag=voyage&mode=fts&limit=2",
    body: { results: [{ path: "notes/arrival.md" }], warnings: ["Fixture uses keyless retrieval"] },
  },
  "GET /api/brain/list": { body: { results: [{ path: "notes/arrival.md", tags: null }] } },
  "GET /api/brain/briefing": { body: { content: "Arrival: Odysseus reaches the harbor.\n" } },
  "GET /api/brain/stats": { body: { documents: 1, embeddings: null } },
  "GET /api/brain/stats/history": { body: { history: [{ documents: 1, embeddings: null }] } },
  "POST /api/brain/add": {
    init: json("POST", { content: "Odysseus reaches the harbor." }),
    body: {
      success: true,
      indexed: false,
      indexError: "Fixture indexing is unavailable",
      path: "notes/arrival.md",
    },
  },
  "POST /api/brain/index": {
    init: { method: "POST", headers: { "content-type": "application/json" }, body: "not parsed" },
    body: { success: true },
  },
  "POST /api/brain/sync": {
    init: { method: "POST" },
    verify: async (r) => {
      expect(r.headers.get("content-type")).toContain("text/event-stream");
      const frames = (await r.text())
        .split("\n")
        .filter((l) => l.startsWith("data: "))
        .map((l) => JSON.parse(l.slice(6)));
      expect(frames.length).toBeGreaterThan(1);
      expect(frames.at(-1)).toMatchObject({ type: "done", success: true });
    },
  },
  "GET /api/files/content": {
    path: "/api/files/content?path=notes/arrival.md",
    body: {
      path: "notes/arrival.md",
      kind: "markdown",
      content: "# Arrival\n\nOdysseus reaches the harbor.\n",
    },
  },
  "GET /api/activity/runs": {
    verify: async (r) => {
      const b = await r.json();
      expect(b.history.map((v: { runId: string }) => v.runId)).toContain("fixture-run");
    },
  },
  "GET /api/activity/runs/:runId": {
    path: "/api/activity/runs/fixture-run",
    body: {
      runId: "fixture-run",
      detailPruned: false,
      spans: [{ name: "Fixture turn", outcome: "success" }],
    },
  },
  "GET /api/activity/rollups": {
    verify: async (r) => {
      const b = await r.json();
      expect(b.days.length).toBeGreaterThan(0);
      expect(b.days[0].costUsd).toBe(0.5);
    },
  },
  "GET /api/activity/stats": {
    verify: async (r) => {
      const b = await r.json();
      expect(b).toHaveProperty("window");
      expect(JSON.stringify(b)).toContain("0.5");
    },
  },
  "GET /api/activity/turn-timings/summary": {
    path: "/api/activity/turn-timings/summary?limit=2",
    verify: async (response) => {
      expect(await response.json()).toEqual({ limit: 2, groups: [] });
    },
  },
  "POST /api/internal/inbox/poke": {
    init: { method: "POST" },
    status: 503,
    body: { error: "inbox_poke_unconfigured" },
  },
  "GET /api/models": {
    body: { models: [{ id: "fixture", hidden: false }], discovery: { enabled: false } },
  },
  "PUT /api/models/hidden": {
    init: json("PUT", { hidden: ["fixture"] }),
    body: { models: [{ id: "fixture", hidden: true }] },
  },
  "POST /api/models/refresh": {
    init: { method: "POST" },
    status: 409,
    verify: async (r) => {
      expect((await r.json()).error).toBeString();
    },
  },
  "GET /api/providers": {
    body: { providers: [{ id: "fixture" }], backends: { fixture: { id: "fixture" } } },
  },
  "GET /api/sessions/:id/code-changes": {
    path: "/api/sessions/fixture-session/code-changes",
    body: { enabled: false },
  },
  "PUT /api/sessions/:id/code-changes": {
    path: "/api/sessions/fixture-session/code-changes",
    init: json("PUT", { enabled: true }),
    body: { enabled: true },
  },
  "GET /api/drafts/:id/code-changes": {
    path: "/api/drafts/draft-ithaca/code-changes",
    body: { enabled: false },
  },
  "PUT /api/drafts/:id/code-changes": {
    path: "/api/drafts/draft-ithaca/code-changes",
    init: json("PUT", { enabled: true }),
    body: { enabled: true },
  },
  "GET /api/sessions/:id/profile": {
    path: "/api/sessions/fixture-session/profile",
    body: { preference: "governed", origin: "interactive" },
  },
  "PUT /api/sessions/:id/profile": {
    path: "/api/sessions/fixture-session/profile",
    init: json("PUT", { preference: "strict" }),
    body: { preference: "strict" },
  },
  "GET /api/drafts/:id/profile": {
    path: "/api/drafts/draft-ithaca/profile",
    body: { preference: "governed", draftPreferenceStored: false },
  },
  "PUT /api/drafts/:id/profile": {
    path: "/api/drafts/draft-ithaca/profile",
    init: json("PUT", { preference: "strict" }),
    body: { preference: "strict", draftPreferenceStored: true },
  },
  "GET /api/sessions": {
    body: { sessions: [{ id: "fixture-session", backendId: "fixture", title: "Arrival" }] },
  },
  "GET /api/drafts": {
    body: { drafts: [] },
    verify: async (r) => {
      expect(r.headers.get("cache-control")).toBe("no-store");
    },
  },
  "GET /api/drafts/:draftId": {
    path: "/api/drafts/draft-missing",
    status: 404,
    body: { error: "DRAFT_NOT_FOUND" },
  },
  "PUT /api/drafts/:draftId": {
    path: "/api/drafts/draft-ithaca",
    init: {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "if-match": "0",
        "idempotency-key": "fixture-save",
      },
      body: JSON.stringify({
        sessionId: null,
        text: "Odysseus reaches the harbor.",
        attachmentIds: [],
      }),
    },
    body: { revision: 1 },
    verify: async (_, t) => {
      expect(
        t.app.db.query("SELECT text FROM session_drafts WHERE draft_id = 'draft-ithaca'").get(),
      ).toEqual({ text: "Odysseus reaches the harbor." });
    },
  },
  "POST /api/drafts/:draftId/attachments": {
    path: "/api/drafts/draft-ithaca/attachments",
    init: {
      method: "POST",
      headers: { "content-type": "image/png", "idempotency-key": "fixture-upload" },
      body: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]),
    },
    verify: async (r, t) => {
      const { attachmentId } = await r.json();
      expect(
        t.app.db
          .query("SELECT size_bytes FROM session_draft_attachments WHERE attachment_id = ?")
          .get(attachmentId),
      ).toEqual({ size_bytes: 9 });
    },
  },
  "DELETE /api/drafts/:draftId": {
    path: "/api/drafts/draft-missing",
    init: { method: "DELETE", headers: { "if-match": "1" } },
    status: 404,
    body: { error: "DRAFT_NOT_FOUND" },
  },
  // No markup request is open on a fresh mount: both reach their handler and find none (#3975).
  "POST /api/markup/:requestId": {
    path: "/api/markup/markup-00000000-0000-4000-8000-000000000001?turnId=raft-turn",
    init: {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=x" },
      body: "--x--",
    },
    status: 404,
    body: { error: "markup_request_not_found" },
    verify: async (r) => {
      expect(r.headers.get("cache-control")).toBe("no-store");
    },
  },
  "GET /api/markup/:requestId/source": {
    path: "/api/markup/markup-00000000-0000-4000-8000-000000000001/source?turnId=raft-turn",
    status: 404,
    body: { error: "markup_request_not_found" },
  },
  "POST /api/drafts/:draftId/files": {
    path: "/api/drafts/draft-ithaca/files",
    init: {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "idempotency-key": "fixture-file",
        "x-file-name": encodeURIComponent("harbour-notice.txt"),
        "content-length": "28",
      },
      body: "Odysseus reaches the harbor.",
    },
    status: 201,
    body: { kind: "text", bytes: 28 },
    verify: async (r, t) => {
      const { fileId, path } = await r.json();
      expect(
        t.app.db.query("SELECT bytes, state FROM attachment_files WHERE file_id = ?").get(fileId),
      ).toEqual({ bytes: 28, state: "stored" });
      expect(readFileSync(join(t.brainPath, path), "utf8")).toBe("Odysseus reaches the harbor.");
      expect(r.headers.get("cache-control")).toBe("no-store");
    },
  },
  "GET /api/attachments/:fileId": {
    path: "/api/attachments/00000000-0000-4000-8000-000000000000",
    status: 404,
    body: { error: "ATTACHMENT_NOT_FOUND" },
    verify: async (r) => {
      expect(r.headers.get("cache-control")).toBe("no-store");
    },
  },
  "POST /api/drafts/:draftId/bind": {
    path: "/api/drafts/draft-missing/bind",
    init: json("POST", { sessionId: "fixture-session", requestId: "fixture-request" }),
    status: 409,
    body: { error: "DRAFT_NOT_ACCEPTED" },
  },
  "GET /api/sessions/:id": {
    path: "/api/sessions/fixture-session",
    body: {
      id: "fixture-session",
      messages: [{ role: "assistant", content: "Odysseus reaches the harbor." }],
    },
  },
  "GET /api/sessions/:sessionId/turns/:turnId/revert/plan": {
    path: "/api/sessions/fixture-session/turns/unknown/revert/plan",
    status: 409,
    body: { error: "No retained eligible history is available." },
  },
  "GET /api/sessions/:sessionId/turns/:turnId/revert": {
    path: "/api/sessions/fixture-session/turns/unknown/revert",
    status: 200,
    body: { receipt: null },
  },
  "GET /api/sessions/:sessionId/turns/:turnId/revert/:operationId": {
    path: "/api/sessions/fixture-session/turns/unknown/revert/odysseus_unknown",
    status: 404,
    body: { error: "Original operation receipt unavailable; no effect was retried." },
  },
  "POST /api/chat-deletions": {
    init: json("POST", {
      operationId: "fixture-deletion",
      target: { sessionId: "fixture-session" },
      expected: { backendId: "fixture", generation: 1 },
    }),
    status: 404,
    body: { error: "CHAT_DELETION_REFUSED", reason: "unavailable" },
    verify: async (r, t) => {
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(t.app.db.query("SELECT COUNT(*) AS n FROM chat_lifecycles").get()).toEqual({ n: 0 });
    },
  },
  "GET /api/chat-deletions/:operationId": {
    path: "/api/chat-deletions/fixture-deletion",
    status: 404,
    body: { error: "CHAT_DELETION_NOT_ADMITTED", reason: "not_admitted" },
    verify: async (r, t) => {
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(t.app.db.query("SELECT COUNT(*) AS n FROM chat_lifecycles").get()).toEqual({ n: 0 });
    },
  },
  "GET /api/google/disconnect": {
    body: {
      credential: { state: "unavailable", reason: "home_unset", account: null, revocation: null },
      chats: [],
    },
    verify: async (r) => {
      expect(r.headers.get("cache-control")).toBe("private, no-store");
    },
  },
  "POST /api/google/disconnect": {
    init: json("POST", { reviewed: "fixture-session" }),
    status: 400,
    body: { error: "INVALID_GOOGLE_DISCONNECT", reason: "invalid" },
    verify: async (r, t) => {
      expect(r.headers.get("cache-control")).toBe("private, no-store");
      expect(t.app.db.query("SELECT COUNT(*) AS n FROM chat_lifecycles").get()).toEqual({ n: 0 });
    },
  },
  "POST /api/sessions/:sessionId/turns/:turnId/revert": {
    path: "/api/sessions/fixture-session/turns/unknown/revert",
    status: 409,
    init: json("POST", { id: "odysseus_unknown" }),
    body: { error: "This turn is not available for a user history operation." },
  },
  "GET /api/sessions/:sessionId/turns/:turnId/journal": {
    path: "/api/sessions/fixture-session/turns/unknown/journal",
    status: 404,
    body: { error: "No retained journal is available for this turn." },
  },
  "GET /api/sessions/:sessionId/turns/:turnId/journal/:sequence/preview": {
    path: "/api/sessions/fixture-session/turns/unknown/journal/1/preview",
    status: 404,
    body: { error: "Journal detail expired or unavailable." },
  },
  "GET /api/sessions/:sessionId/turns/:turnId/journal/:sequence/:side": {
    path: "/api/sessions/fixture-session/turns/unknown/journal/1/before",
    status: 404,
    body: { error: "Journal detail expired or unavailable." },
  },
  "GET /api/sessions/:sessionId/turns/:turnId/journal/code/preview": {
    path: "/api/sessions/fixture-session/turns/unknown/journal/code/preview?checkout=workspaces/argo",
    status: 409,
    body: { error: "Code change evidence is unavailable." },
  },
  "POST /api/sessions/:sessionId/turns/:turnId/journal/code/revert": {
    path: "/api/sessions/fixture-session/turns/unknown/journal/code/revert",
    init: json("POST", { id: "00000000-0000-4000-8000-000000004297", checkout: "workspaces/argo" }),
    status: 409,
    body: { error: "Code history is unavailable or no longer eligible; no effect was retried." },
  },
  "GET /api/sessions/:sessionId/turns/:turnId/journal/code/revert/:id": {
    path: "/api/sessions/fixture-session/turns/unknown/journal/code/revert/00000000-0000-4000-8000-000000004297",
    status: 404,
    body: { error: "No such code history operation." },
  },
  "GET /api/journal/configuration-coverage": {
    path: "/api/journal/configuration-coverage",
    status: 200,
    body: { state: "unknown" },
  },
  // Imported history: the session exists, and the host proves nothing about it.
  "GET /api/sessions/:id/safety": {
    path: "/api/sessions/fixture-session/safety",
    status: 404,
    body: { version: 1, reason: "unavailable" },
    verify: async (r) => {
      expect(r.headers.get("cache-control")).toBe("no-store");
    },
  },
  "POST /api/sessions/:id/safety/reviews/prepare": {
    path: "/api/sessions/fixture-session/safety/reviews/prepare",
    init: json("POST", safetyReviewBody),
    status: 404,
    body: { code: "unavailable", reason: "unavailable", retryable: false },
    verify: unavailableSafetyReview,
  },
  "POST /api/sessions/:id/safety/reviews/:requestId/commit": {
    path: "/api/sessions/fixture-session/safety/reviews/missing-request/commit",
    init: json("POST", safetyReviewBody),
    status: 404,
    body: { code: "unavailable", reason: "unavailable", retryable: false },
    verify: unavailableSafetyReview,
  },
  "POST /api/sessions/:id/safety/reviews/future/prepare": {
    path: "/api/sessions/fixture-session/safety/reviews/future/prepare",
    init: json("POST", {
      ...safetyReviewBody,
      future: { incomingContent: true, recipientWhileRestricted: false },
    }),
    status: 403,
    body: { code: "unavailable", reason: "invalid_request", retryable: false },
    verify: unavailableSafetyReview,
  },
  "POST /api/sessions/:id/safety/reviews/future/commit": {
    path: "/api/sessions/fixture-session/safety/reviews/future/commit",
    init: json("POST", {
      version: 1,
      requestId: "missing-request",
      reviewId: "missing-review",
      reviewedBytesHash: "a".repeat(64),
    }),
    status: 404,
    body: { code: "unavailable", reason: "unavailable", retryable: false },
    verify: unavailableSafetyReview,
  },
  "POST /api/sessions/:id/safety/reviews/future/status": {
    path: "/api/sessions/fixture-session/safety/reviews/future/status",
    init: json("POST", {
      version: 1,
      session: safetyReviewBody.session,
      occurrenceId: safetyReviewBody.occurrenceId,
    }),
    status: 404,
    body: { code: "unavailable", retryable: false },
    verify: unavailableSafetyReview,
  },
  "GET /api/sessions/:id/attachment-reads": {
    path: "/api/sessions/fixture-session/attachment-reads",
    body: { sessionId: "fixture-session", reads: [] },
    verify: async (r) => {
      expect(r.headers.get("cache-control")).toBe("no-store");
    },
  },
  "GET /api/sessions/:id/network-grants": {
    path: "/api/sessions/fixture-session/network-grants",
    status: 404,
    body: { error: "Session not found" },
    verify: async (r) => {
      expect(r.headers.get("cache-control")).toBe("no-store");
    },
  },
  "DELETE /api/sessions/:id/network-grants/:grantId": {
    path: "/api/sessions/fixture-session/network-grants/missing",
    init: { method: "DELETE" },
    status: 404,
    body: { error: "Session not found" },
    verify: async (r) => {
      expect(r.headers.get("cache-control")).toBe("no-store");
    },
  },
  "GET /api/sessions/:id/recovery": {
    path: "/api/sessions/fixture-session/recovery",
    body: {
      sessionId: "fixture-session",
      revision: 0,
      latest: { requestId: null, turnId: null, state: "unknown", outcome: null },
      pending: [],
    },
    verify: async (r) => {
      expect(r.headers.get("cache-control")).toBe("no-store");
    },
  },
  "GET /api/push/public-key": {
    verify: async (r) => {
      const b = await r.json();
      expect(b.publicKey.length).toBeGreaterThan(0);
      expect(Object.keys(b)).toEqual(["publicKey"]);
    },
  },
  "GET /api/push/subscriptions": { body: { subscriptions: [] } },
  "POST /api/push/subscribe": {
    init: json("POST", {
      subscription: {
        endpoint: "https://push.example/fixture",
        keys: { p256dh: "fixture-key", auth: "fixture-auth" },
      },
    }),
    body: { ok: true },
  },
  "POST /api/push/unsubscribe": {
    init: json("POST", { endpoint: "https://push.example/missing" }),
    body: { removed: false },
  },
  "POST /api/queue": {
    init: json("POST", { key: "fixture-intake", text: "Odysseus reaches the harbor." }),
    status: 201,
    body: { queued: true, created: true },
    verify: async (_, t) => {
      expect(t.app.db.query("SELECT source, trust_class FROM inbox_threads").get()).toEqual({
        source: "cli",
        trust_class: "trusted",
      });
    },
  },
  "POST /api/share": {
    init: { method: "POST" },
    status: 201,
    body: { text: "Odysseus reaches the harbor.", files: [] },
  },
  "POST /api/schedules/proposals": {
    init: json("POST", {
      key: "fixture-schedule",
      definition: {
        prompt: "Read notes/arrival.md.",
        when: { kind: "cron", cron: "0 7 * * 1-5", timeZone: "Europe/Athens" },
        scope: {
          operation: "Read the arrival",
          tools: [{ name: "brain_read", inputs: { path: "notes/arrival.md" } }],
          targets: ["notes/arrival.md"],
          egress: [],
          variableInputs: [],
        },
      },
    }),
    status: 201,
    body: {
      ok: true,
      proposal: {
        approvalState: "pending",
        zoneSource: "explicit",
        executionPolicy: { backendId: "fixture", inferenceOrigins: ["https://inference.example"] },
      },
    },
  },
  "POST /api/schedules/proposals/:id/approve": {
    path: "/api/schedules/proposals/proposal_missing/approve",
    init: json("POST", { fingerprint: "0".repeat(64), decision: "approve" }),
    status: 404,
    body: { ok: false, error: { code: "not_found" } },
  },
  "POST /api/schedules": {
    init: json("POST", { proposalId: "proposal_missing" }),
    status: 404,
    body: { ok: false, error: { code: "not_found" } },
  },
  "GET /api/schedules": {
    body: { ok: true, tasks: [], nextCursor: null },
    verify: async (r) => {
      expect(r.headers.get("cache-control")).toBe("no-store");
    },
  },
  "POST /api/schedules/:id/cancel": {
    path: "/api/schedules/task_missing/cancel",
    init: json("POST", { key: "fixture-cancel" }),
    status: 404,
    body: { ok: false, error: { code: "not_found" } },
  },
  "POST /api/schedules/:id/reconcile": {
    path: "/api/schedules/task_missing/reconcile",
    init: json("POST", { key: "fixture-reconcile", decision: "reopen" }),
    status: 404,
    body: { ok: false, error: { code: "not_found" } },
  },
  "GET /api/schedules/due": {
    body: { ok: true, due: [], nextCursor: null },
    verify: async (r) => {
      expect((await r.json()).evaluatedAt).toMatch(/Z$/);
    },
  },
  "POST /share-target": {
    init: { method: "POST" },
    status: 303,
    verify: async (r) => {
      expect(r.headers.get("location")).toBe("/?share_error=no_worker");
    },
  },
  "POST /api/render": {
    init: json("POST", { content: "# Arrival", contentType: "markdown", format: "png" }),
    status: 501,
    body: { error: "render_unavailable" },
  },
  "GET /api/geo/coastline": {
    path: "/api/geo/coastline?bbox=15.6,38.2,15.8,38.32",
    body: { coastline: [], attribution: "© OpenStreetMap contributors" },
  },
  "GET /api/voice/providers": { body: { dictation: { effective: "webspeech", source: "host" } } },
  "GET /api/voice/personas": {
    body: { personas: [{ id: "standard", name: "Standard", builtIn: true }] },
  },
  "POST /api/voice/personas": {
    init: json("POST", { name: "Ithaca steward", voices: {}, instructions: "Brief." }),
    status: 201,
    body: { id: "ithaca-steward", name: "Ithaca steward", instructions: "Brief." },
  },
  "GET /api/voice/personas/:id": {
    path: "/api/voice/personas/standard",
    body: { id: "standard", revision: "builtin", instructions: "" },
  },
  "PUT /api/voice/personas/:id": {
    path: "/api/voice/personas/standard",
    init: json("PUT", { baseRevision: "builtin", name: "Standard", voices: {}, instructions: "" }),
    status: 409,
    body: { error: "PERSONA_READ_ONLY" },
  },
  "DELETE /api/voice/personas/:id": {
    path: "/api/voice/personas/missing?baseRevision=0",
    init: { method: "DELETE" },
    status: 404,
    body: { error: "PERSONA_NOT_FOUND" },
  },
  "GET /api/settings/voice": {
    body: {
      defaultProvider: null,
      revision: 0,
      persona: { value: "standard", revision: 0 },
      livePersona: { selected: "standard", selectedMissing: false },
    },
  },
  "PUT /api/settings/voice": {
    init: json("PUT", {
      defaultProvider: null,
      revision: 0,
      persona: { value: "standard", revision: 0 },
    }),
    body: { defaultProvider: null, revision: 1, persona: { value: "standard", revision: 1 } },
  },
  "GET /api/voice/dictation/settings": {
    body: { defaultProvider: null, smart: true, revision: "0" },
  },
  "PUT /api/voice/dictation/settings": {
    init: {
      method: "PUT",
      headers: { "If-Match": '"0"' },
      body: JSON.stringify({ defaultProvider: "webspeech", smart: false }),
    },
    body: { defaultProvider: "webspeech", smart: false, revision: "1" },
  },
  "GET /api/voice/capabilities": {
    body: { providerId: "webspeech", capabilities: { savedAudio: false } },
  },
  "GET /api/voice/recordings/:recordingId/transcription": {
    path: "/api/voice/recordings/00000000-0000-4000-8000-000000000001/transcription",
    status: 404,
    body: { error: "transcription_not_found" },
  },
  "PUT /api/voice/recordings/:recordingId/transcription": {
    path: "/api/voice/recordings/00000000-0000-4000-8000-000000000001/transcription",
    init: { method: "PUT" },
    status: 501,
    body: { error: "saved_audio_unsupported" },
  },
  "DELETE /api/voice/recordings/:recordingId/transcription": {
    path: "/api/voice/recordings/00000000-0000-4000-8000-000000000001/transcription?disposition=discarded",
    init: { method: "DELETE" },
    body: { status: "consumed", disposition: "discarded" },
  },
  "POST /api/voice/session": {
    init: { method: "POST" },
    body: { providerId: "webspeech", url: "", expiresAt: 0, capabilities: { streaming: true } },
  },
  "POST /api/voice/token": {
    init: { method: "POST" },
    status: 500,
    verify: async (r) => {
      expect((await r.json()).error).toContain("DEEPGRAM_API_KEY");
    },
  },
  "GET /api/voice/keyterms": { body: { keyterms: ["Odysseus"], count: 1 } },
  "GET /api/governance/events": {
    path: "/api/governance/events?session=fixture-session&kind=taint",
    body: { events: [], nextAfter: null },
    verify: async (r) => {
      expect(r.headers.get("cache-control")).toBe("no-store");
    },
  },
  "GET /api/voice/overrides": {
    body: { overrides: [{ match: "Odysseus", replacement: "Odysseus" }] },
  },
};

test("every supported method/path has a named real handler check", () => {
  expect(Object.keys(checks).length).toBeGreaterThan(0);
  expect(Object.keys(mountLifetimes).sort()).toEqual(Object.keys(checks).sort());
  for (const lifetime of Object.values(mountLifetimes))
    expect(lifetime.effects.length).toBeGreaterThan(0);
  expect([...Object.keys(checks), "GET /ws"].sort()).toEqual(
    documentedRoutes
      .filter((r) => r.classification === "S")
      .map((r) => `${r.method} ${r.path}`)
      .sort(),
  );
});

async function prepare(operation: string, afterSeed?: (t: HttpContractApp) => void) {
  const t = await httpContractApp({
    env: {
      AUTH_MODE: "password",
      BRAIN_UI_PASSWORD_HASH: "unused-fixture-hash",
      COOKIE_SECRET: SECRET,
      BRAIN_UI_ALLOW_LOOPBACK_ORIGIN: "1",
    },
  });
  try {
    const owner = seedServingDb(t.app.db, (seeding) =>
      createPrincipal(seeding, {
        authMethod: "password",
        label: "Odysseus device",
        ttlSeconds: 3600,
      }),
    );
    const cookie = (await generateSignedCookie("brain_ui_session", owner.id, SECRET)).split(
      ";",
    )[0]!;
    seedServingDb(t.app.db, () => {
      t.app.db
        .query(
          "INSERT INTO passkey_credentials (id, public_key, counter, rp_id, label, created_at) VALUES ('fixture-key', ?, 0, 'localhost', 'Fixture key', 1)",
        )
        .run(new Uint8Array([1, 2, 3]));
      if (operation === "POST /api/auth/login") t.app.db.exec("DELETE FROM passkey_credentials");
      if (operation === "DELETE /api/auth/principals/:id") {
        t.app.db
          .query(
            "INSERT INTO principals (id, kind, auth_method, label, created_at, expires_at) VALUES ('owner-to-revoke', 'owner', 'password', 'Other fixture device', 1, ?)",
          )
          .run(Date.now() + 3600_000);
      }
      if (operation.includes("/reference-grants"))
        t.app.db
          .query(
            "INSERT INTO principals (id, kind, auth_method, label, created_by, created_at, expires_at) VALUES ('odysseus-grantee', 'agent', 'delegated', 'Telemachus', NULL, 1, ?)",
          )
          .run(Date.now() + 3600_000);
      if (
        operation.endsWith("/api/sessions/:id/profile") ||
        operation.endsWith("/api/sessions/:id/code-changes")
      ) {
        createSessionCatalog(() => t.app.db).persistSessionStub(
          "fixture-session",
          "Odysseus reaches the harbor.",
          "fixture",
          "fixture",
          owner.id,
        );
        expect(
          t.app.db
            .query(
              "SELECT principal_id FROM chat_session_owners WHERE session_id = 'fixture-session'",
            )
            .get(),
          "FIXTURE_SESSION_OWNER_SEEDED",
        ).toEqual({ principal_id: owner.id });
      }
      const store = createActivityStore(t.app.db, { writer: "http-contract" });
      store.startSpan({
        spanId: "fixture-span",
        runId: "fixture-run",
        name: "Fixture turn",
        kind: "turn",
        origin: "session",
        sessionId: "fixture-session",
        principalId: owner.id,
        startedAt: Date.now() - 1000,
      });
      store.endSpan("fixture-span", {
        outcome: "success",
        usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.5 },
      });
      store.rollupRun("fixture-run");
    });
    mkdirSync(t.app.config.voice.cacheDir, { recursive: true });
    writeFileSync(
      join(t.app.config.voice.cacheDir, "keyterms.json"),
      JSON.stringify({
        version: 2,
        generatedAt: Date.now(),
        keyterms: ["Odysseus"],
        count: 1,
        overrides: [{ match: "Odysseus", replacement: "Odysseus" }],
      }),
    );
    afterSeed?.(t);
    return { t, cookie };
  } catch (error) {
    try {
      await closeHttpMountFixture(t);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Mount seed and disposal failed");
    }
    throw error;
  }
}

async function checkHandler(operation: string, check: Check, t: HttpContractApp, cookie: string) {
  const [method, pathPattern] = operation.split(" ");
  expect(t.routes).toContainEqual({ method, path: pathPattern });
  const headers = new Headers(check.init?.headers);
  headers.set("cookie", cookie);
  headers.set("origin", "http://localhost");
  headers.set("host", "localhost");
  let body = check.init?.body;
  if (operation === "POST /api/share") {
    const form = new FormData();
    form.set("text", "Odysseus reaches the harbor.");
    body = form;
  }
  const path = check.path ?? operation.slice(operation.indexOf(" ") + 1);
  const response = await t.fetch(path, { ...check.init, headers, body });
  expect(response.status, await response.clone().text()).toBe(check.status ?? 200);
  if (check.body !== undefined) {
    expect(Object.keys(check.body as object).length).toBeGreaterThan(0);
    expect(await response.clone().json()).toMatchObject(check.body);
  }
  await check.verify?.(response, t);
  if (operation.includes("/api/brain/") && operation !== "POST /api/brain/sync") {
    const command = operation.split("/").at(-1)!;
    const args = completeJsonLines<string[]>(join(t.brainPath, CLI_LOG));
    expect(args.some((a) => a[0] === (command === "history" ? "stats" : command))).toBe(true);
  }
}

async function checkShared(operation: string, t: HttpContractApp) {
  // The only mutable authorization record belongs to this case. Earlier
  // principals stay valid but no admitted handler enumerates or counts them.
  const owner = seedServingDb(t.app.db, (seeding) =>
    createPrincipal(seeding, {
      authMethod: "password",
      label: "Odysseus device",
      ttlSeconds: 3600,
    }),
  );
  const cookie = (await generateSignedCookie("brain_ui_session", owner.id, SECRET)).split(";")[0]!;
  await checkHandler(operation, checks[operation]!, t, cookie);
}

const sharedOperations = Object.keys(checks).filter(
  (operation) => mountLifetimes[operation]?.shared,
);
const makePool = () => createHttpMountPool(async () => (await prepare("")).t);

// Finish this group before creating any incompatible app: native fixture
// startup observers are process-scoped, and each pool owns its whole lifetime.
describe("immutable mount readers", () => {
  const pool = makePool();
  afterAll(() => pool.close());
  for (const operation of sharedOperations) {
    test(`mounted supported handler: ${operation}`, () =>
      pool.run((t) => checkShared(operation, t)));
  }
});

// Match the process-wide 3-session output-staging budget (768 MiB / 256 MiB)
// so concurrent boot scratchPrune / maintenance workers never contend on it,
// using a bounded sliding-window prefetcher with sequential tests so no queued
// mount ever burns its 30s Bun timer waiting behind a semaphore.
const FRESH_MOUNT_CONCURRENCY = 3;
type SettledMount =
  | { ok: true; value: { t: HttpContractApp; cookie: string } }
  | { ok: false; error: unknown };

describe("fresh mount handlers", () => {
  const freshEntries = Object.entries(checks).filter(
    ([operation]) => !mountLifetimes[operation]?.shared,
  );
  const prefetched = new Map<string, { index: number; pending: Promise<SettledMount> }>();

  function startFreshMount(index: number, operation: string): Promise<SettledMount> {
    let entry = prefetched.get(operation);
    if (!entry) {
      const pending = prepare(operation).then(
        (value): SettledMount => ({ ok: true, value }),
        (error): SettledMount => ({ ok: false, error }),
      );
      entry = { index, pending };
      prefetched.set(operation, entry);
    }
    return entry.pending;
  }

  async function evictSkippedBefore(currentIndex: number): Promise<void> {
    const skipped: Promise<SettledMount>[] = [];
    for (const [operation, entry] of prefetched) {
      if (entry.index < currentIndex) {
        prefetched.delete(operation);
        skipped.push(entry.pending);
      }
    }
    if (skipped.length === 0) return;
    await Promise.all(
      skipped.map(async (pending) => {
        const settled = await pending;
        if (settled.ok) await closeHttpMountFixture(settled.value.t);
      }),
    );
  }

  afterAll(async () => {
    const remaining = [...prefetched.values()].map((entry) => entry.pending);
    prefetched.clear();
    await Promise.all(
      remaining.map(async (pending) => {
        const settled = await pending;
        if (settled.ok) await closeHttpMountFixture(settled.value.t);
      }),
    );
  });

  for (const [index, [operation, check]] of freshEntries.entries()) {
    test(`mounted supported handler: ${operation}`, async () => {
      // Under filtered runs (-t), close any skipped lookahead fixtures first so
      // live mounts never accumulate past the 3-session output-staging budget.
      await evictSkippedBefore(index);
      const currentPending = startFreshMount(index, operation);
      for (
        let nextIndex = index + 1;
        nextIndex < freshEntries.length && prefetched.size < FRESH_MOUNT_CONCURRENCY;
        nextIndex++
      ) {
        startFreshMount(nextIndex, freshEntries[nextIndex]![0]);
      }
      const settled = await currentPending;
      prefetched.delete(operation);
      if (!settled.ok) throw settled.error;
      const { t, cookie } = settled.value;
      try {
        await checkHandler(operation, check, t, cookie);
      } finally {
        await closeHttpMountFixture(t);
      }
    });
  }
});

// These controls execute the same response oracles, never a sampled substitute.
test("shared mount readers keep their responses in repeated and permuted order", async () => {
  const pool = makePool();
  try {
    for (const order of [
      sharedOperations,
      [...sharedOperations].reverse(),
      [...sharedOperations.slice(5), ...sharedOperations.slice(0, 5)],
    ]) {
      for (const operation of order) await pool.run((t) => checkShared(operation, t));
    }
  } finally {
    await pool.close();
  }
});

test("a dirty failed mount discards its resources before the next independent case", async () => {
  const timers = observeMountTimers();
  let failedStartup: HttpContractApp | undefined;
  let attempts = 0;
  const pool = createHttpMountPool(
    async () =>
      (
        await prepare("", (t) => {
          timers.own(t);
          if (attempts++ === 0) {
            failedStartup = t;
            throw new Error("injected seed failure");
          }
        })
      ).t,
  );
  let dirty: HttpContractApp | undefined;
  try {
    await expect(pool.run((t) => checkShared("GET /api/health", t))).rejects.toThrow(
      "injected seed failure",
    );
    expect(failedStartup).toBeDefined();
    expect(existsSync(failedStartup!.root)).toBe(false);
    expect(existsSync(failedStartup!.app.config.nativeBrain!.socketPath)).toBe(false);
    expect(() => failedStartup!.app.db.query("SELECT 1").get()).toThrow();
    timers.expectEmpty("failed-startup-disposed");
    await expect(
      pool.run(async (t) => {
        dirty = t;
        expect(timers.pending.size).toBeGreaterThan(0);
        seedServingDb(t.app.db, (seeding) =>
          seeding.exec("UPDATE principals SET revoked_at = 1; DELETE FROM passkey_credentials"),
        );
        writeFileSync(join(t.brainPath, "notes/arrival.md"), "dirty case");
        writeFileSync(join(t.brainPath, CLI_LOG), '["wrong-command"]\n');
        writeFileSync(join(t.app.config.voice.cacheDir, "keyterms.json"), "dirty cache");
        throw new Error("injected mount failure");
      }),
    ).rejects.toThrow("injected mount failure");
    timers.expectEmpty("dirty-case-disposed");
    const agentKey = httpMountAgentKey(dirty!);
    expect(globalAgent.sockets[agentKey] ?? []).toHaveLength(0);
    expect(globalAgent.freeSockets[agentKey] ?? []).toHaveLength(0);
    expect(globalAgent.requests[agentKey] ?? []).toHaveLength(0);
    expect(dirty).toBeDefined();
    expect(existsSync(dirty!.root)).toBe(false);
    expect(existsSync(dirty!.app.config.nativeBrain!.socketPath)).toBe(false);
    expect(dirty!.app.wsHost.turnTasks.size).toBe(0);
    expect(() => dirty!.app.db.query("SELECT 1").get()).toThrow();
    for (const operation of sharedOperations)
      await pool.run(async (t) => {
        expect(t.root).not.toBe(dirty!.root);
        await checkShared(operation, t);
      });
    await pool.close();
    timers.expectEmpty("rebuilt-pool-closed");
    // A separate fresh app must also retain its native startup observer after
    // the failed and rebuilt shared environments have completely shut down.
    const fresh = await prepare("GET /api/auth/principals", (t) => {
      timers.own(t);
    });
    try {
      // The journal's startup maintenance pass commits an observation and hands
      // its previous checkpoint to a background release (#2872), whose native
      // request can still hold a socket while the six below connect (#3550).
      // Join the pass and that release before counting this case's sockets.
      const journal = fresh.t.app.wsHost.journal;
      expect(journal).toBeDefined();
      await journal!.ready;
      await journal!.maintain();
      await journal!.releasesSettled();
      const native = createNativeBrainManagerClient(fresh.t.app.config.nativeBrain!);
      await Promise.all(Array.from({ length: 6 }, () => native.ready()));
      const freshKey = httpMountAgentKey(fresh.t);
      const sockets = [
        ...(globalAgent.sockets[freshKey] ?? []),
        ...(globalAgent.freeSockets[freshKey] ?? []),
      ];
      expect(sockets).toHaveLength(6);
      // Re-arm the existing idle deadlines. The observer includes keepalive
      // timers too, so replacing six deadlines keeps the live count stable.
      // Native shutdown must cancel all six before the final zero check.
      const beforeSocketTimers = timers.pending;
      for (const socket of sockets) {
        expect(socket.timeout).toBeGreaterThan(0);
        socket.setTimeout(socket.timeout!);
      }
      const afterSocketTimers = timers.pending;
      expect(afterSocketTimers.size).toBe(beforeSocketTimers.size);
      expect(
        [...beforeSocketTimers].filter((handle) => !afterSocketTimers.has(handle)),
      ).toHaveLength(6);
      expect(
        [...afterSocketTimers].filter((handle) => !beforeSocketTimers.has(handle)),
      ).toHaveLength(6);
      await checkHandler(
        "GET /api/auth/principals",
        checks["GET /api/auth/principals"]!,
        fresh.t,
        fresh.cookie,
      );
    } finally {
      await closeHttpMountFixture(fresh.t);
    }
    timers.expectEmpty("fresh-native-sockets-closed");
  } finally {
    try {
      await pool.close();
    } finally {
      timers.restore();
    }
  }
});

test("mount pool preserves the original failure when disposal also fails", async () => {
  const original = new Error("handler assertion"),
    cleanup = new Error("disposal failed");
  const fixture = {
    app: { config: { nativeBrain: { socketPath: "/tmp/odysseus-unopened.sock" } } },
    async close() {
      throw cleanup;
    },
  } as unknown as HttpContractApp;
  const pool = createHttpMountPool(async () => fixture);
  try {
    await pool.run(async () => {
      throw original;
    });
    throw new Error("Expected the mount case to fail");
  } catch (error) {
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([original, cleanup]);
  } finally {
    await pool.close();
  }
});

test("coverage matrix names every supported operation and its real mounting receipt", () => {
  const rows = [
    ...httpCoverageMatrix.matchAll(/^\| `(GET|POST|PUT|DELETE) ([^`]+)` \| ([^|]+) \|/gm),
  ];
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.map((r) => `${r[1]} ${r[2]}`).sort()).toEqual(
    documentedRoutes
      .filter((r) => r.classification === "S")
      .map((r) => `${r.method} ${r.path}`)
      .sort(),
  );
  for (const row of rows) {
    expect(row[3]!.trim()).toBe(
      row[2] === "/ws"
        ? "Real upgrade and server_hello"
        : `\`mounted supported handler: ${row[1]} ${row[2]}\``,
    );
  }
});

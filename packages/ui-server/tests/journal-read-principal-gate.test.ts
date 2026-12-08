import { describe, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { generateSignedCookie } from "hono/cookie";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppEnv } from "../src/app-env.js";
import { createTurnJournal } from "../src/brain/turn-journal.js";
import { createUiDb } from "../src/db/client.js";
import {
  createPrincipal,
  type Principal,
  type PrincipalAuthMethod,
  type PrincipalKind,
} from "../src/db/principals.js";
import { createJournalRoutes } from "../src/routes/journal.js";
import { httpContractApp, type HttpContractApp } from "./helpers/http-contract-app.js";
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
import { seedServingDb } from "./helpers/serving-seed.js";

const NOW = 1_783_814_400_000;
const SECRET = "odysseus-journal-principal-gate-secret-0123456789";

function makePrincipal(
  id: string,
  kind: PrincipalKind,
  authMethod: PrincipalAuthMethod,
): Principal {
  return {
    id,
    kind,
    authMethod,
    label: `Odysseus (${id})`,
    credentialId: null,
    createdBy: kind === "agent" ? "owner-1" : null,
    createdAt: NOW,
    expiresAt: NOW + 60_000,
    lastSeenAt: null,
    revokedAt: null,
  };
}

const OWNER = makePrincipal("owner-1", "owner", "password");
const AMBIENT = makePrincipal("ambient-1", "ambient", "ambient");
const AGENT_A = makePrincipal("agent-a", "agent", "delegated");
const AGENT_B = makePrincipal("agent-b", "agent", "delegated");
const SYSTEM = makePrincipal("system-1", "system", "ambient");

function mountAs(journal: ReturnType<typeof createTurnJournal>, principal: Principal | undefined) {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    if (principal) c.set("principal", principal);
    await next();
  });
  app.route("/", createJournalRoutes({ journal }));
  return app;
}

function journalFixture() {
  const root = mkdtempSync(join(tmpdir(), "odysseus-journal-principal-gate-"));
  const brain = join(root, "brain");
  const dbPath = join(root, "ui.db");
  const objectsRoot = join(root, "objects");
  mkdirSync(join(brain, "notes"), { recursive: true });
  const db = createUiDb(dbPath);
  const native = createNativeJournalFixture(brain, root);
  const journal = createTurnJournal(db, {
    brainPath: brain,
    dbPath,
    objectsRoot,
    nativeManager: native.manager,
  });
  return {
    root,
    brain,
    db,
    journal,
    async close() {
      await journal.close();
      await native.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function signedCookie(id: string) {
  return (await generateSignedCookie("brain_ui_session", id, SECRET)).split(";")[0]!;
}

async function acting(t: HttpContractApp, createdBy?: string) {
  const principal = seedServingDb(t.app.db, (seeding) =>
    createPrincipal(seeding, {
      authMethod: createdBy ? "delegated" : "password",
      ...(createdBy ? { createdBy } : {}),
      label: createdBy ? "Telemachus delegate" : "Odysseus owner",
      ttlSeconds: 3600,
    }),
  );
  return { principal, cookie: await signedCookie(principal.id) };
}

describe("journal read routes enforce Option B per-turn principal ownership (#4392)", () => {
  test("owner, ambient, and the owning delegated principal may read; every other principal gets 403", async () => {
    const f = journalFixture();
    try {
      await f.journal.ready;
      const notePath = join(f.brain, "notes", "voyage.md");
      writeFileSync(notePath, "Ithaca harbor before departure.\n");

      // Turn 1: run by delegated agent A.
      await f.journal.begin(
        "turn-agent-a",
        {
          sessionId: "sess-ithaca",
          actor: "interactive",
          principalId: AGENT_A.id,
          model: "fixture-model",
          profile: "governed",
          policyHash: null,
        },
        () => {},
      );
      writeFileSync(notePath, "Scheria harbor after agent A.\n");
      await f.journal.finish("turn-agent-a");

      // Turn 2: run by the human owner.
      await f.journal.begin(
        "turn-owner",
        {
          sessionId: "sess-ithaca",
          actor: "interactive",
          principalId: OWNER.id,
          model: "fixture-model",
          profile: "governed",
          policyHash: null,
        },
        () => {},
      );
      writeFileSync(notePath, "Ithaca private archive after owner.\n");
      await f.journal.finish("turn-owner");

      // Turn 3: legacy / unattributed turn with no principal_id metadata.
      await f.journal.begin(
        "turn-legacy",
        {
          sessionId: "sess-ithaca",
          actor: "interactive",
          model: "fixture-model",
          profile: "governed",
          policyHash: null,
        },
        () => {},
      );
      writeFileSync(notePath, "Unattributed historical log.\n");
      await f.journal.finish("turn-legacy");

      const agentADetails = f.journal.details("sess-ithaca", "turn-agent-a")!;
      const agentAChange = agentADetails.changes.find((c) => c.path === "notes/voyage.md")!;
      const ownerDetails = f.journal.details("sess-ithaca", "turn-owner")!;
      const ownerChange = ownerDetails.changes.find((c) => c.path === "notes/voyage.md")!;
      const legacyDetails = f.journal.details("sess-ithaca", "turn-legacy")!;
      const legacyChange = legacyDetails.changes.find((c) => c.path === "notes/voyage.md")!;

      const routesFor = (turnId: string, sequence: number) => [
        `/sessions/sess-ithaca/turns/${turnId}/journal`,
        `/sessions/sess-ithaca/turns/${turnId}/journal/${sequence}/preview`,
        `/sessions/sess-ithaca/turns/${turnId}/journal/${sequence}/before`,
        `/sessions/sess-ithaca/turns/${turnId}/journal/${sequence}/after`,
      ];

      // Allowed callers on agent A's turn: owner, ambient, and agent A itself.
      for (const caller of [OWNER, AMBIENT, AGENT_A]) {
        const app = mountAs(f.journal, caller);
        const detailsRes = await app.request("/sessions/sess-ithaca/turns/turn-agent-a/journal");
        expect(detailsRes.status, `ALLOWED_DETAILS_${caller.id}`).toBe(200);
        expect(detailsRes.headers.get("cache-control")).toBe("private, no-store");
        expect(await detailsRes.json()).toMatchObject({ turnId: "turn-agent-a" });

        const previewRes = await app.request(
          `/sessions/sess-ithaca/turns/turn-agent-a/journal/${agentAChange.sequence}/preview`,
        );
        expect(previewRes.status, `ALLOWED_PREVIEW_${caller.id}`).toBe(200);
        expect(await previewRes.json()).toEqual({
          inline: true,
          before: "Ithaca harbor before departure.\n",
          after: "Scheria harbor after agent A.\n",
        });

        const beforeRes = await app.request(
          `/sessions/sess-ithaca/turns/turn-agent-a/journal/${agentAChange.sequence}/before`,
        );
        expect(beforeRes.status, `ALLOWED_BEFORE_${caller.id}`).toBe(200);
        expect(await beforeRes.text()).toBe("Ithaca harbor before departure.\n");

        const afterRes = await app.request(
          `/sessions/sess-ithaca/turns/turn-agent-a/journal/${agentAChange.sequence}/after`,
        );
        expect(afterRes.status, `ALLOWED_AFTER_${caller.id}`).toBe(200);
        expect(await afterRes.text()).toBe("Scheria harbor after agent A.\n");
      }

      // Refused callers on agent A's turn: agent B, system, and unauthenticated.
      // Must refuse BEFORE touching journal.details or journal.version.
      const detailsSpy = spyOn(f.journal, "details");
      const versionSpy = spyOn(f.journal, "version");
      try {
        for (const caller of [AGENT_B, SYSTEM, undefined] as const) {
          const app = mountAs(f.journal, caller);
          for (const path of routesFor("turn-agent-a", agentAChange.sequence)) {
            const res = await app.request(path);
            expect(res.status, `REFUSED_${caller?.id ?? "none"}_${path}`).toBe(403);
            expect(res.headers.get("cache-control")).toBe("private, no-store");
            expect(await res.json()).toEqual({
              error: "Journal read authorization required.",
            });
          }
        }

        // Agent A is refused on the owner's turn and on legacy turns lacking principal metadata.
        const agentAApp = mountAs(f.journal, AGENT_A);
        for (const path of [
          ...routesFor("turn-owner", ownerChange.sequence),
          ...routesFor("turn-legacy", legacyChange.sequence),
          // Invalid params and unknown turns also refuse with 403 before validation/lookup (no oracle).
          "/sessions/sess-ithaca/turns/turn-owner/journal/0/preview",
          "/sessions/sess-ithaca/turns/turn-owner/journal/1/bogus",
          "/sessions/sess-other/turns/turn-agent-a/journal",
          "/sessions/sess-ithaca/turns/nonexistent-turn/journal",
        ]) {
          const res = await agentAApp.request(path);
          expect(res.status, `AGENT_A_REFUSED_${path}`).toBe(403);
          expect(res.headers.get("cache-control")).toBe("private, no-store");
        }

        expect(detailsSpy, "REFUSED_READS_NEVER_CALL_DETAILS").not.toHaveBeenCalled();
        expect(versionSpy, "REFUSED_READS_NEVER_CALL_VERSION").not.toHaveBeenCalled();
      } finally {
        detailsSpy.mockRestore();
        versionSpy.mockRestore();
      }

      // Proportionate containment: owner and ambient can still read owner & legacy turns,
      // owner still gets 404 for unknown turns, and configuration-coverage stays readable.
      for (const caller of [OWNER, AMBIENT]) {
        const app = mountAs(f.journal, caller);
        expect(
          (await app.request("/sessions/sess-ithaca/turns/turn-owner/journal")).status,
          `HUMAN_READS_OWNER_TURN_${caller.id}`,
        ).toBe(200);
        expect(
          (await app.request("/sessions/sess-ithaca/turns/turn-legacy/journal")).status,
          `HUMAN_READS_LEGACY_TURN_${caller.id}`,
        ).toBe(200);
        expect(
          (await app.request("/sessions/sess-ithaca/turns/nonexistent-turn/journal")).status,
          `HUMAN_UNKNOWN_TURN_404_${caller.id}`,
        ).toBe(404);
      }

      // Turn 4: starts without a sessionId and binds it later (new-session flow).
      await f.journal.begin(
        "turn-bound-later",
        {
          sessionId: null,
          actor: "interactive",
          principalId: AGENT_A.id,
          model: "fixture-model",
          profile: "governed",
          policyHash: null,
        },
        () => {},
      );
      await f.journal.bindSession("turn-bound-later", "sess-bound");
      writeFileSync(notePath, "Bound session entry.\n");
      await f.journal.finish("turn-bound-later");

      expect(
        (
          await mountAs(f.journal, AGENT_A).request(
            "/sessions/sess-bound/turns/turn-bound-later/journal",
          )
        ).status,
        "OWNING_AGENT_READS_LATE_BOUND_SESSION_TURN",
      ).toBe(200);
      expect(
        (
          await mountAs(f.journal, AGENT_B).request(
            "/sessions/sess-bound/turns/turn-bound-later/journal",
          )
        ).status,
        "FOREIGN_AGENT_REFUSED_ON_LATE_BOUND_SESSION_TURN",
      ).toBe(403);

      // Even the owning delegated principal stays refused on owner-only code routes (#4367).
      const agentAApp = mountAs(f.journal, AGENT_A);
      for (const [method, path] of [
        [
          "GET",
          "/sessions/sess-ithaca/turns/turn-agent-a/journal/code/preview?checkout=workspaces/argo",
        ],
        [
          "GET",
          "/sessions/sess-ithaca/turns/turn-agent-a/journal/code/revert/00000000-0000-4000-8000-000000004392",
        ],
        ["POST", "/sessions/sess-ithaca/turns/turn-agent-a/journal/code/revert"],
      ] as const) {
        const res = await agentAApp.request(path, { method });
        expect(res.status, `OWNING_AGENT_STILL_REFUSED_ON_CODE_ROUTE_${method}_${path}`).toBe(403);
        expect(await res.json()).toEqual({ error: "Owner authorization required." });
      }
      expect((await agentAApp.request("/journal/configuration-coverage")).status).toBe(200);
    } finally {
      await f.close();
    }
  });

  test("mounted app enforces Option B through real password cookies and ambient auth", async () => {
    const t = await httpContractApp({
      env: {
        AUTH_MODE: "password",
        BRAIN_UI_PASSWORD_HASH: "unused-fixture-hash",
        COOKIE_SECRET: SECRET,
      },
    });
    try {
      const owner = await acting(t);
      const agentA = await acting(t, owner.principal.id);
      const agentB = await acting(t, owner.principal.id);
      const journal = t.app.wsHost.journal!;
      await journal.ready;

      const filePath = join(t.brainPath, "notes", "worktree-secret.md");
      mkdirSync(join(t.brainPath, "notes"), { recursive: true });
      writeFileSync(filePath, "Private before.\n");

      await journal.begin(
        "mounted-agent-turn",
        {
          sessionId: "sess-mounted",
          actor: "interactive",
          principalId: agentA.principal.id,
          model: "fixture-model",
          profile: "governed",
          policyHash: null,
        },
        () => {},
      );
      writeFileSync(filePath, "Private after agent A.\n");
      await journal.finish("mounted-agent-turn");

      const details = journal.details("sess-mounted", "mounted-agent-turn")!;
      const change = details.changes.find((c) => c.path === "notes/worktree-secret.md")!;

      const endpoints = [
        "/api/sessions/sess-mounted/turns/mounted-agent-turn/journal",
        `/api/sessions/sess-mounted/turns/mounted-agent-turn/journal/${change.sequence}/preview`,
        `/api/sessions/sess-mounted/turns/mounted-agent-turn/journal/${change.sequence}/before`,
        `/api/sessions/sess-mounted/turns/mounted-agent-turn/journal/${change.sequence}/after`,
      ];

      for (const path of endpoints) {
        const denied = await t.fetch(path, { headers: { cookie: agentB.cookie } });
        expect(denied.status, `MOUNTED_AGENT_B_REFUSED_${path}`).toBe(403);
        expect(denied.headers.get("cache-control")).toBe("private, no-store");

        const own = await t.fetch(path, { headers: { cookie: agentA.cookie } });
        expect(own.status, `MOUNTED_AGENT_A_ALLOWED_${path}`).toBe(200);

        const human = await t.fetch(path, { headers: { cookie: owner.cookie } });
        expect(human.status, `MOUNTED_OWNER_ALLOWED_${path}`).toBe(200);
      }
    } finally {
      await t.close();
    }

    // Real ambient auth (`AUTH_MODE=none`) resolves an ambient human principal and may read any turn.
    const ambientApp = await httpContractApp({ env: { AUTH_MODE: "none" } });
    try {
      const journal = ambientApp.app.wsHost.journal!;
      await journal.ready;
      const filePath = join(ambientApp.brainPath, "notes", "ambient-log.md");
      mkdirSync(join(ambientApp.brainPath, "notes"), { recursive: true });
      writeFileSync(filePath, "Before ambient read.\n");
      await journal.begin(
        "ambient-turn",
        {
          sessionId: "sess-ambient",
          actor: "interactive",
          principalId: AGENT_A.id,
          model: "fixture-model",
          profile: "governed",
          policyHash: null,
        },
        () => {},
      );
      writeFileSync(filePath, "After ambient read.\n");
      await journal.finish("ambient-turn");
      const details = journal.details("sess-ambient", "ambient-turn")!;
      const change = details.changes.find((c) => c.path === "notes/ambient-log.md")!;
      for (const path of [
        "/api/sessions/sess-ambient/turns/ambient-turn/journal",
        `/api/sessions/sess-ambient/turns/ambient-turn/journal/${change.sequence}/preview`,
        `/api/sessions/sess-ambient/turns/ambient-turn/journal/${change.sequence}/before`,
        `/api/sessions/sess-ambient/turns/ambient-turn/journal/${change.sequence}/after`,
      ]) {
        const res = await ambientApp.fetch(path);
        expect(res.status, `MOUNTED_AMBIENT_ALLOWED_${path}`).toBe(200);
      }
    } finally {
      await ambientApp.close();
    }
  });
});

/**
 * Settings › Google (#4218): the Google owner's read of the section, the
 * endpoint check and the policy edits (`../google/settings.ts`). Owner only,
 * as every Google route; every answer is `private, no-store`, a refusal
 * before the owner check included (review F9). The owner is checked at
 * entry, again after the body is read and immediately before any network
 * work or write starts, and again before the answer (review F3).
 *
 * - `GET /google/status` reads what the section draws. It never contacts
 *   Google: the credential's own check reaches no network.
 * - `POST /google/endpoints/check`, strict JSON `{}`, lists each turned-on
 *   endpoint's tool catalog once. One check runs at a time per host: a
 *   request while one runs joins it and gets its answer. While the
 *   credential is unavailable it sends nothing and refuses (409).
 * - `POST /google/policy`, strict JSON `{ edit, baseHash }`, turns one
 *   control's complete new value into a complete proposed `governance.md`
 *   for the existing policy-change review; `POST /google/policy/:turnId/:requestId`,
 *   strict JSON `{ approve }`, is the proposing owner's one answer to that
 *   exact review. No route writes policy: only an approval lets the existing
 *   writer publish it. A lost answer is reconciled read-only through
 *   `GET /policy-proposals/:turnId/:requestId`.
 */
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { GOOGLE_POLICY_EDIT_SCHEMA } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { AppEnv } from "../app-env.js";
import type { GoogleCredential } from "../google/credential.js";
import {
  GoogleSettingsError,
  googlePolicyInForce,
  readGoogleSettings,
  type GoogleEndpointCheck,
  type GooglePolicyEdits,
} from "../google/settings.js";
import { readJsonBody } from "../middleware/body-limit.js";
import { requireJson } from "../middleware/origin.js";

const HASH = /^[0-9a-f]{64}$/u;
const proposeBody = z.strictObject({
  edit: GOOGLE_POLICY_EDIT_SCHEMA,
  baseHash: z.string().regex(HASH).nullable(),
});
const decideBody = z.strictObject({ approve: z.boolean() });
const OWNER_ONLY = "Google settings require owner access.";
/** Set before anything else runs, so every answer carries it, a 415 included. */
const noStore: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  await next();
};

interface GoogleSettingsRoutesDeps {
  /** The brain whose governance policy holds the `google` block. */
  brainPath: string;
  credential: Pick<GoogleCredential, "status">;
  endpoints: Pick<GoogleEndpointCheck, "views" | "checking" | "check">;
  /** Policy edits through the existing review; absent, the policy routes answer 404. */
  edits?: Pick<GooglePolicyEdits, "propose" | "decide">;
  /** The live voice providers this host offers. */
  voiceProviders(): readonly string[];
  /** Whether the principal is the brain's Google owner now. Asked again after the work. */
  authorized(principalId: string): boolean;
}

export function createGoogleSettingsRoutes(deps: GoogleSettingsRoutesDeps): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  /** The Google owner, or the refusal: the guard stays with each handler. */
  const owner = (c: Context<AppEnv>): { id: string } | Response => {
    const principal = c.get("principal");
    if (!principal) return c.json({ error: "Authentication required.", authRequired: true }, 401);
    if (!deps.authorized(principal.id)) return c.json({ error: OWNER_ONLY }, 403);
    return principal;
  };
  /** Authority lost while the body was read or the work ran: nothing starts, and the caller learns nothing. */
  const still = (c: Context<AppEnv>, principal: { id: string }) =>
    deps.authorized(principal.id) ? null : c.json({ error: OWNER_ONLY }, 403);
  const refused = (c: Context<AppEnv>, error: unknown) =>
    error instanceof GoogleSettingsError
      ? c.json({ error: error.message, code: error.code }, error.status)
      : c.json({ error: "Google settings are temporarily unavailable.", code: "unavailable" }, 503);

  routes.get("/google/status", noStore, async (c) => {
    const principal = owner(c);
    if (principal instanceof Response) return principal;
    let read;
    try {
      read = await readGoogleSettings({
        brainPath: deps.brainPath,
        credential: deps.credential,
        endpoints: deps.endpoints,
        voiceProviders: deps.voiceProviders,
      });
    } catch (error) {
      return refused(c, error);
    }
    return still(c, principal) ?? c.json(read);
  });

  routes.post("/google/endpoints/check", noStore, requireJson(), async (c) => {
    const principal = owner(c);
    if (principal instanceof Response) return principal;
    const raw = await readJsonBody(c).catch(() => null);
    if (raw instanceof Response) return raw;
    if (!z.strictObject({}).safeParse(raw).success)
      return c.json({ error: "Expected {}: a check takes no arguments.", code: "invalid" }, 400);
    const revoked = still(c, principal);
    if (revoked) return revoked;
    let answer;
    try {
      // The check asks again before each request leaves: it sends nothing once no caller it answers is the owner.
      answer = await deps.endpoints.check(googlePolicyInForce(deps.brainPath), () =>
        deps.authorized(principal.id),
      );
    } catch (error) {
      return refused(c, error);
    }
    const lost = still(c, principal);
    if (lost) return lost;
    if (!Array.isArray(answer))
      return c.json(
        {
          error: "Google is not available on this host, so no endpoint was checked.",
          code: "google_unavailable",
          reason: answer.refused,
        },
        409,
      );
    return c.json({ endpoints: answer });
  });

  routes.post("/google/policy", noStore, requireJson(), async (c) => {
    const principal = owner(c);
    if (principal instanceof Response) return principal;
    if (!deps.edits)
      return c.json(
        { error: "Policy changes are not available on this server.", code: "not_found" },
        404,
      );
    const raw = await readJsonBody(c).catch(() => null);
    if (raw instanceof Response) return raw;
    const body = proposeBody.safeParse(raw);
    if (!body.success)
      return c.json(
        {
          error:
            "Expected { edit, baseHash } naming the complete new value of one Google policy key and the policy version it changes.",
          code: "invalid",
        },
        400,
      );
    const revoked = still(c, principal);
    if (revoked) return revoked;
    try {
      const proposal = await deps.edits.propose(principal.id, body.data.edit, body.data.baseHash);
      return still(c, principal) ?? c.json(proposal);
    } catch (error) {
      return refused(c, error);
    }
  });

  routes.post("/google/policy/:turnId/:requestId", noStore, requireJson(), async (c) => {
    const principal = owner(c);
    if (principal instanceof Response) return principal;
    if (!deps.edits)
      return c.json(
        { error: "Policy changes are not available on this server.", code: "not_found" },
        404,
      );
    const { turnId, requestId } = c.req.param();
    if (turnId.length > 200 || requestId.length > 200)
      return c.json({ error: "Invalid request identity.", code: "invalid" }, 400);
    const raw = await readJsonBody(c).catch(() => null);
    if (raw instanceof Response) return raw;
    const body = decideBody.safeParse(raw);
    if (!body.success)
      return c.json({ error: "Expected { approve } answering this review.", code: "invalid" }, 400);
    const revoked = still(c, principal);
    if (revoked) return revoked;
    try {
      return c.json(await deps.edits.decide(principal.id, turnId, requestId, body.data.approve));
    } catch (error) {
      return refused(c, error);
    }
  });
  return routes;
}

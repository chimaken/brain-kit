/**
 * The owner's training confirmations (#5127): list them, and withdraw one,
 * which applies to the next Google call. Owner only. HTTP never creates a
 * confirmation: only the owner's answer on a warning card does.
 */
import { Hono } from "hono";
import { z } from "zod";
import { GOOGLE_TRAINING_LIMITS } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { AppEnv } from "../app-env.js";
import type { GoogleTrainingConfirmations } from "../google/training-confirmations.js";
import { readJsonBody } from "../middleware/body-limit.js";
import { requireJson } from "../middleware/origin.js";

export function createGoogleTrainingConfirmationRoutes(deps: {
  brainId: string;
  store: Pick<GoogleTrainingConfirmations, "list" | "withdraw">;
  /** Whether the principal is the brain's current Google owner. */
  authorized(principalId: string): boolean;
}): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const path = "/google/training-confirmations";
  routes.use(`${path}*`, async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    const principal = c.get("principal");
    if (!principal) return c.json({ error: "Authentication required." }, 401);
    if (!deps.authorized(principal.id))
      return c.json({ error: "Google training confirmations require owner access." }, 403);
    await next();
  });
  routes.onError((_error, c) =>
    c.json({ error: "Google training confirmations are temporarily unavailable." }, 503),
  );
  routes.get(path, (c) => c.json({ confirmations: deps.store.list(deps.brainId) }));
  routes.post(`${path}/withdraw`, requireJson(), async (c) => {
    const raw = await readJsonBody(c).catch(() => null);
    if (raw instanceof Response) return raw;
    const body = z
      .strictObject({ id: z.string().min(1).max(GOOGLE_TRAINING_LIMITS.idChars) })
      .safeParse(raw);
    if (!body.success) return c.json({ error: "Expected { id }." }, 400);
    // Authority is read again after the body: a principal revoked meanwhile withdraws nothing.
    if (!deps.authorized(c.get("principal")!.id))
      return c.json({ error: "Google training confirmations require owner access." }, 403);
    return c.json({ withdrawn: await deps.store.withdraw(deps.brainId, body.data.id) });
  });
  return routes;
}

/** Owner-only session authority: HTTP can list or end a grant, never create one. */
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app-env.js";
import type { GoogleReadGrantContext, GoogleReadGrants } from "../google/read-grants.js";
import { readJsonBody } from "../middleware/body-limit.js";
import { requireJson } from "../middleware/origin.js";

export function createGoogleReadGrantRoutes(deps: {
  brainId: string;
  store: GoogleReadGrants;
  authorized(principalId: string): boolean;
  owns(principalId: string, sessionId: string): boolean;
  context(principalId: string, sessionId: string): Promise<GoogleReadGrantContext | null>;
}): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const path = "/sessions/:id/google/read-grants";
  routes.use(`${path}*`, async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    const principal = c.get("principal");
    if (!principal) return c.json({ error: "Authentication required." }, 401);
    if (!deps.authorized(principal.id))
      return c.json({ error: "Google read grants require owner access." }, 403);
    if (!deps.owns(principal.id, c.req.param("id")!))
      return c.json({ error: "Session unavailable." }, 404);
    await next();
  });
  routes.onError((_error, c) =>
    c.json({ error: "Google read grant storage is temporarily unavailable." }, 503),
  );
  routes.get(path, async (c) => {
    const principalId = c.get("principal")!.id,
      sessionId = c.req.param("id");
    const context = await deps.context(principalId, sessionId);
    if (!deps.authorized(principalId) || !deps.owns(principalId, sessionId))
      return c.json({ error: "Session unavailable." }, 404);
    return c.json({ grants: context ? deps.store.list(context) : [] });
  });
  routes.post(`${path}/end`, requireJson(), async (c) => {
    const raw = await readJsonBody(c).catch(() => null);
    if (raw instanceof Response) return raw;
    const body = z.strictObject({ id: z.string().min(1).max(200) }).safeParse(raw);
    if (!body.success) return c.json({ error: "Expected { id }." }, 400);
    const principalId = c.get("principal")!.id,
      sessionId = c.req.param("id");
    if (!deps.authorized(principalId) || !deps.owns(principalId, sessionId))
      return c.json({ error: "Session unavailable." }, 404);
    return c.json({
      ended: await deps.store.end(sessionId, principalId, deps.brainId, body.data.id),
    });
  });
  return routes;
}

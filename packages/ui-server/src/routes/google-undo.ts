/**
 * The owner's undo of a reversible Gmail write (#4217): the chat's recorded
 * inverses for its journal, and one undo. Owner-only, like the other Google
 * owner routes; an undo is the owner's own action on screen, so it raises no
 * approval card and nothing it reads returns to a model.
 */
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app-env.js";
import type { GoogleToolsHost } from "../google/host.js";
import { readJsonBody } from "../middleware/body-limit.js";
import { requireJson } from "../middleware/origin.js";

const body = z.strictObject({ inverseId: z.string().min(1).max(128) });

export function createGoogleUndoRoutes(deps: {
  undo: () => GoogleToolsHost["undo"];
  authorized(principalId: string): boolean;
  owns(principalId: string, sessionId: string): boolean;
}): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const path = "/sessions/:id/google/inverses";
  routes.use(`${path}*`, async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    const principal = c.get("principal");
    if (!principal) return c.json({ error: "Authentication required." }, 401);
    if (!deps.authorized(principal.id))
      return c.json({ error: "Google undo requires owner access." }, 403);
    if (!deps.owns(principal.id, c.req.param("id")!))
      return c.json({ error: "Session unavailable." }, 404);
    await next();
  });
  routes.onError((_error, c) =>
    c.json({ error: "Google undo storage is temporarily unavailable." }, 503),
  );
  routes.get(path, (c) => {
    const undo = deps.undo();
    if (!undo) return c.json({ error: "Gmail undo is not available on this host." }, 503);
    return c.json(undo.list(c.req.param("id")));
  });
  routes.post(`${path}/undo`, requireJson(), async (c) => {
    const raw = await readJsonBody(c).catch(() => null);
    if (raw instanceof Response) return raw;
    const parsed = body.safeParse(raw);
    if (!parsed.success) return c.json({ error: "Expected { inverseId }." }, 400);
    const undo = deps.undo();
    if (!undo) return c.json({ error: "Gmail undo is not available on this host." }, 503);
    const principalId = c.get("principal")!.id,
      sessionId = c.req.param("id");
    // Authority is read again after the body: a principal that lost it while sending runs nothing.
    if (!deps.authorized(principalId))
      return c.json({ error: "Google undo requires owner access." }, 403);
    if (!deps.owns(principalId, sessionId)) return c.json({ error: "Session unavailable." }, 404);
    return c.json(await undo.run(principalId, sessionId, parsed.data.inverseId));
  });
  return routes;
}

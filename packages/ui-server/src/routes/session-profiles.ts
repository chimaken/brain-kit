import { Hono } from "hono";
import { readBodyBytes } from "../middleware/body-limit.js";
import type { AppEnv } from "../app-env.js";
import { SessionProfileError, type SessionProfiles } from "../ws/session-profiles.js";

/** Mounted behind host auth; durable validity is checked again at every read/write. */
export function createSessionProfileRoutes(profiles: SessionProfiles) {
  const app = new Hono<AppEnv>();
  for (const [prefix, kind] of [
    ["sessions", "session"],
    ["drafts", "draft"],
  ] as const) {
    for (const setting of ["profile", "code-changes"] as const)
      app.on(["GET", "PUT"], `/${prefix}/:id/${setting}`, async (c) => {
        c.header("Cache-Control", "no-store");
        try {
          const principal = c.get("principal");
          if (!principal) throw new SessionProfileError(401, "Authentication required.");
          const id = c.req.param("id");
          if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id))
            throw new SessionProfileError(400, "Invalid chat identity.");
          if (c.req.method === "GET" || c.req.method === "HEAD")
            return c.json(
              setting === "code-changes"
                ? profiles.readCodeChanges(principal.id, kind, id)
                : profiles.read(principal.id, kind, id),
            );
          if (
            c.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
            "application/json"
          )
            return c.json({ error: "Use JSON." }, 415);
          const read = await readBodyBytes(c.req.raw, 4096, { copyChunks: true });
          if (!read) return c.json({ error: "Profile request is too large." }, 413);
          let body: unknown;
          try {
            body = JSON.parse(
              new TextDecoder("utf-8", { fatal: true }).decode(
                Buffer.concat(read.chunks, read.bytes),
              ),
            );
          } catch {
            throw new SessionProfileError(400, "Invalid JSON.");
          }
          if (setting === "code-changes") {
            if (
              !body ||
              typeof body !== "object" ||
              Array.isArray(body) ||
              Object.keys(body).length !== 1 ||
              typeof (body as { enabled?: unknown }).enabled !== "boolean"
            )
              throw new SessionProfileError(400, "Choose enabled true or false.");
            return c.json(
              await profiles.saveCodeChanges(
                principal.id,
                kind,
                id,
                (body as { enabled: boolean }).enabled,
              ),
            );
          }
          if (
            !body ||
            typeof body !== "object" ||
            Array.isArray(body) ||
            Object.keys(body).some((key) => key !== "preference") ||
            !["governed", "strict"].includes((body as { preference: string }).preference)
          )
            throw new SessionProfileError(400, "Choose governed or strict.");
          return c.json(
            await profiles.save(
              principal.id,
              kind,
              id,
              (body as { preference: "governed" | "strict" }).preference,
            ),
          );
        } catch (error) {
          if (error instanceof SessionProfileError)
            return c.json(
              { error: error.message, ...(error.status === 401 ? { authRequired: true } : {}) },
              error.status,
            );
          throw error;
        }
      });
  }
  return app;
}

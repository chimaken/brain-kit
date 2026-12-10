/**
 * The owner's Google disconnect (#5124): `GET /api/google/disconnect` previews
 * it, `POST /api/google/disconnect` runs it with the chats the owner reviewed
 * and keeps (`createGoogleDisconnect`, `../google/disconnect.ts`). The Google
 * owner only, as for every Google route; `private, no-store`.
 */
import { Hono, type Context } from "hono";
import type { AppEnv } from "../app-env.js";
import type { GoogleDisconnect, GoogleDisconnectRefusal } from "../google/disconnect.js";
import { readJsonBody } from "../middleware/body-limit.js";
import { requireJson } from "../middleware/origin.js";

const REFUSALS: Record<
  GoogleDisconnectRefusal,
  { status: 400 | 409; error: string; message: string }
> = {
  invalid: {
    status: 400,
    error: "INVALID_GOOGLE_DISCONNECT",
    message:
      "Expected { reviewed, keep }: the chat ids the preview listed, and those of them to keep.",
  },
  stale: {
    status: 409,
    error: "GOOGLE_DISCONNECT_STALE",
    message:
      "A chat received Google data since the preview. Review the list again; nothing was changed.",
  },
  busy: {
    status: 409,
    error: "GOOGLE_DISCONNECT_BUSY",
    message: "A disconnect is already running. Wait for it, then preview again.",
  },
};

export function createGoogleDisconnectRoutes(deps: {
  disconnect: Pick<GoogleDisconnect, "preview" | "confirm">;
  /** Whether the principal is the Google owner now. Asked again after the work. */
  authorized(principalId: string): boolean;
}): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const path = "/google/disconnect";
  /** The Google owner, or the refusal: no middleware, so the guard stays with the two handlers. */
  const owner = (c: Context<AppEnv>): { id: string } | Response => {
    c.header("Cache-Control", "private, no-store");
    const principal = c.get("principal");
    if (!principal) return c.json({ error: "Authentication required.", authRequired: true }, 401);
    if (!deps.authorized(principal.id))
      return c.json({ error: "Google disconnect requires owner access." }, 403);
    return principal;
  };
  const failed = (c: Context<AppEnv>) =>
    c.json(
      {
        error: "GOOGLE_DISCONNECT_FAILED",
        message: "The host could not complete this request. Preview again before retrying.",
      },
      503,
    );
  routes.get(path, async (c) => {
    const principal = owner(c);
    if (principal instanceof Response) return principal;
    let preview;
    try {
      preview = await deps.disconnect.preview();
    } catch {
      return failed(c);
    }
    // Authority lost while the probe ran: the caller learns nothing.
    if (!deps.authorized(principal.id))
      return c.json({ error: "Google disconnect requires owner access." }, 403);
    return c.json(preview);
  });
  routes.post(path, requireJson(), async (c) => {
    const principal = owner(c);
    if (principal instanceof Response) return principal;
    const raw = await readJsonBody(c).catch(() => null);
    if (raw instanceof Response) return raw;
    let outcome;
    try {
      outcome = await deps.disconnect.confirm(principal.id, raw);
    } catch {
      return failed(c);
    }
    if (!outcome.ok) {
      const refusal = REFUSALS[outcome.refused];
      return c.json(
        { error: refusal.error, reason: outcome.refused, message: refusal.message },
        refusal.status,
      );
    }
    // The disconnect ran, so its answer stands; a caller revoked meanwhile only learns it has to sign in again.
    if (!deps.authorized(principal.id))
      return c.json({ error: "Authentication required.", authRequired: true }, 401);
    return c.json(outcome.result);
  });
  return routes;
}

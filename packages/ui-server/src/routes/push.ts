import { Hono } from "hono";
import { z } from "zod";

import type { AwaitablePushSender } from "../activity/push-sender.js";
import { noticeClientId } from "../inbox/notify.js";
import type { AwaitableActionNotifier } from "../inbox/notify-writes.js";
import type { AppEnv } from "../app-env.js";
import { readJsonBody } from "../middleware/body-limit.js";
import { requireJson } from "../middleware/origin.js";

/**
 * Push subscription lifecycle. Behind the auth guard by mount position —
 * the public key is per-deployment (not build-time), and subscribing is a
 * write into the notification fan-out, which only the authenticated user
 * may do. The VAPID PRIVATE key has no route, here or anywhere.
 */
const subscribeSchema = z.object({
  subscription: z.object({
    endpoint: z.url().max(2048),
    keys: z.object({
      p256dh: z.string().min(1).max(512),
      auth: z.string().min(1).max(512),
    }),
  }),
  label: z.string().max(120).optional(),
  /** Additive: the device's IANA zone for Action notice timing. Validated
   *  server-side; an unusable value is recorded as missing, never rejected. */
  timeZone: z.string().max(256).optional(),
});

const unsubscribeSchema = z.object({
  endpoint: z.url().max(2048),
});

const zoneSchema = z.object({
  timeZone: z.string().max(256),
  endpoint: z.url().max(2048).optional(),
  /** The client's own persisted context identifier; omitted means principal-wide. */
  clientId: z.string().max(64).optional(),
});

export function createPushRoutes(deps: {
  sender: AwaitablePushSender;
  notices?: AwaitableActionNotifier;
}) {
  const { sender, notices } = deps;

  return (
    new Hono<AppEnv>()
      .get("/push/public-key", async (c) => {
        try {
          return c.json({ publicKey: await sender.publicKey() });
        } catch (err) {
          return c.json({ error: err instanceof Error ? err.message : "Push unavailable" }, 500);
        }
      })

      .get("/push/subscriptions", (c) => {
        try {
          // Endpoints are capability URLs — list only metadata.
          return c.json({
            subscriptions: sender.subscriptions(c.get("principal")!.id).map((s) => ({
              label: s.label,
              createdAt: s.createdAt,
              lastUsedAt: s.lastUsedAt,
              // Null means Action notices for this device wait for a zone report.
              timeZone: s.timeZone,
              // Enough for the client to recognize its own registration.
              endpointHash: hashEndpoint(s.endpoint),
            })),
          });
        } catch (err) {
          return c.json({ error: err instanceof Error ? err.message : "Failed to list" }, 500);
        }
      })

      .post("/push/subscribe", requireJson(), async (c) => {
        try {
          const result = await readJsonBody(c);
          if (result instanceof Response) return result;
          const body = subscribeSchema.parse(result);
          const principal = c.get("principal")!;
          if (!(await sender.subscribe(body.subscription, principal.id, body.label))) {
            return c.json({ error: "Authentication required" }, 401);
          }
          // Omitted: an older client keeps the device's last reported zone.
          if (body.timeZone !== undefined) {
            await notices?.reportDeviceZone(
              principal.id,
              body.subscription.endpoint,
              body.timeZone,
            );
          }
          return c.json({ ok: true });
        } catch (err) {
          return c.json({ error: err instanceof Error ? err.message : "Bad subscription" }, 400);
        }
      })

      // Lifecycle refresh (reconnect, foreground, detected change) of the
      // caller's client-context zone and, when named, its own destination.
      .post("/push/zone", requireJson(), async (c) => {
        const result = await readJsonBody(c);
        if (result instanceof Response) return result;
        const parsed = zoneSchema.safeParse(result);
        const clientId = parsed.success ? noticeClientId(parsed.data.clientId) : null;
        if (!parsed.success || clientId === null) return c.json({ error: "Bad zone report" }, 400);
        if (!notices) return c.json({ error: "Action notices unavailable" }, 503);
        try {
          const client = { principalId: c.get("principal")!.id, clientId };
          const { timeZone } = await notices.reportZone(
            client,
            parsed.data.timeZone,
            parsed.data.endpoint,
          );
          return c.json({ ok: true, timeZone });
        } catch {
          return c.json({ error: "Authentication required" }, 401);
        }
      })

      .post("/push/unsubscribe", requireJson(), async (c) => {
        try {
          const result = await readJsonBody(c);
          if (result instanceof Response) return result;
          const body = unsubscribeSchema.parse(result);
          return c.json({
            removed: await sender.unsubscribe(body.endpoint, c.get("principal")!.id),
          });
        } catch (err) {
          return c.json({ error: err instanceof Error ? err.message : "Bad request" }, 400);
        }
      })
  );
}

function hashEndpoint(endpoint: string): string {
  return new Bun.CryptoHasher("sha256").update(endpoint).digest("hex").slice(0, 16);
}

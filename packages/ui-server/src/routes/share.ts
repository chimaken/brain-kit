import type { Logger } from "@opentelemetry/api-logs";
import { Hono, type Context } from "hono";
import { readBodyBytes } from "../middleware/body-limit.js";
import type { AppEnv } from "../app-env.js";
import { IntakeAuthorizationError, type InboxIntake } from "../inbox/intake.js";
import {
  SHARE_MAX_CONCURRENT_INTAKE,
  SHARE_MAX_TOTAL_BYTES,
} from "@schlessera/brain-ui-sdk/protocol";
import { isSameOriginRequest } from "../middleware/origin.js";
import {
  EmptyShareError,
  UnsupportedTrackError,
  ShareTooLargeError,
  pruneShareStaging,
  stageShare,
} from "../share/staging.js";

/**
 * Slack over the total cap for multipart framing (boundaries, part headers, and
 * the title/text/url fields).
 */
const BODY_SLACK_BYTES = 1_000_000;
const HARD_BODY_LIMIT = SHARE_MAX_TOTAL_BYTES + BODY_SLACK_BYTES;

/**
 * Answer a share that reached the SERVER — which means no service worker was
 * there to intercept it.
 *
 * That happens: the worker is evicted, storage was cleared, or the app was
 * installed before the worker activated. Android bakes the share target's
 * intent filters into the WebAPK at install time, so the share sheet keeps
 * offering the app regardless, and the POST lands here. Without this route the
 * user gets a bare 404 inside the app window (the SPA fallback is GET-only).
 *
 * The body is deliberately not read: the payload cannot be recovered from here
 * anyway. Landing in the app is still the best outcome, because loading the app
 * re-registers the worker and the next share works.
 *
 * Registered BEFORE the auth guard, and it must stay there: a share navigation
 * is cross-site, so the SameSite=Strict session cookie is absent by
 * construction and an authenticated version of this route could never fire.
 */
export const shareTargetFallbackRoutes = new Hono().post("/share-target", (c) =>
  c.redirect("/?share_error=no_worker", 303),
);

const PRUNE_INTERVAL_MS = 10 * 60 * 1000;

function firstString(form: FormData, name: string): string | undefined {
  const value = form.get(name);
  return typeof value === "string" && value.trim() ? value : undefined;
}

interface ShareRoutesDeps {
  brainRoot: string;
  /** ALLOWED_ORIGINS — the same-origin check's split-topology allowlist. */
  allowedOrigins: string[];
  /** Trust X-Forwarded-Proto when resolving the request's expected origin. */
  trustProxy: boolean;
  /** Where failures are reported; absent means silence. */
  log?: Logger;
  /** Concrete operational intake used by createApp; standalone staging remains supported. */
  intake?: InboxIntake;
}

export function createShareRoutes(deps: ShareRoutesDeps): Hono {
  const { brainRoot, allowedOrigins, trustProxy, log } = deps;

  /**
   * In-flight intakes. Each one holds its whole payload in memory while the
   * multipart parser runs, so without a bound the per-share cap multiplies by
   * however many clients ask at once — on a box that also runs headless Chrome
   * for the renderer.
   */
  let inFlight = 0;

  /** At most one sweep per interval: the intake path should not stat the inbox on every upload. */
  let lastPrune = 0;

  function maybePrune(): void {
    const now = Date.now();
    if (now - lastPrune < PRUNE_INTERVAL_MS) return;
    lastPrune = now;
    // Deliberately not awaited: pruning is housekeeping, and the client is
    // waiting on the staging result, not on it.
    void pruneShareStaging(brainRoot, Date.now(), log, deps.intake?.protectedIds()).catch((err) => {
      log?.emit({
        severityText: "ERROR",
        body: "share staging prune failed",
        attributes: { error: err instanceof Error ? err.message : String(err) },
      });
    });
  }

  const receive = async (c: Context) => {
    const tracksOnly = c.req.path.endsWith("/track-upload");
    // Keep the same shared policy at the route boundary as defense in depth for
    // embedders that mount this exported route factory outside createApp().
    if (!isSameOriginRequest(c, allowedOrigins, trustProxy)) {
      return c.json({ error: "cross_origin_rejected" }, 403);
    }

    if (inFlight >= SHARE_MAX_CONCURRENT_INTAKE) {
      return c.json({ error: "busy" }, 503);
    }
    inFlight += 1;

    try {
      const tooLarge = () =>
        c.json({ error: "share_too_large", limit: SHARE_MAX_TOTAL_BYTES }, 413);

      // Count the body before the multipart parser sees it: formData() first
      // would hand an unbounded body to the parser and let an authenticated
      // caller exhaust memory well inside the advertised limits. Each chunk is
      // copied out of the reader's view, whose buffer may be reused, and the
      // chunks go to the parser as they are: concatenating them first would copy
      // the whole payload a second time, for nothing.
      const read = await readBodyBytes(c.req.raw, HARD_BODY_LIMIT, { copyChunks: true });
      if (read === null) return tooLarge();
      const raw = new Blob(read.chunks as BlobPart[]);

      let form: FormData;
      try {
        const contentType = c.req.header("content-type");
        form = await new Response(raw, {
          headers: contentType ? { "content-type": contentType } : {},
        }).formData();
      } catch {
        // A truncated upload or a malformed multipart body. The share is gone
        // either way; the client re-offers it from its own copy.
        return c.json({ error: "invalid_form" }, 400);
      }

      // Preserve ignored application metadata, but reject authority overrides.
      const authorityFields = new Set([
        "trust",
        "trustclass",
        "source",
        "profile",
        "profileid",
        "principal",
        "principalid",
        "allowedtools",
        "targetpath",
        "enforceallowedtools",
        "nograntsurface",
        "capability",
        "capabilities",
      ]);
      if (
        [...form.keys()].some((key) => authorityFields.has(key.replace(/[_-]/g, "").toLowerCase()))
      ) {
        return c.json({ error: "invalid_form" }, 400);
      }

      // Empty parts are what an app sends when it has nothing to attach.
      const files = form
        .getAll("files")
        .filter((value): value is File => value instanceof File && value.size > 0);

      const input = {
        title: firstString(form, "title"),
        text: firstString(form, "text"),
        url: firstString(form, "url"),
        files,
        ...(tracksOnly ? { tracksOnly: true, signal: c.req.raw.signal } : {}),
      };
      if (tracksOnly && !files.length)
        return c.json(
          {
            error: "unsupported_track",
            message: "Attach a validated GPX, KML or supported GeoJSON file.",
          },
          422,
        );
      const principal = (c.var as AppEnv["Variables"]).principal;
      if (deps.intake && !principal) return c.json({ error: "Unauthorized" }, 401);
      const result =
        deps.intake && !tracksOnly
          ? (await deps.intake.share(input, principal!)).result
          : await stageShare(brainRoot, input, log);

      maybePrune();
      return c.json(result, 201);
    } catch (err) {
      if (c.req.raw.signal.aborted) return c.json({ error: "upload_cancelled" }, 400);
      if (err instanceof IntakeAuthorizationError) return c.json({ error: "Unauthorized" }, 401);
      if (err instanceof UnsupportedTrackError)
        return c.json({ error: "unsupported_track", message: err.message }, 422);
      if (err instanceof EmptyShareError) {
        return c.json({ error: "empty_share" }, 400);
      }
      if (err instanceof ShareTooLargeError) {
        return c.json({ error: err.reason, limit: err.limit }, 413);
      }
      log?.emit({
        severityText: "ERROR",
        body: "share request failed",
        attributes: { error: err instanceof Error ? err.message : String(err) },
      });
      return c.json({ error: "share_failed" }, 500);
    } finally {
      inFlight -= 1;
    }
  };
  return new Hono().post("/share", receive).post("/track-upload", receive);
}

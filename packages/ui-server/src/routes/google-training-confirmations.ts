/**
 * The owner's training confirmations (#5127): list them, and withdraw one,
 * which applies to the next Google call. Owner only.
 *
 * HTTP creates a confirmation in one case only (#4218): Settings gives a
 * voice provider's, because voice never shows the warning card. `POST
 * /google/training-confirmations/confirm` takes strict JSON naming the voice
 * recipient and the account, and records the same row an accepted warning
 * card records, so withdraw and disconnect treat it the same. It refuses a
 * model recipient (only the warning card confirms one), and records only
 * for a verified connection (#4218 review F1): the credential is available
 * and its connected account is the policy's, which is the account the
 * request names. The policy's account is read again after the credential's
 * check, and the owner immediately before the write. A replay after a
 * withdrawal records the row again: the owner's request is the consent, and
 * nothing tells a replay from a deliberate new confirmation.
 */
import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { z } from "zod";
import {
  googleAccountsMatch,
  parseGoogleMailbox,
} from "@schlessera/brain-common/internal/google-operations";
import {
  GOOGLE_TRAINING_LIMITS,
  GOOGLE_TRAINING_RECIPIENT_SCHEMA,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { AppEnv } from "../app-env.js";
import type { GoogleAvailabilityStatus } from "../google/credential.js";
import type { GoogleTrainingConfirmations } from "../google/training-confirmations.js";
import { readJsonBody } from "../middleware/body-limit.js";
import { requireJson } from "../middleware/origin.js";

const OWNER_ONLY = "Google training confirmations require owner access.";
const confirmBody = z.strictObject({
  recipient: GOOGLE_TRAINING_RECIPIENT_SCHEMA,
  account: z.string().min(1).max(GOOGLE_TRAINING_LIMITS.accountChars),
});

/** What a voice confirmation is checked against: the policy's account and the credential's state. */
interface GoogleVoiceConfirmationDeps {
  /** The account of the policy in force, as written there, or null when it names none. Read again after every await. */
  account(): string | null | undefined;
  /** The host's credential check for the policy's account (`GoogleCredential.status`); it reaches no network. */
  status(
    expectedAccount: string,
  ): Promise<
    Pick<GoogleAvailabilityStatus, "state" | "reason" | "account" | "revocation" | "disconnect">
  >;
  now?: () => number;
}

/** A mailbox as the training gate stores and looks it up, or null. */
const address = (value: string | null | undefined): string | null => {
  if (!value) return null;
  const parsed = parseGoogleMailbox(value);
  return parsed.ok ? parsed.mailbox.address : null;
};

export function createGoogleTrainingConfirmationRoutes(deps: {
  brainId: string;
  store: Pick<GoogleTrainingConfirmations, "list" | "withdraw" | "confirm" | "find">;
  /** Whether the principal is the brain's current Google owner. */
  authorized(principalId: string): boolean;
  /** The voice confirmation's checks (#4218); absent, the route is not mounted and Settings cannot give one. */
  voice?: GoogleVoiceConfirmationDeps;
}): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const path = "/google/training-confirmations";
  routes.use(`${path}*`, async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    const principal = c.get("principal");
    if (!principal) return c.json({ error: "Authentication required." }, 401);
    if (!deps.authorized(principal.id)) return c.json({ error: OWNER_ONLY }, 403);
    await next();
  });
  routes.onError((_error, c) =>
    c.json({ error: "Google training confirmations are temporarily unavailable." }, 503),
  );
  const refuse = (
    c: Context<AppEnv>,
    status: 400 | 409,
    code: string,
    error: string,
    reason?: string | null,
  ) => c.json(reason === undefined ? { error, code } : { error, code, reason }, status);
  routes.get(path, (c) => c.json({ confirmations: deps.store.list(deps.brainId) }));
  routes.post(`${path}/withdraw`, requireJson(), async (c) => {
    const raw = await readJsonBody(c).catch(() => null);
    if (raw instanceof Response) return raw;
    const body = z
      .strictObject({ id: z.string().min(1).max(GOOGLE_TRAINING_LIMITS.idChars) })
      .safeParse(raw);
    if (!body.success) return c.json({ error: "Expected { id }." }, 400);
    // Authority is read again after the body: a principal revoked meanwhile withdraws nothing.
    if (!deps.authorized(c.get("principal")!.id)) return c.json({ error: OWNER_ONLY }, 403);
    return c.json({ withdrawn: await deps.store.withdraw(deps.brainId, body.data.id) });
  });
  // Mounted only with its checks: a host without them has no route that creates a confirmation.
  const voice = deps.voice;
  if (!voice) return routes;
  routes.post(`${path}/confirm`, requireJson(), async (c) => {
    const raw = await readJsonBody(c).catch(() => null);
    if (raw instanceof Response) return raw;
    const body = confirmBody.safeParse(raw);
    if (!body.success)
      return refuse(c, 400, "invalid", "Expected { recipient, account } naming a voice provider.");
    const { recipient } = body.data;
    // Model confirmations come only from the warning card the owner answers in the chat.
    if (recipient.kind !== "voice")
      return refuse(
        c,
        400,
        "model_recipient",
        "A model provider is confirmed only on the training warning in a chat. Nothing was recorded.",
      );
    // The confirmation is for the policy's account, as the voice check looks it up, and no other.
    const account = address(voice.account());
    const notPolicyAccount = () =>
      refuse(
        c,
        409,
        "account_mismatch",
        "That is not the account your policy names. Reload Settings; nothing was recorded.",
      );
    if (!account || address(body.data.account) !== account) return notPolicyAccount();
    // The credential checks its connection against the policy's account (review F1).
    const status = await voice.status(account);
    // The policy may name another account by now: the binding is read again after the await.
    if (address(voice.account()) !== account) return notPolicyAccount();
    if (status.revocation || status.reason === "revoked")
      return refuse(
        c,
        409,
        "google_restricted",
        "Google revoked Brain's access to this account. Nothing was recorded.",
        status.reason,
      );
    if (status.disconnect || status.reason === "disconnected" || status.reason === "token_missing")
      return refuse(
        c,
        409,
        "google_disconnected",
        "No Google account is connected. Nothing was recorded.",
        status.reason,
      );
    // Only a verified connection: the credential is available and connected to the policy's account.
    if (
      status.reason === "account_mismatch" ||
      (status.state === "available" && !googleAccountsMatch(account, status.account?.email))
    )
      return refuse(
        c,
        409,
        "account_mismatch",
        "The connected Google account is not the account your policy names. Nothing was recorded.",
      );
    if (status.state !== "available")
      return refuse(
        c,
        409,
        "google_unavailable",
        "Google is not available on this host, so nothing was recorded.",
        status.reason ?? "probe_failed",
      );
    // Authority is read again after the checks, with nothing awaited before the write: a principal revoked meanwhile records nothing.
    const principalId = c.get("principal")!.id;
    if (!deps.authorized(principalId)) return c.json({ error: OWNER_ONLY }, 403);
    await deps.store.confirm({
      id: randomUUID(),
      brainId: deps.brainId,
      recipient,
      account,
      principalId,
      at: (voice.now ?? Date.now)(),
    });
    // Read back, as the warning card does: a write whose reply said nothing proves nothing.
    const confirmation = deps.store.find(deps.brainId, recipient, account);
    if (!confirmation) throw new Error("The confirmation was not found after it was recorded.");
    return c.json({ confirmation });
  });
  return routes;
}

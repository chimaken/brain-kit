/**
 * The owner's Google disconnect on the host (#5124; plan
 * [`docs/plans/google-workspace.md`](../../../../docs/plans/google-workspace.md)
 * §10, "Disconnect, revocation and where Google data lives"; decision record
 * ruling 7). One server action, in two steps:
 *
 * - **Preview** lists every chat marked as holding Google data, the stores
 *   the purge empties, the credential's state (with a definite revocation's
 *   cause), and what disconnect cannot reach.
 * - **Confirm** names the chats the owner reviewed and those the owner keeps.
 *   It refuses, changing nothing, when a chat was marked after the preview.
 *   Otherwise it first closes Google admission on the host (the tools host's
 *   fence): new calls refuse, running ones are cancelled with their cards
 *   withdrawn and their results withheld, and it waits for them to end, so
 *   nothing the purge empties can be written again behind it. In the same
 *   step it keeps the disconnect in the Google home (#5571), so a restart
 *   from here on keeps Google closed too, until a connect completes; the
 *   answer's `intent` says whether that record could be written. Then it revokes
 *   the grant at Google (unless Google already refused it), removes the token
 *   file and the rest of the home's Google files even when that revocation
 *   failed, forgets what the host holds in memory, empties each store in
 *   order, the account's training confirmations last of the G1b stores
 *   (#5547: a reconnect warns again) and G2's write stores after them
 *   (#5128), and deletes every reviewed marked chat the owner did not keep
 *   through the chat-deletion lifecycle. A kept chat's content is never
 *   rewritten: its own Google display data stays with it, and the answer says
 *   it still holds Google data; only its read grants and `google_call` audit
 *   lines go, as every chat's do.
 * - **Unfinished deletions.** Each chat deletion a disconnect starts is
 *   recorded as the disconnect's own before it starts
 *   (`google_disconnect_deletions`, #5571): an operation id is the caller's
 *   choice on the public route, so it is never the proof. One whose cleanup
 *   has not finished stays in the next preview (`unfinished`), and the next
 *   confirm continues it under the same operation; `complete` only once every
 *   one finished.
 *
 * The marks (`google_chat_markers`, migration 110) are content-free: a chat
 * id, each Google account whose data it holds (#5547), and when that
 * account's first Google result of either view arrived. The host tools write
 * one before any result returns (`marked`, `./host.ts`); a handoff copies the
 * source's to its destination (#5547); chat deletion removes them with the
 * chat (`chat-store-cleanup.ts`).
 *
 * The purge is an ordered list of steps behind one function, so the write
 * stores (#5128) add their own steps without restructuring it. Each step
 * confirms its store by reading back that nothing it selects remains.
 *
 * G2's steps (#5128, `googleWritePurgeSteps`) follow the G1b stores' and
 * empty, for the disconnected account, what the host keeps to act on Google
 * for it: in `ui.db` its inverses (with their snapshots, undo state and
 * `unknown` lists), session allowances and send locks; in the host's Google
 * ledger its remembered approvals and sent digests. None is chat content, so
 * a kept chat keeps none of them. The ledger's standalone inverses are
 * `brain google disconnect`'s. Like every step, they run after the disconnect
 * is kept in the home, so one a crash or failure leaves unfinished leaves
 * Google closed, across a restart, and the next confirm runs it again.
 */
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { GOOGLE_MANUAL_REVOKE_URL } from "@schlessera/brain-common/internal/google-token";
import { parseGoogleMailbox } from "@schlessera/brain-common/internal/google-operations";
import { resolveChat } from "../ws/chat-lifecycle.js";
import type { ChatDeletion } from "../ws/chat-deletion.js";
import {
  GOOGLE_DISCONNECT_OPERATION_PREFIX,
  GOOGLE_HOST_STORES,
  GOOGLE_WRITE_STORES,
  type GoogleDisconnectStore,
  type GoogleMarkedChat,
  type GoogleUnfinishedChat,
} from "./disconnect-store.js";
import type {
  GoogleCredential,
  GoogleHomeDisconnect,
  GoogleRevocationStatus,
  GoogleUnavailableReason,
} from "./credential.js";
import type { GoogleLedger } from "@schlessera/brain-common/internal/google-ledger";
import type { GoogleToolsHost } from "./host.js";
import type { AuthMode } from "../middleware/auth.js";

/** What disconnect cannot reach, in every preview and answer. */
export const GOOGLE_DISCONNECT_UNREACHABLE = [
  "provider_copies",
  "backups",
  "exports",
  "note_history",
] as const;
type GoogleDisconnectUnreachable = (typeof GOOGLE_DISCONNECT_UNREACHABLE)[number];

/**
 * What one purge step is given: the chats the owner keeps, and the disconnected account's address as the training
 * gate normalizes it (`account`) and as the write path keys its stores (`identity`: the token's address lower-cased,
 * as `GoogleCredential.resolveAccount` answers it), each null when it is unknown (an account-scoped step then
 * empties its whole store).
 */
interface GooglePurgeContext {
  keep: readonly string[];
  account: string | null;
  identity: string | null;
}
/** One store's purge: `purged` only when its read-back finds nothing it selects. */
interface GooglePurgeStep {
  store: string;
  run(context: GooglePurgeContext): Promise<"purged" | "failed">;
}

/** The G1b host stores' steps, in order. */
function googleHostPurgeSteps(store: Pick<GoogleDisconnectStore, "purge">): GooglePurgeStep[] {
  return GOOGLE_HOST_STORES.map((name) => ({
    store: name,
    run: async ({ keep, account }) =>
      (await store.purge(name, [...keep], account)) === 0 ? "purged" : "failed",
  }));
}

/** The ledger stores the host writes, as the purge names them, and their tables (#5128). */
const GOOGLE_LEDGER_PURGES = [
  ["google_remembered_approvals", "remembered_approvals"],
  ["google_sent_digests", "sent_digests"],
] as const;

/**
 * G2's steps (#5128): the write stores in `ui.db`, then the host's ledger. `ledger` opens the host's Google ledger,
 * or is null when the host has none (an in-memory database with no `BRAIN_GOOGLE_LEDGER`), which then holds no
 * approval or digest to purge. Each step empties the account's rows, or every row when the account is unknown.
 */
export function googleWritePurgeSteps(deps: {
  store: Pick<GoogleDisconnectStore, "purgeWrites">;
  ledger: (() => Pick<GoogleLedger, "purge" | "close">) | null;
}): GooglePurgeStep[] {
  return [
    ...GOOGLE_WRITE_STORES.map((name) => ({
      store: name,
      run: async ({ identity }: GooglePurgeContext) =>
        (await deps.store.purgeWrites(name, identity)) === 0
          ? ("purged" as const)
          : ("failed" as const),
    })),
    ...GOOGLE_LEDGER_PURGES.map(([name, table]) => ({
      store: name,
      run: async ({ identity }: GooglePurgeContext) => {
        if (!deps.ledger) return "purged" as const;
        const ledger = deps.ledger();
        try {
          return ledger.purge(table, identity) === 0 ? ("purged" as const) : ("failed" as const);
        } finally {
          ledger.close();
        }
      },
    })),
  ];
}

interface GoogleDisconnectPreview {
  credential: {
    state: "available" | "unavailable";
    reason: GoogleUnavailableReason | null;
    account: string | null;
    revocation: GoogleRevocationStatus | null;
  };
  chats: GoogleMarkedChat[];
  /** Chats an earlier disconnect retired whose cleanup has not finished; confirm continues each. */
  unfinished: GoogleUnfinishedChat[];
  /** What confirm empties, in order: the home's Google files, then each store. */
  purges: string[];
  unreachable: GoogleDisconnectUnreachable[];
}

interface GoogleDisconnectResult {
  /**
   * `complete`: revoked at Google (or nothing was left to revoke) and every
   * local step done. `revocation_failed`: every local step done, but the
   * grant may still stand at Google; `revocation.manualStep` says how to end
   * it. `partial`: a local step did not finish, the disconnect's record in
   * the Google home (`intent: "failed"`, #5571) included; preview and
   * confirm again.
   */
  status: "complete" | "revocation_failed" | "partial";
  account: string | null;
  revocation: GoogleHomeDisconnect["revocation"] & { manualStep: string | null };
  token: GoogleHomeDisconnect["token"];
  /**
   * Whether the disconnect is kept in the Google home (#5571): `kept`, so
   * Google stays closed after a restart until a connect completes; `failed`,
   * so only this process keeps it closed, and the token file's removal once
   * it restarts. `failed` makes the disconnect `partial`.
   */
  intent: GoogleHomeDisconnect["intent"];
  home: { removed: string[]; failed: { name: string; code: string }[] };
  stores: { store: string; outcome: "purged" | "failed" }[];
  /**
   * Gmail writes the fence cancelled after a request of theirs may have reached
   * Google that still ran when the purge began (#5756): whether Gmail made each
   * is unknown, and none keeps a `google_call` audit line, which would outlive
   * the purge. Content-free: a count.
   */
  unrecordedWrites: number;
  chats: {
    deleted: string[];
    /** Kept by the owner. Each still holds its Google data. */
    kept: { sessionId: string; holdsGoogleData: true }[];
    /**
     * Not deleted: the lifecycle refused, its cleanup has not finished
     * (`partial`, `unknown`, `pending`; the next confirm continues it), or the
     * chat was marked by a call the disconnect cancelled after the owner's
     * review (`unreviewed`; the next preview lists it).
     */
    failed: { sessionId: string; reason: string }[];
  };
  unreachable: GoogleDisconnectUnreachable[];
}

const ids = z.array(z.string().min(1).max(2048)).max(10_000);

export type GoogleDisconnectRefusal = "invalid" | "stale" | "busy";

interface GoogleDisconnectDeps {
  db: Database;
  store: Pick<GoogleDisconnectStore, "purge" | "marked" | "unfinished" | "started">;
  credential: Pick<GoogleCredential, "status" | "disconnect" | "keepDisconnect">;
  tools: Pick<GoogleToolsHost, "fence" | "purge">;
  /** The chat-deletion lifecycle; without one, no chat can be deleted and each is reported. */
  deletion?: Pick<ChatDeletion, "delete" | "resume">;
  /** The host's auth mode: the deletions confirm starts accept its Google owner, ambient included (#5553). Absent, the ordinary owner rule. */
  authMode?: AuthMode;
  /** Steps after the G1b stores' own (#5128). */
  steps?: readonly GooglePurgeStep[];
  report?: (message: string) => void;
}

const manualStep = `Remove brain-kit's access by hand at ${GOOGLE_MANUAL_REVOKE_URL}.`;

export function createGoogleDisconnect(deps: GoogleDisconnectDeps) {
  const steps: readonly GooglePurgeStep[] = [
    ...googleHostPurgeSteps(deps.store),
    ...(deps.steps ?? []),
  ];
  const tell = (message: string) => {
    try {
      deps.report?.(message);
    } catch {
      /* Dropped. */
    }
  };
  let running = false;

  return {
    async preview(): Promise<GoogleDisconnectPreview> {
      const status = await deps.credential.status();
      return {
        credential: {
          state: status.state,
          reason: status.reason,
          account: status.account?.email ?? null,
          revocation: status.revocation ?? null,
        },
        chats: deps.store.marked(),
        unfinished: deps.store.unfinished(),
        purges: ["google_home", ...steps.map((step) => step.store)],
        unreachable: [...GOOGLE_DISCONNECT_UNREACHABLE],
      };
    },

    /** Runs the owner's confirmed disconnect for `principalId`, who the caller established is the owner. */
    async confirm(
      principalId: string,
      raw: unknown,
    ): Promise<
      { ok: true; result: GoogleDisconnectResult } | { ok: false; refused: GoogleDisconnectRefusal }
    > {
      const parsed = z.strictObject({ reviewed: ids, keep: ids }).safeParse(raw);
      if (!parsed.success) return { ok: false, refused: "invalid" };
      const reviewed = new Set(parsed.data.reviewed),
        keep = new Set(parsed.data.keep);
      if ([...keep].some((sessionId) => !reviewed.has(sessionId)))
        return { ok: false, refused: "invalid" };
      // A chat marked since the preview was never offered to keep: nothing changes until the owner reviews it.
      if (deps.store.marked().some((chat) => !reviewed.has(chat.sessionId)))
        return { ok: false, refused: "stale" };
      if (running) return { ok: false, refused: "busy" };
      running = true;
      try {
        // Admission closes first (#5124), in the same step as the check above: no call starts from here, and every running
        // one is cancelled and waited for, so nothing can mark a chat or refill a store behind the purge.
        const fenced = deps.tools.fence();
        // Kept in the home in the same step (#5571): a restart while the cancelled calls end, or at any later step, keeps Google closed.
        try {
          deps.credential.keepDisconnect();
        } catch {
          /* The credential's own disconnect tries again, and its answer says. */
        }
        await fenced;
        // The earlier disconnects' unfinished deletions, read before this one starts its own.
        const unfinished = deps.store.unfinished();
        const home = await deps.credential.disconnect();
        let unrecordedWrites = 0;
        try {
          unrecordedWrites = deps.tools.purge()?.unrecordedWrites ?? 0;
        } catch (error) {
          tell(`Google disconnect could not clear the host's memory: ${String(error)}`);
        }
        if (unrecordedWrites > 0)
          tell(
            `Google disconnect began its purge while ${unrecordedWrites} cancelled Gmail write(s) that may have reached Google still ran: whether Gmail made them is unknown, and no audit line of theirs is kept.`,
          );
        const stores: GoogleDisconnectResult["stores"] = [];
        // The account whose confirmations go, as the training gate recorded them; unknown, every confirmation goes.
        const mailbox = home.account ? parseGoogleMailbox(home.account) : null;
        const account = mailbox?.ok ? mailbox.mailbox.address : null;
        // The account as the write path keys its stores (#5128); unknown, every row of each goes.
        const identity = home.account ? home.account.toLowerCase() : null;
        for (const step of steps) {
          let outcome: "purged" | "failed";
          try {
            outcome = await step.run({ keep: [...keep], account, identity });
          } catch {
            outcome = "failed";
          }
          stores.push({ store: step.store, outcome });
        }
        // Read again: a call the fence cancelled may have marked a chat the owner never reviewed. Its result was withheld,
        // so it is not deleted unreviewed; it is reported, and the next preview lists it.
        const marked = deps.store.marked();
        const deleted: string[] = [],
          failed: GoogleDisconnectResult["chats"]["failed"] = [],
          kept: GoogleDisconnectResult["chats"]["kept"] = [];
        for (const chat of marked) {
          if (keep.has(chat.sessionId)) {
            kept.push({ sessionId: chat.sessionId, holdsGoogleData: true });
            continue;
          }
          if (!reviewed.has(chat.sessionId)) {
            failed.push({ sessionId: chat.sessionId, reason: "unreviewed" });
            continue;
          }
          if (!deps.deletion) {
            failed.push({ sessionId: chat.sessionId, reason: "unsupported" });
            continue;
          }
          try {
            const resolved = resolveChat(deps.db, { sessionId: chat.sessionId });
            if ("refused" in resolved) {
              failed.push({ sessionId: chat.sessionId, reason: resolved.refused });
              continue;
            }
            const operationId = `${GOOGLE_DISCONNECT_OPERATION_PREFIX}${randomUUID()}`;
            // Recorded as this disconnect's own before it starts (#5571), or not started: a later disconnect continues only what it recorded.
            await deps.store.started(operationId, chat.sessionId);
            const answer = await deps.deletion.delete({
              operationId,
              principalId,
              target: { sessionId: chat.sessionId },
              expected: { backendId: resolved.backendId, generation: resolved.generation },
              ...(deps.authMode ? { googleDisconnect: { authMode: deps.authMode } } : {}),
            });
            if (answer.status === "refused")
              failed.push({ sessionId: chat.sessionId, reason: answer.reason });
            else if (answer.receipt.status === "removed") deleted.push(chat.sessionId);
            else failed.push({ sessionId: chat.sessionId, reason: answer.receipt.status });
          } catch {
            failed.push({ sessionId: chat.sessionId, reason: "deletion_failed" });
          }
        }
        // An earlier disconnect's deletion that did not finish continues under its own operation; it needs no new review.
        for (const chat of unfinished) {
          if (!deps.deletion) {
            failed.push({ sessionId: chat.sessionId, reason: chat.cleanup });
            continue;
          }
          try {
            const receipt = await deps.deletion.resume(chat.operationId);
            if (!receipt || receipt.status === "removed") deleted.push(chat.sessionId);
            else failed.push({ sessionId: chat.sessionId, reason: receipt.status });
          } catch {
            failed.push({ sessionId: chat.sessionId, reason: "deletion_failed" });
          }
        }
        // A disconnect that could not be kept in the home is not done: only this process keeps Google closed, until it restarts.
        const local =
          (home.token === "removed" || home.token === "absent") &&
          home.failed.length === 0 &&
          home.intent === "kept" &&
          stores.every((store) => store.outcome === "purged") &&
          failed.length === 0;
        const status: GoogleDisconnectResult["status"] = !local
          ? "partial"
          : home.revocation.state === "failed"
            ? "revocation_failed"
            : "complete";
        if (status !== "complete")
          tell(
            `Google disconnect ended ${status}: the grant at Google is ${home.revocation.state}, the token file is ${home.token}, ` +
              `the disconnect is ${home.intent} in the home, ${stores.filter((store) => store.outcome === "failed").length} store(s) and ${failed.length} chat(s) did not finish.`,
          );
        return {
          ok: true,
          result: {
            status,
            account: home.account,
            revocation: {
              ...home.revocation,
              manualStep: home.revocation.state === "failed" ? manualStep : null,
            },
            token: home.token,
            intent: home.intent,
            home: { removed: home.removed, failed: home.failed },
            stores,
            unrecordedWrites,
            chats: { deleted, kept, failed },
            unreachable: [...GOOGLE_DISCONNECT_UNREACHABLE],
          },
        };
      } finally {
        running = false;
      }
    },
  };
}
export type GoogleDisconnect = ReturnType<typeof createGoogleDisconnect>;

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
 *   Otherwise it revokes the grant at Google (unless a definite revocation
 *   already ended it), removes the token file and the rest of the home's
 *   Google files even when that revocation failed, forgets what the host holds
 *   in memory, empties each store in `GOOGLE_PURGE_STEPS` order, and deletes
 *   every marked chat the owner did not keep through the chat-deletion
 *   lifecycle. A kept chat is never rewritten: its own Google display data
 *   stays with it, and the answer says it still holds Google data.
 *
 * The marks (`google_chat_markers`, migration 109) are content-free: a chat
 * id and when its first Google result of either view arrived. The host tools
 * write one before any result returns (`marked`, `./host.ts`); chat deletion
 * removes it with the chat (`chat-store-cleanup.ts`).
 *
 * The purge is an ordered list of steps behind one function, so the write
 * stores (#5128) add their own steps without restructuring it. Each step
 * confirms its store by reading back that nothing it selects remains.
 */
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { GOOGLE_MANUAL_REVOKE_URL } from "@schlessera/brain-common/internal/google-token";
import { resolveChat } from "../ws/chat-lifecycle.js";
import type { ChatDeletion } from "../ws/chat-deletion.js";
import { GOOGLE_HOST_STORES, type GoogleDisconnectStore, type GoogleMarkedChat } from "./disconnect-store.js";
import type { GoogleCredential, GoogleHomeDisconnect, GoogleRevocationStatus, GoogleUnavailableReason } from "./credential.js";
import type { GoogleToolsHost } from "./host.js";

/** What disconnect cannot reach, in every preview and answer. */
export const GOOGLE_DISCONNECT_UNREACHABLE = ["provider_copies", "backups", "exports", "note_history"] as const;
type GoogleDisconnectUnreachable = typeof GOOGLE_DISCONNECT_UNREACHABLE[number];

/** What one purge step is given: the chats the owner keeps. */
interface GooglePurgeContext { keep: readonly string[] }
/** One store's purge: `purged` only when its read-back finds nothing it selects. */
interface GooglePurgeStep { store: string; run(context: GooglePurgeContext): Promise<"purged" | "failed"> }

/** The G1b host stores' steps, in order. */
function googleHostPurgeSteps(store: Pick<GoogleDisconnectStore, "purge">): GooglePurgeStep[] {
  return GOOGLE_HOST_STORES.map(name => ({
    store: name,
    run: async ({ keep }) => (await store.purge(name, [...keep])) === 0 ? "purged" : "failed",
  }));
}

interface GoogleDisconnectPreview {
  credential: { state: "available" | "unavailable"; reason: GoogleUnavailableReason | null; account: string | null; revocation: GoogleRevocationStatus | null };
  chats: GoogleMarkedChat[];
  /** What confirm empties, in order: the home's Google files, then each store. */
  purges: string[];
  unreachable: GoogleDisconnectUnreachable[];
}

interface GoogleDisconnectResult {
  /**
   * `complete`: revoked at Google (or nothing was left to revoke) and every
   * local step done. `revocation_failed`: every local step done, but the
   * grant may still stand at Google; `revocation.manualStep` says how to end
   * it. `partial`: a local step did not finish; preview and confirm again.
   */
  status: "complete" | "revocation_failed" | "partial";
  account: string | null;
  revocation: GoogleHomeDisconnect["revocation"] & { manualStep: string | null };
  token: GoogleHomeDisconnect["token"];
  home: { removed: string[]; failed: { name: string; code: string }[] };
  stores: { store: string; outcome: "purged" | "failed" }[];
  chats: {
    deleted: string[];
    /** Kept by the owner. Each still holds its Google data. */
    kept: { sessionId: string; holdsGoogleData: true }[];
    /** Not deleted: the lifecycle refused, or its cleanup has not finished (`partial`, `unknown`, `pending`). */
    failed: { sessionId: string; reason: string }[];
  };
  unreachable: GoogleDisconnectUnreachable[];
}

const ids = z.array(z.string().min(1).max(2048)).max(10_000);

export type GoogleDisconnectRefusal = "invalid" | "stale" | "busy";

interface GoogleDisconnectDeps {
  db: Database;
  store: Pick<GoogleDisconnectStore, "purge" | "marked">;
  credential: Pick<GoogleCredential, "status" | "disconnect">;
  tools: Pick<GoogleToolsHost, "purge">;
  /** The chat-deletion lifecycle; without one, no chat can be deleted and each is reported. */
  deletion?: Pick<ChatDeletion, "delete">;
  /** Steps after the G1b stores' own (#5128). */
  steps?: readonly GooglePurgeStep[];
  report?: (message: string) => void;
}

const manualStep = `Remove brain-kit's access by hand at ${GOOGLE_MANUAL_REVOKE_URL}.`;

export function createGoogleDisconnect(deps: GoogleDisconnectDeps) {
  const steps: readonly GooglePurgeStep[] = [...googleHostPurgeSteps(deps.store), ...(deps.steps ?? [])];
  const tell = (message: string) => { try { deps.report?.(message); } catch { /* Dropped. */ } };
  let running = false;

  return {
    async preview(): Promise<GoogleDisconnectPreview> {
      const status = await deps.credential.status();
      return {
        credential: { state: status.state, reason: status.reason, account: status.account?.email ?? null, revocation: status.revocation ?? null },
        chats: deps.store.marked(), purges: ["google_home", ...steps.map(step => step.store)], unreachable: [...GOOGLE_DISCONNECT_UNREACHABLE],
      };
    },

    /** Runs the owner's confirmed disconnect for `principalId`, who the caller established is the owner. */
    async confirm(principalId: string, raw: unknown): Promise<{ ok: true; result: GoogleDisconnectResult } | { ok: false; refused: GoogleDisconnectRefusal }> {
      const parsed = z.strictObject({ reviewed: ids, keep: ids }).safeParse(raw);
      if (!parsed.success) return { ok: false, refused: "invalid" };
      const reviewed = new Set(parsed.data.reviewed), keep = new Set(parsed.data.keep);
      if ([...keep].some(sessionId => !reviewed.has(sessionId))) return { ok: false, refused: "invalid" };
      // A chat marked since the preview was never offered to keep: nothing changes until the owner reviews it.
      if (deps.store.marked().some(chat => !reviewed.has(chat.sessionId))) return { ok: false, refused: "stale" };
      if (running) return { ok: false, refused: "busy" };
      running = true;
      try {
        // The credential first: once the token file is gone, no call can mark another chat.
        const home = await deps.credential.disconnect();
        try { deps.tools.purge(); } catch (error) { tell(`Google disconnect could not clear the host's memory: ${String(error)}`); }
        const stores: GoogleDisconnectResult["stores"] = [];
        for (const step of steps) {
          let outcome: "purged" | "failed";
          try { outcome = await step.run({ keep: [...keep] }); } catch { outcome = "failed"; }
          stores.push({ store: step.store, outcome });
        }
        // Read again: a call in flight when the token went may have marked a chat. The default is delete.
        const marked = deps.store.marked();
        const deleted: string[] = [], failed: GoogleDisconnectResult["chats"]["failed"] = [], kept: GoogleDisconnectResult["chats"]["kept"] = [];
        for (const chat of marked) {
          if (keep.has(chat.sessionId)) { kept.push({ sessionId: chat.sessionId, holdsGoogleData: true }); continue; }
          if (!deps.deletion) { failed.push({ sessionId: chat.sessionId, reason: "unsupported" }); continue; }
          try {
            const resolved = resolveChat(deps.db, { sessionId: chat.sessionId });
            if ("refused" in resolved) { failed.push({ sessionId: chat.sessionId, reason: resolved.refused }); continue; }
            const answer = await deps.deletion.delete({ operationId: `google-disconnect:${randomUUID()}`, principalId, target: { sessionId: chat.sessionId },
              expected: { backendId: resolved.backendId, generation: resolved.generation } });
            if (answer.status === "refused") failed.push({ sessionId: chat.sessionId, reason: answer.reason });
            else if (answer.receipt.status === "removed") deleted.push(chat.sessionId);
            else failed.push({ sessionId: chat.sessionId, reason: answer.receipt.status });
          } catch {
            failed.push({ sessionId: chat.sessionId, reason: "deletion_failed" });
          }
        }
        const local = (home.token === "removed" || home.token === "absent") && home.failed.length === 0
          && stores.every(store => store.outcome === "purged") && failed.length === 0;
        const status: GoogleDisconnectResult["status"] = !local ? "partial" : home.revocation.state === "failed" ? "revocation_failed" : "complete";
        if (status !== "complete") tell(`Google disconnect ended ${status}: the grant at Google is ${home.revocation.state}, the token file is ${home.token}, `
          + `${stores.filter(store => store.outcome === "failed").length} store(s) and ${failed.length} chat(s) did not finish.`);
        return { ok: true, result: {
          status, account: home.account,
          revocation: { ...home.revocation, manualStep: home.revocation.state === "failed" ? manualStep : null },
          token: home.token, home: { removed: home.removed, failed: home.failed }, stores,
          chats: { deleted, kept, failed }, unreachable: [...GOOGLE_DISCONNECT_UNREACHABLE],
        } };
      } finally {
        running = false;
      }
    },
  };
}
export type GoogleDisconnect = ReturnType<typeof createGoogleDisconnect>;

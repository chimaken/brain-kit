/** Concrete bridge over the same intake/store/resolver used by the UI. */
import type { Database } from "bun:sqlite";
import { readSnapshot } from "../db/write-worker.js";
import type { BackendBridge } from "@schlessera/brain-ui-sdk/server";
import {
  INBOX_ADD_INPUT_SCHEMA,
  INBOX_GET_INPUT_SCHEMA,
  INBOX_LIST_INPUT_SCHEMA,
  RESOLVE_ACTION_INPUT_SCHEMA,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { V1ResolutionEffect } from "@schlessera/brain-ui-sdk/protocol";
import { isUsablePrincipal, resolvePrincipal } from "../db/principals.js";
import type { InboxIntake, IntakeHolds } from "./intake.js";
import { AuthorityHeld } from "../brain/authority-hold.js";
import { createInboxStore } from "./store.js";
import { createInteractiveShares } from "./interactive-share.js";
import type { createInboxResolver } from "./resolve.js";

export interface InboxBridgeContext {
  principalId: string;
  /** Authenticated interactive arrival, or the durable thread selected by the server. */
  origin: "interactive" | { threadId: string };
  turnId: string;
  isCurrent: () => boolean;
  sessionId: () => string | undefined;
  membership: "interactive" | "voice" | "restricted";
  /** Canonical read names selected from the backend's exact autonomous roster. */
  allowedReads?: readonly ("inbox_list" | "inbox_get")[];
  /**
   * The origin thread's provider admission (#2741): throws unless it still
   * holds. Run in each read's transaction before any payload is built.
   */
  qualifyOrigin?: () => void;
  /**
   * The turn's admitted protection set (#2876): `inbox_add` staging and its
   * compensation refuse a protected target, as the turn's application does.
   */
  protectedPaths?: readonly string[];
  workspaceReadOnly?: boolean;
  /**
   * The turn's write boundary (#2869): a journal observation or a scope pause
   * that begins during an `inbox_add` holds its writes rather than revoking it.
   */
  holds?: IntakeHolds;
  /**
   * Checks again, before each `inbox_add` write, what the turn admitted the
   * call under, such as its provider masks; throws to refuse.
   */
  requalify?: () => void;
  /** Server-held exact approval only. V1 never creates a discuss binding. */
  approvedAction?: {
    sessionId: string;
    itemId: string;
    optionId: string;
    expectedVersion: number;
    effect: V1ResolutionEffect;
  };
}
export function createInboxBridgeTools(
  db: Database,
  intake: InboxIntake,
  resolver: ReturnType<typeof createInboxResolver>,
  brainRoot?: string,
) {
  const store = createInboxStore(db);
  const shares = brainRoot ? createInteractiveShares(db, brainRoot) : undefined;
  return {
    shares,
    forTurn(
      context: InboxBridgeContext,
    ): Pick<BackendBridge, "inboxList" | "inboxGet" | "inboxAdd" | "resolveAction"> {
      const { principalId, turnId, isCurrent, sessionId, membership } = context;
      const threadId = context.origin === "interactive" ? undefined : context.origin.threadId;
      // A caller cannot mutate an approved effect after this bridge is constructed.
      const approved = context.approvedAction ? structuredClone(context.approvedAction) : undefined;
      /** `write` marks an `inbox_add` write's check: a hold, not revocation, reports `AuthorityHeld` so intake waits it out. */
      function authorize(write = false) {
        const principal = resolvePrincipal(db, principalId);
        if (!isCurrent() || !principal || !isUsablePrincipal(principal, Date.now())) {
          if (
            write &&
            principal &&
            isUsablePrincipal(principal, Date.now()) &&
            context.holds?.hold.active()
          )
            throw new AuthorityHeld();
          throw new Error("Inbox principal or turn is no longer authorized");
        }
        if (threadId && store.getThread(threadId)?.status !== "open")
          throw new Error("Inbox origin thread is unavailable");
        if (write) context.requalify?.();
        return principal;
      }
      const reads = [...(context.allowedReads ?? [])];
      function authorizeRead(name: "inbox_list" | "inbox_get") {
        authorize();
        if (membership === "restricted" && !reads.includes(name))
          throw new Error("Inbox read is outside the exact restricted roster");
        context.qualifyOrigin?.();
      }
      function scope(requested?: string): string | undefined {
        if (threadId && requested && requested !== threadId)
          throw new Error("Inbox read is outside this turn's scope");
        return threadId ?? requested;
      }
      return {
        inboxList: async (input) => {
          const parsed = INBOX_LIST_INPUT_SCHEMA.parse(input);
          return readSnapshot(db, () => {
            authorizeRead("inbox_list");
            const scoped = scope(parsed.threadId),
              snapshot = store.snapshot();
            const items = store
              .orderedItems()
              .map((row) => row.item)
              .filter((item) => item.queue === parsed.view && (!scoped || item.threadId === scoped))
              .slice(0, parsed.limit);
            return {
              items,
              threads: snapshot.threads.filter((thread) =>
                items.some((item) => item.threadId === thread.id),
              ),
            };
          });
        },
        inboxGet: async (input) => {
          const parsed = INBOX_GET_INPUT_SCHEMA.parse(input);
          return readSnapshot(db, () => {
            authorizeRead("inbox_get");
            const item = store.getItem(parsed.itemId);
            if (!item) throw new Error("Inbox item is unavailable");
            scope(item.threadId);
            const thread = store.getThread(item.threadId);
            if (!thread) throw new Error("Inbox thread is unavailable");
            return { item, thread };
          });
        },
        inboxAdd: async (input) => {
          const parsed = INBOX_ADD_INPUT_SCHEMA.parse(input),
            principal = authorize();
          if (threadId && store.getThread(threadId)?.trustClass !== "trusted")
            throw new Error("inbox_add requires a trusted origin");
          if (membership !== "interactive")
            throw new Error("inbox_add is outside this turn's membership");
          // Reuse compensated, principal-checked intake; never accept a model
          // source/trust field. The turn is this bridge's own: its host lineage
          // alone decides what the item can qualify for (#2816).
          const result = await intake.conversation(
            { text: parsed.text, files: [] },
            `bridge:${principalId}:${turnId}:${parsed.idempotencyKey}`,
            principal,
            turnId,
            () => {
              authorize(true);
              return true;
            },
            context.protectedPaths,
            context.holds,
            context.workspaceReadOnly,
          );
          return { created: result.created, threadId: result.threadId, itemId: result.itemId };
        },
        resolveAction: async (input) => {
          const parsed = RESOLVE_ACTION_INPUT_SCHEMA.parse(input);
          authorize();
          if (membership !== "interactive")
            throw new Error("resolve_action is outside this turn's membership");
          if (
            !approved ||
            sessionId() !== approved.sessionId ||
            parsed.sessionId !== approved.sessionId ||
            parsed.itemId !== approved.itemId ||
            parsed.optionId !== approved.optionId ||
            parsed.expectedVersion !== approved.expectedVersion
          )
            throw new Error(
              "No matching approved session/Action binding; discuss is unavailable in v1",
            );
          const request = {
            type: "inbox_resolve" as const,
            itemId: parsed.itemId,
            optionId: parsed.optionId,
          };
          {
            const { effect, action } = resolver.inspect(principalId, request);
            scope(action.threadId);
            if (JSON.stringify(effect) !== JSON.stringify(approved.effect))
              throw new Error("Action effect no longer matches the exact approved binding");
            return resolver.resolveAsync(principalId, request, parsed.expectedVersion);
          }
        },
      };
    },
  };
}

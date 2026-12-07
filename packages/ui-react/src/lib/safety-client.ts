import type { ClientMessage, ServerMessage, SafetyTarget } from "@schlessera/brain-ui-sdk/protocol";
import { safetySessionKeySchema } from "@schlessera/brain-ui-sdk/schemas";
import type { BrainUiServices } from "../root.js";
/** One selected read subscription per socket. All reconnects start a fresh snapshot. */
export function createSafetyClient(
  root: BrainUiServices,
  send: (message: ClientMessage) => boolean,
) {
  let target: SafetyTarget | null = null,
    requestId: string | null = null,
    disposed = false,
    awaitingPage = false,
    capacityRecoveryUsed = false;
  const store = root.stores.safety;
  let connected = false,
    admissions = false,
    nonDelivery = false,
    attribution = false;
  function disconnected(): void {
    connected = false;
    requestId = null;
    awaitingPage = true;
    store.getState().disconnected();
  }
  function sendRead(message: ClientMessage): void {
    if (!send(message)) disconnected();
  }
  function read(next: SafetyTarget): void {
    if (disposed || !connected || !store.getState().supported) return;
    target = next;
    requestId = crypto.randomUUID();
    awaitingPage = true;
    store.getState().begin(requestId);
    send({ type: "safety_unsubscribe", version: 1 });
    sendRead({
      type: "safety_read",
      version: 1,
      requestId,
      target,
      ...(store.getState().entryCorrelation ? { includeEntries: true as const } : {}),
      ...(admissions ? { includeAdmissions: true as const } : {}),
      ...(nonDelivery ? { includeNonDelivery: true as const } : {}),
      ...(attribution ? { includeAttribution: true as const } : {}),
    });
  }
  function selected(): void {
    if (!connected) return;
    capacityRecoveryUsed = false;
    const id = root.stores.chat.getState().activeSessionId;
    // Host-only voice histories and older persisted keys are chat selections.
    // Validate against the shared wire schema before starting a safety read.
    if (
      id &&
      safetySessionKeySchema.safeParse({
        sessionId: id,
        historyOwnerId: "0",
        historyGeneration: "0",
      }).success
    )
      read({ sessionId: id });
    else {
      target = null;
      requestId = null;
      awaitingPage = false;
      store.getState().unavailable("unavailable");
      if (store.getState().supported) send({ type: "safety_unsubscribe", version: 1 });
    }
  }
  const detach = root.stores.chat.subscribe((state, previous) => {
    if (state.activeSessionId === previous.activeSessionId) return;
    if (!connected && target && store.getState().reason === "disconnected") {
      target = null;
      store.getState().unavailable("disconnected");
    } else selected();
  });
  const detachRefresh = store.subscribe((state, previous) => {
    if (state.refreshTick !== previous.refreshTick) selected();
  });
  return {
    frame(msg: ServerMessage): boolean {
      if (disposed) return false;
      if (msg.type === "server_hello") {
        connected = true;
        nonDelivery = msg.capabilities?.sessionSafetyNonDelivery === true;
        // The host decides attribution (#4513); the client never infers it.
        attribution = msg.capabilities?.sessionSafetyAttribution === true;
        admissions = msg.capabilities?.sessionSafetyAdmissionEvidence === true;
        const future =
          msg.capabilities?.sessionSafetyFutureRules === true &&
          msg.safetyCapabilities?.review === true;
        const capabilities = msg.safetyCapabilities
          ? { ...msg.safetyCapabilities, originRules: future, recipientRules: future }
          : null;
        requestId = null;
        store
          .getState()
          .reset(
            msg.capabilities?.sessionSafetyHistory === true &&
              msg.safetyCapabilities?.read === true,
            capabilities,
            msg.capabilities?.sessionSafetyEntryCorrelation === true,
            msg.principalKey ? `host:${msg.principalKey}` : `unbound:${crypto.randomUUID()}`,
          );
        selected();
        return false;
      }
      if (msg.type === "chat_retired") {
        store.getState().retire(msg.sessionId, msg.historyOwnerIds);
        if (target && "sessionId" in target && target.sessionId === msg.sessionId) {
          requestId = null;
          target = null;
          store.getState().unavailable("retired");
        }
        return false;
      }
      if (msg.type === "safety_history") {
        if (msg.requestId !== requestId || !target || !awaitingPage) return true;
        if (msg.page.cursor !== store.getState().nextCursor) return true;
        if (!store.getState().page(msg.requestId, msg.page)) {
          read(target);
          return true;
        }
        if (msg.page.nextCursor)
          sendRead({
            type: "safety_read",
            version: 1,
            requestId: msg.requestId,
            target,
            cursor: msg.page.nextCursor,
            ...(store.getState().entryCorrelation ? { includeEntries: true as const } : {}),
            ...(admissions ? { includeAdmissions: true as const } : {}),
            ...(nonDelivery ? { includeNonDelivery: true as const } : {}),
            ...(attribution ? { includeAttribution: true as const } : {}),
          });
        else {
          awaitingPage = false;
          sendRead({
            type: "safety_subscribe",
            version: 1,
            requestId: msg.requestId,
            identity: msg.page.identity,
            afterRevision: msg.page.highWater,
            snapshotId: msg.page.snapshotId,
          });
        }
        return true;
      }
      if (msg.type === "safety_update") {
        // A previous subscription may still have frames in flight. The new
        // snapshot's final subscription replays everything after its watermark.
        if (awaitingPage) return true;
        if (JSON.stringify(store.getState().identity) !== JSON.stringify(msg.update.identity))
          return true;
        const revision = store.getState().revision;
        if (!store.getState().update(msg.update)) {
          if (target) read(target);
        } else if (BigInt(msg.update.toRevision) > BigInt(revision)) capacityRecoveryUsed = false;
        return true;
      }
      if (msg.type === "safety_unavailable") {
        if (msg.requestId && msg.requestId !== requestId) return true;
        const resync = ["gap", "expired", "generation_changed"].includes(msg.reason);
        // Uncorrelated loss notices may belong to the replaced subscription.
        // A refusal of the active read must carry that read's request ID.
        if (awaitingPage && !msg.requestId && (resync || msg.reason === "capacity")) return true;
        // Lost subscriptions need a fresh snapshot; never replay a mutation.
        // The wire does not distinguish a dropped delta from a refused subscribe.
        // Allow one capacity resnapshot until live progress or explicit refresh;
        // completing pages alone cannot prove the subscription was accepted.
        const again =
          target &&
          (resync || (msg.reason === "capacity" && !awaitingPage && !capacityRecoveryUsed));
        if (msg.reason === "capacity") capacityRecoveryUsed = true;
        store.getState().unavailable(msg.reason);
        requestId = null;
        if (again && target) read(target);
        return true;
      }
      return false;
    },
    refresh(): void {
      selected();
    },
    disconnected,
    dispose(): void {
      disposed = true;
      requestId = null;
      detach();
      detachRefresh();
      store.getState().reset();
    },
  };
}

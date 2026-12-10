import { useCallback, useMemo, useSyncExternalStore } from "react";
import { createStore } from "zustand/vanilla";
import type {
  StorageGuidanceResponse,
  StorageHistoryResponse,
  StorageSnapshot,
} from "@schlessera/brain-ui-sdk/protocol";
import type { BrainUiRoot } from "../../../root.js";
import { ApiRequestError } from "../../../lib/api-client.js";
import { storageApi } from "../../../lib/storage-api.js";
import { latestInventory } from "./storage-volumes.js";
import { readStorageTimeline, type StorageTimeline } from "./storage-timeline.js";
interface EvidenceState {
  epoch: number;
  guidance: StorageGuidanceResponse | null;
  /** The device clock when `guidance` arrived, so the pane's clock follows the evidence. */
  guidanceReceivedAt: number | null;
  history: StorageHistoryResponse | null;
  /**
   * The device clock when `history` arrived (#5482), so its ages read against
   * a clock no older than the data, whatever a view's own tick says.
   */
  historyReceivedAt: number | null;
  /**
   * The events timeline (#4541), read with history and continued with
   * `since`. `null` until a page is read; an older host's 404 or any failure
   * keeps what was read, so the chart falls back to its own markers.
   */
  timeline: StorageTimeline | null;
  /**
   * The newest inventory snapshot, read with the guidance so a volume's name
   * (#4537 D7) joins the same roots everywhere. `null` when unread or refused;
   * names then fall back to "Unidentified volume", never a guess.
   */
  inventory: StorageSnapshot | null;
  error: "unavailable" | "forbidden" | null;
  /** The last history read settled without a usable history: unavailable, not loading. */
  historyError: boolean;
  loading: boolean;
}
const empty = (epoch: number): EvidenceState => ({
  epoch,
  guidance: null,
  guidanceReceivedAt: null,
  history: null,
  historyReceivedAt: null,
  timeline: null,
  inventory: null,
  error: null,
  historyError: false,
  loading: false,
});
/** One read coordinator per mounted root. It retains no account data in browser storage. */
function createEvidence(root: BrainUiRoot) {
  const api = storageApi(root),
    state = createStore<EvidenceState>(() => empty(root.authLock.epoch()));
  let users = 0,
    histories = 0,
    generation = 0;
  let controller: AbortController | null = null,
    active: Promise<void> | null = null,
    // One read queued behind the active one: a refresh asked for while a read
    // is in flight may follow what that read predates (a finished measurement,
    // a refocus after the owner's access changed), so it is not answered by it.
    again: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null,
    unwatch: (() => void) | null = null,
    disconnect: (() => void) | null = null;
  function clear() {
    generation++;
    controller?.abort();
    controller = null;
    active = null;
    again = null;
    state.setState(empty(root.authLock.epoch()), true);
  }
  function refresh(): Promise<void> {
    if (!users || root.authLock.state.getState().phase !== "active") return Promise.resolve();
    if (active) {
      if (!again) {
        // A clear() between now and then drops the queued read.
        const next = () => {
          if (again !== queued) return;
          again = null;
          return refresh();
        };
        const queued: Promise<void> = active.then(next, next);
        again = queued;
      }
      return again;
    }
    const request = new AbortController(),
      epoch = root.authLock.epoch(),
      account = root.stores.connection.getState().accountKey,
      owner = ++generation,
      withHistory = histories > 0;
    controller = request;
    const deadline = setTimeout(() => request.abort(), 10_000);
    state.setState({ loading: true, epoch });
    const guidanceRead = api.guidance(request.signal);
    // Inventory names the volumes; it is read only when there is pressure to name.
    const inventoryRead = guidanceRead.then((value) =>
      Array.isArray(value?.capacities) && value.capacities.length
        ? api.status(request.signal)
        : null,
    );
    active = Promise.allSettled([
      guidanceRead,
      withHistory ? api.history(request.signal) : Promise.resolve(null),
      inventoryRead,
      withHistory
        ? readStorageTimeline(
            (since) => api.events(since, request.signal),
            state.getState().timeline,
          )
        : Promise.resolve(null),
    ])
      .then(([guidance, history, status, timeline]) => {
        if (
          owner !== generation ||
          account !== root.stores.connection.getState().accountKey ||
          epoch !== root.authLock.epoch() ||
          root.authLock.state.getState().phase !== "active"
        )
          return;
        // Every read in the batch is owner-scoped: a refusal of any of them,
        // including the inventory read after accepted guidance and the events
        // timeline, clears it all.
        const denied = [guidance, history, status, timeline].some(
          (value) =>
            value.status === "rejected" &&
            value.reason instanceof ApiRequestError &&
            [401, 403].includes(value.reason.status),
        );
        if (denied) {
          state.setState({ ...empty(epoch), error: "forbidden" }, true);
          return;
        }
        if (
          guidance.status === "fulfilled" &&
          guidance.value.version === 1 &&
          Array.isArray(guidance.value.capacities)
        )
          state.setState({
            guidance: guidance.value,
            guidanceReceivedAt: Date.now(),
            inventory:
              status.status === "fulfilled" && status.value?.version === 1
                ? latestInventory(status.value)
                : null,
            error: null,
          });
        else state.setState({ error: "unavailable" });
        if (withHistory) {
          const usable =
            history.status === "fulfilled" &&
            history.value?.version === 1 &&
            Array.isArray(history.value.observations);
          state.setState({
            history: usable ? history.value : null,
            historyReceivedAt: usable ? Date.now() : null,
            historyError: !usable,
            // A missing or failed timeline is not an error: the chart keeps its own markers.
            ...(timeline.status === "fulfilled" && timeline.value
              ? { timeline: timeline.value }
              : {}),
          });
        }
      })
      .finally(() => {
        clearTimeout(deadline);
        if (owner !== generation) return;
        controller = null;
        active = null;
        state.setState({ loading: false });
        // The pane may have subscribed while an indicator-only read was in
        // flight; a queued read already covers it.
        if (!again && !withHistory && histories && state.getState().error === null) void refresh();
      });
    return active;
  }
  function foreground() {
    if (document.visibilityState !== "hidden") void refresh();
  }
  return {
    state,
    refresh,
    subscribe(listener: () => void, history: boolean) {
      const stop = state.subscribe(listener);
      users++;
      if (history) histories++;
      if (users === 1) {
        if (state.getState().epoch !== root.authLock.epoch()) clear();
        unwatch = root.authLock.state.subscribe(() => {
          clear();
          if (root.authLock.state.getState().phase === "active") void refresh();
        });
        disconnect = root.stores.connection.subscribe((next, previous) => {
          if (next.accountKey !== previous.accountKey) {
            clear();
            void refresh();
          }
        });
        // This only refreshes server evidence. There is no browser warning or reminder policy.
        timer = setInterval(foreground, 60_000);
        window.addEventListener("focus", foreground);
        document.addEventListener("visibilitychange", foreground);
      }
      void refresh();
      return () => {
        stop();
        users--;
        if (history) histories--;
        if (!users) {
          clear();
          if (timer) clearInterval(timer);
          timer = null;
          unwatch?.();
          unwatch = null;
          disconnect?.();
          disconnect = null;
          window.removeEventListener("focus", foreground);
          document.removeEventListener("visibilitychange", foreground);
        }
      };
    },
  };
}
const evidence = new WeakMap<BrainUiRoot, ReturnType<typeof createEvidence>>();
export function useStorageGuidance(root: BrainUiRoot, history = false, enabled = true) {
  const shared = useMemo(() => {
    let value = evidence.get(root);
    if (!value) {
      value = createEvidence(root);
      evidence.set(root, value);
    }
    return value;
  }, [root]);
  const auth = useSyncExternalStore(
    root.authLock.state.subscribe,
    () => `${root.authLock.epoch()}:${root.authLock.state.getState().phase}`,
    () => `${root.authLock.epoch()}:${root.authLock.state.getState().phase}`,
  );
  const subscribe = useCallback(
    (listener: () => void) => (enabled ? shared.subscribe(listener, history) : () => {}),
    [shared, history, enabled],
  );
  const value = useSyncExternalStore(subscribe, shared.state.getState, shared.state.getState);
  const visible = auth === `${value.epoch}:active`;
  return {
    ...(visible ? value : empty(root.authLock.epoch())),
    refresh: shared.refresh,
  };
}

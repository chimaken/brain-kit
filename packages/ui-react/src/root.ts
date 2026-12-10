import { browserRequest, type ProgressRequestInit } from "./lib/upload-request.js";
import { createToolRendererRegistry } from "@schlessera/brain-ui-sdk/internal/client";
import {
  createAsrClientRegistry,
  type AsrClientRegistry,
  type ToolRendererRegistry,
} from "@schlessera/brain-ui-sdk/client";
import { createBrainUiConfig, type BrainUiConfig } from "./config.js";
import { createBrainApi, type BrainApi } from "./lib/api-client.js";
import { apiBaseFor, getBackendUrlFor, getWsUrlFor } from "./lib/backend.js";
import { createBrainStores, type BrainStores } from "./stores/create-stores.js";
import {
  createWebSocketClient,
  dropConnectionContext,
  restoreConnectionContext,
} from "./connection.js";
import {
  createIndexedDbAnswerStorage,
  createMemoryAnswerStorage,
  type AnswerStorage,
} from "./lib/answer-delivery/storage.js";
import { createBrowserTabCoordinator, type TabCoordinator } from "./lib/answer-delivery/tabs.js";
import { disposeFiles, subscribeAllFiles, uploadingNames } from "./lib/draft-files.js";
import {
  disposeTracks,
  tracksFor,
  subscribeAllTracks,
  trackKey,
  trackRefs,
  stagedTrackViews,
} from "./lib/draft-tracks.js";
import { registerBuiltInUpdateHolds } from "./lib/update-holds.js";
import type { LocalCaptureSink } from "./voice/local-capture.js";
import { createLocalPartitions, type LocalPartitions } from "./lib/local-partitions.js";
import { createRecordingStore, type RecordingStore } from "./lib/recordings.js";
import { createAuthLock, watchSignIn } from "./lib/auth-lock.js";
import { createLocalWork, type LocalWork } from "./lib/local-work.js";
import { createLocalWorkFlow } from "./lib/local-work-flow.js";
import { shareNotificationZoneReports } from "./lib/push-registration.js";
import { VPN_CHECK_PATH } from "./lib/vpn-check.js";
import { registerBuiltinContentRenderers } from "./content-renderers/index.js";

/** One IndexedDB database per app origin holds every root's and every account's partitions (#1014). */
const LOCAL_PARTITIONS_DB = "brain-ui-local";

/** Recording on the device while the host is unreachable (#1012). */
export interface LocalCaptureOptions {
  /** @internal Use the root recording store with preflight before permission. */
  durable?: boolean;
  /** A sink for one recording; called once per tap that starts one. */
  sink: () => LocalCaptureSink;
  /** MediaRecorder's chunk interval. A tuning default, never shown. */
  timesliceMs?: number;
}

export interface BrainUiRootOptions {
  config?: Partial<BrainUiConfig>;
  api?: BrainApi;
  request?: (url: string, init?: ProgressRequestInit) => Promise<Response>;
  /** Stable, distinct prefix per embedder. Omit for an ephemeral isolated root. */
  storagePrefix?: string;
  /** null disables persistence (SSR, stories, tests). */
  storage?: Storage | null;
  /**
   * @internal Where submitted ask answers wait (#910). Defaults to IndexedDB
   * under the storage prefix; to memory when `storage` is null; to none when
   * the page has no IndexedDB, so answers cannot be queued and say so.
   */
  answerStorage?: AnswerStorage | null;
  /** @internal Cross-tab coordination for the answer queue. */
  answerTabs?: TabCoordinator | null;
  /**
   * Turns on "Record on this device". `true` uses this root's durable store
   * (requires persistence and a stable storagePrefix); `{ sink }` supplies
   * a caller-owned sink. Off when omitted.
   */
  localCapture?: LocalCaptureOptions | true | null;
}

/** Dependencies the connection closes over; none are resolved from React. */
export interface BrainUiServices {
  config: BrainUiConfig;
  api: BrainApi;
  request: (url: string, init?: ProgressRequestInit) => Promise<Response>;
  /** @internal The full store state; shells use the exported store hooks (#1053). */
  stores: BrainStores;
  renderers: ToolRendererRegistry;
  asr: AsrClientRegistry;
  apiBase: () => string;
  backendUrl: (path: string) => string;
  wsUrl: () => string;
  /** Mounted connectivity poller for this root, if any. */
  recheckVpn: () => void;
  /** Answer-queue dependencies, resolved once for this root. */
  answerStorage: AnswerStorage | null;
  answerTabs: TabCoordinator | null;
  /** Local recording, or null when this root does not offer it. */
  localCapture: LocalCaptureOptions | null;
  /**
   * @internal Device-local partitions (#1014), one per account plus
   * `unassigned`. Null for a root without persistence: an ephemeral one, or
   * a page without IndexedDB.
   */
  partitions: LocalPartitions | null;
  /** Device-local audio on this root; null when persistence is disabled. */
  recordings: RecordingStore | null;
  /** @internal Concrete unassigned capture store, owned and disposed by this root. */
  unassignedRecordings: RecordingStore | null;
  /** @internal The work context kept in the signed-in account's partition (#1014). */
  localWork: LocalWork | null;
  /** @internal Ordered stop, snapshot, lock and same-account restore. */
  authLock: ReturnType<typeof createAuthLock>;
  /** @internal Explicit association and sign-out lifecycle. */
  localWorkFlow: ReturnType<typeof createLocalWorkFlow>;
  registerVpnRecheck: (callback: () => void) => () => void;
}

export interface BrainUiRoot extends BrainUiServices {
  connection: ReturnType<typeof createWebSocketClient>;
  /** Submitted ask answers, from Submit to the host's receipt (#910). */
  answers: ReturnType<typeof createWebSocketClient>["answers"];
  dispose: () => void;
}

/** Construct isolated state without opening a socket or starting a poller. */
export function createBrainUiRoot(options: BrainUiRootOptions = {}): BrainUiRoot {
  return createRoot(options, createBrainUiConfig(options.config));
}

/** @internal The default application supplies its existing mutable config. */
export function createRoot(
  options: BrainUiRootOptions,
  config: BrainUiConfig,
  renderers = createToolRendererRegistry(),
  asr = createAsrClientRegistry(),
): BrainUiRoot {
  registerBuiltinContentRenderers();
  const transport = options.request ?? browserRequest;
  let authLock: ReturnType<typeof createAuthLock> | undefined;
  const request = async (url: string, init?: ProgressRequestInit): Promise<Response> => {
    const path = new URL(url, "http://localhost").pathname;
    const authRoute =
      /\/api\/auth\/(?:login|logout|methods|passkey\/login-(?:options|verify))$/.test(path);
    const epoch = authLock?.epoch();
    const phase = authLock?.state.getState().phase;
    if (
      !authRoute &&
      phase &&
      phase !== "active" &&
      phase !== "restoring" &&
      path !== VPN_CHECK_PATH
    )
      throw new DOMException("Sign in again", "AbortError");
    const response = await transport(url, init);
    if (!authRoute && epoch !== authLock?.epoch())
      throw new DOMException("Account context changed", "AbortError");
    // The poller first checks whether a newer socket made its probe stale.
    if (!authRoute && path !== VPN_CHECK_PATH && response.status === 401) await authLock?.expire();
    // A body can still be decoding when auth is lost. Refuse that old
    // account payload before an async store callback can publish it.
    const responseEpoch = authLock?.epoch();
    return new Proxy(response, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        if (["json", "text", "blob", "arrayBuffer", "formData"].includes(String(property)))
          return async (...args: unknown[]) => {
            const result = await value.apply(target, args);
            if (!authRoute && responseEpoch !== authLock?.epoch())
              throw new DOMException("Account context changed", "AbortError");
            return result;
          };
        return value.bind(target);
      },
    });
  };
  const apiBase = () => apiBaseFor(config);
  // Injected clients (including the legacy default application API) have
  // their own transports. Apply the same lifetime guard at their boundary.
  const api = options.api
    ? new Proxy(options.api, {
        get(target, property) {
          const value = Reflect.get(target, property);
          if (typeof value !== "function") return value;
          return async (...args: unknown[]) => {
            const recovery = property === "sessionRecovery";
            const unavailable = { ok: false as const, reason: "host_unreachable" as const };
            const auth = [
              "login",
              "logout",
              "authMethods",
              "passkeyLoginOptions",
              "passkeyLoginVerify",
            ].includes(String(property));
            const epoch = authLock?.epoch();
            const phase = authLock?.state.getState().phase;
            if (!auth && phase && phase !== "active" && phase !== "restoring") {
              if (recovery) return unavailable;
              throw new DOMException("Sign in again", "AbortError");
            }
            try {
              const result = await value.apply(target, args);
              if (!auth && epoch !== authLock?.epoch()) {
                if (recovery) return unavailable;
                throw new DOMException("Account context changed", "AbortError");
              }
              if (
                property === "sessionRecovery" &&
                result?.ok === false &&
                result.reason === "unauthorized"
              )
                await authLock?.expire();
              return result;
            } catch (error) {
              if (!auth && epoch !== authLock?.epoch()) {
                if (recovery) return unavailable;
                throw new DOMException("Account context changed", "AbortError");
              }
              // A reason that throws as it is examined is not a 401 this guard can
              // recognise. It reaches the caller as it is (#5425).
              let unauthorized = false;
              try {
                unauthorized =
                  !auth &&
                  error instanceof Error &&
                  error.name === "ApiRequestError" &&
                  "status" in error &&
                  error.status === 401;
              } catch {
                /* passed on below */
              }
              if (unauthorized) {
                await authLock?.expire();
                if (recovery) return { ok: false, reason: "unauthorized" };
              }
              if (recovery) return unavailable;
              throw error;
            }
          };
        },
      })
    : createBrainApi(apiBase, request);
  if (options.api) shareNotificationZoneReports(api, options.api);
  const prefix = options.storagePrefix ?? `brain-ui:${crypto.randomUUID()}`;
  const stores = createBrainStores({
    api,
    apiBase,
    request,
    storage: () =>
      options.storage !== undefined
        ? options.storage
        : typeof localStorage === "undefined"
          ? null
          : localStorage,
    storageKey: (key) => (prefix ? `${prefix}:${key}` : key),
    // Only called once the root is built, so the auth lock is there.
    watchSignIn: () => watchSignIn(authLock!),
  });
  // A roster change invalidates known old ratios and dismissal even while
  // their conversation/page is not visible. The persisted preference carries
  // only the identity/time needed to reconcile a dismissal before history loads.
  const reconcileStateRoom = () => {
    const chat = stores.chat.getState(),
      backends = stores.provider.getState().backends;
    for (const id of new Set([
      ...Object.keys(chat.stateRooms),
      ...Object.keys(chat.stateRoomPreferences),
    ])) {
      const room = chat.stateRooms[id]?.observation,
        preference = chat.stateRoomPreferences[id];
      const backendId = chat.backendIds[id] ?? preference?.backendId;
      const current = backendId ? backends[backendId]?.stateRoomAllowance : undefined;
      const allowance = room?.allowanceBytes ?? preference?.dismissedAllowance;
      const measuredAt = room?.observedAt ?? preference?.measuredAt;
      if (
        current &&
        allowance !== undefined &&
        measuredAt !== undefined &&
        current.observedAt >= measuredAt &&
        current.bytes !== allowance
      )
        chat.invalidateStateRoom(id, measuredAt);
    }
  };
  const stopStateRoomRoster = stores.provider.subscribe((next, prior) => {
    if (next.backends !== prior.backends) reconcileStateRoom();
  });
  const stopStateRoomHistory = stores.chat.subscribe((next, prior) => {
    if (next.stateRooms !== prior.stateRooms || next.backendIds !== prior.backendIds)
      reconcileStateRoom();
  });
  const stopContentRendererScope = stores.connection.subscribe((next, prior) => {
    if (
      next.accountKey !== prior.accountKey ||
      next.socketOpens !== prior.socketOpens ||
      (next.vpnStatus !== prior.vpnStatus &&
        (next.vpnStatus === "unauthorized" || next.vpnStatus === "forbidden"))
    ) {
      stores.contentRenderers.getState().reset();
      if (next.vpnStatus === "connected") void stores.contentRenderers.getState().load();
    }
  });
  let vpnRecheck: (() => void) | null = null;
  // A root built without persistence (stories, tests, SSR) keeps submitted
  // answers in memory: receipts and live-page recovery still work, a reload
  // does not survive. A real page whose IndexedDB is missing gets no store
  // at all, and its cards say an answer cannot be saved, rather than
  // promising a durability they lack.
  const persistent = options.storage !== null && typeof indexedDB !== "undefined";
  const answerStorage =
    options.answerStorage !== undefined
      ? options.answerStorage
      : options.storage === null
        ? createMemoryAnswerStorage()
        : persistent
          ? createIndexedDbAnswerStorage(`${prefix}:answers`)
          : null;
  const answerTabs =
    options.answerTabs !== undefined
      ? options.answerTabs
      : persistent
        ? createBrowserTabCoordinator(`${prefix}:answers`)
        : null;
  // The work context needs a root that is the same one after a reload: an
  // ephemeral root (no prefix given) would only leave records nothing reads.
  // A page without IndexedDB still gets one: its writes fail, and say so.
  const partitions =
    options.storage !== null &&
    options.storagePrefix !== undefined &&
    typeof document !== "undefined"
      ? createLocalPartitions({
          name: LOCAL_PARTITIONS_DB,
          heldAccountKey: () => stores.connection.getState().accountKey,
          // Asked once; whatever the browser answers, nothing is promised from it.
          persist: () => {
            void navigator.storage?.persist?.().catch(() => {});
          },
        })
      : null;
  const services: BrainUiServices = {
    answerStorage,
    answerTabs,
    partitions,
    recordings: null,
    unassignedRecordings: null,
    localWork: null,
    localWorkFlow: undefined as unknown as ReturnType<typeof createLocalWorkFlow>,
    authLock: undefined as unknown as ReturnType<typeof createAuthLock>,
    localCapture: options.localCapture === true ? null : (options.localCapture ?? null),
    config,
    api,
    request,
    stores,
    renderers,
    asr,
    apiBase,
    backendUrl: (path) => getBackendUrlFor(config, path),
    wsUrl: () => getWsUrlFor(config),
    recheckVpn: () => vpnRecheck?.(),
    registerVpnRecheck(callback) {
      vpnRecheck = callback;
      return () => {
        if (vpnRecheck === callback) vpnRecheck = null;
      };
    },
  };
  // What a service-worker update reload must wait for (#1015).
  registerBuiltInUpdateHolds(services);
  if (partitions) {
    services.recordings = createRecordingStore({
      partitions,
      root: services,
      heldAccountKey: () => stores.connection.getState().accountKey,
    });
    if (options.localCapture === true)
      services.localCapture = { sink: () => services.recordings!.sink(), durable: true };
    if (services.localCapture?.durable)
      services.unassignedRecordings = createRecordingStore({
        partitions,
        root: services,
        heldAccountKey: () => null,
      });
    services.localWork = createLocalWork({
      stores,
      partitions,
      scope: `root:${prefix}`,
      onSessionRestore: (sessionId) => root.connection.send({ type: "session_resume", sessionId }),
      tracks: (sessionId, origin) => trackRefs(services, trackKey(sessionId, origin)),
      watchTracks: (fn) => subscribeAllTracks(services, fn),
      restoreTracks: (sessionId, origin, refs) =>
        tracksFor(services, trackKey(sessionId, origin)).uploads.restore(refs),
      allTracks: () => {
        const drafts = stores.drafts.getState();
        return stagedTrackViews(services)
          .map(({ key }) => {
            // Rotation keeps a queue under its first id only in this lifetime.
            // A restored draft has its current id, so save that ownership now.
            const origin = key.startsWith("draft:") ? key.slice(6) : null;
            const owner =
              origin === null
                ? null
                : (Object.values(drafts.drafts).find((d) => drafts.originOf(d.draftId) === origin)
                    ?.draftId ??
                  (drafts.originOf(drafts.fresh) === origin ? drafts.fresh : origin));
            return {
              key: owner === null ? key : `draft:${owner}`,
              tracks: trackRefs(services, key),
            };
          })
          .filter((v) => v.tracks.length > 0);
      },
      restoreAllTracks: (views) => {
        for (const { key, tracks } of views) tracksFor(services, key).uploads.restore(tracks);
      },
      uploading: () => uploadingNames(services),
      watchUploads: (fn) => subscribeAllFiles(services, fn),
    });
  }
  services.authLock = authLock = createAuthLock(services, {
    drop: () => dropConnectionContext(services),
    restore: () => {
      restoreConnectionContext(services);
      root.answers = connection.answers;
    },
  });
  const connection = createWebSocketClient(services);
  const root = Object.assign(services, {
    connection,
    answers: connection.answers,
    dispose() {
      stopStateRoomRoster();
      stopStateRoomHistory();
      stopContentRendererScope();
      stores.contentRenderers.getState().reset();
      services.localWorkFlow.dispose();
      services.authLock.dispose();
      connection.dispose();
      services.localWork?.dispose();
      services.recordings?.dispose();
      services.unassignedRecordings?.dispose();
      // Previews of images still in a draft or a held send: nothing else will release them.
      stores.drafts.getState().release();
      disposeTracks(services);
      disposeFiles(services);
      answerTabs?.dispose();
      stores.activity.dispose();
      stores.graph.dispose();
      stores.file.getState().reset();
      vpnRecheck = null;
    },
  });
  services.localWorkFlow = createLocalWorkFlow(root, prefix);
  return root;
}

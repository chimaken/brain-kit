import { createStore } from "zustand/vanilla";

export type WsStatus = "connecting" | "connected" | "disconnected";
export type VpnStatus = "connected" | "forbidden" | "unauthorized" | "unreachable" | "checking";

/**
 * The last thing that went wrong, whether or not a turn was running.
 *
 * Before this existed, a `error` frame was only surfaced when a message was
 * mid-stream: it was appended to the streaming transcript, and outside a turn
 * it went nowhere at all — no console, no store, no UI. A PARSE_ERROR between
 * turns was dropped on the client as silently as it was on the server.
 * Protocol-level drops from the SDK client land here too.
 */
export interface ConnectionError {
  code: string;
  message: string;
  /** Epoch millis, so a view can decide whether this is still interesting. */
  at: number;
}

export interface ConnectionState {
  wsStatus: WsStatus;
  /** The current host accepts per-message effort and correlated chat acknowledgements. */
  chatRequestAck: boolean;
  sessionProfiles: boolean;
  profileEpoch: number;
  setSessionProfiles(supported: boolean): void;
  setChatRequestAck(supported: boolean): void;
  /** The current host reports pending follow-ups (`session_queue`, #1002). */
  followUpQueue: boolean;
  setFollowUpQueue(supported: boolean): void;
  vpnStatus: VpnStatus;
  /**
   * The account the client is signed in as, for device-local partitions
   * (#1014): the host's `accountKey` from the last authenticated probe. A
   * refused probe (401, 403) clears it; an unreachable host leaves it, since
   * a dropped connection is not a sign-out.
   */
  accountKey: string | null;
  handshakeFailures: number;
  lastCloseCode: number | null;
  /**
   * Monotonic count of sockets that reached `open`. A probe started before a
   * socket opened compares this to decide whether its answer is still the
   * newest evidence — comparing wsStatus twice cannot see a drop and a
   * replacement open that both land inside one probe.
   */
  socketOpens: number;
  lastError: ConnectionError | null;
  setWsStatus: (status: WsStatus) => void;
  /** `accountKey` is what an authenticated probe named; absent means none. */
  setVpnStatus: (status: VpnStatus, accountKey?: string | null) => void;
  /** The account a sign-in established, before the next probe names it. */
  setAccountKey: (accountKey: string | null) => void;
  recordWsClose: (opened: boolean, code: number) => void;
  /** A socket reached `open`: the refusal evidence so far is spent. */
  noteSocketOpen: () => void;
  /**
   * A new socket was created and is about to connect (#4755): the previous
   * socket's capabilities and refusal evidence do not carry over to it. It
   * has not reached `open`, so `socketOpens` does not move.
   */
  noteSocketCreated: () => void;
  reportError: (code: string, message: string) => void;
  clearError: () => void;
}

export function createConnectionStore() {
  return createStore<ConnectionState>((set) => ({
    wsStatus: "disconnected",
    chatRequestAck: false,
    sessionProfiles: false,
    profileEpoch: 0,
    setSessionProfiles: (sessionProfiles) =>
      set((s) => ({ sessionProfiles, profileEpoch: s.profileEpoch + 1 })),
    setChatRequestAck: (chatRequestAck) => set({ chatRequestAck }),
    followUpQueue: false,
    setFollowUpQueue: (followUpQueue) => set({ followUpQueue }),
    vpnStatus: "checking",
    accountKey: null,
    handshakeFailures: 0,
    lastCloseCode: null,
    socketOpens: 0,
    lastError: null,
    setWsStatus: (wsStatus) => set({ wsStatus }),
    setAccountKey: (accountKey) => set({ accountKey }),
    setVpnStatus: (vpnStatus, accountKey) =>
      set((state) => {
        const next =
          vpnStatus === "connected"
            ? { vpnStatus, accountKey: accountKey ?? null }
            : vpnStatus === "unauthorized" || vpnStatus === "forbidden"
              ? { vpnStatus, accountKey: null }
              : { vpnStatus, accountKey: state.accountKey };
        // An unchanged poll leaves the state as it is and notifies nobody (#4744).
        return next.vpnStatus === state.vpnStatus && next.accountKey === state.accountKey
          ? state
          : next;
      }),
    recordWsClose: (opened, lastCloseCode) =>
      set((state) => ({
        lastCloseCode,
        handshakeFailures: opened ? state.handshakeFailures : state.handshakeFailures + 1,
      })),
    noteSocketOpen: () =>
      set((state) => ({
        chatRequestAck: false,
        sessionProfiles: false,
        profileEpoch: state.profileEpoch + 1,
        followUpQueue: false,
        handshakeFailures: 0,
        // Cleared here, not on the next close: the server accepts the upgrade and
        // THEN closes with 4008 when it is at its connection cap, so the code
        // must survive an open to be read, and must not outlive the next one.
        lastCloseCode: null,
        socketOpens: state.socketOpens + 1,
      })),
    noteSocketCreated: () =>
      set((state) => ({
        chatRequestAck: false,
        sessionProfiles: false,
        profileEpoch: state.profileEpoch + 1,
        followUpQueue: false,
        handshakeFailures: 0,
        lastCloseCode: null,
      })),
    reportError: (code, message) => set({ lastError: { code, message, at: Date.now() } }),
    clearError: () => set({ lastError: null }),
  }));
}

import { describe, test, expect, beforeEach } from "bun:test";
import { createConnectionStore } from "../src/stores/connection-state.js";
import { useConnectionStore } from "../src/stores/connection-store";

beforeEach(() => {
  useConnectionStore.setState({
    wsStatus: "disconnected",
    vpnStatus: "checking",
    handshakeFailures: 0,
    lastCloseCode: null,
    socketOpens: 0,
    lastError: null,
  });
});

describe("connection store", () => {
  test("initial state", () => {
    const state = createConnectionStore().getState();
    expect(state.wsStatus).toBe("disconnected");
    expect(state.vpnStatus).toBe("checking");
    expect(state.handshakeFailures).toBe(0);
    expect(state.lastCloseCode).toBeNull();
    expect(state.socketOpens).toBe(0);
    expect(state.lastError).toBeNull();
    expect(state.chatRequestAck).toBe(false);
    expect(state.followUpQueue).toBe(false);
  });

  test("setWsStatus updates WebSocket status", () => {
    useConnectionStore.getState().setWsStatus("connected");
    expect(useConnectionStore.getState().wsStatus).toBe("connected");
  });

  test("setWsStatus to connecting", () => {
    useConnectionStore.getState().setWsStatus("connecting");
    expect(useConnectionStore.getState().wsStatus).toBe("connecting");
  });

  test("setVpnStatus to connected", () => {
    useConnectionStore.getState().setVpnStatus("connected");
    expect(useConnectionStore.getState().vpnStatus).toBe("connected");
  });

  test("setVpnStatus to unreachable", () => {
    useConnectionStore.getState().setVpnStatus("unreachable");
    expect(useConnectionStore.getState().vpnStatus).toBe("unreachable");
  });

  test("ws and vpn status are independent", () => {
    useConnectionStore.getState().setWsStatus("connected");
    useConnectionStore.getState().setVpnStatus("unreachable");
    const state = useConnectionStore.getState();
    expect(state.wsStatus).toBe("connected");
    expect(state.vpnStatus).toBe("unreachable");
  });

  test("records close facts and resets only consecutive handshake failures", () => {
    useConnectionStore.getState().recordWsClose(false, 1006);
    useConnectionStore.getState().recordWsClose(false, 4008);
    expect(useConnectionStore.getState().handshakeFailures).toBe(2);
    expect(useConnectionStore.getState().lastCloseCode).toBe(4008);

    // A socket reaching `open` spends the refusal evidence: the failure count
    // AND the close code, because the server's cap refusal arrives as a close
    // AFTER the upgrade is accepted and must not outlive the next open.
    useConnectionStore.getState().noteSocketOpen();
    expect(useConnectionStore.getState().handshakeFailures).toBe(0);
    expect(useConnectionStore.getState().lastCloseCode).toBeNull();
    expect(useConnectionStore.getState().socketOpens).toBe(1);

    useConnectionStore.getState().recordWsClose(true, 1000);
    expect(useConnectionStore.getState().handshakeFailures).toBe(0);
    expect(useConnectionStore.getState().lastCloseCode).toBe(1000);
    expect(useConnectionStore.getState().socketOpens).toBe(1);
  });

  test("a created socket resets the previous socket's evidence without counting an open (#4755)", () => {
    const store = createConnectionStore();
    store.setState({
      handshakeFailures: 2,
      lastCloseCode: 4008,
      chatRequestAck: true,
      sessionProfiles: true,
      followUpQueue: true,
      socketOpens: 3,
      profileEpoch: 5,
    });
    store.getState().noteSocketCreated();
    const state = store.getState();
    expect(state.handshakeFailures).toBe(0);
    expect(state.lastCloseCode).toBeNull();
    expect(state.chatRequestAck).toBe(false);
    expect(state.sessionProfiles).toBe(false);
    expect(state.followUpQueue).toBe(false);
    expect(state.profileEpoch).toBe(6);
    expect(state.socketOpens).toBe(3);
  });

  test("an opened socket closed at the connection cap still records 4008", () => {
    useConnectionStore.getState().noteSocketOpen();
    useConnectionStore.getState().recordWsClose(true, 4008);
    const state = useConnectionStore.getState();
    // The server accepts the upgrade and then closes, so the handshake counter
    // stays at zero — which is exactly why the capacity branch cannot be
    // gated on it.
    expect(state.handshakeFailures).toBe(0);
    expect(state.lastCloseCode).toBe(4008);
  });
});

describe("an unchanged connectivity poll (#4744)", () => {
  test("notifies nobody; a changed status or account notifies once", () => {
    const store = createConnectionStore();
    store.getState().setVpnStatus("connected", "acct-ithaca-01");
    let notified = 0;
    const unsubscribe = store.subscribe(() => {
      notified++;
    });
    try {
      store.getState().setVpnStatus("connected", "acct-ithaca-01");
      expect(notified).toBe(0);
      store.getState().setVpnStatus("unreachable");
      expect(notified).toBe(1);
      store.getState().setVpnStatus("unreachable");
      expect(notified).toBe(1);
      expect(store.getState().accountKey).toBe("acct-ithaca-01");
      store.getState().setVpnStatus("connected", "acct-ithaca-01");
      expect(notified).toBe(2);
      store.getState().setVpnStatus("connected", "acct-ithaca-02");
      expect(notified).toBe(3);
      expect(store.getState().accountKey).toBe("acct-ithaca-02");
    } finally {
      unsubscribe();
    }
  });
});

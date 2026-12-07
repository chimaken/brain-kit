import { expect, test } from "bun:test";
import { resolveGovernancePolicy } from "@schlessera/brain-common/internal/governance-policy";
import type { BackendBridge } from "@schlessera/brain-ui-sdk/server";
import { prepareTurnEgress } from "../src/brain/turn-egress";
import { createUiDb } from "../src/db/client";
import { queryGovernanceEvents, recordGovernanceEvent } from "../src/governance/events";
import { contactedHosts, sessionTaint } from "../src/governance/session-taint";
import { connectedSafetySession } from "./helpers/connected-safety";

const repository = new URL("https://github.com/odysseus/ithaca");
const bridge = {
  emit() {},
  requestPermission: async () => ({ behavior: "deny", message: "Declined" }),
} as unknown as BackendBridge;
const input = (db: ReturnType<typeof createUiDb>) => ({
  policy: resolveGovernancePolicy({ schema_version: 1 }),
  bridge,
  controller: new AbortController(),
  turnId: "turn-ithaca",
  sessionId: () => "ithaca",
  model: () => null,
  profile: "governed" as const,
  origin: "interactive" as const,
  governanceDb: db,
  record: (e: Parameters<typeof recordGovernanceEvent>[1]) => recordGovernanceEvent(db, e),
});

test("managed reference audit never gives worker traffic a contacted-host grant in the same or next turn", async () => {
  const db = createUiDb(":memory:");
  connectedSafetySession(db, "ithaca", "turn-ithaca");
  const proxy = await prepareTurnEgress(input(db));
  try {
    const acquisition = proxy.managedReference(repository, new AbortController().signal);
    expect(await acquisition.admit()).toBe(true);
    expect(acquisition.dispatch(() => {})).toEqual({ ok: true });
    expect(acquisition.charge(12).ok).toBe(true);
    acquisition.finish("completed");
    await proxy.settled();
    expect(
      sessionTaint(db, "turn-ithaca", "ithaca"),
      "REFERENCE_ACQUISITION_IS_NOT_A_MODEL_READ",
    ).toBeNull();
    expect(
      queryGovernanceEvents(db, { sessionId: "ithaca", kinds: ["egress_connection"], limit: 10 })[0]
        ?.payload,
    ).toMatchObject({ managedReference: true, bytes: 12, host: "github.com" });
    expect(
      contactedHosts(db, "ithaca"),
      "REFERENCE_RECIPIENT_NOT_INHERITED_FROM_DURABLE_AUDIT",
    ).toEqual([]);
    recordGovernanceEvent(db, {
      kind: "taint",
      turnId: "turn-ithaca",
      sessionId: "ithaca",
      actor: "interactive",
      profile: "governed",
      model: null,
      payload: { source: "user_marked", tool: "Read", detail: "Untrusted chart" },
    });
    const later = proxy.managedReference(repository, new AbortController().signal);
    expect(await later.admit(), "REFERENCE_RECIPIENT_NOT_INHERITED_IN_CURRENT_TURN").toBe(false);
    expect(sessionTaint(db, "turn-ithaca", "ithaca")).not.toBeNull();
  } finally {
    proxy.stop();
    db.close();
  }
});

test("managed reference uses the final recorder-health fence after its transport waits", async () => {
  const db = createUiDb(":memory:");
  connectedSafetySession(db, "ithaca", "turn-ithaca");
  let available = true;
  const safety = {
    read: () => ({
      evidenceRevision: "0",
      trustRevision: "0",
      authorityEpoch: "0",
      scope: "ithaca",
      policyHash: null,
      restricted: false,
      recordingAvailable: available,
      authorityCurrent: true,
    }),
    subscribe: () => () => {},
  };
  const proxy = await prepareTurnEgress({
    ...input(db),
    bridge: { ...bridge, admissionSafety: safety },
  });
  try {
    const acquisition = proxy.managedReference(repository, new AbortController().signal);
    expect(await acquisition.admit()).toBe(true);
    available = false;
    expect(
      acquisition.dispatch(() => {}),
      "REFERENCE_FINAL_RECORDING_HEALTH_RECHECKED",
    ).toEqual({ ok: false, reason: "unavailable" });
    expect(acquisition.charge(1)).toEqual({ ok: false, reason: "unavailable" });
    await proxy.settled();
    expect(
      queryGovernanceEvents(db, { sessionId: "ithaca", kinds: ["egress_connection"], limit: 10 })[0]
        ?.payload,
    ).toMatchObject({
      managedReference: true,
      bytes: 0,
      outcome: "denied",
      reason: "egress_unavailable",
    });
  } finally {
    proxy.stop();
    db.close();
  }
});

test("review14: pre-upgrade IPv6 session grants use the canonical lookup host", () => {
  const db = createUiDb(":memory:");
  connectedSafetySession(db, "ithaca", "turn-ithaca");
  try {
    recordGovernanceEvent(db, {
      kind: "egress_connection",
      turnId: "turn-ithaca",
      sessionId: "ithaca",
      actor: "interactive",
      profile: "governed",
      model: null,
      payload: {
        method: "CONNECT",
        host: "[0:0:0:0:0:0:0:1]",
        port: 443,
        bytes: 8,
        accounting: "opaque_bytes",
        outcome: "completed",
        durationMs: 1,
      },
    });
    expect(contactedHosts(db, "ithaca"), "PRE_UPGRADE_IPV6_GRANT_STILL_MATCHES").toEqual(["::1"]);
  } finally {
    db.close();
  }
});

test("review14: charged preparation never becomes a durable session grant", () => {
  const db = createUiDb(":memory:");
  connectedSafetySession(db, "ithaca", "turn-ithaca");
  try {
    recordGovernanceEvent(db, {
      kind: "egress_connection",
      turnId: "turn-ithaca",
      sessionId: "ithaca",
      actor: "interactive",
      profile: "governed",
      model: null,
      payload: {
        method: "POST",
        host: "ithaca.example.org",
        port: 80,
        bytes: 8,
        accounting: "http_wire_bound",
        outcome: "denied",
        reason: "invalid_request",
        durationMs: 1,
        dispatched: false,
      },
    });
    expect(
      contactedHosts(db, "ithaca"),
      "UNDISPATCHED_PREPARATION_NEVER_GRANTS_LATER_TURNS",
    ).toEqual([]);
  } finally {
    db.close();
  }
});

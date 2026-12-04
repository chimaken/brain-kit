import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertLease, emptyReservation, GitReservationStore, holderDigest, holderToken, LEASE_MS, MAX_MS, RENEW_MS,
  newestRedMain, parseReservation, RED_MAIN_REF, redMainAt, RESERVATION_REF, reservationServerTime, reservationTransition } from "../integration-reservation";
import { declareFix, emptyRedMain, openRed } from "../red-main";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const candidate = { repository: "https://github.com/odysseus/brain-kit", pr: 7, head: "a".repeat(40), base: "b".repeat(40) };
const acquire = (id = "1".repeat(32)) => ({ kind: "acquire" as const, candidate, id });

test("renewal preserves the hard cap, missed heartbeats expire, and stale owners cannot revive or alter successors", () => {
  expect(RENEW_MS).toBe(60_000); expect(LEASE_MS).toBe(300_000); expect(MAX_MS).toBe(3_600_000);
  let state = reservationTransition(emptyReservation(), acquire(), 101, 0);
  expect(() => reservationTransition(state, acquire("2".repeat(32)), 202, 1)).toThrow("Integration busy");
  state = reservationTransition(state, { kind: "renew", id: "1".repeat(32) }, 101, RENEW_MS);
  expect(state.active!.expires).toBe(RENEW_MS + LEASE_MS); expect(state.active!.cap).toBe(MAX_MS);
  expect(() => reservationTransition(state, { kind: "renew", id: "1".repeat(32) }, 101, state.active!.expires)).toThrow("expired");
  state = reservationTransition(state, acquire("2".repeat(32)), 202, state.active!.expires);
  for (const kind of ["renew", "release"] as const) expect(() => reservationTransition(state, { kind, id: "1".repeat(32) }, 101, state.updated)).toThrow();
  expect(() => assertLease(state, "1".repeat(32), 101, candidate, state.updated)).toThrow("superseded");
  expect(() => assertLease(state, state.active!.id, 202, { ...candidate, head: "c".repeat(40) }, state.updated)).toThrow("mismatched");
  const start = state.active!.acquired;
  expect(() => reservationTransition(state, { kind: "renew", id: state.active!.id }, 202, start + MAX_MS - 1)).toThrow("expired");
  // The old lease expired long before this renewal; no activity revives it.
});

test("continuous minute heartbeats reach but never reset the sixty-minute cap", () => {
  let state = reservationTransition(emptyReservation(), acquire(), 101, 0);
  for (let now = RENEW_MS; now < MAX_MS; now += RENEW_MS) state = reservationTransition(state, { kind: "renew", id: state.active!.id }, 101, now);
  expect(state.active!.cap).toBe(MAX_MS); expect(state.active!.expires).toBe(MAX_MS);
  expect(() => reservationTransition(state, { kind: "renew", id: state.active!.id }, 101, MAX_MS)).toThrow("expired");
  expect(() => assertLease(state, state.active!.id, 101, candidate, MAX_MS)).toThrow("expired");
});

test("revocation records actor, time, reason and identity and immediately fences the old owner", () => {
  let state = reservationTransition(emptyReservation(), acquire(), 101, 0);
  expect(() => reservationTransition(state, { kind: "revoke", maintainer: false, reason: "Release abandoned proof" }, 202, 1)).toThrow("Maintainer");
  expect(() => reservationTransition(state, { kind: "revoke", maintainer: true, reason: "" }, 202, 1)).toThrow("reason");
  state = reservationTransition(state, { kind: "revoke", maintainer: true, reason: "Release abandoned proof" }, 202, 1);
  expect(state.last).toMatchObject({ actor: 202, at: 1, action: "revoke", reason: "Release abandoned proof", previous: { id: "1".repeat(32) } });
  expect(() => assertLease(state, "1".repeat(32), 101, candidate, 1)).toThrow();
  state = reservationTransition(state, acquire("2".repeat(32)), 202, 2);
  expect(() => reservationTransition(state, { kind: "release", id: "1".repeat(32) }, 101, 3)).toThrow("does not own");
});

test("only the holder token renews, releases or authorizes a live lease; revoke still fences it with a reason (#3303)", () => {
  const token = holderToken(), other = holderToken(), id = "1".repeat(32);
  expect(token).toMatch(/^[a-f0-9]{64}$/); expect(other).not.toBe(token);
  let state = reservationTransition(emptyReservation(), { ...acquire(id), token }, 101, 0);
  expect(state.active!.holder).toBe(holderDigest(token));
  expect(JSON.stringify(state), "TOKEN_NEVER_IN_PUBLIC_STATE").not.toContain(token);
  // Same actor, same public id: a second process without the secret is refused.
  for (const presented of [undefined, other, "", "x".repeat(64)]) {
    expect(() => reservationTransition(state, { kind: "release", id, token: presented }, 101, 1), `FOREIGN_RELEASE:${presented}`).toThrow("does not own");
    expect(() => reservationTransition(state, { kind: "renew", id, token: presented }, 101, 1), `FOREIGN_RENEW:${presented}`).toThrow("wrong-holder");
    expect(() => assertLease(state, id, 101, candidate, 1, presented)).toThrow("wrong-holder");
  }
  state = reservationTransition(state, { kind: "renew", id, token }, 101, RENEW_MS);
  expect(state.active).toMatchObject({ holder: holderDigest(token), expires: RENEW_MS + LEASE_MS });
  expect(assertLease(state, id, 101, candidate, RENEW_MS, token).id).toBe(id);
  expect(reservationTransition(state, { kind: "release", id, token }, 101, RENEW_MS + 1).active).toBeNull();
  const revoked = reservationTransition(state, { kind: "revoke", maintainer: true, reason: "Abandoned proof window" }, 202, RENEW_MS + 1);
  expect(revoked.last).toMatchObject({ action: "revoke", reason: "Abandoned proof window", previous: { id, holder: holderDigest(token) } });
  expect(() => reservationTransition(revoked, { kind: "renew", id, token }, 101, RENEW_MS + 2)).toThrow("No reservation");
  // Once expired a lease needs no release: the next acquisition simply replaces it.
  expect(reservationTransition(state, { ...acquire("2".repeat(32)), token: other }, 202, state.active!.expires).active!.holder).toBe(holderDigest(other));
  expect(() => reservationTransition(emptyReservation(), { ...acquire(id), token: "short" }, 101, 0)).toThrow("holder token");
});

test("a pre-token lease keeps the id-and-actor rule, and a malformed holder digest fails closed (#3303 cutover)", () => {
  const id = "1".repeat(32);
  const legacy = reservationTransition(emptyReservation(), acquire(id), 101, 0);
  expect(Object.hasOwn(legacy.active!, "holder")).toBe(false);
  expect(reservationTransition(legacy, { kind: "renew", id }, 101, 1).active!.expires).toBe(1 + LEASE_MS);
  expect(reservationTransition(legacy, { kind: "release", id }, 101, 1).active).toBeNull();
  const held = reservationTransition(emptyReservation(), { ...acquire(id), token: holderToken() }, 101, 0);
  for (const holder of ["", "A".repeat(64), "a".repeat(63), 7, null]) {
    expect(() => parseReservation(JSON.stringify({ ...held, active: { ...held.active, holder } })), `HOLDER:${String(holder)}`).toThrow("lease");
  }
  expect(parseReservation(JSON.stringify(held))).toEqual(held);
});

test("the authoritative clock rejects missing, stale, malformed and failed HTTP evidence", () => {
  const date = "Sun, 12 Jul 2026 00:00:00 GMT";
  expect(reservationServerTime(`HTTP/2.0 200 OK\r\nDate: ${date}\r\n\r\n{}`)).toBe(Date.parse(date));
  for (const response of ["", `HTTP/2.0 200 OK\n\n{}`, `HTTP/2.0 403 Forbidden\nDate: ${date}\n\n{}`, `HTTP/2.0 200 OK\nDate: invalid\n\n{}`, `HTTP/2.0 200 OK\nDate: ${date}\nAge: 1\n\n{}`]) expect(() => reservationServerTime(response)).toThrow("clock unavailable");
});

test("real concurrent acquisition snapshots cannot both publish ownership through the remote CAS", async () => {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-integration-cas-")); dirs.push(dir);
  const remote = join(dir, "remote.git");
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode, new TextDecoder().decode(result.stderr)).toBe(0);
  };
  git("init", "--bare", remote);
  for (const name of ["one", "two"]) { mkdirSync(join(dir, name)); git("init", join(dir, name)); const result = Bun.spawnSync(["git", "remote", "add", "origin", remote], { cwd: join(dir, name), stdout: "pipe", stderr: "pipe" }); expect(result.exitCode).toBe(0); }
  const script = join(dir, "contender.ts"), source = resolve(import.meta.dir, "../integration-reservation.ts");
  writeFileSync(script, `import { existsSync, writeFileSync } from "node:fs";
    import { GitReservationStore, reservationTransition } from ${JSON.stringify(source)};
    const [root, number, barrier]=process.argv.slice(2), store=new GitReservationStore(root), snapshot=store.read();
    writeFileSync(barrier+number,"ready");while(!existsSync(barrier+"1")||!existsSync(barrier+"2"))await Bun.sleep(5);
    if(number==="2")while(!existsSync(barrier+"published"))await Bun.sleep(5);
    const state=reservationTransition(snapshot.state,{kind:"acquire",candidate:${JSON.stringify(candidate)},id:number.repeat(32)},Number(number),0);
    const published=store.publish(snapshot,state);if(number==="1")writeFileSync(barrier+"published","done");
    console.log(JSON.stringify({published}));`);
  const children = ["1", "2"].map((id, index) => Bun.spawn([process.execPath, script, join(dir, index ? "two" : "one"), id, join(dir, "barrier-")], { stdout: "pipe", stderr: "pipe" }));
  const results = await Promise.all(children.map(async child => {
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, err).toBe(0); return JSON.parse(out).published as boolean;
  }));
  expect(results, "ONLY_ONE_REMOTE_ACQUISITION_SUCCEEDS").toEqual([true, false]);
  expect(new GitReservationStore(join(dir, "two")).read().state.active?.actor).toBe(1);
});

test("shared state refuses malformed ownership and missing or corrupt revocation audit", () => {
  const acquired = reservationTransition(emptyReservation(), acquire(), 101, 0);
  const revoked = reservationTransition(acquired, { kind: "revoke", maintainer: true, reason: "Abandon proof" }, 202, 1);
  for (const state of [ { ...acquired, active: false }, { ...acquired, last: null },
    { ...revoked, last: { ...revoked.last, actor: 0 } }, { ...revoked, last: { ...revoked.last, at: 2 } },
    { ...revoked, last: { ...revoked.last, reason: "" } }, { ...revoked, last: { ...revoked.last, previous: null } } ]) {
    expect(() => parseReservation(JSON.stringify(state))).toThrow();
  }
  expect(parseReservation(JSON.stringify(revoked))).toEqual(revoked);
});

describe("the red-main record's own ref (#5259)", () => {
  const NOW = Date.parse("2026-07-12T00:00:00Z");
  const failure = { test: "tests/raft.test.ts", category: "unit" as const, verdict: "real" as const, reasons: ["in-affected-closure"], run: 11, sha: "c".repeat(40) };
  function remoteFixture() {
    const dir = mkdtempSync(join(tmpdir(), "odysseus-red-main-ref-")); dirs.push(dir);
    const remote = join(dir, "remote.git"), root = join(dir, "client");
    const run = (cwd: string, ...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
      expect(result.exitCode, new TextDecoder().decode(result.stderr)).toBe(0); return new TextDecoder().decode(result.stdout).trim();
    };
    mkdirSync(root); run(dir, "init", "-q", "--bare", remote); run(root, "init", "-q"); run(root, "remote", "add", "origin", remote);
    return { remote, root, ref: (name: string) => Bun.spawnSync(["git", "rev-parse", "-q", "--verify", name], { cwd: remote, stdout: "pipe" }).stdout.toString().trim() || null,
      tree: (name: string) => run(remote, "ls-tree", "--name-only", name).split("\n") };
  }
  /** What a checkout from before the move writes: both files in one reservation commit. */
  function legacyWrite(root: string, record: ReturnType<typeof openRed>) {
    const store = new GitReservationStore(root), snapshot = store.read();
    expect(store.publish({ oid: snapshot.oid, state: snapshot.state, redMain: record }, snapshot.state)).toBe(true);
  }

  test("a record write goes to its own ref alone, and a reservation write copies the record its commit held", () => {
    const { root, ref, tree } = remoteFixture();
    const store = new GitReservationStore(root);
    const red = openRed(emptyRedMain(), { firstBad: "c".repeat(40), run: 11, failures: [failure] }, NOW);
    expect(store.publishRedMain(store.read(), red)).toBe(true);
    expect(tree(RED_MAIN_REF), "ONLY_THE_RECORD").toEqual(["red-main.json"]);
    expect(ref(RESERVATION_REF), "RESERVATION_REF_UNTOUCHED").toBeNull();
    const snapshot = store.read();
    expect(snapshot.redMain.open?.run).toBe(11);
    expect(store.publish(snapshot, reservationTransition(snapshot.state, acquire(), 101, NOW))).toBe(true);
    expect(tree(RESERVATION_REF), "NO_RECORD_COPIED_INTO_THE_LEASE").toEqual(["reservation.json"]);
    expect(store.read().redMain.open?.run, "RECORD_STAYS_ON_ITS_REF").toBe(11);
  });

  test("the record on the reservation ref carries over until the first write on its own ref", () => {
    const { root, ref } = remoteFixture();
    legacyWrite(root, openRed(emptyRedMain(), { firstBad: "c".repeat(40), run: 11, failures: [failure] }, NOW));
    const store = new GitReservationStore(root), before = store.read();
    expect(ref(RED_MAIN_REF)).toBeNull();
    expect(before.redMain.open?.run, "CARRIED_OVER_ON_READ").toBe(11);
    expect(store.publishRedMain(before, declareFix(before.redMain, 7, NOW + 1))).toBe(true);
    expect(store.read().redMain.open?.fixes, "CARRIED_OVER_ON_WRITE").toEqual([7]);
  });

  test("a newer record an older checkout writes to the reservation ref wins over the moved one, and an older one does not", () => {
    const { root } = remoteFixture();
    const store = new GitReservationStore(root);
    const red = openRed(emptyRedMain(), { firstBad: "c".repeat(40), run: 11, failures: [failure] }, NOW);
    expect(store.publishRedMain(store.read(), red)).toBe(true);
    legacyWrite(root, declareFix(red, 9, NOW + 5));
    expect(store.read().redMain.open?.fixes, "NEWER_LEGACY_WRITE_WINS").toEqual([9]);
    expect(store.publishRedMain(store.read(), declareFix(store.read().redMain, 7, NOW + 10))).toBe(true);
    expect(store.read().redMain.open?.fixes, "OWN_REF_NEWER_AGAIN").toEqual([9, 7]);
  });

  test("the record's commit of either ref is read by its snapshot oid", () => {
    const { root, ref } = remoteFixture();
    const read = (oid: string) => {
      Bun.spawnSync(["git", "fetch", "-q", "origin", oid], { cwd: root });
      const show = (name: string) => Bun.spawnSync(["git", "show", `${oid}:${name}`], { cwd: root, stdout: "pipe" }).stdout.toString();
      return redMainAt(Bun.spawnSync(["git", "ls-tree", oid], { cwd: root, stdout: "pipe" }).stdout.toString(), show);
    };
    legacyWrite(root, openRed(emptyRedMain(), { firstBad: "c".repeat(40), run: 11, failures: [failure] }, NOW));
    const store = new GitReservationStore(root);
    expect(store.publishRedMain(store.read(), declareFix(store.read().redMain, 7, NOW + 1))).toBe(true);
    expect(read(ref(RESERVATION_REF)!).open?.fixes).toEqual([]);
    expect(read(ref(RED_MAIN_REF)!).open?.fixes).toEqual([7]);
    expect(newestRedMain(null, null)).toEqual({ oid: null, record: emptyRedMain() });
  });
});

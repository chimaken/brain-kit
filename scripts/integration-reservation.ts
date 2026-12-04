/** Cooperative integration ownership: remote Git CAS, never a branch lock. */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { git as runGit } from "./lib/git";
import { emptyRedMain, parseRedMain, RED_MAIN_FILE, type RedMainRecord } from "./red-main";

export const RESERVATION_REF = "refs/heads/brain-integration-reservation";
/**
 * The red-main record's own ref (#5259). It moved off the reservation ref, which
 * retires with the client-side lease. Until then a reservation commit still
 * carries the record it held at the move, unchanged, for readers on older SHAs.
 */
export const RED_MAIN_REF = "refs/heads/brain-red-main";
export const LEASE_MS = 5 * 60_000, RENEW_MS = 60_000, MAX_MS = 60 * 60_000;
export interface Candidate { repository: string; pr: number; head: string; base: string; }
/**
 * `holder` is the SHA-256 of a secret only the acquiring process knows (#3303).
 * The id is public and every agent can share one GitHub actor, so neither tells
 * holders apart. A lease without `holder` was acquired by pre-token code and keeps
 * the id-and-actor rule for its remaining term; old code ignores the field and
 * its renewal spreads it forward unchanged.
 */
export interface Lease { id: string; actor: number; candidate: Candidate; acquired: number; expires: number; cap: number; holder?: string; }
export interface ReservationState {
  version: 1; updated: number; active: Lease | null;
  last: { action: "acquire" | "renew" | "release" | "revoke"; actor: number; at: number; previous: Lease | null; reason?: string } | null;
}
/**
 * The reservation at `oid` and the red-main record at `redMainOid`, the commit that
 * holds it: a `RED_MAIN_REF` commit, or a reservation commit an older checkout
 * wrote the record into after the move (#5259). `legacyRedMain` is the record
 * the reservation commit carries, which a reservation write copies unchanged.
 */
export interface Snapshot { oid: string | null; state: ReservationState; redMain?: RedMainRecord; redMainOid?: string | null; legacyRedMain?: RedMainRecord; }
export type Operation = { kind: "acquire"; candidate: Candidate; id?: string; token?: string } |
  { kind: "renew"; id: string; token?: string } | { kind: "release"; id: string; token?: string } | { kind: "revoke"; reason: string; maintainer: boolean };
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
export const emptyReservation = (): ReservationState => ({ version: 1, updated: 0, active: null, last: null });
export const sameCandidate = (a: Candidate, b: Candidate): boolean => a.repository === b.repository && a.pr === b.pr && a.head === b.head && a.base === b.base;
export const liveLease = (lease: Lease | null, now: number): lease is Lease => !!lease && now < lease.expires && now < lease.cap;
/** A fresh holder secret; it never enters the public ref, only its digest does. */
export const holderToken = (): string => randomBytes(32).toString("hex");
export const holderDigest = (token: string): string => createHash("sha256").update(token).digest("hex");
const TOKEN = /^[a-f0-9]{64}$/;
/** True when `token` proves this process holds `lease`; a pre-token lease has no holder to prove. */
export function holds(lease: Lease, token: string | undefined): boolean {
  if (lease.holder === undefined) return true;
  if (typeof token !== "string" || !TOKEN.test(token)) return false;
  return timingSafeEqual(Buffer.from(holderDigest(token), "hex"), Buffer.from(lease.holder, "hex"));
}

export function reservationServerTime(response: string): number {
  const headers = response.split(/\r?\n\r?\n/, 1)[0]!;
  const dates = [...headers.matchAll(/^date:\s*(.+)$/gim)];
  const age = /^age:\s*(\d+)/im.exec(headers);
  const now = dates.length === 1 ? Date.parse(dates[0]![1]!.trim()) : NaN;
  if (!/^HTTP\/\S+\s+200\b/.test(headers) || !Number.isFinite(now) || (age && Number(age[1]) > 0)) throw new Error("Fresh authoritative GitHub server clock unavailable");
  return now;
}

export function parseReservation(text: string): ReservationState {
  if (text.length > 16000) throw new Error("Unbounded shared reservation state");
  const state = JSON.parse(text) as ReservationState;
  if (state?.version !== 1 || !Number.isSafeInteger(state.updated) || state.updated < 0 || !Object.hasOwn(state, "active") || !Object.hasOwn(state, "last")) throw new Error("Invalid shared reservation state");
  const validActor = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;
  const validLease = (lease: Lease | null): boolean => lease === null || !!lease && typeof lease === "object" &&
    /^[a-f0-9]{32}$/.test(lease.id) && validActor(lease.actor) &&
    Number.isSafeInteger(lease.candidate?.pr) && lease.candidate.pr > 0 && /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(lease.candidate.repository) &&
    hash(lease.candidate.head) && hash(lease.candidate.base) &&
    [lease.acquired, lease.expires, lease.cap].every(value => Number.isSafeInteger(value) && value >= 0) && lease.acquired <= state.updated && lease.cap === lease.acquired + MAX_MS &&
    lease.expires <= Math.min(state.updated + LEASE_MS, lease.cap) && lease.expires > lease.acquired &&
    (!Object.hasOwn(lease, "holder") || (typeof lease.holder === "string" && TOKEN.test(lease.holder)));
  if (!validLease(state.active)) throw new Error("Invalid shared reservation lease");
  const last = state.last;
  if (last !== null && (!last || typeof last !== "object" || !["acquire", "renew", "release", "revoke"].includes(last.action) ||
      !validActor(last.actor) || last.at !== state.updated || !validLease(last.previous) ||
      (last.action === "revoke" && (typeof last.reason !== "string" || !last.reason.trim() || last.reason.length > 1000 || !last.previous || state.active !== null)))) throw new Error("Invalid shared reservation audit");
  if (last === null && (state.active !== null || state.updated !== 0)) throw new Error("Missing shared reservation audit");
  return state;
}

export function assertLease(state: ReservationState, id: string, actor: number, candidate: Candidate, now: number, token?: string): Lease {
  const lease = state.active;
  if (!liveLease(lease, now) || lease.id !== id || lease.actor !== actor || !holds(lease, token) || !sameCandidate(lease.candidate, candidate)) throw new Error("Missing, expired, superseded, wrong-owner, wrong-holder or mismatched candidate reservation");
  return lease;
}

export function reservationTransition(state: ReservationState, operation: Operation, actor: number, now: number): ReservationState {
  if (!Number.isSafeInteger(actor) || actor <= 0 || !Number.isSafeInteger(now) || now < state.updated) throw new Error("Invalid actor or backwards/unavailable authoritative clock");
  const previous = state.active;
  let active = previous;
  if (operation.kind === "acquire") {
    if (liveLease(previous, now)) throw new Error(`Integration busy: ${JSON.stringify(previous)}`);
    if (operation.token !== undefined && !TOKEN.test(operation.token)) throw new Error("Invalid reservation holder token");
    active = { id: operation.id ?? randomBytes(16).toString("hex"), actor, candidate: operation.candidate, acquired: now, expires: now + LEASE_MS, cap: now + MAX_MS,
      ...(operation.token === undefined ? {} : { holder: holderDigest(operation.token) }) };
  } else if (operation.kind === "renew") {
    if (!previous) throw new Error("No reservation to renew");
    assertLease(state, operation.id, actor, previous.candidate, now, operation.token);
    active = { ...previous, expires: Math.min(now + LEASE_MS, previous.cap) };
  } else if (operation.kind === "release") {
    // An expired owner may clean up its own lease, never a successor's. Only the
    // holding process can release; anyone else waits for expiry or uses revoke.
    if (!previous || previous.id !== operation.id || previous.actor !== actor || !holds(previous, operation.token)) throw new Error("Reservation release does not own the current lease");
    active = null;
  } else {
    if (!operation.maintainer || !operation.reason.trim() || operation.reason.length > 1000) throw new Error("Maintainer revocation requires an explicit bounded reason");
    if (!previous) throw new Error("No reservation to revoke");
    active = null;
  }
  return parseReservation(JSON.stringify({ version: 1, updated: now, active,
    last: { action: operation.kind, actor, at: now, previous, ...(operation.kind === "revoke" ? { reason: operation.reason } : {}) } }));
}

/**
 * The newer of the record on `RED_MAIN_REF` and the record a reservation commit holds.
 * Before the record's first write on its own ref, the reservation commit's record is
 * the carried-over state. After it, a newer one there was written by a checkout from
 * before the move, and it wins rather than being lost (#5259).
 */
export function newestRedMain(own: { oid: string; record: RedMainRecord } | null, legacy: { oid: string; record: RedMainRecord } | null): { oid: string | null; record: RedMainRecord } {
  if (own && (!legacy || own.record.updated >= legacy.record.updated)) return own;
  return legacy ?? { oid: null, record: emptyRedMain() };
}

/** Every published commit has the inspected remote commit as its parent. */
export class GitReservationStore {
  constructor(readonly root: string, readonly remote = "origin", readonly ref = RESERVATION_REF, readonly redMainRef = RED_MAIN_REF) {}
  git(args: string[], input?: string): string {
    return runGit(this.root, args, {
      input,
      trim: true,
      env: {
        GIT_AUTHOR_NAME: "brain-kit coordination",
        GIT_AUTHOR_EMAIL: "coordination@example.invalid",
        GIT_COMMITTER_NAME: "brain-kit coordination",
        GIT_COMMITTER_EMAIL: "coordination@example.invalid",
      },
      error: (_args, _code, stderr) => stderr,
    });
  }
  remoteOid(ref = this.ref): string | null {
    const output = this.git(["ls-remote", "--refs", this.remote, ref]);
    if (!output) return null;
    const [oid, listed, ...extra] = output.split(/\s+/);
    if (!hash(oid) || listed !== ref || extra.length) throw new Error("Invalid remote coordination ref");
    return oid;
  }
  read(): Snapshot & { redMain: RedMainRecord } {
    const oid = this.remoteOid();
    let state = emptyReservation(), legacyRedMain = emptyRedMain();
    if (oid) {
      this.git(["fetch", "--no-tags", this.remote, oid]);
      ({ state, redMain: legacyRedMain } = coordinationFiles(this.git(["ls-tree", oid]), name => this.git(["show", `${oid}:${name}`])));
    }
    const own = this.remoteOid(this.redMainRef);
    if (own) this.git(["fetch", "--no-tags", this.remote, own]);
    const newest = newestRedMain(own ? { oid: own, record: redMainFile(this.git(["ls-tree", own]), name => this.git(["show", `${own}:${name}`])) } : null,
      oid && legacyRedMain.last !== null ? { oid, record: legacyRedMain } : null);
    return { oid, state, redMain: newest.record, redMainOid: own, legacyRedMain };
  }
  /** A reservation write copies the record its commit held, unchanged; the current record lives on `RED_MAIN_REF`. */
  publish(snapshot: Snapshot, state: ReservationState): boolean {
    return this.write(snapshot, parseReservation(JSON.stringify(state)), snapshot.legacyRedMain ?? snapshot.redMain ?? emptyRedMain(), `integration: ${state.last?.action ?? "state"}`);
  }
  /** A compare-and-swap commit of the record alone on `RED_MAIN_REF`, parented by the inspected one. */
  publishRedMain(snapshot: Snapshot, record: RedMainRecord): boolean {
    const blob = this.git(["hash-object", "-w", "--stdin"], JSON.stringify(parseRedMain(JSON.stringify(record))) + "\n");
    const tree = this.git(["mktree"], `100644 blob ${blob}\t${RED_MAIN_FILE}\n`);
    const expected = snapshot.redMainOid ?? null;
    const oid = this.git(["commit-tree", tree, ...(expected ? ["-p", expected] : []), "-m", `red-main: ${record.last?.action ?? "state"}`]);
    try {
      this.git(["push", "--porcelain", `--force-with-lease=${this.redMainRef}:${expected ?? ""}`, this.remote, `${oid}:${this.redMainRef}`]);
      return true;
    } catch (error) {
      if (this.remoteOid(this.redMainRef) !== expected) return false;
      throw error;
    }
  }
  private write(snapshot: Snapshot, state: ReservationState, redMain: RedMainRecord, message: string): boolean {
    const blob = (value: unknown) => this.git(["hash-object", "-w", "--stdin"], JSON.stringify(value) + "\n");
    const entries = [`100644 blob ${blob(state)}\treservation.json`];
    // An untouched red-main record is not materialized, so reservation-only history keeps its shape.
    if (redMain.last !== null) entries.unshift(`100644 blob ${blob(redMain)}\t${RED_MAIN_FILE}`);
    const tree = this.git(["mktree"], entries.join("\n") + "\n");
    const oid = this.git(["commit-tree", tree, ...(snapshot.oid ? ["-p", snapshot.oid] : []), "-m", message]);
    try {
      this.git(["push", "--porcelain", `--force-with-lease=${this.ref}:${snapshot.oid ?? ""}`, this.remote, `${oid}:${this.ref}`]);
      return true;
    } catch (error) {
      if (this.remoteOid() !== snapshot.oid) return false;
      throw error;
    }
  }
}

/** A `RED_MAIN_REF` commit holds exactly the record; anything else fails closed. */
export function redMainFile(tree: string, show: (name: string) => string): RedMainRecord {
  const lines = tree.split("\n").filter(Boolean);
  if (lines.length !== 1 || !new RegExp(`^100644 blob [a-f0-9]{40}\t${RED_MAIN_FILE.replace(".", "\\.")}$`).test(lines[0]!)) throw new Error("Unknown red-main record tree");
  return parseRedMain(show(RED_MAIN_FILE));
}

/** The record a coordination commit of either ref holds: the red-main ref's, or a reservation commit's. */
export function redMainAt(tree: string, show: (name: string) => string): RedMainRecord {
  return tree.includes("\treservation.json") ? coordinationFiles(tree, show).redMain : redMainFile(tree, show);
}

/** Accepts exactly the known coordination files; anything else fails closed. */
export function coordinationFiles(tree: string, show: (name: string) => string): { state: ReservationState; redMain: RedMainRecord } {
  const names = tree.split("\n").filter(Boolean).map(line => {
    const match = /^100644 blob [a-f0-9]{40}\t(reservation\.json|red-main\.json)$/.exec(line);
    if (!match) throw new Error("Unknown shared coordination tree");
    return match[1]!;
  });
  if (!names.includes("reservation.json") || new Set(names).size !== names.length) throw new Error("Unknown shared coordination tree");
  return { state: parseReservation(show("reservation.json")), redMain: names.includes(RED_MAIN_FILE) ? parseRedMain(show(RED_MAIN_FILE)) : emptyRedMain() };
}

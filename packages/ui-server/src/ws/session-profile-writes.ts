/**
 * Session worker-profile writes off the event loop (#2850). A session's
 * profile row references its catalog row, which commits on the `ui.db` write
 * worker once `session_info` names the session; binding a draft's preference
 * and recording the admitted profile commit there too, after it, at
 * `synchronous=FULL`, and so does a saved preference.
 */
import type { Database } from "bun:sqlite";

import { registerWireError } from "../db/write-worker.js";
import { resolveChat, chatOwnedBy } from "./chat-lifecycle.js";
import { SESSION_DRAFT_LIMITS } from "@schlessera/brain-ui-sdk/protocol";
import { isUsablePrincipal, resolvePrincipal } from "../db/principals.js";

export const url = import.meta.url;

type Profile = "governed" | "strict";

export class SessionProfileError extends Error {
  constructor(
    readonly status: 400 | 401 | 404 | 409 | 507,
    message: string,
  ) {
    super(message);
  }
}

export function authorizeProfile(db: Database, principalId: string, now: number) {
  const principal = resolvePrincipal(db, principalId);
  if (!principal || !isUsablePrincipal(principal, now))
    throw new SessionProfileError(401, "Authentication required.");
}

/** A preference may grant writes only to the proven owner of this chat. */
export function authorizeCodeChanges(db: Database, principalId: string, sessionId: string): void {
  authorizeProfile(db, principalId, Date.now());
  const chat = resolveChat(db, { sessionId }, { ownershipOnly: true });
  if ("refused" in chat || !chatOwnedBy(db, chat, principalId))
    throw new SessionProfileError(404, "This chat is not available to this principal.");
}

export function draftProfile(db: Database, principalId: string, id: string) {
  return db
    .query(
      "SELECT preference, code_changes AS codeChanges FROM draft_worker_profiles WHERE principal_id = ? AND draft_id = ?",
    )
    .get(principalId, id) as { preference: Profile; codeChanges: number } | null;
}

/**
 * A new session takes its draft's preference; the draft is consumed. `now`
 * was stamped before the request waited for the writer, so the login is
 * checked against the clock here instead (#4176); `now` records `updated_at`.
 */
export function bindDraftProfile(
  db: Database,
  principalId: string,
  draftId: string,
  sessionId: string,
  now: number,
) {
  db.transaction(() => {
    authorizeProfile(db, principalId, Date.now());
    if (!db.query("SELECT 1 FROM sessions WHERE id = ?").get(sessionId))
      throw new SessionProfileError(404, "This chat is not known to the host.");
    const row = draftProfile(db, principalId, draftId);
    if (row?.codeChanges === 1) authorizeCodeChanges(db, principalId, sessionId);
    if (!row) throw new SessionProfileError(409, "This draft preference is unavailable.");
    // A save during the first turn is for its NEXT admission; the running profile stays frozen.
    db.query(
      "INSERT INTO session_worker_profiles (session_id, preference, updated_at, updated_by, code_changes) VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_id) DO NOTHING",
    ).run(sessionId, row.preference, now, principalId, row.codeChanges);
    db.query("DELETE FROM draft_worker_profiles WHERE principal_id = ? AND draft_id = ?").run(
      principalId,
      draftId,
    );
  }).immediate();
}

/** The profile a session's latest turn was admitted with. */
export function recordSessionProfile(
  db: Database,
  sessionId: string,
  origin: "interactive" | "voice",
  actualProfile: Profile,
  now: number,
) {
  db.query(
    "INSERT INTO session_worker_profiles (session_id, preference, updated_at, updated_by, origin, actual_profile) VALUES (?, 'governed', ?, 'host', ?, ?) ON CONFLICT(session_id) DO UPDATE SET origin = excluded.origin, actual_profile = excluded.actual_profile",
  ).run(sessionId, now, origin, actualProfile);
}

/**
 * A principal's saved preference for a session or a draft, checked and
 * stored in one transaction. `policyProfiles` is the brain's policy profile
 * for each origin, resolved where the request arrived. The login is checked
 * against the clock inside the transaction (#4176); `now`, stamped before the
 * wait for the writer, records `updated_at` and drives the draft cleanup.
 */
export function saveProfile(
  db: Database,
  principalId: string,
  kind: "session" | "draft",
  id: string,
  preference: Profile,
  policyProfiles: Record<"interactive" | "voice", Profile>,
  now: number,
) {
  db.transaction(() => {
    authorizeProfile(db, principalId, Date.now());
    let origin: "interactive" | "voice" = "interactive";
    if (kind === "session") {
      if (!db.query("SELECT 1 FROM sessions WHERE id = ?").get(id))
        throw new SessionProfileError(404, "This chat is not known to the host.");
      const row = db
        .query("SELECT origin FROM session_worker_profiles WHERE session_id = ?")
        .get(id) as { origin: "interactive" | "voice" } | null;
      origin = row?.origin ?? "interactive";
    }
    if (origin === "voice") throw new SessionProfileError(409, "Voice uses this brain's policy.");
    if (preference === "governed" && policyProfiles[origin] === "strict")
      throw new SessionProfileError(409, "Set by this brain's policy.");
    if (kind === "session") {
      db.query(
        "INSERT INTO session_worker_profiles (session_id, preference, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET preference = excluded.preference, updated_at = excluded.updated_at, updated_by = excluded.updated_by",
      ).run(id, preference, now, principalId);
    } else {
      // Expired principals cannot use their old preferences; bounded cleanup does not evict a live confirmed choice.
      db.query(
        "DELETE FROM draft_worker_profiles WHERE principal_id NOT IN (SELECT id FROM principals WHERE revoked_at IS NULL AND expires_at > ?)",
      ).run(now);
      if (
        !draftProfile(db, principalId, id) &&
        (db.query("SELECT COUNT(*) AS n FROM draft_worker_profiles").get() as { n: number }).n >=
          SESSION_DRAFT_LIMITS.maxDrafts
      )
        throw new SessionProfileError(507, "The host cannot keep another draft preference yet.");
      db.query(
        "INSERT INTO draft_worker_profiles (principal_id, draft_id, preference, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(principal_id, draft_id) DO UPDATE SET preference = excluded.preference, updated_at = excluded.updated_at",
      ).run(principalId, id, preference, now);
    }
  }).immediate();
}

/** An authenticated session/draft switch, committed before the API acknowledges it. */
export function saveCodeChanges(
  db: Database,
  principalId: string,
  kind: "session" | "draft",
  id: string,
  enabled: boolean,
  now: number,
) {
  db.transaction(() => {
    authorizeProfile(db, principalId, Date.now());
    if (kind === "session") {
      authorizeCodeChanges(db, principalId, id);
      db.query(
        "INSERT INTO session_worker_profiles (session_id,preference,updated_at,updated_by,code_changes) VALUES (?,'governed',?,?,?) ON CONFLICT(session_id) DO UPDATE SET code_changes=excluded.code_changes,updated_at=excluded.updated_at,updated_by=excluded.updated_by",
      ).run(id, now, principalId, Number(enabled));
    } else {
      db.query(
        "DELETE FROM draft_worker_profiles WHERE principal_id NOT IN (SELECT id FROM principals WHERE revoked_at IS NULL AND expires_at > ?)",
      ).run(now);
      if (
        !draftProfile(db, principalId, id) &&
        (db.query("SELECT COUNT(*) AS n FROM draft_worker_profiles").get() as { n: number }).n >=
          SESSION_DRAFT_LIMITS.maxDrafts
      )
        throw new SessionProfileError(507, "The host cannot keep another draft preference yet.");
      db.query(
        "INSERT INTO draft_worker_profiles (principal_id,draft_id,preference,updated_at,code_changes) VALUES (?,?,'governed',?,?) ON CONFLICT(principal_id,draft_id) DO UPDATE SET code_changes=excluded.code_changes,updated_at=excluded.updated_at",
      ).run(principalId, id, now, Number(enabled));
    }
  }).immediate();
}

/** A refusal keeps its class and status across the worker. */
registerWireError(
  "SessionProfileError",
  (error) =>
    new SessionProfileError(error.fields.status as SessionProfileError["status"], error.message),
);

export function setup(db: Database) {
  return {
    saveCodeChanges: (
      principalId: string,
      kind: "session" | "draft",
      id: string,
      enabled: boolean,
      now: number,
    ) => saveCodeChanges(db, principalId, kind, id, enabled, now),
    save: (
      principalId: string,
      kind: "session" | "draft",
      id: string,
      preference: Profile,
      policyProfiles: Record<"interactive" | "voice", Profile>,
      now: number,
    ) => saveProfile(db, principalId, kind, id, preference, policyProfiles, now),
    bind: (principalId: string, draftId: string, sessionId: string, now: number) =>
      bindDraftProfile(db, principalId, draftId, sessionId, now),
    record: (
      sessionId: string,
      origin: "interactive" | "voice",
      actualProfile: Profile,
      now: number,
    ) => recordSessionProfile(db, sessionId, origin, actualProfile, now),
  };
}

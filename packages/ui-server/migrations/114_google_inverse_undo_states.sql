-- The owner's undo of a recorded Gmail inverse (#4217) adds two states:
-- `undoing` (claimed by one undo, dispatching or about to) and `undone` (used,
-- its snapshot dropped). SQLite cannot change a CHECK in place, so the table
-- is rebuilt exactly as 111 made it, with only the wider state CHECK; every
-- row is kept as it was, and its one index is made again. No trigger or view
-- names the table.
CREATE TABLE google_inverses_next (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  inverse_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  brain_id TEXT NOT NULL,
  account_identity TEXT NOT NULL,
  operation TEXT NOT NULL,
  decision_event_id INTEGER NOT NULL,
  state TEXT NOT NULL
    CHECK (state IN ('prepared', 'confirmed', 'unknown', 'undoing', 'undone')),
  inverse_json TEXT NOT NULL
    CHECK (json_valid(inverse_json) AND json_type(inverse_json) = 'object'),
  precondition_json TEXT NOT NULL
    CHECK (json_valid(precondition_json)
      AND json_type(precondition_json) = 'object'),
  snapshot BLOB,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, inverse_id),
  UNIQUE (session_id, call_id),
  CHECK (
    expires_at > created_at AND
    expires_at <= created_at +
      CASE WHEN operation = 'gmail.trash'
           THEN 2592000000 ELSE 604800000 END
  )
);
INSERT INTO google_inverses_next (session_id, inverse_id, call_id, turn_id, principal_id, brain_id, account_identity, operation,
    decision_event_id, state, inverse_json, precondition_json, snapshot, created_at, expires_at)
  SELECT session_id, inverse_id, call_id, turn_id, principal_id, brain_id, account_identity, operation,
    decision_event_id, state, inverse_json, precondition_json, snapshot, created_at, expires_at FROM google_inverses;
DROP TABLE google_inverses;
ALTER TABLE google_inverses_next RENAME TO google_inverses;
CREATE INDEX google_inverses_expiry ON google_inverses(expires_at);

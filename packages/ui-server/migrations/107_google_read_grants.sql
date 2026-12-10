-- Google read authority and dialog are session-owned, never provider history.
CREATE TABLE google_read_grants (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  brain_id TEXT NOT NULL,
  account_identity TEXT NOT NULL,
  operation TEXT NOT NULL,
  host_epoch TEXT NOT NULL,
  policy_hash TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  answered_count INTEGER NOT NULL DEFAULT 0 CHECK (answered_count BETWEEN 0 AND 100),
  UNIQUE (session_id, principal_id, brain_id, account_identity, operation)
);
CREATE INDEX google_read_grants_brain ON google_read_grants(brain_id);
-- An answer is recorded pending and selected once the credential's check passes (#5388); only selected
-- answers are shown to the owner. A read declined before its answer is selected is never shown, even when
-- its delete fails. One declined after selection is hidden by the running host; if its delete failed too,
-- a restart can show it as answered.
CREATE TABLE google_read_answers (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  answer_json TEXT NOT NULL,
  selected INTEGER NOT NULL DEFAULT 0 CHECK (selected IN (0, 1))
);
CREATE INDEX google_read_answers_session ON google_read_answers(session_id, at, id);

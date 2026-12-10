-- What this chat's own Gmail results named (#5268): display data for a later read's card, never provider history.
CREATE TABLE google_read_items (
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('thread', 'message')),
  item_id TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  item_json TEXT NOT NULL,
  PRIMARY KEY (session_id, kind, item_id)
);
CREATE INDEX google_read_items_age ON google_read_items(session_id, seen_at);
-- A chat whose record may lack a name one of its results gave (#5268 review F1): there a missing row
-- names nothing rather than claiming the mail never came from the chat. Kept for the chat's life.
CREATE TABLE google_read_item_gaps (
  session_id TEXT PRIMARY KEY,
  since INTEGER NOT NULL,
  cause TEXT NOT NULL CHECK (cause IN ('record_failed', 'evicted', 'predates_record')),
  detail TEXT
);
-- Every chat that exists now began before the record, so its earlier results may be missing from it.
INSERT INTO google_read_item_gaps (session_id, since, cause) SELECT id, CAST(strftime('%s', 'now') AS INTEGER) * 1000, 'predates_record' FROM sessions;

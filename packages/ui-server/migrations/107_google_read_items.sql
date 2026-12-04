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

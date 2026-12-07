-- A content-free mark on each chat that received a Google tool result of either view (#5124): it says
-- only that the chat holds Google data, and since when. Disconnect lists these chats; chat deletion
-- removes the mark with the chat.
CREATE TABLE google_chat_markers (
  session_id TEXT PRIMARY KEY,
  marked_at INTEGER NOT NULL
);
-- Chats that received a Google result before the mark existed: a model's returned Gmail call or its taint,
-- the names its results gave, or an answered Google read. Retired chats are left out.
INSERT OR IGNORE INTO google_chat_markers (session_id, marked_at)
  SELECT session_id, MIN(at) FROM governance_events
  WHERE session_id IS NOT NULL AND (
    (kind = 'google_call' AND json_extract(payload, '$.outcome') = 'returned' AND json_extract(payload, '$.tool') <> 'gmail_message_body')
    OR (kind = 'taint' AND json_extract(payload, '$.source') = 'google_result'))
    AND session_id NOT IN (SELECT id FROM chat_retired_identities WHERE kind = 'session')
  GROUP BY session_id;
INSERT OR IGNORE INTO google_chat_markers (session_id, marked_at)
  SELECT session_id, MIN(seen_at) FROM google_read_items
  WHERE session_id NOT IN (SELECT id FROM chat_retired_identities WHERE kind = 'session') GROUP BY session_id;
INSERT OR IGNORE INTO google_chat_markers (session_id, marked_at)
  SELECT session_id, MIN(at) FROM google_read_answers
  WHERE session_id NOT IN (SELECT id FROM chat_retired_identities WHERE kind = 'session') GROUP BY session_id;
-- The Google note rule's record of a chat's results (#5126), content-free: `content` (key '') says the chat
-- received a Google content result, so its writes are checked; `id` holds the hash of a Gmail thread, message
-- or draft id a result returned; `body` holds, under the hash of one content result's message body, the packed
-- 8-byte hashes of every run of 40 consecutive normalised words in it. No text is kept. Chat deletion removes
-- the rows with the chat, and disconnect purges them but a kept chat's.
CREATE TABLE google_note_prints (
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('content', 'id', 'body')),
  key TEXT NOT NULL,
  windows BLOB,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, kind, key)
) WITHOUT ROWID;

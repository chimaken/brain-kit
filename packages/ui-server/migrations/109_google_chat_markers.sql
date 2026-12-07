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
-- Each chat deletion a Google disconnect started (#5571), recorded before the deletion starts: a later
-- disconnect continues an unfinished one only when it is recorded here, because whoever starts a deletion
-- chooses its operation id. Content-free: an operation id and a chat id.
CREATE TABLE google_disconnect_deletions (
  operation_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  started_at INTEGER NOT NULL
);

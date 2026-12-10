-- A content-free mark on each chat that received a Google tool result of either view (#5124), one per
-- Google account whose data the chat holds (#5547): the account address as the training gate normalizes it,
-- and since when. Disconnect lists these chats; a turn's inference and a voice provider are admitted only
-- under a training confirmation for each account; a handoff copies them to its destination; chat deletion
-- removes them with the chat. An empty account names one the host did not record, and no confirmation
-- covers it.
CREATE TABLE google_chat_markers (
  session_id TEXT NOT NULL,
  account TEXT NOT NULL,
  marked_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, account)
);
-- Chats that received a Google result before the mark existed: a model's returned Gmail call or its taint,
-- the names its results gave, or an answered Google read. Retired chats are left out. None of these recorded
-- the account, so each is marked with an account the host did not record.
INSERT OR IGNORE INTO google_chat_markers (session_id, account, marked_at)
  SELECT session_id, '', MIN(at) FROM governance_events
  WHERE session_id IS NOT NULL AND (
    (kind = 'google_call' AND json_extract(payload, '$.outcome') = 'returned' AND json_extract(payload, '$.tool') <> 'gmail_message_body')
    OR (kind = 'taint' AND json_extract(payload, '$.source') = 'google_result'))
    AND session_id NOT IN (SELECT id FROM chat_retired_identities WHERE kind = 'session')
  GROUP BY session_id;
INSERT OR IGNORE INTO google_chat_markers (session_id, account, marked_at)
  SELECT session_id, '', MIN(seen_at) FROM google_read_items
  WHERE session_id NOT IN (SELECT id FROM chat_retired_identities WHERE kind = 'session') GROUP BY session_id;
INSERT OR IGNORE INTO google_chat_markers (session_id, account, marked_at)
  SELECT session_id, '', MIN(at) FROM google_read_answers
  WHERE session_id NOT IN (SELECT id FROM chat_retired_identities WHERE kind = 'session') GROUP BY session_id;

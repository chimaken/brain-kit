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
-- The Google note rule's record of a chat's results (#5126), content-free: `covered` (key '') says the record
-- began with the chat's first Google result, so it holds every result delivered since; `content` (key '') says
-- the chat received a Google content result, so its writes are checked; `id` holds the hash of a Gmail thread,
-- message or draft id a result returned; `body` holds, under the hash of one content result's message body, the
-- packed 8-byte hashes of every run of 40 consecutive normalised words in it; `gap` (keyed by its cause) says the
-- record lacks what came before it or was found missing or damaged, so the chat's coverage is unknown. `owner` is
-- the one commit that added a row, NULL once another commit holds it too or for a row no commit owns: a result
-- withheld after its commit takes back exactly its own rows. No text is kept. Chat deletion removes the rows with
-- the chat, and disconnect purges them but a kept chat's.
CREATE TABLE google_note_prints (
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('covered', 'content', 'id', 'body', 'gap')),
  key TEXT NOT NULL,
  windows BLOB,
  recorded_at INTEGER NOT NULL,
  owner TEXT,
  PRIMARY KEY (session_id, kind, key)
);
-- Every chat marked above received Google results before the note rule's record began: what they were cannot
-- be known now, so its coverage is a gap, never "no mail".
INSERT OR IGNORE INTO google_note_prints (session_id, kind, key, windows, recorded_at, owner)
  SELECT session_id, 'gap', 'predates_record', NULL, marked_at, NULL FROM google_chat_markers;
-- Each chat deletion a Google disconnect started (#5571), recorded before the deletion starts: a later
-- disconnect continues an unfinished one only when it is recorded here, because whoever starts a deletion
-- chooses its operation id. Content-free: an operation id and a chat id.
CREATE TABLE google_disconnect_deletions (
  operation_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  started_at INTEGER NOT NULL
);

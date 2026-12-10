-- The owner's "does not train on my data" confirmations (#5127; ruling 7, Nov 30 Q7): one per brain,
-- recipient (a model provider by backend, billing and exact inference origin, or a voice provider) and
-- Google account. Dated, listed and withdrawn by the owner; a withdrawal applies to the next call.
CREATE TABLE google_training_confirmations (
  id TEXT PRIMARY KEY,
  brain_id TEXT NOT NULL,
  recipient_key TEXT NOT NULL,
  recipient_json TEXT NOT NULL,
  account TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  confirmed_at INTEGER NOT NULL,
  UNIQUE (brain_id, recipient_key, account)
);

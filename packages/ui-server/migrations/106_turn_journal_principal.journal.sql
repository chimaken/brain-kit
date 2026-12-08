-- Record the executing principal on each journal turn so journal read routes
-- enforce Option B per-turn principal ownership (#4392). Earlier rows remain
-- NULL and stay readable only to owner and ambient principals (fail closed).
ALTER TABLE journal.turn_journal_turns ADD COLUMN principal_id TEXT;

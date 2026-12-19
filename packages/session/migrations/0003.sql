CREATE TABLE command_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  mode TEXT NOT NULL CHECK (mode IN ('ask', 'plan', 'code')),
  model_id TEXT,
  digest TEXT NOT NULL
) STRICT;

CREATE TABLE command_runs (
  id INTEGER PRIMARY KEY,
  request_key TEXT NOT NULL UNIQUE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  input TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  events TEXT NOT NULL CHECK (json_valid(events)),
  checkpoint TEXT NOT NULL CHECK (json_valid(checkpoint)),
  digest TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX command_history ON command_runs(conversation_id, id);

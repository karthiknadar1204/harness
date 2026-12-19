CREATE TABLE context_runs (
  operation_id TEXT PRIMARY KEY REFERENCES operations(id),
  request_key TEXT NOT NULL UNIQUE,
  digest TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  connection TEXT NOT NULL,
  destination TEXT NOT NULL,
  mode TEXT NOT NULL,
  prompt TEXT NOT NULL,
  result TEXT CHECK(json_valid(result)),
  result_digest TEXT,
  approved_at INTEGER,
  created_at INTEGER NOT NULL,
  CHECK ((result IS NULL) = (result_digest IS NULL))
) STRICT;
CREATE INDEX context_history ON context_runs(conversation_id,connection,destination,created_at);
CREATE TABLE context_steps (
  operation_id TEXT NOT NULL REFERENCES context_runs(operation_id),
  position INTEGER NOT NULL,
  data TEXT NOT NULL CHECK(json_valid(data)),
  digest TEXT NOT NULL,
  PRIMARY KEY(operation_id,position)
) STRICT;

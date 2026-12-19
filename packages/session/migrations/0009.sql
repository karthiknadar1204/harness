CREATE TABLE process_runs (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  request TEXT NOT NULL CHECK(json_valid(request)),
  digest TEXT NOT NULL CHECK(length(digest)=64),
  output TEXT CHECK(output IS NULL OR json_valid(output)),
  output_digest TEXT CHECK(output_digest IS NULL OR length(output_digest)=64),
  inspected_at INTEGER,
  CHECK((output IS NULL) = (output_digest IS NULL)),
  CHECK(inspected_at IS NULL OR output IS NULL)
) STRICT;
CREATE UNIQUE INDEX active_process ON process_runs(conversation_id)
  WHERE output IS NULL AND inspected_at IS NULL;
CREATE INDEX process_history ON process_runs(conversation_id);

CREATE TABLE verification_reports (
  id INTEGER PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  turn_id TEXT NOT NULL REFERENCES edit_actions(id),
  report TEXT NOT NULL CHECK(length(report) BETWEEN 1 AND 8192),
  digest TEXT NOT NULL CHECK(length(digest)=64),
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX verification_history ON verification_reports(conversation_id,turn_id);

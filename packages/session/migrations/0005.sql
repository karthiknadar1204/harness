CREATE TABLE generations (
  call_id TEXT PRIMARY KEY,
  request_key TEXT NOT NULL UNIQUE,
  request_digest TEXT NOT NULL,
  turn_operation TEXT NOT NULL REFERENCES operations(id),
  step_operation TEXT NOT NULL UNIQUE REFERENCES operations(id),
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  connection TEXT NOT NULL CHECK(connection IN ('managed','direct','local')),
  destination TEXT NOT NULL,
  model_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  generation_id TEXT,
  provider TEXT NOT NULL,
  usage TEXT CHECK(json_valid(usage)),
  remote_status TEXT,
  last_seq INTEGER NOT NULL DEFAULT 0,
  output_bytes INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX conversation_usage ON generations(conversation_id,created_at);
CREATE TABLE generation_events (
  call_id TEXT NOT NULL REFERENCES generations(call_id),
  sequence INTEGER NOT NULL,
  event TEXT NOT NULL CHECK(json_valid(event)),
  digest TEXT NOT NULL,
  PRIMARY KEY (call_id,sequence)
) STRICT;

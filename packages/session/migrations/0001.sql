CREATE TABLE journal_scope (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  digest TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('account','project'))
) STRICT;

CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE turns (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  task_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position > 0),
  UNIQUE (conversation_id, position),
  UNIQUE (conversation_id, id)
) STRICT;

CREATE TABLE operations (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('turn','tool-action','model-call','model-preference')),
  request_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  intent TEXT NOT NULL CHECK (json_valid(intent)),
  conversation_id TEXT,
  turn_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('claimed','running','uncertain','succeeded','failed','cancelled')),
  attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  lease_token TEXT,
  lease_until INTEGER,
  result_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (kind, request_key),
  FOREIGN KEY (conversation_id, turn_id) REFERENCES turns(conversation_id, id),
  CHECK ((kind = 'model-preference') = (conversation_id IS NULL AND turn_id IS NULL)),
  CHECK ((conversation_id IS NULL) = (turn_id IS NULL)),
  CHECK ((status = 'running') = (lease_token IS NOT NULL)),
  CHECK ((status = 'running') = (lease_until IS NOT NULL))
) STRICT;

CREATE UNIQUE INDEX one_active_turn ON operations(conversation_id)
  WHERE kind = 'turn' AND status IN ('claimed','running','uncertain');
CREATE UNIQUE INDEX one_submission_per_turn ON operations(turn_id) WHERE kind = 'turn';
CREATE INDEX expiring_leases ON operations(lease_until) WHERE status = 'running';

CREATE TABLE events (
  operation_id TEXT NOT NULL REFERENCES operations(id),
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL,
  evidence_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (operation_id, sequence)
) STRICT;

CREATE INDEX pending_steps ON operations(turn_id)
  WHERE kind IN ('model-call','tool-action') AND status IN ('claimed','running','uncertain');

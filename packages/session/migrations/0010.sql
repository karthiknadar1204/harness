CREATE TABLE conversation_states (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK(mode IN ('ask','plan','code')),
  model_id TEXT,
  digest TEXT NOT NULL CHECK(length(digest)=64)
) STRICT;

INSERT INTO conversation_states SELECT conversation_id,mode,model_id,digest FROM command_state;

CREATE TABLE conversation_branches (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  parent_id TEXT NOT NULL,
  CHECK(conversation_id <> parent_id)
) STRICT;

CREATE TABLE conversation_entries (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  entry_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  digest TEXT NOT NULL CHECK(length(digest)=64),
  PRIMARY KEY(conversation_id,ordinal),
  UNIQUE(conversation_id,source_id,entry_id),
  CHECK(conversation_id <> source_id)
) STRICT;
CREATE INDEX entry_source ON conversation_entries(source_id);

CREATE TABLE pending_reviews (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  tool TEXT NOT NULL,
  summary TEXT NOT NULL,
  owner INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  digest TEXT NOT NULL CHECK(length(digest)=64)
) STRICT;
CREATE INDEX conversation_reviews ON pending_reviews(conversation_id,created_at);

CREATE TABLE erased_requests (
  digest TEXT PRIMARY KEY CHECK(length(digest)=64)
) STRICT;

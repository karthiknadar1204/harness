CREATE TABLE learning_settings (
  id INTEGER PRIMARY KEY CHECK(id=1),
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  recall INTEGER NOT NULL CHECK(recall IN (0,1))
) STRICT;
INSERT INTO learning_settings (id,enabled,recall) VALUES (1,0,1);

CREATE TABLE learning_jobs (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  revision TEXT NOT NULL CHECK(length(revision)=64),
  policy INTEGER NOT NULL CHECK(policy>0),
  status TEXT NOT NULL CHECK(status IN ('queued','running','proposed','skipped','failed')),
  attempt INTEGER NOT NULL DEFAULT 0 CHECK(attempt>=0),
  lease_token TEXT,
  lease_until INTEGER,
  evidence TEXT CHECK(evidence IS NULL OR (json_valid(evidence) AND length(evidence)<=16384)),
  digest TEXT CHECK(digest IS NULL OR length(digest)=64),
  cost_usd REAL NOT NULL DEFAULT 0 CHECK(cost_usd>=0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK((lease_token IS NOT NULL)=(status='running')),
  CHECK((lease_until IS NOT NULL)=(status='running')),
  CHECK((evidence IS NOT NULL)=(status IN ('queued','running'))),
  CHECK((digest IS NULL)=(evidence IS NULL)),
  UNIQUE(conversation_id,revision,policy)
) STRICT;
CREATE INDEX learning_queue ON learning_jobs(status,created_at)
  WHERE status IN ('queued','running');

CREATE TABLE memory_topics (
  id TEXT PRIMARY KEY,
  topic TEXT NOT NULL UNIQUE,
  revision INTEGER NOT NULL CHECK(revision >= 0)
) STRICT;

CREATE TABLE memory_revisions (
  id TEXT NOT NULL REFERENCES memory_topics(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision > 0),
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','approved','superseded','rejected','suppressed','expired','stale')),
  text TEXT NOT NULL CHECK(length(text) BETWEEN 1 AND 384),
  evidence TEXT NOT NULL CHECK(json_valid(evidence)),
  project_id TEXT CHECK(project_id IS NULL OR length(project_id)=64),
  created_at INTEGER NOT NULL,
  digest TEXT NOT NULL CHECK(length(digest)=64),
  PRIMARY KEY (id,revision)
) STRICT;
CREATE UNIQUE INDEX current_memory ON memory_revisions(id,status) WHERE status IN ('approved','pending');
CREATE INDEX project_memory ON memory_revisions(project_id,status);
CREATE INDEX conversation_memory ON memory_revisions(conversation_id);
CREATE INDEX memory_job ON memory_revisions(job_id);

CREATE TRIGGER remove_empty_memory AFTER DELETE ON memory_revisions
WHEN NOT EXISTS (SELECT 1 FROM memory_revisions WHERE id=OLD.id)
BEGIN
  DELETE FROM memory_topics WHERE id=OLD.id;
END;

CREATE TABLE action_runs (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  tool TEXT NOT NULL CHECK(tool IN ('commit','push','pr','hook','mcp')),
  digest TEXT NOT NULL CHECK(length(digest)=64),
  recovery TEXT CHECK(recovery IS NULL OR (json_valid(recovery) AND length(recovery)<=4096)),
  owner INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('running','uncertain','completed','failed')),
  checksum TEXT NOT NULL CHECK(length(checksum)=64),
  CHECK ((tool IN ('commit','push','pr'))=(recovery IS NOT NULL))
) STRICT;
CREATE INDEX conversation_actions ON action_runs(conversation_id,created_at);
CREATE UNIQUE INDEX outstanding_publication ON action_runs((1))
  WHERE recovery IS NOT NULL AND status IN ('running','uncertain');

CREATE TABLE hook_grants (
  name TEXT PRIMARY KEY,
  event TEXT NOT NULL CHECK(event IN ('manual','before-commit','after-verify')),
  digest TEXT NOT NULL CHECK(length(digest)=64)
) STRICT;

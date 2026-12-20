CREATE TABLE history_shares (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  owner_digest TEXT NOT NULL CHECK(length(owner_digest)=64),
  export_id TEXT NOT NULL UNIQUE,
  revision INTEGER NOT NULL CHECK(revision>0),
  phase TEXT NOT NULL CHECK(phase IN ('queued','confirmed','paused','deleted')),
  content_digest TEXT NOT NULL CHECK(length(content_digest)=64),
  payload TEXT CHECK(payload IS NULL OR json_valid(payload)),
  checksum TEXT NOT NULL CHECK(length(checksum)=64),
  CHECK((phase='queued')=(payload IS NOT NULL)),
  PRIMARY KEY(conversation_id,owner_digest)
) STRICT;

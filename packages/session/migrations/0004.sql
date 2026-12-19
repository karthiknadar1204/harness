CREATE TABLE tool_decisions (
  id INTEGER PRIMARY KEY,
  request_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  mode TEXT NOT NULL CHECK(mode IN ('ask','plan','code')),
  tool TEXT NOT NULL CHECK(tool IN ('read','create','run','unknown')),
  digest TEXT NOT NULL CHECK(length(digest)=64),
  decision TEXT NOT NULL CHECK(decision IN ('allowed','approved','denied','changed','cancelled','unattended','duplicate')),
  created_at INTEGER NOT NULL
) STRICT;

CREATE UNIQUE INDEX tool_dispatch ON tool_decisions(request_id)
  WHERE decision IN ('allowed','approved');

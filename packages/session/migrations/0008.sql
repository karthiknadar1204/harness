ALTER TABLE edit_results ADD COLUMN outcome TEXT NOT NULL DEFAULT 'applied'
  CHECK(outcome IN ('applied','skipped'));

CREATE TABLE tool_decisions_v8 (
  id INTEGER PRIMARY KEY,
  request_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  mode TEXT NOT NULL CHECK(mode IN ('ask','plan','code')),
  tool TEXT NOT NULL CHECK(tool IN ('read','create','edit','run','unknown')),
  digest TEXT NOT NULL CHECK(length(digest)=64),
  decision TEXT NOT NULL CHECK(decision IN ('allowed','approved','denied','changed','cancelled','unattended','duplicate')),
  created_at INTEGER NOT NULL
) STRICT;

INSERT INTO tool_decisions_v8
  SELECT id,request_id,conversation_id,mode,tool,digest,decision,created_at FROM tool_decisions;
DROP TABLE tool_decisions;
ALTER TABLE tool_decisions_v8 RENAME TO tool_decisions;

CREATE UNIQUE INDEX tool_dispatch ON tool_decisions(request_id)
  WHERE decision IN ('allowed','approved');

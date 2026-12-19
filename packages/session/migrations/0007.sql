CREATE TABLE edit_actions (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  undo_of TEXT REFERENCES edit_actions(id),
  data TEXT NOT NULL CHECK(json_valid(data)),
  digest TEXT NOT NULL CHECK(length(digest)=64),
  approved_at INTEGER NOT NULL
) STRICT;
CREATE INDEX edit_history ON edit_actions(conversation_id,approved_at);
CREATE INDEX inverse_actions ON edit_actions(undo_of);
CREATE TABLE edit_results (
  action_id TEXT NOT NULL REFERENCES edit_actions(id),
  path TEXT NOT NULL,
  digest TEXT NOT NULL CHECK(length(digest)=64),
  completed_at INTEGER NOT NULL,
  PRIMARY KEY(action_id,path)
) STRICT;

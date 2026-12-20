CREATE TABLE context_summaries (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  connection TEXT NOT NULL CHECK(connection IN ('managed','direct','local')),
  destination TEXT NOT NULL,
  project_version TEXT NOT NULL CHECK(length(project_version)=64),
  covered TEXT NOT NULL CHECK(json_valid(covered) AND json_type(covered)='array'),
  summary TEXT NOT NULL CHECK(json_valid(summary) AND json_type(summary)='object'),
  digest TEXT NOT NULL CHECK(length(digest)=64),
  PRIMARY KEY(conversation_id,connection,destination,project_version)
) STRICT;

CREATE INDEX summary_candidates ON context_runs(
  conversation_id, connection, destination, json_extract(result,'$.projectVersion'), created_at
) WHERE json_extract(result,'$.reason')='complete';

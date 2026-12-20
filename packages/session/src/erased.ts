import type { Database } from "bun:sqlite";
import { fingerprint } from "@repo/contracts/operations";

export function requestErased(db: Database, key: string) {
  return Boolean(db.query("SELECT 1 FROM erased_requests WHERE digest=?").get(fingerprint(key)));
}

export function retireRequests(db: Database, conversationId: string) {
  using keys = db.prepare<{ request_key: string }, [string]>(`
    SELECT request_key FROM command_runs WHERE conversation_id=?1
    UNION ALL SELECT request_key FROM operations WHERE conversation_id=?1 AND kind='turn'
    UNION ALL SELECT request_key FROM generations WHERE conversation_id=?1
    UNION ALL SELECT call_id FROM generations WHERE conversation_id=?1 AND call_id<>request_key
  `);
  using insert = db.prepare(
    "INSERT INTO erased_requests(digest) VALUES (?) ON CONFLICT DO NOTHING",
  );
  for (const row of keys.iterate(conversationId)) insert.run(fingerprint(row.request_key));
}

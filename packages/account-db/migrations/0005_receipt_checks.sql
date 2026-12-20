ALTER TABLE "generations" ADD COLUMN "receipt_checked_at" timestamp with time zone;--> statement-breakpoint
UPDATE generations g SET activity = CASE WHEN g.purpose = 'plan' THEN 'plan' ELSE 'coding' END
FROM operations o WHERE g.operation_id = o.id AND (
  (g.activity = 'summary' AND o.key LIKE 'summary-%') OR
  (g.activity = 'learning' AND o.key ~ '^review-[0-9a-f]{64}$' AND g.purpose <> 'answer') OR
  (g.activity = 'delegation' AND o.key ~ '^delegate-[0-9a-f]{64}$' AND g.purpose <> 'context')
);

ALTER TABLE "generation_charges" ADD COLUMN "reconciled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE generation_charges c SET reconciled = true
FROM operations o WHERE c.operation_id = o.id AND
  (o.finished_at IS NULL OR c.created_at > o.finished_at OR c.source NOT IN ('gateway','preflight'));--> statement-breakpoint
ALTER TABLE "generations" ADD COLUMN "activity" varchar(16);--> statement-breakpoint
UPDATE generations g SET activity = CASE
  WHEN o.key ~ '^delegate-[0-9a-f]{64}$' THEN 'delegation'
  WHEN o.key ~ '^review-[0-9a-f]{64}$' THEN 'learning'
  WHEN o.key LIKE 'summary-%' THEN 'summary'
  WHEN g.purpose = 'plan' THEN 'plan'
  ELSE 'coding'
END FROM operations o WHERE o.id = g.operation_id;--> statement-breakpoint
ALTER TABLE "generations" ALTER COLUMN "activity" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "operations_usage_idx" ON "operations" USING btree ("user_id","kind","created_at");--> statement-breakpoint
ALTER TABLE "generations" ADD CONSTRAINT "generations_activity_valid" CHECK ("generations"."activity" IN ('coding','plan','summary','learning','delegation'));

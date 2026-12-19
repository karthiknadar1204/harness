CREATE TYPE "public"."attempt_outcome" AS ENUM('succeeded', 'failed', 'cancelled', 'not-applied');--> statement-breakpoint
CREATE TYPE "public"."operation_status" AS ENUM('claimed', 'running', 'succeeded', 'failed', 'cancelled', 'uncertain');--> statement-breakpoint
CREATE TABLE "operation_attempts" (
	"operation_id" uuid NOT NULL,
	"attempt" integer NOT NULL,
	"token" uuid DEFAULT gen_random_uuid() NOT NULL,
	"lease_until" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"outcome" "attempt_outcome",
	"evidence_id" varchar(128),
	CONSTRAINT "operation_attempts_operation_id_attempt_pk" PRIMARY KEY("operation_id","attempt"),
	CONSTRAINT "attempts_positive" CHECK ("operation_attempts"."attempt" > 0),
	CONSTRAINT "attempts_finished_valid" CHECK (("operation_attempts"."outcome" IS NULL) = ("operation_attempts"."finished_at" IS NULL)),
	CONSTRAINT "attempts_evidence_valid" CHECK (("operation_attempts"."outcome" IS DISTINCT FROM 'not-applied' OR "operation_attempts"."evidence_id" IS NOT NULL) AND ("operation_attempts"."evidence_id" IS NULL OR length(trim("operation_attempts"."evidence_id")) > 0))
);
--> statement-breakpoint
CREATE TABLE "operations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"kind" varchar(32) NOT NULL,
	"key" varchar(128) NOT NULL,
	"fingerprint" varchar(64) NOT NULL,
	"status" "operation_status" NOT NULL,
	"attempt" integer NOT NULL,
	"result_id" varchar(128),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "operations_attempt_valid" CHECK ("operations"."attempt" >= 0),
	CONSTRAINT "operations_finished_valid" CHECK (("operations"."status" IN ('succeeded', 'failed', 'cancelled')) = ("operations"."finished_at" IS NOT NULL)),
	CONSTRAINT "operations_result_valid" CHECK ("operations"."result_id" IS NULL OR ("operations"."status" = 'succeeded' AND length("operations"."result_id") > 0))
);
--> statement-breakpoint
ALTER TABLE "operation_attempts" ADD CONSTRAINT "operation_attempts_operation_id_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."operations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operations" ADD CONSTRAINT "operations_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "operations_user_kind_key_idx" ON "operations" USING btree ("user_id","kind","key");
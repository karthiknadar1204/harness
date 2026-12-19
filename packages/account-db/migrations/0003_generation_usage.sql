CREATE TABLE "generation_charges" (
	"source" varchar(256) NOT NULL,
	"charge_id" varchar(256) NOT NULL,
	"operation_id" uuid NOT NULL,
	"attempt" integer NOT NULL,
	"provider" varchar(256) NOT NULL,
	"usage" jsonb NOT NULL,
	"amount_usd" numeric NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "generation_charges_source_charge_id_pk" PRIMARY KEY("source","charge_id"),
	CONSTRAINT "generation_charges_nonnegative" CHECK ("generation_charges"."amount_usd">=0)
);
--> statement-breakpoint
CREATE TABLE "generations" (
	"operation_id" uuid PRIMARY KEY NOT NULL,
	"model_id" varchar(256) NOT NULL,
	"purpose" varchar(16) NOT NULL,
	"mode" varchar(16) NOT NULL,
	"max_output_tokens" integer NOT NULL,
	"pricing" jsonb NOT NULL,
	"provider" varchar(256) NOT NULL,
	"generation_id" varchar(256),
	"currency" varchar(3) NOT NULL,
	"reserved_usd" numeric NOT NULL,
	"charged_usd" numeric,
	"usage" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "generations_budget_valid" CHECK ("generations"."reserved_usd" > 0 AND "generations"."charged_usd" >= 0 AND "generations"."currency" = 'USD'),
	CONSTRAINT "generations_purpose_valid" CHECK ("generations"."purpose" IN ('answer','context','plan')),
	CONSTRAINT "generations_mode_valid" CHECK ("generations"."mode" IN ('ask','plan','code')),
	CONSTRAINT "generations_output_valid" CHECK ("generations"."max_output_tokens" > 0)
);
--> statement-breakpoint
ALTER TABLE "generation_charges" ADD CONSTRAINT "generation_charges_operation_id_generations_operation_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."generations"("operation_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generation_charges" ADD CONSTRAINT "generation_charges_operation_id_attempt_operation_attempts_operation_id_attempt_fk" FOREIGN KEY ("operation_id","attempt") REFERENCES "public"."operation_attempts"("operation_id","attempt") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "generations" ADD CONSTRAINT "generations_operation_id_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."operations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "generation_charges_attempt_idx" ON "generation_charges" USING btree ("operation_id","attempt");--> statement-breakpoint
CREATE UNIQUE INDEX "generations_provider_id_idx" ON "generations" USING btree ("generation_id");
CREATE TABLE "history_messages" (
	"user_id" text NOT NULL,
	"export_id" uuid NOT NULL,
	"id" varchar(32) NOT NULL,
	"position" integer NOT NULL,
	"role" varchar(9) NOT NULL,
	"text" text NOT NULL,
	CONSTRAINT "history_messages_user_id_export_id_id_pk" PRIMARY KEY("user_id","export_id","id"),
	CONSTRAINT "history_position_valid" CHECK ("history_messages"."position" >= 0),
	CONSTRAINT "history_message_identity" CHECK ("history_messages"."id" ~ '^[0-9a-f]{32}$'),
	CONSTRAINT "history_role_valid" CHECK ("history_messages"."role" IN ('user','assistant')),
	CONSTRAINT "history_text_valid" CHECK (length("history_messages"."text") > 0)
);
--> statement-breakpoint
CREATE TABLE "history_transcripts" (
	"user_id" text NOT NULL,
	"export_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"digest" varchar(64),
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "history_transcripts_user_id_export_id_pk" PRIMARY KEY("user_id","export_id"),
	CONSTRAINT "history_revision_positive" CHECK ("history_transcripts"."revision" > 0),
	CONSTRAINT "history_deletion_valid" CHECK (("history_transcripts"."deleted_at" IS NULL) = ("history_transcripts"."digest" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "history_messages" ADD CONSTRAINT "history_messages_transcript_fk" FOREIGN KEY ("user_id","export_id") REFERENCES "public"."history_transcripts"("user_id","export_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "history_transcripts" ADD CONSTRAINT "history_transcripts_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "history_messages_position_idx" ON "history_messages" USING btree ("user_id","export_id","position");--> statement-breakpoint
CREATE INDEX "history_active_owner_idx" ON "history_transcripts" USING btree ("user_id","updated_at" DESC NULLS LAST,"export_id" DESC NULLS LAST) WHERE "history_transcripts"."deleted_at" IS NULL;
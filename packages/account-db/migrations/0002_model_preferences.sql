CREATE TABLE "model_preferences" (
	"user_id" text PRIMARY KEY NOT NULL,
	"model_id" varchar(256) NOT NULL,
	"revision" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_preferences_revision_positive" CHECK ("model_preferences"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "model_preferences" ADD CONSTRAINT "model_preferences_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;
CREATE TABLE "personal_campaign" (
	"ledger_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"name" text NOT NULL,
	"benefit_rule" jsonb NOT NULL,
	"is_enabled" boolean DEFAULT true NOT NULL,
	CONSTRAINT "personal_campaign_ledger_id_id_pk" PRIMARY KEY("ledger_id","id")
);
--> statement-breakpoint
ALTER TABLE "personal_campaign" ADD CONSTRAINT "personal_campaign_ledger_id_ledger_id_fk" FOREIGN KEY ("ledger_id") REFERENCES "public"."ledger"("id") ON DELETE cascade ON UPDATE no action;
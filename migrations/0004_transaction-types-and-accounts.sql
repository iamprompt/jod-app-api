CREATE TABLE "ledger_account" (
	"ledger_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"opening_balance_satang" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "ledger_account_ledger_id_id_pk" PRIMARY KEY("ledger_id","id")
);
--> statement-breakpoint
ALTER TABLE "expense" ADD COLUMN "kind" text DEFAULT 'expense' NOT NULL;--> statement-breakpoint
ALTER TABLE "expense" ADD COLUMN "account_id" uuid;--> statement-breakpoint
ALTER TABLE "expense" ADD COLUMN "destination_account_id" uuid;--> statement-breakpoint
ALTER TABLE "ledger_account" ADD CONSTRAINT "ledger_account_ledger_id_ledger_id_fk" FOREIGN KEY ("ledger_id") REFERENCES "public"."ledger"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_source_account_fk" FOREIGN KEY ("ledger_id","account_id") REFERENCES "public"."ledger_account"("ledger_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_destination_account_fk" FOREIGN KEY ("ledger_id","destination_account_id") REFERENCES "public"."ledger_account"("ledger_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_valid_transaction_kind" CHECK ((
    ("expense"."kind" = 'expense' AND "expense"."amount_satang" >= 0 AND "expense"."destination_account_id" IS NULL)
    OR ("expense"."kind" = 'income' AND "expense"."amount_satang" > 0 AND "expense"."destination_account_id" IS NULL)
    OR ("expense"."kind" = 'transfer' AND "expense"."amount_satang" > 0 AND "expense"."account_id" IS NOT NULL
      AND "expense"."destination_account_id" IS NOT NULL AND "expense"."account_id" <> "expense"."destination_account_id")
  ));--> statement-breakpoint
INSERT INTO "ledger_account" ("ledger_id", "id", "kind", "name")
SELECT l.id, starter.id, starter.kind, starter.name
FROM "ledger" l CROSS JOIN (VALUES
  ('a92edcc3-e53f-4206-9a2d-f3e03529a301'::uuid, 'cash', 'Cash'),
  ('a92edcc3-e53f-4206-9a2d-f3e03529a302'::uuid, 'bank', 'Bank'),
  ('a92edcc3-e53f-4206-9a2d-f3e03529a303'::uuid, 'e_wallet', 'E-wallet')
) starter(id, kind, name);

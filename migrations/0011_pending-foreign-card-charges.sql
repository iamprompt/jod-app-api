ALTER TABLE "expense" ADD COLUMN "card_charge_pending" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_valid_pending_card_charge" CHECK (NOT "expense"."card_charge_pending" OR (
    "expense"."kind" = 'expense' AND "expense"."account_id" IS NOT NULL AND "expense"."amount_satang" > 0
    AND coalesce("expense"."original_purchase"->>'currency' <> "expense"."currency"
      AND ("expense"."original_purchase"->>'amountMinor')::bigint > 0, false)
    AND "expense"."discount" IS NULL AND "expense"."cashback" IS NULL));
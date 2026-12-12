ALTER TABLE "expense" DROP CONSTRAINT "expense_valid_transaction_kind";--> statement-breakpoint
ALTER TABLE "expense" ADD COLUMN "exchange" jsonb;--> statement-breakpoint
ALTER TABLE "expense" ADD COLUMN "transfer_fee_minor" bigint;--> statement-breakpoint
ALTER TABLE "ledger_account" ADD COLUMN "additional_balances" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_valid_exchange" CHECK ("expense"."exchange" IS NULL OR ("expense"."kind" = 'transfer'
    AND coalesce("expense"."exchange"->>'currency' <> "expense"."currency"
      AND ("expense"."exchange"->>'amountMinor')::bigint > 0, false)));--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_valid_transfer_fee" CHECK ("expense"."transfer_fee_minor" IS NULL OR ("expense"."kind" = 'transfer'
    AND "expense"."transfer_fee_minor" > 0
    AND "expense"."amount_satang" <= 9007199254740991 - "expense"."transfer_fee_minor"));--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_valid_transaction_kind" CHECK ((
    ("expense"."kind" = 'expense' AND "expense"."amount_satang" >= 0 AND "expense"."destination_account_id" IS NULL)
    OR ("expense"."kind" = 'income' AND "expense"."amount_satang" > 0 AND "expense"."destination_account_id" IS NULL)
    OR ("expense"."kind" = 'transfer' AND "expense"."amount_satang" > 0 AND "expense"."account_id" IS NOT NULL
      AND "expense"."destination_account_id" IS NOT NULL
      AND ("expense"."account_id" <> "expense"."destination_account_id" OR "expense"."exchange" IS NOT NULL))
  ));
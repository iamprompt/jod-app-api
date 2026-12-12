ALTER TABLE "expense" ADD COLUMN "discount" jsonb;--> statement-breakpoint
ALTER TABLE "expense" ADD COLUMN "cashback" jsonb;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_valid_benefits" CHECK ((
    ("expense"."discount" IS NULL OR ("expense"."kind" = 'expense'
      AND coalesce(("expense"."discount"->>'benefitSatang')::bigint > 0
        AND ("expense"."discount"->>'originalPriceSatang')::bigint - ("expense"."discount"->>'benefitSatang')::bigint = "expense"."amount_satang", false)))
    AND ("expense"."cashback" IS NULL OR ("expense"."kind" = 'expense'
      AND coalesce(("expense"."cashback"->>'expectedSatang')::bigint > 0, false)))
  ));
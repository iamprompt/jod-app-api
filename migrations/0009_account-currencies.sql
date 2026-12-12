ALTER TABLE "expense" ADD COLUMN "currency" text DEFAULT 'THB' NOT NULL;--> statement-breakpoint
ALTER TABLE "expense" ADD COLUMN "original_purchase" jsonb;--> statement-breakpoint
ALTER TABLE "ledger_account" ADD COLUMN "currency" text DEFAULT 'THB' NOT NULL;
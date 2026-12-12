CREATE TABLE "ledger_change" (
	"sequence" bigserial PRIMARY KEY NOT NULL,
	"ledger_id" uuid NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" uuid NOT NULL,
	"change" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ledger_change" ADD CONSTRAINT "ledger_change_ledger_id_ledger_id_fk" FOREIGN KEY ("ledger_id") REFERENCES "public"."ledger"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ledger_change_sequence_idx" ON "ledger_change" USING btree ("ledger_id","sequence");--> statement-breakpoint
CREATE INDEX "ledger_change_snapshot_idx" ON "ledger_change" USING btree ("ledger_id","entity_type","entity_id","sequence" DESC NULLS LAST);--> statement-breakpoint
LOCK TABLE "ledger" IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
INSERT INTO "ledger_change" ("ledger_id", "entity_type", "entity_id", "change")
SELECT e.ledger_id, 'transaction', e.id,
  jsonb_build_object('operation', CASE WHEN e.deleted_at IS NULL THEN 'upsert' ELSE 'delete' END,
    'entityType', 'transaction', 'entityId', e.id, 'revision', e.revision, 'changedAt', e.updated_at)
  || CASE WHEN e.deleted_at IS NULL THEN jsonb_build_object('record', jsonb_strip_nulls(jsonb_build_object(
    'entityType', 'transaction', 'kind', 'expense', 'id', e.id, 'transactionDate', e.transaction_date,
    'amountSatang', e.amount_satang, 'merchant', e.merchant, 'note', e.note))) ELSE '{}'::jsonb END
FROM "expense" e;
--> statement-breakpoint
INSERT INTO "ledger_change" ("ledger_id", "entity_type", "entity_id", "change")
SELECT b.ledger_id, 'budget', b.id,
  jsonb_build_object('operation', CASE WHEN b.deleted_at IS NULL THEN 'upsert' ELSE 'delete' END,
    'entityType', 'budget', 'entityId', b.id, 'revision', b.revision, 'changedAt', b.updated_at)
  || CASE WHEN b.deleted_at IS NULL THEN jsonb_build_object('record', jsonb_build_object(
    'entityType', 'budget', 'id', b.id, 'month', b.month, 'limitSatang', b.limit_satang)) ELSE '{}'::jsonb END
FROM "monthly_budget" b;

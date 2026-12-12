import { sql } from "drizzle-orm";
import { bigint, bigserial, boolean, date, check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { user } from "./auth.ts";

type CampaignReference = { campaignId?: string; campaignName?: string };
type Discount = CampaignReference & { originalPriceSatang: number; benefitSatang: number; kind?: "discount" | "subsidy" };
type Cashback = CampaignReference & {
  expectedSatang: number;
  receipt?: { receivedSatang: number; receivedDate: string; accountId: string };
};

export const ledger = pgTable("ledger", {
  id: uuid().defaultRandom().primaryKey(),
  ownerId: uuid("owner_id").notNull().unique().references(() => user.id, { onDelete: "cascade" }),
  name: text().notNull().default("Personal"),
});

type CardBillingCycle = {
  statementClosingDay: number;
  paymentDue: { kind: "day_of_month" | "days_after_closing"; value: number };
};

export const ledgerAccount = pgTable("ledger_account", {
  ledgerId: uuid("ledger_id").notNull().references(() => ledger.id, { onDelete: "cascade" }),
  id: uuid().notNull(),
  kind: text().notNull(),
  name: text().notNull(),
  openingBalanceSatang: bigint("opening_balance_satang", { mode: "number" }).notNull().default(0),
  currency: text().notNull().default("THB"),
  additionalBalances: jsonb("additional_balances").$type<{ currency: string; openingAmountMinor: number }[]>()
    .notNull().default(sql`'[]'::jsonb`),
  archived: boolean().notNull().default(false),
  billingCycle: jsonb("billing_cycle").$type<CardBillingCycle>(),
}, (table) => [
  primaryKey({ columns: [table.ledgerId, table.id] }),
  check("ledger_account_card_billing_cycle", sql`${table.billingCycle} IS NULL OR ${table.kind} = 'credit_card'`),
]);

export type PersonalBenefitRule = {
  kind: "discount" | "subsidy" | "cashback";
  calculation: "fixed" | "percentage";
  amountSatang?: number;
  rateBasisPoints?: number;
  minimumSpendSatang?: number;
  maximumBenefitSatang?: number;
  monthlyCashbackCapSatang?: number;
};

export const personalCampaign = pgTable("personal_campaign", {
  ledgerId: uuid("ledger_id").notNull().references(() => ledger.id, { onDelete: "cascade" }),
  id: uuid().notNull(),
  name: text().notNull(),
  benefitRule: jsonb("benefit_rule").$type<PersonalBenefitRule>().notNull(),
  isEnabled: boolean("is_enabled").notNull().default(true),
}, (table) => [primaryKey({ columns: [table.ledgerId, table.id] })]);

export const expense = pgTable("expense", {
  ledgerId: uuid("ledger_id").notNull().references(() => ledger.id, { onDelete: "cascade" }),
  id: uuid().notNull(),
  transactionDate: date("transaction_date").notNull(),
  kind: text({ enum: ["expense", "income", "transfer"] }).notNull().default("expense"),
  accountId: uuid("account_id"),
  destinationAccountId: uuid("destination_account_id"),
  amountSatang: bigint("amount_satang", { mode: "number" }).notNull(),
  currency: text().notNull().default("THB"),
  originalPurchase: jsonb("original_purchase").$type<{ currency: string; amountMinor: number }>(),
  cardChargePending: boolean("card_charge_pending").notNull().default(false),
  exchange: jsonb().$type<{ currency: string; amountMinor: number }>(),
  transferFeeMinor: bigint("transfer_fee_minor", { mode: "number" }),
  merchant: text(),
  categoryId: uuid("category_id"),
  note: text(),
  discount: jsonb().$type<Discount>(),
  cashback: jsonb().$type<Cashback>(),
  revision: integer().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
}, (table) => [
  primaryKey({ columns: [table.ledgerId, table.id] }),
  foreignKey({
    name: "expense_source_account_fk",
    columns: [table.ledgerId, table.accountId],
    foreignColumns: [ledgerAccount.ledgerId, ledgerAccount.id],
  }),
  foreignKey({
    name: "expense_destination_account_fk",
    columns: [table.ledgerId, table.destinationAccountId],
    foreignColumns: [ledgerAccount.ledgerId, ledgerAccount.id],
  }),
  check("expense_valid_transaction_kind", sql`(
    (${table.kind} = 'expense' AND ${table.amountSatang} >= 0 AND ${table.destinationAccountId} IS NULL)
    OR (${table.kind} = 'income' AND ${table.amountSatang} > 0 AND ${table.destinationAccountId} IS NULL)
    OR (${table.kind} = 'transfer' AND ${table.amountSatang} > 0 AND ${table.accountId} IS NOT NULL
      AND ${table.destinationAccountId} IS NOT NULL
      AND (${table.accountId} <> ${table.destinationAccountId} OR ${table.exchange} IS NOT NULL))
  )`),
  check("expense_valid_exchange", sql`${table.exchange} IS NULL OR (${table.kind} = 'transfer'
    AND coalesce(${table.exchange}->>'currency' <> ${table.currency}
      AND (${table.exchange}->>'amountMinor')::bigint > 0, false))`),
  check("expense_valid_pending_card_charge", sql`NOT ${table.cardChargePending} OR (
    ${table.kind} = 'expense' AND ${table.accountId} IS NOT NULL AND ${table.amountSatang} > 0
    AND coalesce(${table.originalPurchase}->>'currency' <> ${table.currency}
      AND (${table.originalPurchase}->>'amountMinor')::bigint > 0, false)
    AND ${table.discount} IS NULL AND ${table.cashback} IS NULL)`),
  check("expense_valid_transfer_fee", sql`${table.transferFeeMinor} IS NULL OR (${table.kind} = 'transfer'
    AND ${table.transferFeeMinor} > 0
    AND ${table.amountSatang} <= 9007199254740991 - ${table.transferFeeMinor})`),
  check("expense_valid_benefits", sql`(
    (${table.discount} IS NULL OR (${table.kind} = 'expense'
      AND coalesce((${table.discount}->>'benefitSatang')::bigint > 0
        AND (${table.discount}->>'originalPriceSatang')::bigint - (${table.discount}->>'benefitSatang')::bigint = ${table.amountSatang}, false)))
    AND (${table.cashback} IS NULL OR (${table.kind} = 'expense'
      AND coalesce((${table.cashback}->>'expectedSatang')::bigint > 0, false)))
  )`),
  index("expense_history_idx").on(table.ledgerId, table.transactionDate, table.id),
]);

export const budget = pgTable("monthly_budget", {
  ledgerId: uuid("ledger_id").notNull().references(() => ledger.id, { onDelete: "cascade" }),
  id: uuid().notNull(),
  month: text().notNull(),
  limitSatang: bigint("limit_satang", { mode: "number" }).notNull(),
  revision: integer().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
}, (table) => [
  primaryKey({ columns: [table.ledgerId, table.id] }),
  uniqueIndex("monthly_budget_active_idx").on(table.ledgerId, table.month).where(sql`${table.deletedAt} is null`),
]);

export const ledgerMutation = pgTable("ledger_mutation", {
  ledgerId: uuid("ledger_id").notNull().references(() => ledger.id, { onDelete: "cascade" }),
  id: uuid().notNull(),
  fingerprint: text().notNull(),
  result: jsonb().notNull(),
}, (table) => [primaryKey({ columns: [table.ledgerId, table.id] })]);

export const ledgerChange = pgTable("ledger_change", {
  sequence: bigserial({ mode: "bigint" }).primaryKey(),
  ledgerId: uuid("ledger_id").notNull().references(() => ledger.id, { onDelete: "cascade" }),
  entityType: text("entity_type").notNull(),
  entityId: uuid("entity_id").notNull(),
  change: jsonb().notNull(),
}, (table) => [
  index("ledger_change_sequence_idx").on(table.ledgerId, table.sequence),
  index("ledger_change_snapshot_idx").on(table.ledgerId, table.entityType, table.entityId, table.sequence.desc()),
]);

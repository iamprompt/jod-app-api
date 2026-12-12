import { createHash } from "node:crypto";
import { and, desc, eq, gte, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { Auth } from "../auth/index.ts";
import type { Database } from "../db/client.ts";
import { budget, expense, ledger, ledgerAccount, ledgerChange, ledgerMutation, personalCampaign } from "../db/schema/ledger.ts";
import { Problem } from "../http/problem.ts";
import { readChanges } from "./changes.ts";

const id = z.uuid();
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const satang = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const revision = z.number().int().positive().max(2_147_483_646);
const dayOfMonth = z.number().int().min(1).max(31);
const cardBillingCycle = z.strictObject({
  statementClosingDay: dayOfMonth,
  paymentDue: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("day_of_month"), value: dayOfMonth }),
    z.strictObject({ kind: z.literal("days_after_closing"), value: z.number().int().min(1).max(365) }),
  ]),
});
const currencyCode = z.enum([
  "THB", "USD", "EUR", "JPY", "GBP", "SGD", "HKD", "KRW", "CNY", "TWD", "AUD", "NZD", "CAD", "CHF",
  "MYR", "VND", "IDR", "PHP", "INR", "AED", "BHD", "KWD", "SAR", "OMR", "QAR", "SEK", "NOK", "DKK",
]);
const signedMinor = z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const accountWrite = z.strictObject({
  name: z.string().trim().min(1).max(120),
  kind: z.enum(["cash", "bank", "credit_card", "prepaid_card", "e_wallet", "transit_balance"]),
  openingBalanceSatang: signedMinor,
  currency: currencyCode.optional(),
  additionalBalances: z.array(z.strictObject({ currency: currencyCode, openingAmountMinor: signedMinor }))
    .max(currencyCode.options.length - 1).optional(),
  archived: z.boolean(),
  billingCycle: cardBillingCycle.nullable().optional(),
}).refine(({ additionalBalances }) => !additionalBalances ||
  new Set(additionalBalances.map(({ currency }) => currency)).size === additionalBalances.length,
  "Add each balance currency once.")
  .refine((account) => account.kind === "credit_card" || account.billingCycle == null,
  "Billing cycles are only available for credit card accounts.");
const personalBenefitRule = z.strictObject({
  kind: z.enum(["discount", "subsidy", "cashback"]),
  calculation: z.enum(["fixed", "percentage"]),
  amountSatang: satang.positive().optional(),
  rateBasisPoints: z.number().int().min(1).max(10000).optional(),
  minimumSpendSatang: satang.optional(),
  maximumBenefitSatang: satang.positive().optional(),
  monthlyCashbackCapSatang: satang.positive().optional(),
}).refine((rule) => rule.calculation === "fixed"
  ? rule.amountSatang !== undefined && rule.rateBasisPoints === undefined
  : rule.amountSatang === undefined && rule.rateBasisPoints !== undefined, "Specify a fixed amount or a percentage.")
  .refine((rule) => rule.kind === "cashback" || rule.monthlyCashbackCapSatang === undefined,
    "Only cashback may have a monthly cap.");
const personalCampaignWrite = z.strictObject({
  name: z.string().trim().min(1).max(120), benefitRule: personalBenefitRule, isEnabled: z.boolean(),
});
const campaignReference = {
  campaignId: z.string().max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).optional(),
  campaignName: z.string().min(1).max(120).refine((value) => value.trim().length > 0).optional(),
};
const transactionRecord = z.strictObject({
  entityType: z.literal("transaction"),
  id,
  kind: z.enum(["expense", "income", "transfer"]),
  transactionDate: z.iso.date(),
  amountSatang: satang,
  currency: currencyCode.optional(),
  originalPurchase: z.strictObject({ currency: currencyCode, amountMinor: satang.positive() }).optional(),
  cardChargePending: z.boolean().optional(),
  exchange: z.strictObject({ currency: currencyCode, amountMinor: satang.positive() }).optional(),
  transferFeeMinor: satang.positive().optional(),
  merchant: z.string().max(255).optional(),
  categoryId: id.optional(),
  note: z.string().max(2_000).optional(),
  accountId: id.optional(),
  destinationAccountId: id.optional(),
  discount: z.strictObject({
    originalPriceSatang: satang.positive(), benefitSatang: satang.positive(),
    kind: z.enum(["discount", "subsidy"]).optional(), ...campaignReference,
  }).optional(),
  cashback: z.strictObject({
    expectedSatang: satang.positive(), ...campaignReference,
    receipt: z.strictObject({ receivedSatang: satang.positive(), receivedDate: z.iso.date(), accountId: id }).optional(),
  }).optional(),
}).superRefine((record, context) => {
  const currency = record.currency ?? "THB";
  if (record.cardChargePending && (record.kind !== "expense" || !record.accountId || !record.originalPurchase ||
      record.amountSatang === 0 || record.discount || record.cashback)) {
    context.addIssue({ code: "custom", path: ["cardChargePending"], message: "Enter an estimated foreign credit card charge before adding any benefits." });
  }
  if (record.exchange && (record.kind !== "transfer" || record.exchange.currency === currency)) {
    context.addIssue({ code: "custom", path: ["exchange"], message: "Use a different currency for the amount received." });
  }
  if (record.transferFeeMinor && (record.kind !== "transfer" || !Number.isSafeInteger(record.amountSatang + record.transferFeeMinor))) {
    context.addIssue({ code: "custom", path: ["transferFeeMinor"], message: "Enter a valid fee for this transfer." });
  }
  if (record.originalPurchase && (record.kind !== "expense" || record.originalPurchase.currency === currency)) {
    context.addIssue({ code: "custom", path: ["originalPurchase"], message: "Use a different currency for the original expense amount." });
  }
  if (currency !== "THB" && (record.discount || record.cashback)) {
    context.addIssue({ code: "custom", path: ["currency"], message: "Discount and cashback tracking currently requires THB." });
  }
  if (record.kind !== "expense" && record.amountSatang === 0) {
    context.addIssue({ code: "custom", path: ["amountSatang"], message: "Enter a positive amount." });
  }
  if (record.kind === "transfer") {
    if (!record.accountId || !record.destinationAccountId || (!record.exchange &&
        record.accountId.toLowerCase() === record.destinationAccountId.toLowerCase())) {
      context.addIssue({ code: "custom", path: ["destinationAccountId"], message: "Choose two different currency balances." });
    }
  } else if (record.destinationAccountId) {
    context.addIssue({ code: "custom", path: ["destinationAccountId"], message: "Only a transfer has a destination account." });
  }
  if (record.kind !== "expense" && (record.discount || record.cashback)) {
    context.addIssue({ code: "custom", path: ["kind"], message: "Only expenses can have a discount or expected cashback." });
  }
  if (record.discount && record.discount.originalPriceSatang - record.discount.benefitSatang !== record.amountSatang) {
    context.addIssue({ code: "custom", path: ["discount"], message: "Original price less discount must equal the amount paid." });
  }
  if ((record.discount?.campaignId || record.discount?.campaignName) &&
      (record.cashback?.campaignId || record.cashback?.campaignName)) {
    context.addIssue({ code: "custom", path: ["cashback"], message: "Attach the campaign to one benefit." });
  }
  if (record.cashback?.receipt && record.cashback.receipt.receivedDate < record.transactionDate) {
    context.addIssue({ code: "custom", path: ["cashback", "receipt", "receivedDate"],
      message: "The cashback receipt date must be on or after the purchase date." });
  }
});
const budgetRecord = z.strictObject({
  entityType: z.literal("budget"),
  id,
  month,
  limitSatang: satang.positive(),
});
const mutation = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("upsert"), mutationId: id, baseRevision: revision.nullable(),
    record: z.discriminatedUnion("entityType", [transactionRecord, budgetRecord]),
  }),
  z.strictObject({
    operation: z.literal("delete"), mutationId: id, baseRevision: revision,
    entityType: z.enum(["transaction", "budget"]), entityId: id,
  }),
]);
const batch = z.strictObject({ mutations: z.array(mutation).min(1).max(100) });
const pagination = z.object({
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(256).optional(),
});
const positionSchema = z.tuple([z.iso.date(), id]);
type Dependencies = { db: Database; auth: Auth; monthlyCashbackCaps: ReadonlyMap<string, number> };

function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) throw new Problem(400, "INVALID_REQUEST", result.error.issues[0]?.message);
  return result.data;
}

function positionFromCursor(cursor: string) {
  try {
    return parse(positionSchema, JSON.parse(Buffer.from(cursor, "base64url").toString()));
  } catch {
    throw new Problem(400, "INVALID_CURSOR", "Use a cursor returned by this transaction listing.");
  }
}

async function sessionUser(auth: Auth, headers: Headers) {
  const session = await auth.api.getSession({ headers, query: { disableCookieCache: true } });
  if (!session) throw new Problem(401, "AUTHENTICATION_REQUIRED", "Sign in to continue.");
  return session.user;
}

function wireTransaction(row: typeof expense.$inferSelect) {
  return {
    id: row.id, entityType: "transaction", kind: row.kind, transactionDate: row.transactionDate,
    amountSatang: row.amountSatang, currency: row.currency === "THB" ? undefined : row.currency,
    originalPurchase: row.originalPurchase ?? undefined, merchant: row.merchant ?? undefined,
    cardChargePending: row.cardChargePending || undefined,
    exchange: row.exchange ?? undefined, transferFeeMinor: row.transferFeeMinor ?? undefined,
    categoryId: row.categoryId ?? undefined, note: row.note ?? undefined,
    accountId: row.accountId ?? undefined, destinationAccountId: row.destinationAccountId ?? undefined,
    discount: row.discount ?? undefined, cashback: row.cashback ?? undefined,
    revision: row.revision, updatedAt: row.updatedAt.toISOString(),
  };
}

export function ledgerRoutes({ db, auth, monthlyCashbackCaps }: Dependencies) {
  const app = new Hono();

  async function ownedLedger(rawId: string, headers: Headers) {
    const user = await sessionUser(auth, headers);
    const ledgerId = parse(id, rawId);
    const [owned] = await db.select().from(ledger)
      .where(and(eq(ledger.id, ledgerId), eq(ledger.ownerId, user.id)));
    if (!owned) throw new Problem(404);
    return owned;
  }

  app.get("/me", async (c) => {
    const user = await sessionUser(auth, c.req.raw.headers);
    return c.json({ id: user.id, displayName: user.name || null });
  });

  app.get("/ledgers", async (c) => {
    const user = await sessionUser(auth, c.req.raw.headers);
    const ledgers = await db.select().from(ledger).where(eq(ledger.ownerId, user.id));
    return c.json({ items: ledgers.map(({ id, name }) => ({
      id, name, currency: "THB", role: "owner", timeZone: "Asia/Bangkok",
    })) });
  });

  app.get("/ledgers/:id/campaigns", async (c) => {
    const { id: ledgerId } = await ownedLedger(c.req.param("id"), c.req.raw.headers);
    const items = await db.select({
      id: personalCampaign.id, name: personalCampaign.name, benefitRule: personalCampaign.benefitRule,
      isEnabled: personalCampaign.isEnabled,
    }).from(personalCampaign).where(eq(personalCampaign.ledgerId, ledgerId)).orderBy(personalCampaign.name, personalCampaign.id);
    c.header("Cache-Control", "private, no-store");
    return c.json({ items });
  });

  app.put("/ledgers/:id/campaigns/:campaignId", async (c) => {
    const owned = await ownedLedger(c.req.param("id"), c.req.raw.headers);
    const campaignId = parse(id, c.req.param("campaignId"));
    const fields = parse(personalCampaignWrite, await c.req.json().catch(() => null));
    await db.transaction(async (tx) => {
      const [locked] = await tx.select({ id: ledger.id }).from(ledger)
        .where(and(eq(ledger.id, owned.id), eq(ledger.ownerId, owned.ownerId))).for("update");
      if (!locked) throw new Problem(404);
      await tx.insert(personalCampaign).values({ ledgerId: owned.id, id: campaignId, ...fields })
        .onConflictDoUpdate({ target: [personalCampaign.ledgerId, personalCampaign.id], set: fields });
    });
    return c.json({ id: campaignId, ...fields });
  });

  app.get("/ledgers/:id/accounts", async (c) => {
    const { id: ledgerId } = await ownedLedger(c.req.param("id"), c.req.raw.headers);
    const items = await db.transaction(async (tx) => {
      const accounts = await tx.select().from(ledgerAccount).where(eq(ledgerAccount.ledgerId, ledgerId))
        .orderBy(ledgerAccount.id);
      const movements = await tx.execute<{ account_id: string; currency: string; pending: boolean; amount: string }>(sql`
        with active as (
          select * from ${expense} where ledger_id = ${ledgerId} and deleted_at is null
        ), legs as (
          select account_id, currency, card_charge_pending as pending, case when kind = 'income' then amount_satang
            else -amount_satang - coalesce(transfer_fee_minor, 0) end as amount
          from active where account_id is not null
          union all
          select destination_account_id, coalesce(exchange->>'currency', currency), false,
            coalesce((exchange->>'amountMinor')::bigint, amount_satang)
          from active where kind = 'transfer'
          union all
          select lower(cashback->'receipt'->>'accountId')::uuid, 'THB', false,
            (cashback->'receipt'->>'receivedSatang')::bigint
          from active where cashback->'receipt'->>'accountId' is not null
        )
        select account_id, currency, pending, sum(amount)::text as amount from legs group by account_id, currency, pending
      `);
      const adjustments = new Map(movements.rows.map(({ account_id, currency, pending, amount }) =>
        [`${account_id}:${currency}:${pending}`, BigInt(amount)]));
      return accounts.map(({ ledgerId: _, ...account }) => {
        const openings = [{ currency: account.currency, openingAmountMinor: account.openingBalanceSatang },
          ...account.additionalBalances];
        const balances = openings.map(({ currency, openingAmountMinor }) => {
          const amountMinor = Number(BigInt(openingAmountMinor) + (adjustments.get(`${account.id}:${currency}:false`) ?? 0n));
          if (!Number.isSafeInteger(amountMinor)) throw new Problem(500);
          return { currency, amountMinor };
        });
        const pendingCharges = openings.flatMap(({ currency }) => {
          const amountMinor = Number(-(adjustments.get(`${account.id}:${currency}:true`) ?? 0n));
          if (!Number.isSafeInteger(amountMinor)) throw new Problem(500);
          return amountMinor > 0 ? [{ currency, amountMinor }] : [];
        });
        return { ...account, balanceSatang: balances[0].amountMinor, balances, ...(pendingCharges.length ? { pendingCharges } : {}) };
      });
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
    return c.json({ items });
  });

  app.put("/ledgers/:id/accounts/:accountId", async (c) => {
    const owned = await ownedLedger(c.req.param("id"), c.req.raw.headers);
    const accountId = parse(id, c.req.param("accountId"));
    const { billingCycle, currency, additionalBalances, ...fields } = parse(accountWrite, await c.req.json().catch(() => null));
    const saved = await db.transaction(async (tx) => {
      const [locked] = await tx.select({ id: ledger.id }).from(ledger)
        .where(and(eq(ledger.id, owned.id), eq(ledger.ownerId, owned.ownerId))).for("update");
      if (!locked) throw new Problem(404);
      const [previous] = await tx.select({ kind: ledgerAccount.kind, currency: ledgerAccount.currency,
        additionalBalances: ledgerAccount.additionalBalances })
        .from(ledgerAccount).where(and(eq(ledgerAccount.ledgerId, owned.id), eq(ledgerAccount.id, accountId)));
      const primary = currency ?? previous?.currency ?? "THB";
      if (fields.kind !== "prepaid_card") {
        if (previous?.additionalBalances.length && previous.kind !== fields.kind) {
          throw new Problem(409, "ACCOUNT_HAS_ADDITIONAL_BALANCES", "Keep the account type or use a prepaid card.");
        }
        if (additionalBalances?.some((entry) => !previous?.additionalBalances.some((saved) =>
          saved.currency === entry.currency && saved.openingAmountMinor === entry.openingAmountMinor))) {
          throw new Problem(422, "ADDITIONAL_BALANCES_REQUIRE_PREPAID_CARD", "Only prepaid cards can add or edit additional currency balances.");
        }
      }
      if (previous?.kind === "credit_card" && fields.kind !== "credit_card") {
        const [pending] = await tx.select({ id: expense.id }).from(expense).where(and(
          eq(expense.ledgerId, owned.id), eq(expense.accountId, accountId),
          isNull(expense.deletedAt), eq(expense.cardChargePending, true),
        )).limit(1);
        if (pending) throw new Problem(409, "PENDING_CARD_CHARGES", "Post the pending charges before changing the account type.");
      }
      if (previous && previous.currency !== primary) {
        if (previous.additionalBalances.length) throw new Problem(409, "ACCOUNT_CURRENCY_IN_USE", "Keep the existing primary currency.");
        const [history] = await tx.select({ id: expense.id }).from(expense).where(and(
          eq(expense.ledgerId, owned.id), isNull(expense.deletedAt),
          or(eq(expense.accountId, accountId), eq(expense.destinationAccountId, accountId),
            sql`lower(${expense.cashback}->'receipt'->>'accountId') = ${accountId.toLowerCase()}`),
        )).limit(1);
        if (history) throw new Problem(409, "ACCOUNT_CURRENCY_IN_USE", "Keep the primary currency for the existing account history.");
      }
      const merged = new Map((previous?.additionalBalances ?? []).map((entry) => [entry.currency, entry]));
      for (const entry of additionalBalances ?? []) {
        if (entry.currency === primary) throw new Problem(422, "DUPLICATE_ACCOUNT_CURRENCY", "Use the primary opening balance for this currency.");
        merged.set(entry.currency, entry);
      }
      const openings = [...merged.values()].sort((left, right) => left.currency.localeCompare(right.currency));
      const [account] = await tx.insert(ledgerAccount).values({
        ledgerId: owned.id, id: accountId, ...fields, currency: primary, additionalBalances: openings, billingCycle: billingCycle ?? null,
      }).onConflictDoUpdate({
        target: [ledgerAccount.ledgerId, ledgerAccount.id],
        set: { ...fields, currency: primary, additionalBalances: openings,
          ...(billingCycle !== undefined || fields.kind !== "credit_card" ? { billingCycle: billingCycle ?? null } : {}) },
      }).returning({
        id: ledgerAccount.id, name: ledgerAccount.name, kind: ledgerAccount.kind,
        openingBalanceSatang: ledgerAccount.openingBalanceSatang, currency: ledgerAccount.currency,
        additionalBalances: ledgerAccount.additionalBalances,
        archived: ledgerAccount.archived, billingCycle: ledgerAccount.billingCycle,
      });
      return account;
    });
    return c.json(saved);
  });

  app.get("/ledgers/:id/transactions", async (c) => {
    const { id: ledgerId } = await ownedLedger(c.req.param("id"), c.req.raw.headers);
    const query = parse(pagination, c.req.query());
    if (query.from && query.to && query.from > query.to) {
      throw new Problem(400, "INVALID_DATE_RANGE", "The start date must precede the end date.");
    }
    const [date, lastId] = query.cursor ? positionFromCursor(query.cursor) : [];
    const rows = await db.select().from(expense).where(and(
      eq(expense.ledgerId, ledgerId),
      isNull(expense.deletedAt),
      query.from ? gte(expense.transactionDate, query.from) : undefined,
      query.to ? lte(expense.transactionDate, query.to) : undefined,
      date && lastId ? or(
        lt(expense.transactionDate, date),
        and(eq(expense.transactionDate, date), lt(expense.id, lastId)),
      ) : undefined,
    )).orderBy(desc(expense.transactionDate), desc(expense.id)).limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    const nextCursor = rows.length > page.length && last
      ? Buffer.from(JSON.stringify([last.transactionDate, last.id])).toString("base64url")
      : null;
    return c.json({ items: page.map(wireTransaction), nextCursor });
  });

  app.get("/ledgers/:id/summary", async (c) => {
    const { id: ledgerId } = await ownedLedger(c.req.param("id"), c.req.raw.headers);
    const requestedMonth = parse(month, c.req.query("month"));
    const currency = parse(currencyCode.default("THB"), c.req.query("currency"));
    const kind = sql<"expense" | "income">`case when ${expense.kind} = 'income' then 'income' else 'expense' end`;
    const totals = await db.select({
      kind, categoryId: expense.categoryId,
      amount: sql<string>`sum(case when ${expense.kind} = 'transfer' then ${expense.transferFeeMinor} else ${expense.amountSatang} end)::text`,
    })
      .from(expense).where(and(eq(expense.ledgerId, ledgerId),
        isNull(expense.deletedAt),
        eq(expense.currency, currency),
        eq(expense.cardChargePending, false),
        or(inArray(expense.kind, ["expense", "income"]), sql`${expense.transferFeeMinor} is not null`),
        gte(expense.transactionDate, requestedMonth + "-01"),
        sql`${expense.transactionDate} < (${requestedMonth + "-01"}::date + interval '1 month')`,
      )).groupBy(kind, expense.categoryId).orderBy(expense.categoryId);
    const [selectedBudget] = currency === "THB" ? await db.select().from(budget)
      .where(and(eq(budget.ledgerId, ledgerId), eq(budget.month, requestedMonth), isNull(budget.deletedAt))) : [];
    const [receipts] = currency === "THB" ? await db.select({
      total: sql<string>`coalesce(sum((${expense.cashback}->'receipt'->>'receivedSatang')::bigint), 0)::text`,
    }).from(expense).where(and(eq(expense.ledgerId, ledgerId), isNull(expense.deletedAt),
      sql`left(${expense.cashback}->'receipt'->>'receivedDate', 7) = ${requestedMonth}`)) : [];
    const spendingByCategory = totals.filter(({ kind }) => kind === "expense").map(({ categoryId, amount }) => ({ categoryId, spendingSatang: Number(amount) }));
    const spendingSatang = spendingByCategory.reduce((total, item) => total + item.spendingSatang, 0);
    const incomeSatang = totals.filter(({ kind }) => kind === "income")
      .reduce((sum, item) => sum + Number(item.amount), Number(receipts?.total ?? 0));
    if (!Number.isSafeInteger(spendingSatang) || !Number.isSafeInteger(incomeSatang)) throw new Problem(500);
    const budgetLimitSatang = selectedBudget?.limitSatang ?? null;
    return c.json({
      month: requestedMonth, currency, incomeSatang, spendingSatang, budgetLimitSatang,
      budgetRemainingSatang: budgetLimitSatang === null ? null : budgetLimitSatang - spendingSatang,
      spendingByCategory,
    });
  });

  app.get("/ledgers/:id/changes", async (c) => {
    const { id: ledgerId } = await ownedLedger(c.req.param("id"), c.req.raw.headers);
    const query = parse(z.object({
      cursor: z.string().max(512).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50),
    }), c.req.query());
    return c.json(await readChanges(db, ledgerId, query.cursor, query.limit));
  });

  app.post("/ledgers/:id/mutations", async (c) => {
    const owned = await ownedLedger(c.req.param("id"), c.req.raw.headers);
    const body = await c.req.json().catch(() => {
      throw new Problem(400, "INVALID_JSON", "Send a valid JSON request.");
    });
    const { mutations } = parse(batch, body);
    try {
      const results = await db.transaction(async (tx) => {
        // Serialize edits for this ledger and save the mutation receipt in the same transaction.
        const [locked] = await tx.select().from(ledger)
          .where(and(eq(ledger.id, owned.id), eq(ledger.ownerId, owned.ownerId))).for("update");
        if (!locked) throw new Problem(404);
        const results = [];
        for (const item of mutations) {
          const fingerprint = createHash("sha256").update(JSON.stringify(item)).digest("hex");
          const [prior] = await tx.select().from(ledgerMutation)
            .where(and(eq(ledgerMutation.ledgerId, owned.id), eq(ledgerMutation.id, item.mutationId)));
          if (prior) {
            if (prior.fingerprint !== fingerprint) throw new Problem(409, "MUTATION_ID_REUSED");
            results.push(prior.result);
            continue;
          }
          let record = item.operation === "upsert" ? item.record : undefined;
          const entityType = item.operation === "upsert" ? item.record.entityType : item.entityType;
          const entityId = item.operation === "upsert" ? item.record.id : item.entityId;
          const table = entityType === "transaction" ? expense : budget;
          const match = and(eq(table.ledgerId, owned.id), eq(table.id, entityId));
          const [current] = await tx.select({ revision: table.revision, deletedAt: table.deletedAt }).from(table).where(match);
          if (current?.deletedAt || (current?.revision ?? null) !== item.baseRevision) throw new Problem(409, "STALE_REVISION");
          const nextRevision = (current?.revision ?? 0) + 1;
          const now = new Date();
          const metadata = { ledgerId: owned.id, id: entityId, revision: nextRevision, updatedAt: now };
          if (record?.entityType === "transaction") {
            const requestedCashback = record.cashback;
            const campaignId = requestedCashback?.campaignId;
            let cap = campaignId ? monthlyCashbackCaps.get(campaignId) : undefined;
            const privateReference = campaignId ?? record.discount?.campaignId;
            if (privateReference?.startsWith("personal-")) {
              const ruleId = id.safeParse(privateReference.slice("personal-".length));
              if (!ruleId.success) throw new Problem(422, "UNKNOWN_PERSONAL_CAMPAIGN");
              const [personal] = await tx.select({ benefitRule: personalCampaign.benefitRule }).from(personalCampaign)
                .where(and(eq(personalCampaign.ledgerId, owned.id), eq(personalCampaign.id, ruleId.data)));
              if (!personal) throw new Problem(422, "UNKNOWN_PERSONAL_CAMPAIGN");
              if (campaignId && personal.benefitRule.kind === "cashback") cap = personal.benefitRule.monthlyCashbackCapSatang;
            }
            if (cap !== undefined && requestedCashback && !requestedCashback.receipt && campaignId) {
              const monthStart = record.transactionDate.slice(0, 7) + "-01";
              const [previous] = current ? await tx.select({
                cashback: expense.cashback, transactionDate: expense.transactionDate,
              }).from(expense).where(match) : [];
              const unchanged = previous?.cashback?.campaignId === campaignId &&
                previous.cashback.expectedSatang === requestedCashback.expectedSatang &&
                previous.transactionDate.slice(0, 7) === monthStart.slice(0, 7);
              if (!unchanged) {
                const [usage] = await tx.select({
                  used: sql<string>`coalesce(sum(coalesce((${expense.cashback}->'receipt'->>'receivedSatang')::bigint,
                    (${expense.cashback}->>'expectedSatang')::bigint)), 0)::text`,
                }).from(expense).where(and(
                  eq(expense.ledgerId, owned.id), isNull(expense.deletedAt), ne(expense.id, entityId),
                  gte(expense.transactionDate, monthStart),
                  lt(expense.transactionDate, sql<string>`(${monthStart}::date + interval '1 month')::date`),
                  sql`${expense.cashback}->>'campaignId' = ${campaignId}`,
                ));
                const remaining = BigInt(cap) - BigInt(usage.used);
                if (remaining < BigInt(requestedCashback.expectedSatang)) {
                  record = { ...record, cashback: remaining > 0n
                    ? { ...requestedCashback, expectedSatang: Number(remaining) }
                    : undefined };
                }
              }
            }
            const { kind, transactionDate, amountSatang, currency = "THB", originalPurchase, cardChargePending = false, exchange, transferFeeMinor,
              merchant, categoryId, note, accountId, destinationAccountId, discount, cashback } = record;
            const accountIds = [...new Set([accountId, destinationAccountId, cashback?.receipt?.accountId]
              .flatMap((value) => value ? [value.toLowerCase()] : []))];
            if (accountIds.length) {
              const accounts = await tx.select({ id: ledgerAccount.id, kind: ledgerAccount.kind, currency: ledgerAccount.currency,
                additionalBalances: ledgerAccount.additionalBalances }).from(ledgerAccount)
                .where(and(eq(ledgerAccount.ledgerId, owned.id), inArray(ledgerAccount.id, accountIds)));
              if (accounts.length !== accountIds.length) {
                throw new Problem(422, "UNKNOWN_ACCOUNT", "Choose accounts from this ledger.");
              }
              if (cardChargePending && !accounts.some((account) =>
                account.id === accountId?.toLowerCase() && account.kind === "credit_card")) {
                throw new Problem(422, "PENDING_CHARGE_REQUIRES_CREDIT_CARD", "Select a credit card for a pending foreign charge.");
              }
              const supports = (accountId: string | undefined, code: string) => !accountId || accounts.some((account) =>
                account.id === accountId.toLowerCase() &&
                (account.currency === code || account.additionalBalances.some((balance) => balance.currency === code)));
              if (!supports(accountId, currency) || !supports(destinationAccountId, exchange?.currency ?? currency) ||
                  !supports(cashback?.receipt?.accountId, "THB")) {
                throw new Problem(422, "ACCOUNT_CURRENCY_MISMATCH", "Enable the specified currency balance on each account.");
              }
            } else if (currency !== "THB") {
              throw new Problem(422, "CURRENCY_REQUIRES_ACCOUNT", "Choose an account for the transaction currency.");
            }
            const fields = {
              kind, transactionDate, amountSatang, currency, originalPurchase: originalPurchase ?? null, cardChargePending,
              exchange: exchange ?? null, transferFeeMinor: transferFeeMinor ?? null,
              merchant: merchant ?? null, categoryId: categoryId ?? null,
              note: note ?? null, accountId: accountId ?? null, destinationAccountId: destinationAccountId ?? null,
              discount: discount ?? null, cashback: cashback ?? null,
            };
            await tx.insert(expense).values({ ...metadata, ...fields }).onConflictDoUpdate({
              target: [expense.ledgerId, expense.id], set: { ...fields, revision: nextRevision, updatedAt: now },
            });
          } else if (record?.entityType === "budget") {
            const fields = { month: record.month, limitSatang: record.limitSatang };
            await tx.insert(budget).values({ ...metadata, ...fields }).onConflictDoUpdate({
              target: [budget.ledgerId, budget.id], set: { ...fields, revision: nextRevision, updatedAt: now },
            });
          } else {
            await tx.update(table).set({ deletedAt: now, updatedAt: now, revision: nextRevision }).where(match);
          }
          const result = {
            mutationId: item.mutationId,
            change: {
              operation: item.operation, entityType, entityId, revision: nextRevision,
              changedAt: now.toISOString(), ...(record && { record }),
            },
          };
          await tx.insert(ledgerChange).values({
            ledgerId: owned.id, entityType, entityId, change: result.change,
          });
          await tx.insert(ledgerMutation).values({ ledgerId: owned.id, id: item.mutationId, fingerprint, result });
          results.push(result);
        }
        return results;
      });
      return c.json({ results });
    } catch (error) {
      if (error instanceof Error && error.cause && typeof error.cause === "object"
          && "code" in error.cause && error.cause.code === "23505") {
        throw new Problem(409, "BUDGET_ALREADY_EXISTS", "A budget already exists for that month.");
      }
      throw error;
    }
  });

  return app;
}

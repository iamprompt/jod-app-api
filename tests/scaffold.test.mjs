import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createApp } from "../dist/app.js";
import { createAuth } from "../dist/auth/index.js";
import { createDatabase } from "../dist/db/client.js";
import { user } from "../dist/db/schema/auth.js";
import { ledger, ledgerAccount } from "../dist/db/schema/ledger.js";

const configuration = {
  BETTER_AUTH_URL: "http://localhost:3000",
  BETTER_AUTH_SECRET: "scaffold-test-only-8ed62a9c-bb46-48f0-b56f-6d3db4045516",
};
const databaseUrl = process.env.TEST_DATABASE_URL;

test("serves the Phase 1 contract and standard auth errors", async (t) => {
  const { db, pool } = createDatabase(databaseUrl ?? "postgresql://127.0.0.1:1/unused");
  t.after(() => pool.end());
  const auth = createAuth(db, configuration);
  const app = createApp({ db, auth });

  const spec = await app.request("/openapi.json");
  assert.equal(spec.status, 200);
  assert.equal(Object.keys((await spec.json()).paths).length, 33);
  const docs = await app.request("/docs");
  assert.match(await docs.text(), /openapi\.json/);
  assert.equal((await app.request("/api/auth/get-session")).status, 200);

  const manifest = await app.request("/v1/config?appVersion=0.1.0");
  assert.equal(manifest.status, 200);
  assert.ok(manifest.headers.get("etag"));
  const base = await manifest.json();
  assert.deepEqual(base.datasets, []);
  assert.deepEqual(base.campaigns, []);
  const unchanged = await app.request("/v1/config?appVersion=0.1.0", {
    headers: { "if-none-match": manifest.headers.get("etag") },
  });
  assert.equal(unchanged.status, 304);
  assert.equal(await unchanged.text(), "");

  const demoApp = createApp({ db, auth, enableDemoCampaigns: true });
  const demoResponse = await demoApp.request("/v1/config?appVersion=0.1.0", {
    headers: { "if-none-match": manifest.headers.get("etag") },
  });
  assert.equal(demoResponse.status, 200);
  const demo = await demoResponse.json();
  assert.notEqual(demo.releaseId, base.releaseId);
  assert.deepEqual(demo.campaigns.map(({ id }) => id), ["demo-food-30", "demo-transit-15", "demo-phone-cashback-5"]);
  assert.deepEqual(demo.campaigns.map(({ benefitRule }) => benefitRule), [
    { kind: "discount", calculation: "fixed", amountSatang: 3000, minimumSpendSatang: 10000, maximumBenefitSatang: 3000 },
    { kind: "discount", calculation: "percentage", rateBasisPoints: 1500, minimumSpendSatang: 4000, maximumBenefitSatang: 6000 },
    { kind: "cashback", calculation: "percentage", rateBasisPoints: 500, minimumSpendSatang: 500000, maximumBenefitSatang: 50000, monthlyCashbackCapSatang: 100000 },
  ]);

  const unauthorized = await app.request("/v1/me");
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get("content-type"), "application/problem+json");
  assert.match(unauthorized.headers.get("www-authenticate"), /Bearer/);
  assert.equal((await unauthorized.json()).status, 401);
});

test("validates Better Auth sessions and applies expense edits and retries exactly once", {
  skip: !databaseUrl && "Set TEST_DATABASE_URL to a migrated disposable PostgreSQL database",
}, async (t) => {
  const { db, pool } = createDatabase(databaseUrl);
  const auth = createAuth(db, configuration);
  const { internalAdapter } = await auth.$context;
  const ids = [];
  t.after(async () => {
    try {
      for (const id of ids) await db.delete(user).where(eq(user.id, id));
    } finally {
      await pool.end();
    }
  });

  async function testAccount() {
    const now = new Date();
    const member = await internalAdapter.createUser({
      name: "Scaffold integration",
      email: randomUUID() + "@example.test",
      emailVerified: true, createdAt: now, updatedAt: now,
    });
    ids.push(member.id);
    const [personalLedger] = await db.select().from(ledger).where(eq(ledger.ownerId, member.id));
    assert.ok(personalLedger, "sign-up provisions a personal ledger");
    const session = await internalAdapter.createSession(member.id);
    return { token: session.token, ledgerId: personalLedger.id };
  }

  const owner = await testAccount();
  const stranger = await testAccount();
  const app = createApp({ db, auth, enableDemoCampaigns: true });
  const request = (route, token = owner.token, init = {}) => app.request(route, {
    ...init,
    headers: { Authorization: "Bearer " + token, ...init.headers },
  });
  const ledgerPath = "/v1/ledgers/" + owner.ledgerId;
  const transactionId = randomUUID();
  const categoryId = randomUUID();
  const month = "2026-12";
  const contractDate = month + "-12";
  const expenseRecord = {
    id: transactionId, entityType: "transaction", kind: "expense",
    transactionDate: contractDate, amountSatang: 8500, categoryId,
  };
  const firstWrite = {
    mutations: [
      { mutationId: randomUUID(), operation: "upsert", baseRevision: null, record: expenseRecord },
      { mutationId: randomUUID(), operation: "upsert", baseRevision: null,
        record: { id: randomUUID(), entityType: "budget", month, limitSatang: 500000 } },
    ],
  };
  const write = (payload) => request(ledgerPath + "/mutations", owner.token, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
  });
  const summary = async () => {
    const response = await request(ledgerPath + "/summary?month=" + month);
    assert.equal(response.status, 200);
    return response.json();
  };

  assert.equal((await request("/v1/me")).status, 200);
  assert.equal((await request(ledgerPath + "/transactions", stranger.token)).status, 404);
  const response = await write(firstWrite);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(await (await write(firstWrite)).json(), result);
  assert.equal((await summary()).budgetRemainingSatang, 491500);
  assert.deepEqual((await summary()).spendingByCategory, [{ categoryId, spendingSatang: 8500 }]);
  assert.equal((await write({
    mutations: [{ mutationId: randomUUID(), operation: "upsert", baseRevision: 1,
      record: { ...expenseRecord, amountSatang: 9500 } }],
  })).status, 200);
  assert.equal((await summary()).budgetRemainingSatang, 490500);
  const list = await request(ledgerPath + "/transactions?limit=1");
  assert.equal(list.status, 200);
  const { items, nextCursor } = await list.json();
  assert.equal(items.length, 1);
  assert.equal(items[0].id, transactionId);
  assert.equal(items[0].revision, 2);
  assert.equal(items[0].categoryId, categoryId);
  assert.equal(nextCursor, null);

  const changes = async (cursor, token = owner.token) => {
    const query = new URLSearchParams({ limit: "1", ...(cursor && { cursor }) });
    const response = await request(ledgerPath + "/changes?" + query, token);
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await request(ledgerPath + "/changes", stranger.token)).status, 404);
  const snapshot = await changes();
  assert.equal(snapshot.mode, "snapshot");
  assert.equal(snapshot.items[0].entityType, "budget");
  assert.equal(snapshot.hasMore, true);

  const remoteWrite = { mutations: [
    { mutationId: randomUUID(), operation: "upsert", baseRevision: 2,
      record: { ...expenseRecord, amountSatang: 9900 } },
  ] };
  assert.equal((await write(remoteWrite)).status, 200);
  assert.equal((await write(remoteWrite)).status, 200);

  const snapshotEnd = await changes(snapshot.cursor);
  assert.equal(snapshotEnd.mode, "snapshot");
  assert.equal(snapshotEnd.hasMore, false);
  assert.equal(snapshotEnd.items[0].record.amountSatang, 9500);

  const incremental = await changes(snapshotEnd.cursor);
  assert.equal(incremental.mode, "incremental");
  assert.equal(incremental.hasMore, false);
  assert.equal(incremental.items[0].record.amountSatang, 9900);
  assert.equal(incremental.items[0].record.categoryId, categoryId);
  assert.equal(incremental.items[0].revision, 3);

  assert.equal((await write({ mutations: [{ mutationId: randomUUID(), operation: "delete",
    entityType: "transaction", entityId: transactionId, baseRevision: 3 }] })).status, 200);
  const deletion = await changes(incremental.cursor);
  assert.equal(deletion.items[0].operation, "delete");
  assert.equal(deletion.items[0].entityId, transactionId);
  assert.equal(deletion.items[0].revision, 4);
  assert.deepEqual((await changes(deletion.cursor)).items, []);
  assert.equal((await summary()).spendingSatang, 0);

  const listedAccounts = async () => {
    const response = await request(ledgerPath + "/accounts");
    assert.equal(response.status, 200);
    return (await response.json()).items;
  };
  assert.equal((await request(ledgerPath + "/accounts", stranger.token)).status, 404);
  const starter = await listedAccounts();
  assert.equal(starter.length, 3);
  const cash = starter.find(({ kind }) => kind === "cash").id;
  const bank = starter.find(({ kind }) => kind === "bank").id;

  const discount = { originalPriceSatang: 10000, benefitSatang: 1500, kind: "discount" };
  const cashback = { expectedSatang: 500, campaignName: "Phone purchase cashback" };
  const trackedExpense = { ...expenseRecord, id: randomUUID(), accountId: cash, discount, cashback };
  const income = {
    entityType: "transaction", kind: "income", id: randomUUID(), transactionDate: contractDate,
    amountSatang: 50000, accountId: bank,
  };
  const transfer = {
    entityType: "transaction", kind: "transfer", id: randomUUID(), transactionDate: contractDate,
    amountSatang: 20000, accountId: bank, destinationAccountId: cash,
  };
  const create = (record) => ({
    mutationId: randomUUID(), operation: "upsert", baseRevision: null, record,
  });

  const inconsistent = await write({ mutations: [
    create({ ...transfer, destinationAccountId: bank }),
  ] });
  assert.equal(inconsistent.status, 400);
  const missing = await write({ mutations: [
    create({ ...income, accountId: randomUUID() }),
  ] });
  assert.equal(missing.status, 422);
  for (const invalid of [
    { ...trackedExpense, amountSatang: 10000 },
    { ...income, cashback },
    { ...trackedExpense, discount: { ...discount, campaignName: "Another campaign" } },
  ]) {
    assert.equal((await write({ mutations: [create(invalid)] })).status, 400);
  }

  const trackedWrites = { mutations: [trackedExpense, income, transfer].map(create) };
  const trackedResponse = await write(trackedWrites);
  assert.equal(trackedResponse.status, 200);
  assert.deepEqual(await (await write(trackedWrites)).json(), await trackedResponse.json());

  const updatedSummary = await summary();
  assert.equal(updatedSummary.incomeSatang, 50000);
  assert.equal(updatedSummary.spendingSatang, 8500);
  assert.equal(updatedSummary.budgetRemainingSatang, 491500);
  const balances = Object.fromEntries((await listedAccounts()).map(({ kind, balanceSatang }) => [kind, balanceSatang]));
  assert.deepEqual(balances, { cash: 11500, bank: 30000, e_wallet: 0 });
  const trackedItems = (await (await request(ledgerPath + "/transactions")).json()).items;
  const syncedTransfer = trackedItems.find(({ kind }) => kind === "transfer");
  assert.equal(syncedTransfer.accountId, bank);
  assert.equal(syncedTransfer.destinationAccountId, cash);
  const savedExpense = trackedItems.find(({ id }) => id === trackedExpense.id);
  assert.equal(savedExpense.amountSatang, 8500);
  assert.deepEqual(savedExpense.discount, discount);
  assert.deepEqual(savedExpense.cashback, cashback);
  const pull = await (await request(ledgerPath + "/changes")).json();
  const pulledExpense = pull.items.find(({ entityId }) => entityId === trackedExpense.id).record;
  assert.deepEqual(pulledExpense.discount, discount);
  assert.deepEqual(pulledExpense.cashback, cashback);

  const fullySubsidized = { ...trackedExpense, id: randomUUID(), amountSatang: 0,
    discount: { originalPriceSatang: 2000, benefitSatang: 2000, kind: "subsidy", campaignId: "test-subsidy" },
    cashback: undefined,
  };
  assert.equal((await write({ mutations: [create(fullySubsidized)] })).status, 200);
  assert.equal((await summary()).spendingSatang, 8500);

  const claim = (expectedSatang, day = contractDate) => ({
    ...expenseRecord, id: randomUUID(), transactionDate: day, amountSatang: 1000000,
    cashback: { expectedSatang, campaignId: "demo-phone-cashback-5" },
  });
  const sendClaim = async (mutation) => {
    const response = await write({ mutations: [mutation] });
    assert.equal(response.status, 200);
    return (await response.json()).results[0].change.record;
  };
  const firstClaim = claim(30000);
  assert.equal((await sendClaim(create(firstClaim))).cashback.expectedSatang, 30000);
  const concurrent = [create(claim(50000)), create(claim(50000))];
  const saved = await Promise.all(concurrent.map(sendClaim));
  assert.deepEqual(saved.map((record) => record.cashback.expectedSatang).sort(), [20000, 50000]);
  assert.deepEqual(await sendClaim(concurrent[0]), saved[0]);
  assert.equal((await sendClaim(create(claim(25000)))).cashback, undefined);

  const reducedClaim = { ...firstClaim, cashback: { ...firstClaim.cashback, expectedSatang: 20000 } };
  assert.equal((await sendClaim({ ...create(reducedClaim), baseRevision: 1 })).cashback.expectedSatang, 20000);
  assert.equal((await sendClaim(create(claim(25000)))).cashback.expectedSatang, 10000);
  assert.equal((await sendClaim(create(claim(50000, "2027-01-01")))).cashback.expectedSatang, 50000);

  const receiverBefore = (await listedAccounts()).find(({ id }) => id === bank).balanceSatang;
  const spentBefore = (await summary()).spendingSatang;
  const receipt = { receivedDate: "2027-01-03", receivedSatang: 15000, accountId: bank.toUpperCase() };
  const settled = { ...reducedClaim, cashback: { ...reducedClaim.cashback, receipt } };
  const settle = { ...create(settled), baseRevision: 2 };
  assert.equal((await write({ mutations: [{ ...settle,
    record: { ...settled, cashback: { ...settled.cashback, receipt: { ...receipt, receivedDate: "2026-12-11" } } },
  }] })).status, 400);
  assert.equal((await write({ mutations: [{ ...settle,
    record: { ...settled, cashback: { ...settled.cashback, receipt: { ...receipt, accountId: randomUUID() } } },
  }] })).status, 422);
  assert.deepEqual((await sendClaim(settle)).cashback.receipt, receipt);
  assert.deepEqual((await sendClaim(settle)).cashback.receipt, receipt);
  assert.equal((await summary()).spendingSatang, spentBefore);
  assert.equal((await summary()).incomeSatang, 50000);
  assert.equal((await (await request(ledgerPath + "/summary?month=2027-01")).json()).incomeSatang, 15000);
  assert.equal((await listedAccounts()).find(({ id }) => id === bank).balanceSatang, receiverBefore + 15000);
  assert.equal((await sendClaim(create(claim(25000)))).cashback.expectedSatang, 5000);

  const corrected = { ...settled,
    cashback: { ...settled.cashback, receipt: { ...receipt, receivedSatang: 13000 } } };
  const correction = { ...create(corrected), baseRevision: 3 };
  assert.equal((await sendClaim(correction)).cashback.receipt.receivedSatang, 13000);
  assert.equal((await listedAccounts()).find(({ id }) => id === bank).balanceSatang, receiverBefore + 13000);
  const undone = await sendClaim({ ...create(reducedClaim), baseRevision: 4 });
  assert.equal(undone.cashback.receipt, undefined);
  assert.equal(undone.cashback.expectedSatang, 20000);
  assert.equal((await listedAccounts()).find(({ id }) => id === bank).balanceSatang, receiverBefore);

  const campaignId = randomUUID();
  const catalogPath = ledgerPath + "/campaigns";
  const catalogueItem = { name: "Private card", isEnabled: true,
    benefitRule: { kind: "cashback", calculation: "percentage", rateBasisPoints: 500, monthlyCashbackCapSatang: 25000 } };
  const saveCampaign = (token, body) => request(catalogPath + "/" + campaignId, token, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  assert.equal((await saveCampaign(stranger.token, catalogueItem)).status, 404);
  assert.equal((await saveCampaign(owner.token, catalogueItem)).status, 200);
  assert.equal((await request(catalogPath, stranger.token)).status, 404);
  assert.deepEqual((await (await request("/v1/ledgers/" + stranger.ledgerId + "/campaigns", stranger.token)).json()).items, []);
  assert.deepEqual((await (await request(catalogPath)).json()).items, [{ id: campaignId, ...catalogueItem }]);
  const personalClaim = claim(35000);
  personalClaim.cashback.campaignId = "personal-" + campaignId;
  assert.equal((await sendClaim(create(personalClaim))).cashback.expectedSatang, 25000);
  const outsider = await request("/v1/ledgers/" + stranger.ledgerId + "/mutations", stranger.token, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ mutations: [create({ ...personalClaim, id: randomUUID() })] }),
  });
  assert.equal(outsider.status, 422);
  assert.equal((await saveCampaign(owner.token, { ...catalogueItem, isEnabled: false })).status, 200);
  assert.equal((await (await request(catalogPath)).json()).items[0].isEnabled, false);

  const walletId = randomUUID();
  const accountPath = ledgerPath + "/accounts/" + walletId;
  const wallet = { name: "Travel wallet", kind: "e_wallet", openingBalanceSatang: 50000, archived: false };
  const writeAccount = (token, payload) => request(accountPath, token, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
  });
  assert.equal((await writeAccount(stranger.token, wallet)).status, 404);
  assert.equal((await writeAccount(owner.token, wallet)).status, 200);
  const custom = { ...expenseRecord, id: randomUUID(), amountSatang: 12000, accountId: walletId };
  assert.equal((await write({ mutations: [create(custom)] })).status, 200);
  const readWallet = async () => (await listedAccounts()).find(({ id }) => id === walletId);
  assert.equal((await readWallet()).balanceSatang, 38000);
  const archivedWallet = { ...wallet, name: "Old travel wallet", openingBalanceSatang: 60000, archived: true };
  assert.equal((await writeAccount(owner.token, archivedWallet)).status, 200);
  assert.deepEqual(await readWallet(), { id: walletId, ...archivedWallet, currency: "THB", balanceSatang: 48000,
    additionalBalances: [], balances: [{ currency: "THB", amountMinor: 48000 }], billingCycle: null });
  const otherAccounts = await request("/v1/ledgers/" + stranger.ledgerId + "/accounts", stranger.token);
  assert.ok(!(await otherAccounts.json()).items.some(({ id }) => id === walletId));
  const savedSpend = (await (await request(ledgerPath + "/transactions")).json()).items.find(({ id }) => id === custom.id);
  assert.equal(savedSpend.accountId, walletId);

  const billingCycle = { statementClosingDay: 31, paymentDue: { kind: "day_of_month", value: 12 } };
  assert.equal((await writeAccount(owner.token, { ...wallet, billingCycle })).status, 400);
  const card = { ...wallet, name: "Everyday credit card", kind: "credit_card", billingCycle };
  assert.equal((await writeAccount(owner.token, { ...card, billingCycle: { ...billingCycle, statementClosingDay: 32 } })).status, 400);
  assert.equal((await writeAccount(owner.token, { ...card, billingCycle: { ...billingCycle, paymentDue: { kind: "days_after_closing", value: 0 } } })).status, 400);
  assert.equal((await writeAccount(owner.token, card)).status, 200);
  assert.deepEqual((await readWallet()).billingCycle, billingCycle);
  const { billingCycle: _, ...basicCard } = card;
  assert.equal((await writeAccount(owner.token, { ...basicCard, name: "Renamed card" })).status, 200);
  assert.deepEqual((await readWallet()).billingCycle, billingCycle);
  assert.equal((await writeAccount(owner.token, { ...basicCard, billingCycle: null })).status, 200);
  assert.equal((await readWallet()).billingCycle, null);
  assert.equal((await writeAccount(owner.token, card)).status, 200);
  const prepaid = { ...wallet, name: "Travel card", kind: "prepaid_card" };
  assert.equal((await writeAccount(owner.token, { ...prepaid, billingCycle })).status, 400);
  assert.equal((await writeAccount(owner.token, prepaid)).status, 200);
  assert.deepEqual(await readWallet(), { id: walletId, ...prepaid, currency: "THB", balanceSatang: 38000,
    additionalBalances: [], balances: [{ currency: "THB", amountMinor: 38000 }], billingCycle: null });

  const yenAccount = randomUUID();
  const yenPath = ledgerPath + "/accounts/" + yenAccount;
  const saveYenAccount = (payload) => request(yenPath, owner.token, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
  });
  const yenCard = { ...prepaid, currency: "JPY", openingBalanceSatang: 22000 };
  assert.equal((await saveYenAccount(yenCard)).status, 200);
  const yenPurchase = { ...expenseRecord, id: randomUUID(), currency: "JPY", accountId: yenAccount, amountSatang: 2000 };
  assert.equal((await write({ mutations: [create(yenPurchase)] })).status, 200);
  const bahtBefore = (await summary()).spendingSatang;
  const originalPurchase = { currency: "JPY", amountMinor: 2000 };
  const postedPurchase = { ...expenseRecord, id: randomUUID(), amountSatang: 48000, accountId: bank, originalPurchase };
  assert.equal((await write({ mutations: [create(postedPurchase)] })).status, 200);
  assert.equal((await write({ mutations: [create({ ...transfer, id: randomUUID(), destinationAccountId: yenAccount })] })).status, 422);
  assert.equal((await saveYenAccount({ ...yenCard, currency: "USD" })).status, 409);
  assert.equal((await listedAccounts()).find(({ id }) => id === yenAccount).balanceSatang, 20000);
  assert.equal((await summary()).spendingSatang, bahtBefore + 48000);
  const monthInYen = await request(ledgerPath + "/summary?month=" + contractDate.slice(0, 7) + "&currency=JPY");
  assert.equal(monthInYen.status, 200);
  const yenSummary = await monthInYen.json();
  assert.equal(yenSummary.spendingSatang, 2000);
  assert.equal(yenSummary.budgetLimitSatang, null);
  const afterPurchase = await (await request(ledgerPath + "/transactions")).json();
  assert.deepEqual(afterPurchase.items.find(({ id }) => id === postedPurchase.id).originalPurchase, originalPurchase);
  assert.equal(afterPurchase.items.find(({ id }) => id === yenPurchase.id).currency, "JPY");

  const openings = [{ currency: "JPY", openingAmountMinor: 100 }];
  const saveAt = (id, account) => request(ledgerPath + "/accounts/" + id, owner.token, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(account),
  });
  for (const kind of ["bank", "cash", "e_wallet", "credit_card", "transit_balance"]) {
    assert.equal((await saveAt(randomUUID(), { ...prepaid, kind, additionalBalances: openings })).status, 422);
  }
  const legacyId = randomUUID();
  const legacy = { ...wallet, additionalBalances: openings };
  await db.insert(ledgerAccount).values({ id: legacyId, ledgerId: owner.ledgerId, ...legacy });
  assert.equal((await saveAt(legacyId, { ...legacy, name: "Renamed wallet" })).status, 200);
  assert.equal((await saveAt(legacyId, {
    ...legacy, additionalBalances: [{ currency: "JPY", openingAmountMinor: 200 }],
  })).status, 422);
  const legacyWallet = (await listedAccounts()).find(({ id }) => id === legacyId);
  assert.deepEqual(legacyWallet.additionalBalances, openings);
  assert.equal(legacyWallet.name, "Renamed wallet");
  assert.equal((await writeAccount(owner.token, { ...prepaid, additionalBalances: openings })).status, 200);
  assert.equal((await writeAccount(owner.token, { ...prepaid, kind: "bank" })).status, 409);
  assert.equal((await writeAccount(owner.token, { ...prepaid, name: "Travel Card +" })).status, 200);
  const fee = 300;
  const conversion = {
    ...transfer, id: randomUUID(), accountId: walletId, destinationAccountId: walletId,
    amountSatang: 5000, exchange: { currency: "JPY", amountMinor: 2200 }, transferFeeMinor: fee,
  };
  const beforeConversion = await readWallet();
  const beforeConversionTotals = await summary();
  const mutationBody = { mutations: [create(conversion)] };
  assert.equal((await write(mutationBody)).status, 200);
  assert.equal((await write(mutationBody)).status, 200);
  assert.equal((await write({ mutations: [create({ ...conversion, id: randomUUID(), exchange: undefined })] })).status, 400);
  assert.equal((await write({ mutations: [create({ ...conversion, id: randomUUID(),
    exchange: { currency: "USD", amountMinor: 150 } })] })).status, 422);
  const crossAccount = { ...conversion, id: randomUUID(), accountId: bank, destinationAccountId: yenAccount,
    amountSatang: 1000, exchange: { currency: "JPY", amountMinor: 400 }, transferFeeMinor: undefined };
  assert.equal((await write({ mutations: [create(crossAccount)] })).status, 200);

  const multicurrency = await readWallet();
  assert.deepEqual(multicurrency.additionalBalances, openings);
  assert.deepEqual(multicurrency.balances, [
    { currency: "THB", amountMinor: beforeConversion.balanceSatang - 5000 - fee },
    { currency: "JPY", amountMinor: 2300 },
  ]);
  assert.equal((await listedAccounts()).find(({ id }) => id === yenAccount).balanceSatang, 20400);
  const afterConversionTotals = await summary();
  assert.equal(afterConversionTotals.spendingSatang, beforeConversionTotals.spendingSatang + fee);
  assert.equal(afterConversionTotals.incomeSatang, beforeConversionTotals.incomeSatang);
  const exchanges = await (await request(ledgerPath + "/transactions")).json();
  const exchangeRecord = exchanges.items.find(({ id }) => id === conversion.id);
  assert.deepEqual(exchangeRecord.exchange, conversion.exchange);
  assert.equal(exchangeRecord.transferFeeMinor, fee);

  const foreignCardId = randomUUID();
  const foreignCardPath = ledgerPath + "/accounts/" + foreignCardId;
  const saveForeignCard = (kind) => request(foreignCardPath, owner.token, {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Foreign credit card", kind, openingBalanceSatang: 0, archived: false }),
  });
  assert.equal((await saveForeignCard("credit_card")).status, 200);
  const pending = { ...postedPurchase, id: randomUUID(), accountId: foreignCardId, amountSatang: 47500, cardChargePending: true };
  const spendingBeforePending = (await summary()).spendingSatang;
  assert.equal((await write({ mutations: [create({ ...pending, accountId: bank })] })).status, 422);
  assert.equal((await write({ mutations: [create({ ...pending, originalPurchase: undefined })] })).status, 400);
  assert.equal((await write({ mutations: [create(pending)] })).status, 200);
  assert.equal((await saveForeignCard("bank")).status, 409);
  const pendingCard = (await listedAccounts()).find(({ id }) => id === foreignCardId);
  assert.equal(pendingCard.balanceSatang, 0);
  assert.deepEqual(pendingCard.pendingCharges, [{ currency: "THB", amountMinor: 47500 }]);
  assert.equal((await summary()).spendingSatang, spendingBeforePending);
  const pendingPage = await (await request(ledgerPath + "/transactions")).json();
  assert.equal(pendingPage.items.find(({ id }) => id === pending.id).cardChargePending, true);
  const posting = { mutations: [{
    ...create({ ...pending, amountSatang: 48200, cardChargePending: undefined }), baseRevision: 1,
  }] };
  assert.equal((await write(posting)).status, 200);
  assert.equal((await write(posting)).status, 200);
  const postedCard = (await listedAccounts()).find(({ id }) => id === foreignCardId);
  assert.equal(postedCard.balanceSatang, -48200);
  assert.equal(postedCard.pendingCharges, undefined);
  assert.equal((await summary()).spendingSatang, spendingBeforePending + 48200);
  const postedPage = await (await request(ledgerPath + "/transactions")).json();
  const charges = postedPage.items.filter(({ id }) => id === pending.id);
  assert.equal(charges.length, 1);
  assert.equal(charges[0].revision, 2);
  assert.deepEqual(charges[0].originalPurchase, pending.originalPurchase);
});

import { and, asc, eq, gt, lte, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../db/client.ts";
import { ledgerChange } from "../db/schema/ledger.ts";
import { Problem } from "../http/problem.ts";

const sequence = z.string().regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((value) => BigInt(value) <= 9_223_372_036_854_775_807n);
const base = { version: z.literal(1), ledgerId: z.uuid(), sequence };
const cursorSchema = z.discriminatedUnion("mode", [
  z.object({ ...base, mode: z.literal("incremental") }),
  z.object({
    ...base, mode: z.literal("snapshot"),
    after: z.tuple([z.enum(["budget", "transaction"]), z.uuid()]),
  }),
]);
type Cursor = z.infer<typeof cursorSchema>;

function parseCursor(raw: string, ledgerId: string): Cursor {
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw new Problem(400, "INVALID_CURSOR");
  try {
    const value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (value?.version !== 1) throw new Problem(410, "SYNC_CURSOR_EXPIRED");
    const cursor = cursorSchema.parse(value);
    if (cursor.ledgerId !== ledgerId) throw new Problem(400, "INVALID_CURSOR");
    return cursor;
  } catch (error) {
    if (error instanceof Problem) throw error;
    throw new Problem(400, "INVALID_CURSOR");
  }
}

const encode = (cursor: Cursor) => Buffer.from(JSON.stringify(cursor)).toString("base64url");

export async function readChanges(db: Database, ledgerId: string, encoded: string | undefined, limit: number) {
  const cursor = encoded === undefined ? undefined : parseCursor(encoded, ledgerId);
  const [head] = await db.select({ sequence: sql<string>`coalesce(max(${ledgerChange.sequence}), 0)::text` })
    .from(ledgerChange).where(eq(ledgerChange.ledgerId, ledgerId));
  const highWater = BigInt(head.sequence);
  const checkpoint = cursor ? BigInt(cursor.sequence) : highWater;
  if (checkpoint > highWater) throw new Problem(410, "SYNC_CURSOR_EXPIRED");

  if (cursor?.mode === "incremental") {
    // Bound this query by the head so commits arriving during it remain visible on the next page.
    const rows = await db.select({ sequence: ledgerChange.sequence, change: ledgerChange.change })
      .from(ledgerChange).where(and(
        eq(ledgerChange.ledgerId, ledgerId), gt(ledgerChange.sequence, checkpoint), lte(ledgerChange.sequence, highWater),
      )).orderBy(asc(ledgerChange.sequence)).limit(limit + 1);
    const page = rows.slice(0, limit);
    const hasMore = rows.length > limit;
    const position = hasMore ? page[page.length - 1].sequence : highWater;
    return {
      mode: "incremental",
      items: page.map(({ change }) => change),
      cursor: encode({ version: 1, ledgerId, mode: "incremental", sequence: String(position) }),
      hasMore,
    };
  }

  const after = cursor?.after;
  const latest = db.selectDistinctOn([ledgerChange.entityType, ledgerChange.entityId], {
    entityType: ledgerChange.entityType, entityId: ledgerChange.entityId, change: ledgerChange.change,
  }).from(ledgerChange).where(and(
    eq(ledgerChange.ledgerId, ledgerId),
    lte(ledgerChange.sequence, checkpoint),
    after ? or(
      gt(ledgerChange.entityType, after[0]),
      and(eq(ledgerChange.entityType, after[0]), gt(ledgerChange.entityId, after[1])),
    ) : undefined,
  )).orderBy(asc(ledgerChange.entityType), asc(ledgerChange.entityId), sql`${ledgerChange.sequence} desc`)
    .limit(limit + 1);
  const rows = await latest;
  const page = rows.slice(0, limit);
  const hasMore = rows.length > limit;
  const last = page.at(-1);
  const base = { version: 1 as const, ledgerId, sequence: String(checkpoint) };
  const next: Cursor = hasMore && last
    ? { ...base, mode: "snapshot", after: [last.entityType as "budget" | "transaction", last.entityId] }
    : { ...base, mode: "incremental" };
  return { mode: "snapshot", items: page.map(({ change }) => change), cursor: encode(next), hasMore };
}

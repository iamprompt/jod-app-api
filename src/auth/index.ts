import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { betterAuth } from "better-auth";
import { bearer } from "better-auth/plugins";
import type { Database } from "../db/client.ts";
import { ledger, ledgerAccount } from "../db/schema/ledger.ts";
import { starterAccounts } from "../ledger/starterAccounts.ts";

function credentials(env: NodeJS.ProcessEnv, provider: string) {
  const clientId = env[provider + "_CLIENT_ID"];
  const clientSecret = env[provider + "_CLIENT_SECRET"];
  if (clientId && clientSecret) return { clientId, clientSecret };
  if (clientId || clientSecret) throw new Error(provider + " requires both a client ID and secret");
  return undefined;
}

export function createAuth(db: Database, env: NodeJS.ProcessEnv) {
  const { BETTER_AUTH_URL: baseURL, BETTER_AUTH_SECRET: secret } = env;
  if (!baseURL || !secret || secret.length < 32) {
    throw new Error("Set BETTER_AUTH_URL and a BETTER_AUTH_SECRET of at least 32 characters");
  }
  const line = credentials(env, "LINE");
  const google = credentials(env, "GOOGLE");
  const apple = credentials(env, "APPLE");

  return betterAuth({
    baseURL,
    secret,
    database: drizzleAdapter(db, { provider: "pg" }),
    advanced: { database: { generateId: "uuid" } },
    account: {
      encryptOAuthTokens: true,
      accountLinking: { disableImplicitLinking: true },
    },
    socialProviders: {
      ...(line && { line }),
      ...(google && { google }),
      ...(apple && { apple: { ...apple, appBundleIdentifier: env.APPLE_APP_BUNDLE_IDENTIFIER } }),
    },
    trustedOrigins: apple ? ["https://appleid.apple.com"] : [],
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            await db.transaction(async (tx) => {
              const [created] = await tx.insert(ledger).values({ ownerId: user.id }).onConflictDoNothing().returning();
              if (created) {
                await tx.insert(ledgerAccount).values(starterAccounts.map((account) => ({ ...account, ledgerId: created.id })));
              }
            });
          },
        },
      },
    },
    plugins: [bearer()],
  });
}

export type Auth = ReturnType<typeof createAuth>;

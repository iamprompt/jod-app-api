import { readFileSync } from "node:fs";
import { OpenAPIHono } from "@hono/zod-openapi";
import { Scalar } from "@scalar/hono-api-reference";
import { parse } from "yaml";
import type { Auth } from "./auth/index.ts";
import { campaignManifest, configRoutes } from "./config/routes.ts";
import type { Database } from "./db/client.ts";
import { Problem, problemResponse } from "./http/problem.ts";
import { ledgerRoutes } from "./ledger/routes.ts";

const contract = parse(readFileSync(new URL("../openapi/phase-1.yaml", import.meta.url), "utf8")) as object;
const authPaths = new Set([
  "POST /api/auth/sign-in/social",
  "GET /api/auth/callback/line", "GET /api/auth/callback/google",
  "GET /api/auth/callback/apple", "POST /api/auth/callback/apple",
  "GET /api/auth/get-session", "POST /api/auth/sign-out", "POST /api/auth/revoke-sessions",
  "GET /api/auth/list-accounts", "POST /api/auth/link-social",
]);

export function createApp(dependencies: { db: Database; auth: Auth; enableDemoCampaigns?: boolean }) {
  const app = new OpenAPIHono();

  app.get("/openapi.json", (c) => c.json(contract));
  app.get("/docs", Scalar({ url: "/openapi.json" }));
  app.on(["GET", "POST"], "/api/auth/*", async (c) => {
    if (!authPaths.has(c.req.method + " " + c.req.path)) return problemResponse(c, new Problem(404));
    const response = await dependencies.auth.handler(c.req.raw);
    if (response.status < 400) return response;
    await response.body?.cancel();
    return problemResponse(c, new Problem(response.status), response.headers);
  });
  const manifest = campaignManifest(dependencies.enableDemoCampaigns ?? false);
  const monthlyCashbackCaps = new Map<string, number>();
  for (const { id, benefitRule } of manifest.campaigns) {
    if (benefitRule.kind === "cashback" && benefitRule.monthlyCashbackCapSatang !== undefined) {
      monthlyCashbackCaps.set(id, benefitRule.monthlyCashbackCapSatang);
    }
  }
  app.route("/v1", configRoutes(manifest));
  app.route("/v1", ledgerRoutes({ ...dependencies, monthlyCashbackCaps }));
  app.notFound((c) => problemResponse(c, new Problem(404)));
  app.onError((error, c) => {
    if (error instanceof Problem) return problemResponse(c, error);
    console.error("Unhandled API error", error.name);
    return problemResponse(c, new Problem(500));
  });

  return app;
}

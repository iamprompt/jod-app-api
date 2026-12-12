import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { createAuth } from "./auth/index.ts";
import { createDatabase } from "./db/client.ts";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("Set DATABASE_URL before starting the API");
const port = Number(process.env.PORT || 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be a valid TCP port");

const { db, pool } = createDatabase(connectionString);
const app = createApp({ db, auth: createAuth(db, process.env), enableDemoCampaigns: process.env.JOD_ENABLE_DEMO_CAMPAIGNS === "true" });
const server = serve({ fetch: app.fetch, port }, ({ port }) => {
  console.log("Jod API listening on port", port);
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => { server.close(() => { void pool.end(); }); });
}

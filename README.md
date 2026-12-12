# Jod API

The Node.js service uses Hono, Better Auth, Drizzle, PostgreSQL, and Scalar. It owns the [Phase 1 OpenAPI baseline](openapi/phase-1.yaml). The draft includes planned routes as well as the routes implemented by this scaffold.

## Run locally

Use Node.js 24 or later and Docker Compose. Create `.env` from `.env.example` and set a random `BETTER_AUTH_SECRET` that's at least 32 characters long.

```sh
npm ci
docker compose up -d --wait db
npm run db:migrate
docker compose up -d --build api
```

Open [Scalar](http://localhost:3000/docs) or download the [OpenAPI document](http://localhost:3000/openapi.json). For local TypeScript development, run `npm run dev` against the same PostgreSQL service. Stop the API container first if you use the same port.

Configure both credentials for each LINE, Google, or Apple provider you enable. Register the corresponding HTTPS callback URLs for your deployment. The scaffold leaves social providers disabled when their credentials are empty and keeps Better Auth's own account deletion endpoint disabled.

Set `JOD_ENABLE_DEMO_CAMPAIGNS=true` in the local `.env` and recreate the API container to populate the simulator picker with sample food, transit, and phone cashback offers.

## Scaffold coverage

- Public config returns a starter manifest with beta features disabled and supports conditional requests.
- Better Auth routes handle sessions and provider authentication. New users get a personal ledger.
- The Application API implements profile, ledger list, expense history, monthly summary, and atomic expense and budget mutations with retry receipts and revision checks.
- The ledger change feed serves a checkpointed snapshot followed by paginated incremental expense and budget changes, including deletions. Apply migration `0002_ledger-change-feed.sql` before deploying the API build that serves the feed.
- Attachment handling, configuration publishing, and account deletion remain in the Phase 1 plan.

## Verify

```sh
npm test
TEST_DATABASE_URL=postgresql://jod:jod_local_only@127.0.0.1:55432/jod npm test
```

The second command exercises PostgreSQL and Better Auth with temporary test users. Use a local or disposable migrated database for integration tests.

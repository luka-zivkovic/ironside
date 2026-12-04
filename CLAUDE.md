# Working on Ironside

Rules for agents changing Ironside's code. They add to
[`CONTRIBUTING.md`](./CONTRIBUTING.md); read it too. (`docs/agent-setup.md`
and `plugins/` are for people installing Ironside, not for changing it.)

Ironside is a pnpm monorepo: `apps/api` (HTTP API), `apps/worker` (ingest
processing, exports, forwards, webhooks, imports), `apps/web` (browser app),
and shared libraries under `packages/`.

## Commands

Use Node 24 (`.nvmrc`) and pnpm 10. Run from the repository root, in this
order:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
```

### Tests

Tests that need no services:

```sh
pnpm exec vitest run apps/web/test packages/mappers/test packages/pricing/test packages/sdk/test packages/shared/test
```

Run `pnpm build` first. Tests import workspace packages such as
`@ironside/shared` through their built `dist/`, and fail to load without it.

The other tests, in `apps/api`, `apps/worker`, `packages/db`,
`packages/clickhouse` and `packages/storage`, connect to Postgres
(`localhost:5433`), ClickHouse (`:8123`), Redis (`:6380`) and MinIO (`:9010`),
and fail without them. To run the whole suite locally:

```sh
docker compose up -d postgres clickhouse redis minio
pnpm test
```

Run one file with `pnpm exec vitest run path/to/file.test.ts`. CI's
`build-typecheck-test` job (`.github/workflows/ci.yml`) starts every service
and runs the whole suite; it is the merge gate. If you cannot start the
services, say which tests you did not run.

## Rules

- **A behaviour change updates the spec that owns it.** Each file in
  [`spec/`](./spec) names its owner files on its `Status:` line and states the
  invariants. Change the spec in the same pull request as the code, and add
  tests for the new behaviour.
- **Migrations are append-only.** Never edit a released migration; add the
  next numbered file in `packages/db/migrations/` or
  `packages/clickhouse/migrations/`. Follow
  [`docs/schema-migrations.md`](./docs/schema-migrations.md): no numbering
  gaps, one Postgres transaction (no `create index concurrently`), ClickHouse
  statements safe to run twice.
- **Every query and route is scoped to the project, and to the owner's
  organization.** Owner-session routes live under
  `/api/v1/projects/:projectId` and resolve the project against the session's
  organization (`ownerProjectAuth`); a foreign project returns the same 404 as
  a missing one. Machine credentials carry their project and cannot choose
  one. Queries filter by the resource id and the authorized project id. See
  [`spec/project-session-routing-v1.md`](./spec/project-session-routing-v1.md).
  Only owner auth (`/api/auth`), `/health`, `/metrics`,
  `/api/v1/viewer-config`, and the organization's project list
  (`/api/v1/projects`) sit outside a project. Browser feedback
  (`POST /api/v1/feedback`) has no session or machine credential: a signed
  feedback token fixes its project and trace
  ([`spec/feedback-v1.md`](./spec/feedback-v1.md)).
- **Outbound calls to user-given URLs go through
  [`apps/worker/src/lib/ssrf-guard.ts`](./apps/worker/src/lib/ssrf-guard.ts).**
  Webhooks and OTLP forwards always use it, and so must any new destination a
  customer can set. S3 export endpoints and the LangFuse and LangSmith import
  base URLs use it when `ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS=false`, as
  managed instances set it; the default allows private addresses, because
  self-hosted installs often point them at their own network. The address
  rules live in `packages/shared/src/address-guard.ts`, which the API uses to
  refuse such URLs when they are saved. A new exemption needs its reason in
  the spec.
- **Never commit** `.env` files, credentials, real trace payloads, build
  output, or customer data. Use synthetic fixtures.

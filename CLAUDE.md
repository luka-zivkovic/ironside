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
and runs the whole suite; it is the merge gate. Check `docker compose
version` once. If it fails, do not probe for, install, build or start
Postgres, ClickHouse, Redis, MinIO or an S3 emulator such as moto by hand: run
the tests that need no services, and say which tests you did not run and that
CI runs them. Findings:
[IRO-9](<https://overshift.techpoweredgrowth.com/items/wi_9mkbyqecgj7tbybc9xs2>),
[IRO-11](<https://overshift.techpoweredgrowth.com/items/wi_kdbbtnyxcvc5rwyep13x>),
[IRO-14](<https://overshift.techpoweredgrowth.com/items/wi_3j4y7k1hm7sgfrdct34r>).

## Rules

- **A behaviour change updates the spec that owns it.** Each file in
  [`spec/`](./spec) names its owner files on its `Status:` line and states the
  invariants. Change the spec in the same pull request as the code, and add
  tests for the new behaviour.
- **Each test you claim must fail when its behaviour breaks.** For every
  behaviour your change or its Testing section says is tested (code, docs or
  config), check that deleting or breaking the line that implements it makes a
  named test fail; the test must reach that branch, not stop at an earlier
  guard, and cover the default setting and the refusal case, not only the
  happy path. Otherwise add or tighten the test. Findings:
  [IRO-9](<https://overshift.techpoweredgrowth.com/items/wi_9mkbyqecgj7tbybc9xs2?run=run_g0d7mreen65hvnf30m8n>),
  [IRO-10](<https://overshift.techpoweredgrowth.com/items/wi_wqq2rtx5reqda2a6nqy9?run=run_srd5nzdyn2jhes80wqyc>),
  [IRO-11](<https://overshift.techpoweredgrowth.com/items/wi_kdbbtnyxcvc5rwyep13x?run=run_89brp4nc21y7e7t0b5rb>),
  [IRO-12](<https://overshift.techpoweredgrowth.com/items/wi_zykmrty7aek574mx17w8?run=run_zgg7vy8rk5gj5vds2mm7>),
  [IRO-13](<https://overshift.techpoweredgrowth.com/items/wi_mr14cybmr34726a3dqnc?run=run_x0cya6zxgqx2hbmr1k0r>),
  [IRO-13](<https://overshift.techpoweredgrowth.com/items/wi_mr14cybmr34726a3dqnc?run=run_3267nej93g65fkdje4er>),
  [IRO-14](<https://overshift.techpoweredgrowth.com/items/wi_3j4y7k1hm7sgfrdct34r?run=run_24q56sbm47dzx3wmqv0g>).
- **Leave no bad state when a step fails partway, is rerun, or runs twice at
  once.** For each multi-step write, script or runbook step, ask what remains
  in each case: a ref left pending, a key without its TTL, a check a rerun
  skips, a destructive step after a failed one. Make it atomic or idempotent,
  or stop before the destructive step. Findings:
  [IRO-9](<https://overshift.techpoweredgrowth.com/items/wi_9mkbyqecgj7tbybc9xs2?run=run_g0d7mreen65hvnf30m8n>),
  [IRO-10](<https://overshift.techpoweredgrowth.com/items/wi_wqq2rtx5reqda2a6nqy9?run=run_p1r3xb48ctdhwksknqym>),
  [IRO-10](<https://overshift.techpoweredgrowth.com/items/wi_wqq2rtx5reqda2a6nqy9?run=run_srd5nzdyn2jhes80wqyc>),
  [IRO-13](<https://overshift.techpoweredgrowth.com/items/wi_mr14cybmr34726a3dqnc?run=run_3267nej93g65fkdje4er>),
  [IRO-14](<https://overshift.techpoweredgrowth.com/items/wi_3j4y7k1hm7sgfrdct34r?run=run_24q56sbm47dzx3wmqv0g>).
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
- **Check every operator step against the system it runs on.** When you
  write or change a deployment, backup, upgrade, restore or recovery step
  (`docs/production.md`, `docs/coolify.md`, `docs/release-drills.md`,
  `docs/self-hosting.md`), check each command against the Compose files, the
  code it touches and how the outside service behaves (S3 versioning and
  lifecycle rules, ACME revocation and accounts, CAA records), on a fresh
  instance and after a step that failed halfway. Ask what an attacker or a
  failed step could do with it: which keys sit on which server and what else
  they can read, which ports are published and what they bypass, which
  container serves what it reads, and whether revocation, rotation, expiry and
  rollback really take effect. Findings:
  [IRO-8](<https://overshift.techpoweredgrowth.com/items/wi_rey4c0zpn8xwgpypxd34?run=run_gkr28wrnjdn1v4f78882>),
  [IRO-14](<https://overshift.techpoweredgrowth.com/items/wi_3j4y7k1hm7sgfrdct34r?run=run_6szrcvja4e708s77e6zz>),
  [IRO-14](<https://overshift.techpoweredgrowth.com/items/wi_3j4y7k1hm7sgfrdct34r?run=run_4cebq8th9wfsx2nxvxz3>),
  [IRO-14](<https://overshift.techpoweredgrowth.com/items/wi_3j4y7k1hm7sgfrdct34r?run=run_waj48v0s1byfmdqc0gb1>),
  [IRO-14](<https://overshift.techpoweredgrowth.com/items/wi_3j4y7k1hm7sgfrdct34r?run=run_vjm09ha2c1te5fw9ynhy>),
  [IRO-14](<https://overshift.techpoweredgrowth.com/items/wi_3j4y7k1hm7sgfrdct34r?run=run_j93ynfx28txx0mvq6kjd>),
  [IRO-14](<https://overshift.techpoweredgrowth.com/items/wi_3j4y7k1hm7sgfrdct34r?run=run_24q56sbm47dzx3wmqv0g>),
  [IRO-19](<https://overshift.techpoweredgrowth.com/items/wi_zrzt2xpn4qjgtbhnmnaq?run=run_a669wgbjtgqafpnp2cpr>).
- **Never commit** `.env` files, credentials, real trace payloads, build
  output, or customer data. Use synthetic fixtures.

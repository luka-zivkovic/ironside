# Release drills

**Status:** no drill has been run yet. Each needs a real server, Docker and
the published images, so a person runs it and records the result in the
[log](#log) below.

The drills check that the documented steps work as written: installing the
published images, upgrading, backing up, restoring, and rolling a release
out to managed instances. `ROADMAP.md` lists them before a stable release.

## How to run a drill

- Use a fresh Linux machine with Docker Engine and Compose v2, or a fresh
  Coolify Service, never a customer instance.
- Follow the docs exactly as written. Do not fix a step on the fly without
  writing it down.
- Use synthetic data only. `load/heavy-burst.mjs` sends a known number of
  traces: `IRONSIDE_HOST=https://<domain> IRONSIDE_LOAD_TEST_KEY=<ingest credential> node load/heavy-burst.mjs 5 20 5`
  sends 100 traces with 4 observations each.
- For every step that did not work as written, file one issue with the
  doc, the step, what happened and what worked instead. The fix to the doc
  goes in that issue's pull request. Link the issue in the log.

## Drills

### 1. Single-host bundle: install, upgrade, back up and restore

Follows [the self-hosting guide](self-hosting.md). It also covers the
migration drill for 0.3.1 to 0.4.1, the only upgrade so far that adds
migrations (Postgres `0002` to `0006`). Start from 0.3.1, not 0.3.0: 0.3.0's
bundle names a MinIO image that can no longer be pulled, and 0.3.1 is 0.3.0
with that image moved.

1. Install 0.3.1 with `deploy/self-host/compose.yaml` from the `v0.3.1` tag.
   Run owner setup, create a project and an ingest credential.
2. Send the synthetic traces and count them in ClickHouse.
3. Back up all three stores
   ([Backups and restore](self-hosting.md#backups-and-restore)).
4. Upgrade to 0.4.1 with the bundle from the `v0.4.1` tag
   ([Upgrading](self-hosting.md#upgrading)). Check that
   `select id from ironside_migrations order by id` in Postgres lists
   `0002` to `0006`, that the counts still match, and that owner sign-in,
   ingest and trace reads work.
5. Go back: restore the backup from step 3 and run 0.3.1 again. Check that it
   starts and the counts match step 2.
6. Restore the step 3 backup into a second fresh machine, and check the
   counts again.

### 2. Managed instance: back up and restore

Follows [Back up a managed instance](coolify.md#back-up-a-managed-instance).

1. Create an internal test instance with `deploy/coolify-provision.ts`. The
   script needs a release later than 0.4.1; until one is published, install
   0.4.1 by hand ([Install](coolify.md#install)).
2. Send the synthetic traces.
3. Set up the off-server bucket, its lifecycle rules, the server's key and
   backup job, and let it run for two nights. Check that the server's key
   cannot list or read `daily/`, nor reach another slug's prefixes. If `mc`
   needs more than the key allows, widen the policy only that far and write
   down why.
4. Run the [weekly check](coolify.md#check-the-copies-every-week) and check
   that step 3 prints nothing. Note the time in UTC as `AT`, and wait a
   minute. Then, with the server's key, overwrite the `postgres.dump` of one
   copy, check that step 3 prints its key, and take a `pre-update` copy by
   hand.
5. Recover as if the server had been broken into at `AT`
   ([Recover from a break-in](coolify.md#recover-from-a-break-in), steps 2
   to 4), but into a new disposable Service on the same server, as a proof
   does ([Restore an instance](coolify.md#restore-an-instance)). Check that
   the recovery's list shows the copy you overwrote and not the `pre-update`
   copy. Before restoring, run `ironside-restore` with the `pre-update` copy
   and `"$AT"`, and check that it fails before it stops `api` and `worker`.
   Then restore the copy you overwrote with `"$AT"`. Run both forms of
   restore step 4: turn off the scheduled rules, as a proof does, and lock
   out the copy's sessions, credentials and password, as the recovery does.
   After `api` starts, check that the test instance's owner password and
   its ingest credential are refused, claim owner recovery, sign in with
   the new password, and compare the counts. Check that the restore key
   cannot read another slug's prefixes, and that
   `/root/ironside-restore.env` is gone afterwards.
6. With the provider account, delete the versions written after `AT`, as
   step 5 of the recovery says, and check that step 3 of the weekly check
   prints nothing again. Otherwise it prints the overwrite for 14 days.

### 3. Managed instances: roll out a release

Follows
[Roll out a release to managed instances](coolify.md#roll-out-a-release-to-managed-instances),
with the first release after 0.4.1, on the internal test instance. Then go
back to the old version from the pre-update backup.

### 4. Every release that adds a migration

Repeat drill 1 from the previous release to the new one before publishing
it, on the single-host bundle, and drill 3 on the internal test instance.
The release note lists the migrations it adds.

## Log

Add one row per drill run, newest first.

| Date | Drill | Versions | Run by | Result | Issues filed |
|---|---|---|---|---|---|

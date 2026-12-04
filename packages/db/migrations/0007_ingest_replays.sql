-- Owner-requested replays of raw batches through the ingest materialization
-- step (spec/replay-v1.md). A replay selects either a receivedAt range or a
-- list of batch ids; the worker claims it under a lease and saves its cursor
-- and counters after every batch.
create table ingest_replays (
  id text primary key,
  project_id text not null references projects(id) on delete cascade,
  status text not null default 'queued',
  received_from timestamptz,
  received_to timestamptz,
  batch_ids text[],
  cursor text,
  batches_replayed integer not null default 0,
  batches_skipped jsonb not null default '{}'::jsonb,
  last_batch_id text,
  last_received_at timestamptz,
  limit_reached boolean not null default false,
  failed_attempts integer not null default 0,
  error text,
  cancel_requested boolean not null default false,
  next_run_at timestamptz not null default now(),
  lease_token text,
  lease_expires_at timestamptz,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  constraint ingest_replays_status_check
    check (status in ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  constraint ingest_replays_selection_check
    check (
      (batch_ids is null and received_from is not null and received_to is not null
        and received_from < received_to)
      or (batch_ids is not null and received_from is null and received_to is null
        and cardinality(batch_ids) between 1 and 1000)
    )
);

-- One active replay per project: it bounds the load a project can add and
-- keeps two replays from racing on the same records.
create unique index ingest_replays_one_active_per_project
  on ingest_replays (project_id)
  where status in ('queued', 'running');

create index ingest_replays_project_created_idx
  on ingest_replays (project_id, created_at desc, id desc);

create index ingest_replays_due_idx
  on ingest_replays (next_run_at)
  where status in ('queued', 'running');

-- Traces a replayed batch is rewriting, and the batch's raw object. A ref the
-- live job already applied cannot be marked pending again, so evaluator reads
-- treat these traces as pending instead, until the batch has published. A
-- batch that does not finish leaves its rows for the worker to settle, which
-- also marks the batch's refs applied (spec/replay-v1.md).
create table ingest_replay_barriers (
  project_id text not null references projects(id) on delete cascade,
  trace_id text not null,
  replay_id text not null references ingest_replays(id) on delete cascade,
  object_key text not null,
  source_activity_at timestamptz not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key (project_id, trace_id, replay_id, object_key)
);

create index ingest_replay_barriers_replay_idx
  on ingest_replay_barriers (replay_id);

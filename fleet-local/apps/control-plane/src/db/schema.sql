-- fleet_control: the BFF's own state. Canonical UUIDs (orgs.id / projects.id)
-- are reused verbatim in LiteLLM, Flexprice, baggage and k8s labels — no prefixes.
-- Idempotent: safe to run on every boot.

CREATE TABLE IF NOT EXISTS orgs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug        text NOT NULL UNIQUE,
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Organisation lifecycle: active -> disabled -> active, or active|disabled ->
-- offboarding -> deleted. deleted is terminal: the row is kept (slug, projects,
-- sessions and onboarding_runs are the cost audit trail) but its infrastructure
-- and its membership are gone, so there is nothing to hand back.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active';
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS status_updated_at timestamptz NOT NULL DEFAULT now();

-- Where the org's kagent objects go. false (the default) = the cluster-provisioned
-- shared namespace tenant-common on pool-common; true = a private tenant-<uuid>
-- namespace with its own pool. This is the ONE naming input that cannot be derived,
-- because the choice is made before any cluster object exists to read it back from:
-- mode, token and every object name come from onboarding/names.ts.
--
-- slug stays UNIQUE and is now the id for orgs created after this change; it differs
-- only for the pre-existing org-<slug> tenants, which is precisely how names.ts
-- identifies them as legacy and leaves their names alone.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS dedicated_pool boolean NOT NULL DEFAULT false;

-- Which catalog rows this org's onboarding renders. Like dedicated_pool it is decided
-- before any cluster object exists, and it is a RESTRICTION rather than a snapshot of
-- the catalog: '{}' means the whole catalog, so the orgs created before this column —
-- and every create where all the boxes were ticked — still receive a row added to
-- FLEET_MODELS later. shared/selectCatalog turns the column into the org's catalog on
-- every read; nothing else may re-derive it.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS agent_ids text[] NOT NULL DEFAULT '{}';

-- The Harness tab / extended wizard's saved selections (plugins, egress profile, model
-- config, system message). '{}' is every org predating the feature and renders exactly
-- the default tenant document; shared/resolveOnboardConfig is the validator for writes.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS onboard_config jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS users (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email       text NOT NULL UNIQUE,
  google_sub  text,
  name        text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS org_members (
  org_id      uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        text NOT NULL DEFAULT 'member',
  PRIMARY KEY (org_id, user_id)
);

CREATE TABLE IF NOT EXISTS projects (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  slug            text NOT NULL,
  name            text NOT NULL,
  agent_name      text,
  agent_namespace text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, slug)
);

-- One row per (org, step): the onboarding machine's durable state.
CREATE TABLE IF NOT EXISTS onboarding_runs (
  org_id          uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  step            text NOT NULL,
  status          text NOT NULL DEFAULT 'pending',
  attempt         integer NOT NULL DEFAULT 0,
  idempotency_key text NOT NULL,
  result_json     jsonb,
  error           text,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, step)
);

-- The offboarding machine's durable state, in its own table rather than shared
-- with onboarding_runs: several teardown ids (key, namespace, flexprice) are also
-- onboarding ids, and one PK would make a teardown's progress render as
-- "onboarding complete" and — worse — make a later re-onboarding skip the steps it
-- marks done, so a re-enabled org could get no LiteLLM Secret. Separate also keeps
-- the create history intact as the audit trail a delete is required to preserve.
CREATE TABLE IF NOT EXISTS offboarding_runs (
  org_id          uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  step            text NOT NULL,
  status          text NOT NULL DEFAULT 'pending',
  attempt         integer NOT NULL DEFAULT 0,
  idempotency_key text NOT NULL,
  result_json     jsonb,
  error           text,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, step)
);

-- Chat/agent sessions; the metering sweeper reads terminal rows to emit
-- fleet.actor_compute events and OTLP datapoints.
CREATE TABLE IF NOT EXISTS sessions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id            uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  project_id        uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id           uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_name        text NOT NULL,
  agent_namespace   text NOT NULL,
  model             text,
  kagent_session_id text,
  kagent_task_id    text,
  status            text NOT NULL DEFAULT 'running',
  tier              text NOT NULL DEFAULT 'gvisor-default',
  started_at        timestamptz NOT NULL DEFAULT now(),
  ended_at          timestamptz,
  duration_seconds  double precision,
  metered_at        timestamptz
);

CREATE INDEX IF NOT EXISTS sessions_org_idx ON sessions (org_id);
CREATE INDEX IF NOT EXISTS sessions_meter_idx ON sessions (status, metered_at);
CREATE INDEX IF NOT EXISTS projects_org_idx ON projects (org_id);

-- P6: chat sessions record the chosen model id (run the schema on every boot,
-- so the ADD COLUMN is how an existing fleet_control upgrades in place).
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS model text;

-- A2A facade: what a turn turned out to be, and why. status='closed' alone could
-- not tell a completed turn from one whose agent stream produced nothing, which
-- is how every failure — including a dead provider key — was billed as if it had
-- succeeded. Legacy rows keep outcome NULL and read as 'completed'.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS outcome text;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS close_reason text;
-- A turn paused on input-required is not billable wall time; only the seconds an
-- agent stream actually ran are. meter_seconds accumulates them for the whole
-- conversation and billed_seconds records how much of that has been invoiced, so
-- the sweeper always bills the delta and a turn can never be lost or doubled.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS meter_seconds double precision;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS billed_seconds double precision;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS awaiting_since timestamptz;
-- Which turn an event belongs to: the event id is keyed on it, so a continuing
-- conversation bills more than once while a retry of the same turn still dedups.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS turn integer NOT NULL DEFAULT 1;
-- What the sweeper last emitted, so a disputed line on a statement can be
-- explained from the row alone. A turn the platform broke is acknowledged with
-- metered_seconds = 0 and never re-enters the sweep.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS metered_seconds double precision;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS metered_outcome text;

-- When the CURRENT turn began. started_at is the conversation's, so a row that has
-- been open for hours with a turn that started ten seconds ago is indistinguishable
-- from one no longer streaming — and only the second kind is a leak. The sweeper
-- needs the difference: it reaps a turn that has been running past the transport's
-- own ceiling, which is the case where the reader died with the process.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS turn_started_at timestamptz NOT NULL DEFAULT now();

-- How long a paused approval may stay paused. A tab that closes on a prompt would
-- otherwise strand the task: the harness holds a parked journal entry, the row sits in
-- 'awaiting_input' holding the org's offboarding gate open, and no process is left that
-- remembers asking. The BFF's sweeper reads this column and answers on expiry — with a
-- denial. NULL means "not paused", so a resume or a settle clears it.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS awaiting_until timestamptz;

-- Rows metered before this migration already invoiced their wall clock; mark
-- them fully billed so the delta logic never re-bills history. Idempotent: after
-- the first pass billed_seconds equals meter_seconds (or the legacy duration).
UPDATE sessions
   SET billed_seconds = COALESCE(meter_seconds, duration_seconds, 0)
 WHERE metered_at IS NOT NULL AND billed_seconds IS NULL;

-- The facade's conversation handle is the A2A contextId (not a BFF-private
-- session id), so continuing a conversation looks the context up directly.
CREATE INDEX IF NOT EXISTS sessions_context_idx ON sessions (project_id, kagent_session_id);
-- The reaper's whole working set is the rows still streaming, which is a handful.
CREATE INDEX IF NOT EXISTS sessions_running_idx ON sessions (turn_started_at) WHERE status = 'running';
-- Same for the approval sweep: expired pauses, which is normally zero rows.
CREATE INDEX IF NOT EXISTS sessions_approval_deadline_idx ON sessions (awaiting_until) WHERE status = 'awaiting_input';

-- The AG-UI leg's conversation handle is the client's threadId, which arrives on
-- every turn while the contextId is still unknown (a first turn has none). It is
-- unique per project so a double-submitted first turn collides instead of
-- silently splitting one conversation into two sessions, and the project scope is
-- what keeps a guessed uuid from resolving into another tenant's row.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS thread_id text;
CREATE UNIQUE INDEX IF NOT EXISTS sessions_thread_idx ON sessions (project_id, thread_id) WHERE thread_id IS NOT NULL;
-- agent_answers: the decision hook's audit trail. Written by the decision-mcp tool in the
-- SAME call that asks laya (fleet-local/deploy/decision-mcp/server.py), because kagent 1.1.0
-- subAgent bindings hand the turn over and the parent never regains control — so there is no
-- post-processing step in the main agent that could persist the result afterwards.
--
-- org_id is text, NOT a uuid REFERENCES orgs(id): the writer is a cluster-side tool whose
-- identity is an env stamp, and a foreign key would turn an unregistered or mid-deletion org
-- into a failed decision — an agent that could not answer a question it did answer.
CREATE TABLE IF NOT EXISTS agent_answers (
  id          bigserial PRIMARY KEY,
  org_id      text,
  session_id  text NOT NULL,
  question    text NOT NULL,
  answer      text NOT NULL,
  -- laya's full envelope: score, noul, probabilities, prediction_set, abstain, route.
  -- `route` is the gate a caller should act on; the top probability alone is not it.
  decision    jsonb  NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- The read is always "this conversation's decisions, newest first" — both in the
-- transcript view and in the verification query an operator runs after a probe turn.
CREATE INDEX IF NOT EXISTS agent_answers_session_idx
  ON agent_answers (session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS agent_answers_org_idx
  ON agent_answers (org_id, created_at DESC) WHERE org_id IS NOT NULL;

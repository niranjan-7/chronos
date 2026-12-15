-- Row-Level Security for Chronos multi-tenancy (idempotent; safe to re-run).
--
-- Run as the schema OWNER (e.g. via `npm run db:rls`), never as the runtime role.
-- The API then connects as `chronos_app`, a non-owner role without BYPASSRLS, so Postgres itself
-- refuses cross-tenant reads/writes even if application code forgets a `tenant_id` filter.
--
-- Session variables (set per transaction with set_config(..., true) by PrismaService):
--   app.current_tenant : uuid of the tenant the current request/job acts for
--   app.bypass_rls     : 'on' for explicit system work (relay sweeps, reconcilers, platform admin)
-- With neither set, a restricted connection sees no rows and cannot insert (fail closed).

CREATE OR REPLACE FUNCTION app_tenant_id() RETURNS uuid
LANGUAGE sql STABLE AS
$$ SELECT NULLIF(current_setting('app.current_tenant', true), '')::uuid $$;

CREATE OR REPLACE FUNCTION app_bypass_rls() RETURNS boolean
LANGUAGE sql STABLE AS
$$ SELECT COALESCE(current_setting('app.bypass_rls', true), '') = 'on' $$;

DO $$
DECLARE
  t text;
  tenant_tables text[] := ARRAY[
    'users', 'sla_policies', 'tickets', 'ticket_audit_logs', 'webhook_subscriptions',
    'webhook_delivery_logs', 'business_calendars', 'tenant_holidays', 'outbox_events',
    'agent_skills', 'webhook_endpoints', 'webhook_delivery_attempts'
  ];
BEGIN
  FOREACH t IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant_id() OR app_bypass_rls()) '
      'WITH CHECK (tenant_id = app_tenant_id() OR app_bypass_rls())', t);
  END LOOP;

  -- The tenants table is keyed by id rather than tenant_id.
  ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS tenant_isolation ON tenants;
  CREATE POLICY tenant_isolation ON tenants
    USING (id = app_tenant_id() OR app_bypass_rls())
    WITH CHECK (id = app_tenant_id() OR app_bypass_rls());
END
$$;

-- Outbox plumbing that the relay used to create at runtime. It needs ownership, which the restricted
-- runtime role does not have, so it lives here.
CREATE INDEX IF NOT EXISTS idx_outbox_pending_partial
  ON outbox_events (status, next_attempt_at) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_outbox_unresolved_by_aggregate
  ON outbox_events (aggregate_id, seq) WHERE status IN ('PENDING', 'PROCESSING');
CREATE INDEX IF NOT EXISTS idx_outbox_published_processed_at
  ON outbox_events (processed_at) WHERE status = 'PUBLISHED';
CREATE INDEX IF NOT EXISTS idx_outbox_processing_started
  ON outbox_events (processing_started_at) WHERE status = 'PROCESSING';

CREATE OR REPLACE FUNCTION notify_outbox_event() RETURNS trigger
LANGUAGE plpgsql AS
$$ BEGIN PERFORM pg_notify('chronos_outbox_channel', NEW.id::text); RETURN NEW; END; $$;
DROP TRIGGER IF EXISTS trg_outbox_events_notify ON outbox_events;
CREATE TRIGGER trg_outbox_events_notify
  AFTER INSERT ON outbox_events FOR EACH ROW EXECUTE FUNCTION notify_outbox_event();

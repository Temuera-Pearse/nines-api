ALTER TABLE funding_valuation_workflows
  ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN lease_token UUID NULL,
  ADD COLUMN lease_expires_at TIMESTAMPTZ NULL,
  ADD COLUMN next_attempt_at TIMESTAMPTZ NULL,
  ADD COLUMN last_error_code TEXT NULL,
  ADD CONSTRAINT funding_valuation_attempt_count_check CHECK (attempt_count >= 0),
  ADD CONSTRAINT funding_valuation_lease_pair_check CHECK (
    (lease_token IS NULL) = (lease_expires_at IS NULL)
  ),
  ADD CONSTRAINT funding_valuation_lease_state_check CHECK (
    lease_token IS NULL OR state IN ('valuation_pending', 'valuation_retryable_failure')
  ),
  ADD CONSTRAINT funding_valuation_retry_schedule_check CHECK (
    (state = 'valuation_retryable_failure') = (next_attempt_at IS NOT NULL)
  ),
  ADD CONSTRAINT funding_valuation_error_code_check CHECK (
    last_error_code IS NULL OR last_error_code ~ '^[A-Z][A-Z0-9_]{0,127}$'
  );

CREATE INDEX funding_valuation_claim_idx
  ON funding_valuation_workflows (state, next_attempt_at, lease_expires_at, created_at, id)
  WHERE state IN ('valuation_pending', 'valuation_retryable_failure');

CREATE TABLE funding_nzd_valuation_completions (
  workflow_id UUID PRIMARY KEY REFERENCES funding_valuation_workflows (id) ON DELETE RESTRICT,
  completed_valuation_id UUID NOT NULL UNIQUE REFERENCES completed_nzd_valuations (id) ON DELETE RESTRICT,
  funding_intent_id UUID NOT NULL UNIQUE REFERENCES crypto_funding_intents (id) ON DELETE RESTRICT,
  player_id UUID NOT NULL REFERENCES players (id) ON DELETE RESTRICT,
  confirmation_event_id UUID NOT NULL UNIQUE REFERENCES crypto_provider_events (id) ON DELETE RESTRICT,
  source_asset TEXT NOT NULL,
  source_amount TEXT NOT NULL,
  valued_at TIMESTAMPTZ NOT NULL,
  profile_version TEXT NOT NULL,
  environment TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT funding_nzd_completion_source_asset_check CHECK (
    source_asset ~ '^[A-Z][A-Z0-9]{1,11}$'
  ),
  CONSTRAINT funding_nzd_completion_source_amount_check CHECK (
    LENGTH(source_amount) <= 96 AND
    source_amount ~ '^(0|[1-9][0-9]*)(\.[0-9]+)?$' AND
    source_amount !~ '^0(\.0+)?$'
  ),
  CONSTRAINT funding_nzd_completion_profile_check CHECK (
    profile_version = 'funding-nzd-valuation-profile-v1'
  ),
  CONSTRAINT funding_nzd_completion_environment_check CHECK (
    environment IN ('development', 'test', 'production')
  )
);

CREATE OR REPLACE FUNCTION protect_funding_valuation_workflow()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  operational_change BOOLEAN;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Funding valuation workflows cannot be deleted' USING ERRCODE = '55000';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR
     NEW.funding_intent_id IS DISTINCT FROM OLD.funding_intent_id OR
     NEW.player_id IS DISTINCT FROM OLD.player_id OR
     NEW.confirmation_event_id IS DISTINCT FROM OLD.confirmation_event_id OR
     NEW.valued_at IS DISTINCT FROM OLD.valued_at OR
     NEW.profile_version IS DISTINCT FROM OLD.profile_version OR
     NEW.valuation_provider IS DISTINCT FROM OLD.valuation_provider OR
     NEW.rate_selection_policy_version IS DISTINCT FROM OLD.rate_selection_policy_version OR
     NEW.validity_policy_version IS DISTINCT FROM OLD.validity_policy_version OR
     NEW.maximum_rate_age_seconds IS DISTINCT FROM OLD.maximum_rate_age_seconds OR
     NEW.calculation_policy_version IS DISTINCT FROM OLD.calculation_policy_version OR
     NEW.rounding_policy_version IS DISTINCT FROM OLD.rounding_policy_version OR
     NEW.output_currency IS DISTINCT FROM OLD.output_currency OR
     NEW.output_scale IS DISTINCT FROM OLD.output_scale OR
     NEW.future_issuance_policy_version IS DISTINCT FROM OLD.future_issuance_policy_version OR
     NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'Funding valuation workflow identity and profile are immutable'
      USING ERRCODE = '55000';
  END IF;

  operational_change :=
    NEW.state IS DISTINCT FROM OLD.state OR
    NEW.attempt_count IS DISTINCT FROM OLD.attempt_count OR
    NEW.lease_token IS DISTINCT FROM OLD.lease_token OR
    NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at OR
    NEW.next_attempt_at IS DISTINCT FROM OLD.next_attempt_at OR
    NEW.last_error_code IS DISTINCT FROM OLD.last_error_code;

  IF operational_change THEN
    IF NEW.version <> OLD.version + 1 OR NEW.updated_at < OLD.updated_at THEN
      RAISE EXCEPTION 'Funding valuation workflow transition requires the next version'
        USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.version IS DISTINCT FROM OLD.version OR NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN
    RAISE EXCEPTION 'Funding valuation workflow version requires an operational transition'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.state IS DISTINCT FROM OLD.state AND NOT (
    OLD.state IN ('valuation_pending', 'valuation_retryable_failure') AND
    NEW.state IN ('valuation_retryable_failure', 'valuation_unavailable',
                  'valuation_completed', 'reconciliation_required')
  ) THEN
    RAISE EXCEPTION 'Funding valuation workflow state transition is invalid'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state AND
     (OLD.lease_token IS NULL OR NEW.lease_token IS NOT NULL) THEN
    RAISE EXCEPTION 'Funding valuation workflow state transition requires the active lease'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.lease_token IS NOT NULL AND NEW.lease_token IS DISTINCT FROM OLD.lease_token THEN
    IF NEW.attempt_count <> OLD.attempt_count + 1 OR NEW.lease_expires_at <= NEW.updated_at THEN
      RAISE EXCEPTION 'Funding valuation workflow claim evidence is invalid'
        USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.attempt_count IS DISTINCT FROM OLD.attempt_count THEN
    RAISE EXCEPTION 'Funding valuation workflow attempts advance only when claimed'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION reject_funding_nzd_completion_mutation()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'funding_nzd_valuation_completions is append only' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER funding_nzd_valuation_completions_append_only
  BEFORE UPDATE OR DELETE ON funding_nzd_valuation_completions
  FOR EACH ROW EXECUTE FUNCTION reject_funding_nzd_completion_mutation();

CREATE OR REPLACE FUNCTION enforce_funding_nzd_completion_evidence()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM funding_valuation_workflows AS workflow
    JOIN crypto_funding_intents AS funding ON funding.id = workflow.funding_intent_id
    JOIN crypto_provider_events AS confirmation ON confirmation.id = workflow.confirmation_event_id
    JOIN completed_nzd_valuations AS valuation ON valuation.id = NEW.completed_valuation_id
    WHERE workflow.id = NEW.workflow_id
      AND workflow.state = 'valuation_completed'
      AND workflow.funding_intent_id = NEW.funding_intent_id
      AND workflow.player_id = NEW.player_id
      AND workflow.confirmation_event_id = NEW.confirmation_event_id
      AND workflow.valued_at = NEW.valued_at
      AND workflow.profile_version = NEW.profile_version
      AND funding.id = NEW.funding_intent_id
      AND funding.player_id = NEW.player_id
      AND funding.status = 'confirmed'
      AND funding.economic_processing_mode = 'nzd_valuation_v1'
      AND funding.asset = NEW.source_asset
      AND funding.requested_amount = NEW.source_amount
      AND funding.confirmed_at = NEW.valued_at
      AND confirmation.funding_intent_id = funding.id
      AND confirmation.processing_status = 'processed'
      AND confirmation.accepted_at = NEW.valued_at
      AND valuation.completion_key =
        'funding-nzd-valuation:v1:' || NEW.environment || ':' || NEW.funding_intent_id::TEXT
      AND valuation.source_asset = NEW.source_asset
      AND valuation.source_amount = NEW.source_amount
      AND valuation.valued_at = NEW.valued_at
      AND valuation.provider = workflow.valuation_provider
      AND valuation.rate_selection_policy_version = workflow.rate_selection_policy_version
      AND valuation.validity_policy_version = workflow.validity_policy_version
      AND valuation.calculation_policy_version = workflow.calculation_policy_version
      AND valuation.rounding_policy_version = workflow.rounding_policy_version
      AND valuation.completed_at = NEW.created_at
  ) OR EXISTS (
    SELECT 1
    FROM funding_valuation_workflow_route_pairs AS route
    LEFT JOIN completed_nzd_valuation_legs AS leg
      ON leg.valuation_id = NEW.completed_valuation_id
     AND leg.position = route.position
    WHERE route.workflow_id = NEW.workflow_id
      AND (leg.position IS NULL OR
           route.base_asset IS DISTINCT FROM leg.base_asset OR
           route.quote_currency IS DISTINCT FROM leg.quote_currency)
  ) OR EXISTS (
    SELECT 1
    FROM completed_nzd_valuation_legs AS leg
    LEFT JOIN funding_valuation_workflow_route_pairs AS route
      ON route.workflow_id = NEW.workflow_id
     AND route.position = leg.position
    WHERE leg.valuation_id = NEW.completed_valuation_id
      AND (route.position IS NULL OR
           route.base_asset IS DISTINCT FROM leg.base_asset OR
           route.quote_currency IS DISTINCT FROM leg.quote_currency)
  ) THEN
    RAISE EXCEPTION 'Funding completion does not match immutable funding, workflow, profile, route, and valuation evidence'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE CONSTRAINT TRIGGER funding_nzd_completion_evidence_required
  AFTER INSERT ON funding_nzd_valuation_completions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION enforce_funding_nzd_completion_evidence();

CREATE OR REPLACE FUNCTION enforce_funding_workflow_completed_evidence()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state = 'valuation_completed' AND NOT EXISTS (
    SELECT 1 FROM funding_nzd_valuation_completions AS completion
    WHERE completion.workflow_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'Completed funding valuation workflow requires immutable completion evidence'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE CONSTRAINT TRIGGER funding_workflow_completed_evidence_required
  AFTER INSERT OR UPDATE OF state ON funding_valuation_workflows
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION enforce_funding_workflow_completed_evidence();

CREATE OR REPLACE FUNCTION enforce_funding_completion_link()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.completion_key LIKE 'funding-nzd-valuation:v1:%' AND NOT EXISTS (
    SELECT 1 FROM funding_nzd_valuation_completions AS completion
    WHERE completion.completed_valuation_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'Funding completed valuation requires a workflow completion link'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE CONSTRAINT TRIGGER completed_nzd_funding_link_required
  AFTER INSERT ON completed_nzd_valuations
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION enforce_funding_completion_link();

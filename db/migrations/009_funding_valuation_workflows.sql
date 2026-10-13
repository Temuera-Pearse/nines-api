ALTER TABLE crypto_funding_intents
  ADD COLUMN economic_processing_mode TEXT NOT NULL DEFAULT 'legacy_usdc_to_nines_v1',
  ADD CONSTRAINT crypto_funding_economic_processing_mode_check CHECK (
    economic_processing_mode IN ('legacy_usdc_to_nines_v1', 'nzd_valuation_v1')
  );

CREATE TABLE funding_valuation_workflows (
  id UUID PRIMARY KEY,
  funding_intent_id UUID NOT NULL UNIQUE REFERENCES crypto_funding_intents (id) ON DELETE RESTRICT,
  player_id UUID NOT NULL REFERENCES players (id) ON DELETE RESTRICT,
  confirmation_event_id UUID NOT NULL UNIQUE REFERENCES crypto_provider_events (id) ON DELETE RESTRICT,
  valued_at TIMESTAMPTZ NOT NULL,
  state TEXT NOT NULL DEFAULT 'valuation_pending',
  profile_version TEXT NOT NULL,
  valuation_provider TEXT NOT NULL,
  rate_selection_policy_version TEXT NOT NULL,
  validity_policy_version TEXT NOT NULL,
  maximum_rate_age_seconds INTEGER NOT NULL,
  calculation_policy_version TEXT NOT NULL,
  rounding_policy_version TEXT NOT NULL,
  output_currency TEXT NOT NULL,
  output_scale INTEGER NOT NULL,
  future_issuance_policy_version TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT funding_valuation_state_check CHECK (state IN (
    'valuation_pending', 'valuation_retryable_failure', 'valuation_unavailable',
    'valuation_completed', 'issuance_pending', 'issuance_completed',
    'reconciliation_required'
  )),
  CONSTRAINT funding_valuation_profile_version_check CHECK (
    profile_version = 'funding-nzd-valuation-profile-v1'
  ),
  CONSTRAINT funding_valuation_provider_check CHECK (
    BTRIM(valuation_provider) <> '' AND LENGTH(valuation_provider) <= 64
  ),
  CONSTRAINT funding_valuation_rate_selection_policy_check CHECK (
    rate_selection_policy_version = 'nzd-rate-selection-v1'
  ),
  CONSTRAINT funding_valuation_validity_policy_check CHECK (
    validity_policy_version = 'nzd-valuation-rate-validity-v1'
  ),
  CONSTRAINT funding_valuation_maximum_age_check CHECK (maximum_rate_age_seconds > 0),
  CONSTRAINT funding_valuation_calculation_policy_check CHECK (
    calculation_policy_version = 'nzd-valuation-calculation-v1'
  ),
  CONSTRAINT funding_valuation_rounding_policy_check CHECK (
    rounding_policy_version = 'nzd-valuation-rounding-v1'
  ),
  CONSTRAINT funding_valuation_output_check CHECK (
    output_currency = 'NZD' AND output_scale = 2
  ),
  CONSTRAINT funding_valuation_future_issuance_policy_check CHECK (
    future_issuance_policy_version = 'nzd-valuation-to-nines-par-v1'
  ),
  CONSTRAINT funding_valuation_version_check CHECK (version > 0),
  CONSTRAINT funding_valuation_time_check CHECK (
    updated_at >= created_at AND created_at >= valued_at
  )
);

CREATE TABLE funding_valuation_workflow_route_pairs (
  workflow_id UUID NOT NULL REFERENCES funding_valuation_workflows (id) ON DELETE RESTRICT,
  position SMALLINT NOT NULL,
  base_asset TEXT NOT NULL,
  quote_currency TEXT NOT NULL,
  PRIMARY KEY (workflow_id, position),
  CONSTRAINT funding_valuation_route_position_check CHECK (position >= 0 AND position < 8),
  CONSTRAINT funding_valuation_route_base_check CHECK (base_asset ~ '^[A-Z][A-Z0-9]{1,11}$'),
  CONSTRAINT funding_valuation_route_quote_check CHECK (quote_currency ~ '^[A-Z][A-Z0-9]{1,11}$'),
  CONSTRAINT funding_valuation_route_changes_unit_check CHECK (base_asset <> quote_currency)
);

CREATE INDEX funding_valuation_workflow_state_idx
  ON funding_valuation_workflows (state, updated_at, id);

CREATE OR REPLACE FUNCTION protect_crypto_funding_economic_mode()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.economic_processing_mode IS DISTINCT FROM OLD.economic_processing_mode THEN
    RAISE EXCEPTION 'Crypto funding economic processing mode is immutable'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER crypto_funding_economic_mode_immutable
  BEFORE UPDATE OF economic_processing_mode ON crypto_funding_intents
  FOR EACH ROW EXECUTE FUNCTION protect_crypto_funding_economic_mode();

CREATE OR REPLACE FUNCTION protect_funding_valuation_workflow()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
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
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF NEW.version <> OLD.version + 1 OR NEW.updated_at < OLD.updated_at THEN
      RAISE EXCEPTION 'Funding valuation workflow transition requires the next version'
        USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.version IS DISTINCT FROM OLD.version OR NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN
    RAISE EXCEPTION 'Funding valuation workflow operational fields require a state transition'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER funding_valuation_workflow_immutable
  BEFORE UPDATE OR DELETE ON funding_valuation_workflows
  FOR EACH ROW EXECUTE FUNCTION protect_funding_valuation_workflow();

CREATE TRIGGER funding_valuation_workflow_route_immutable
  BEFORE UPDATE OR DELETE ON funding_valuation_workflow_route_pairs
  FOR EACH ROW EXECUTE FUNCTION reject_crypto_history_mutation();

CREATE OR REPLACE FUNCTION enforce_funding_valuation_workflow_evidence()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM crypto_funding_intents AS funding
    JOIN crypto_provider_events AS confirmation
      ON confirmation.id = NEW.confirmation_event_id
    WHERE funding.id = NEW.funding_intent_id
      AND funding.player_id = NEW.player_id
      AND funding.economic_processing_mode = 'nzd_valuation_v1'
      AND funding.status = 'confirmed'
      AND funding.confirmed_at = NEW.valued_at
      AND confirmation.funding_intent_id = funding.id
      AND confirmation.provider = funding.provider
      AND confirmation.provider_reference = funding.provider_reference
      AND confirmation.normalized_status = 'confirmed'
      AND confirmation.processing_status = 'processed'
      AND confirmation.accepted_at = confirmation.received_at
      AND confirmation.received_at = NEW.valued_at
  ) THEN
    RAISE EXCEPTION 'Funding valuation workflow must match accepted confirmation evidence'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE CONSTRAINT TRIGGER funding_valuation_workflow_evidence_required
  AFTER INSERT ON funding_valuation_workflows
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION enforce_funding_valuation_workflow_evidence();

CREATE OR REPLACE FUNCTION enforce_funding_valuation_route()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  target_id UUID;
  source_asset_value TEXT;
  pair_count INTEGER;
  first_base TEXT;
  last_quote TEXT;
BEGIN
  target_id := COALESCE(
    (TO_JSONB(NEW)->>'id')::UUID,
    (TO_JSONB(NEW)->>'workflow_id')::UUID
  );
  SELECT funding.asset, COUNT(pair.position),
         MIN(pair.base_asset) FILTER (WHERE pair.position = 0),
         MIN(pair.quote_currency) FILTER (
           WHERE pair.position = (SELECT MAX(last_pair.position)
                                  FROM funding_valuation_workflow_route_pairs AS last_pair
                                  WHERE last_pair.workflow_id = target_id))
    INTO source_asset_value, pair_count, first_base, last_quote
  FROM funding_valuation_workflows AS workflow
  JOIN crypto_funding_intents AS funding ON funding.id = workflow.funding_intent_id
  LEFT JOIN funding_valuation_workflow_route_pairs AS pair ON pair.workflow_id = workflow.id
  WHERE workflow.id = target_id
  GROUP BY funding.asset;

  IF source_asset_value IS NULL OR pair_count < 1 OR pair_count > 8 OR
     first_base <> source_asset_value OR last_quote <> 'NZD' OR
     EXISTS (
       SELECT 1
       FROM funding_valuation_workflow_route_pairs AS current_pair
       LEFT JOIN funding_valuation_workflow_route_pairs AS next_pair
         ON next_pair.workflow_id = current_pair.workflow_id
        AND next_pair.position = current_pair.position + 1
       WHERE current_pair.workflow_id = target_id
         AND current_pair.position < pair_count - 1
         AND (next_pair.position IS NULL OR current_pair.quote_currency <> next_pair.base_asset)
     ) OR
     EXISTS (
       SELECT 1 FROM generate_series(0, pair_count - 1) AS expected(position)
       WHERE NOT EXISTS (
         SELECT 1 FROM funding_valuation_workflow_route_pairs AS pair
         WHERE pair.workflow_id = target_id AND pair.position = expected.position
       )
     )
  THEN
    RAISE EXCEPTION 'Funding valuation workflow requires a contiguous route from funding asset to NZD'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE CONSTRAINT TRIGGER funding_valuation_workflow_route_required
  AFTER INSERT ON funding_valuation_workflows
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION enforce_funding_valuation_route();

CREATE CONSTRAINT TRIGGER funding_valuation_workflow_route_pair_required
  AFTER INSERT ON funding_valuation_workflow_route_pairs
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION enforce_funding_valuation_route();

CREATE OR REPLACE FUNCTION enforce_confirmed_crypto_funding_instruction()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> 'confirmed' THEN
    RETURN NEW;
  END IF;

  IF NEW.economic_processing_mode = 'legacy_usdc_to_nines_v1' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM financial_funding_instructions AS instruction
      WHERE instruction.funding_intent_id = NEW.id
        AND instruction.player_id = NEW.player_id
        AND instruction.asset = NEW.asset
        AND instruction.external_amount = NEW.requested_amount
        AND instruction.provider = NEW.provider
        AND instruction.provider_reference = NEW.provider_reference
        AND instruction.confirmed_at = NEW.confirmed_at
    ) OR EXISTS (
      SELECT 1 FROM funding_valuation_workflows AS workflow
      WHERE workflow.funding_intent_id = NEW.id
    ) THEN
      RAISE EXCEPTION 'Confirmed legacy funding requires only a matching financial instruction'
        USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.economic_processing_mode = 'nzd_valuation_v1' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM funding_valuation_workflows AS workflow
      WHERE workflow.funding_intent_id = NEW.id
        AND workflow.player_id = NEW.player_id
        AND workflow.valued_at = NEW.confirmed_at
        AND workflow.state = 'valuation_pending'
    ) OR EXISTS (
      SELECT 1 FROM financial_funding_instructions AS instruction
      WHERE instruction.funding_intent_id = NEW.id
    ) THEN
      RAISE EXCEPTION 'Confirmed valuation-governed funding requires only a matching valuation workflow'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION enforce_legacy_financial_instruction_mode()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM crypto_funding_intents AS funding
    WHERE funding.id = NEW.funding_intent_id
      AND funding.economic_processing_mode = 'legacy_usdc_to_nines_v1'
  ) THEN
    RAISE EXCEPTION 'Legacy financial instructions require legacy funding mode'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE CONSTRAINT TRIGGER legacy_financial_instruction_mode_required
  AFTER INSERT ON financial_funding_instructions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION enforce_legacy_financial_instruction_mode();

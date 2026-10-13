ALTER TABLE funding_valuation_workflows
  DROP CONSTRAINT funding_valuation_lease_state_check,
  ADD CONSTRAINT funding_valuation_lease_state_check CHECK (
    lease_token IS NULL OR state IN (
      'valuation_pending', 'valuation_retryable_failure', 'valuation_completed', 'issuance_pending'
    )
  );

CREATE TABLE nines_issuance_deliveries (
  authorization_id UUID PRIMARY KEY REFERENCES nines_issuance_authorizations (id) ON DELETE RESTRICT,
  workflow_id UUID NOT NULL UNIQUE REFERENCES funding_valuation_workflows (id) ON DELETE RESTRICT,
  payload_hash TEXT NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  delivery_status TEXT NOT NULL CHECK (delivery_status IN (
    'pending', 'leased', 'retry_wait', 'acknowledged', 'reconciliation_required'
  )),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL,
  lease_token UUID NULL,
  lease_expires_at TIMESTAMPTZ NULL,
  last_error_code TEXT NULL CHECK (
    last_error_code IS NULL OR last_error_code ~ '^[A-Z][A-Z0-9_]{0,127}$'
  ),
  acknowledged_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT nines_issuance_delivery_lease_shape CHECK (
    (delivery_status = 'leased') = (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
  ),
  CONSTRAINT nines_issuance_delivery_ack_shape CHECK (
    (delivery_status = 'acknowledged') = (acknowledged_at IS NOT NULL)
  ),
  CONSTRAINT nines_issuance_delivery_time_check CHECK (
    updated_at >= created_at AND next_attempt_at >= created_at
  )
);

CREATE INDEX nines_issuance_deliveries_claim_idx
  ON nines_issuance_deliveries (next_attempt_at, created_at, authorization_id)
  WHERE delivery_status IN ('pending', 'retry_wait', 'leased');

CREATE TABLE nines_issuance_delivery_attempts (
  id UUID PRIMARY KEY,
  authorization_id UUID NOT NULL REFERENCES nines_issuance_authorizations (id) ON DELETE RESTRICT,
  attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
  request_id UUID NOT NULL UNIQUE,
  started_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ NOT NULL,
  http_status INTEGER NULL CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
  outcome TEXT NOT NULL CHECK (outcome IN ('acknowledged', 'retry_wait', 'reconciliation_required')),
  error_code TEXT NULL CHECK (error_code IS NULL OR error_code ~ '^[A-Z][A-Z0-9_]{0,127}$'),
  acknowledgement_hash TEXT NULL CHECK (
    acknowledgement_hash IS NULL OR acknowledgement_hash ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT nines_issuance_delivery_attempt_unique UNIQUE (authorization_id, attempt_number),
  CONSTRAINT nines_issuance_delivery_attempt_time_check CHECK (completed_at >= started_at)
);

CREATE TABLE nines_issuance_acknowledgements (
  authorization_id UUID PRIMARY KEY REFERENCES nines_issuance_authorizations (id) ON DELETE RESTRICT,
  schema_version INTEGER NOT NULL CHECK (schema_version = 1),
  event_type TEXT NOT NULL CHECK (event_type = 'nines_issuance_consumed'),
  issuer TEXT NOT NULL CHECK (issuer = 'nines-financial'),
  audience TEXT NOT NULL CHECK (audience = 'nines-api'),
  environment TEXT NOT NULL CHECK (environment IN ('development', 'test', 'production')),
  authorization_payload_hash TEXT NOT NULL CHECK (authorization_payload_hash ~ '^[0-9a-f]{64}$'),
  financial_consumption_id UUID NOT NULL UNIQUE,
  ledger_transaction_id TEXT NOT NULL UNIQUE,
  player_id UUID NOT NULL REFERENCES players (id) ON DELETE RESTRICT,
  currency TEXT NOT NULL CHECK (currency = 'NINES'),
  scale INTEGER NOT NULL CHECK (scale = 6),
  minor_units NUMERIC(20,0) NOT NULL CHECK (minor_units > 0),
  result TEXT NOT NULL CHECK (result IN ('accepted', 'already_consumed')),
  processed_at TIMESTAMPTZ NOT NULL,
  correlation_id TEXT NOT NULL CHECK (BTRIM(correlation_id) <> '' AND LENGTH(correlation_id) <= 256),
  causation_id TEXT NOT NULL CHECK (BTRIM(causation_id) <> '' AND LENGTH(causation_id) <= 256),
  acknowledgement JSONB NOT NULL CHECK (JSONB_TYPEOF(acknowledgement) = 'object'),
  acknowledgement_hash TEXT NOT NULL CHECK (acknowledgement_hash ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL
);

CREATE OR REPLACE FUNCTION seed_nines_issuance_delivery()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO nines_issuance_deliveries
    (authorization_id, workflow_id, payload_hash, delivery_status, next_attempt_at,
     created_at, updated_at)
  VALUES (NEW.id, NEW.workflow_id, NEW.payload_hash, 'pending', NEW.created_at,
          NEW.created_at, NEW.created_at);
  RETURN NEW;
END;
$$;

CREATE TRIGGER nines_issuance_authorization_delivery_seed
  AFTER INSERT ON nines_issuance_authorizations
  FOR EACH ROW EXECUTE FUNCTION seed_nines_issuance_delivery();

CREATE OR REPLACE FUNCTION reject_nines_issuance_delivery_evidence_mutation()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append only', TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER nines_issuance_delivery_attempts_append_only
  BEFORE UPDATE OR DELETE ON nines_issuance_delivery_attempts
  FOR EACH ROW EXECUTE FUNCTION reject_nines_issuance_delivery_evidence_mutation();

CREATE TRIGGER nines_issuance_acknowledgements_append_only
  BEFORE UPDATE OR DELETE ON nines_issuance_acknowledgements
  FOR EACH ROW EXECUTE FUNCTION reject_nines_issuance_delivery_evidence_mutation();

CREATE OR REPLACE FUNCTION enforce_nines_issuance_acknowledgement()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM nines_issuance_authorizations auth_evidence
    JOIN nines_issuance_deliveries delivery
      ON delivery.authorization_id = auth_evidence.id
    WHERE auth_evidence.id = NEW.authorization_id
      AND auth_evidence.environment = NEW.environment
      AND auth_evidence.payload_hash = NEW.authorization_payload_hash
      AND auth_evidence.player_id = NEW.player_id
      AND auth_evidence.issued_currency = NEW.currency
      AND auth_evidence.issued_scale = NEW.scale
      AND auth_evidence.issued_minor_units = NEW.minor_units
      AND NEW.causation_id = NEW.authorization_id::TEXT
      AND NEW.processed_at >= auth_evidence.authorized_at
      AND delivery.delivery_status = 'acknowledged'
      AND delivery.acknowledged_at = NEW.created_at
      AND NEW.acknowledgement->>'schemaVersion' = NEW.schema_version::TEXT
      AND NEW.acknowledgement->>'eventType' = NEW.event_type
      AND NEW.acknowledgement->>'issuer' = NEW.issuer
      AND NEW.acknowledgement->>'audience' = NEW.audience
      AND NEW.acknowledgement->>'environment' = NEW.environment
      AND NEW.acknowledgement->>'authorizationId' = NEW.authorization_id::TEXT
      AND NEW.acknowledgement->>'authorizationPayloadHash' = NEW.authorization_payload_hash
      AND NEW.acknowledgement->>'financialConsumptionId' = NEW.financial_consumption_id::TEXT
      AND NEW.acknowledgement->>'ledgerTransactionId' = NEW.ledger_transaction_id
      AND NEW.acknowledgement->>'playerId' = NEW.player_id::TEXT
      AND NEW.acknowledgement#>>'{issuance,currency}' = NEW.currency
      AND NEW.acknowledgement#>>'{issuance,scale}' = NEW.scale::TEXT
      AND NEW.acknowledgement#>>'{issuance,minorUnits}' = NEW.minor_units::TEXT
      AND NEW.acknowledgement->>'result' = NEW.result
      AND NEW.acknowledgement->>'processedAt' = TO_CHAR(NEW.processed_at AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      AND NEW.acknowledgement->>'correlationId' = NEW.correlation_id
      AND NEW.acknowledgement->>'causationId' = NEW.causation_id
  ) THEN
    RAISE EXCEPTION 'Financial acknowledgement does not match immutable issuance authorization'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE CONSTRAINT TRIGGER nines_issuance_acknowledgement_evidence_required
  AFTER INSERT ON nines_issuance_acknowledgements
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION enforce_nines_issuance_acknowledgement();

CREATE OR REPLACE FUNCTION enforce_issuance_completed_acknowledgement()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state = 'issuance_completed' AND NOT EXISTS (
    SELECT 1
    FROM nines_issuance_authorizations auth_evidence
    JOIN nines_issuance_acknowledgements acknowledgement
      ON acknowledgement.authorization_id = auth_evidence.id
    WHERE auth_evidence.workflow_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'Issuance-completed workflow requires Financial acknowledgement evidence'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE CONSTRAINT TRIGGER issuance_completed_acknowledgement_required
  AFTER INSERT OR UPDATE OF state ON funding_valuation_workflows
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION enforce_issuance_completed_acknowledgement();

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
     NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Funding valuation workflow identity and profile are immutable'
      USING ERRCODE = '55000';
  END IF;
  operational_change := NEW.state IS DISTINCT FROM OLD.state OR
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
    (OLD.state IN ('valuation_pending', 'valuation_retryable_failure') AND
     NEW.state IN ('valuation_retryable_failure', 'valuation_unavailable',
                   'valuation_completed', 'reconciliation_required')) OR
    (OLD.state = 'valuation_completed' AND
     NEW.state IN ('issuance_pending', 'reconciliation_required')) OR
    (OLD.state = 'issuance_pending' AND
     NEW.state IN ('issuance_completed', 'reconciliation_required'))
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

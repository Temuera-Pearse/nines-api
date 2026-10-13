ALTER TABLE funding_valuation_workflows
  DROP CONSTRAINT funding_valuation_lease_state_check,
  ADD CONSTRAINT funding_valuation_lease_state_check CHECK (
    lease_token IS NULL OR state IN (
      'valuation_pending', 'valuation_retryable_failure', 'valuation_completed'
    )
  );

CREATE TABLE nines_issuance_authorizations (
  id UUID PRIMARY KEY,
  authorization_identity TEXT NOT NULL UNIQUE,
  schema_version INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  issuer TEXT NOT NULL,
  audience TEXT NOT NULL,
  environment TEXT NOT NULL,
  workflow_id UUID NOT NULL UNIQUE REFERENCES funding_valuation_workflows (id) ON DELETE RESTRICT,
  funding_intent_id UUID NOT NULL UNIQUE REFERENCES crypto_funding_intents (id) ON DELETE RESTRICT,
  player_id UUID NOT NULL REFERENCES players (id) ON DELETE RESTRICT,
  confirmation_event_id UUID NOT NULL UNIQUE REFERENCES crypto_provider_events (id) ON DELETE RESTRICT,
  funding_evidence_identity TEXT NOT NULL UNIQUE,
  funding_request_hash TEXT NOT NULL,
  confirmation_event_payload_hash TEXT NOT NULL,
  funding_provider TEXT NOT NULL,
  funding_provider_reference TEXT NOT NULL,
  completed_valuation_id UUID NOT NULL UNIQUE REFERENCES completed_nzd_valuations (id) ON DELETE RESTRICT,
  valuation_completion_key TEXT NOT NULL UNIQUE,
  valuation_evidence_fingerprint TEXT NOT NULL,
  valued_at TIMESTAMPTZ NOT NULL,
  final_nzd_amount TEXT NOT NULL,
  final_nzd_minor_units NUMERIC(96,0) NOT NULL,
  valuation_profile_version TEXT NOT NULL,
  calculation_policy_version TEXT NOT NULL,
  rounding_policy_version TEXT NOT NULL,
  issuance_policy_version TEXT NOT NULL,
  issued_currency TEXT NOT NULL,
  issued_scale INTEGER NOT NULL,
  issued_minor_units NUMERIC(20,0) NOT NULL,
  authorized_at TIMESTAMPTZ NOT NULL,
  correlation_id TEXT NOT NULL,
  causation_id TEXT NOT NULL,
  evidence_fingerprint TEXT NOT NULL,
  payload JSONB NOT NULL,
  payload_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT nines_issuance_authorization_identity_check CHECK (
    BTRIM(authorization_identity) <> '' AND LENGTH(authorization_identity) <= 256
  ),
  CONSTRAINT nines_issuance_authorization_contract_check CHECK (
    schema_version = 1 AND
    event_type = 'nines_issuance_authorized' AND
    issuer = 'nines-api' AND
    audience = 'nines-financial' AND
    environment IN ('development', 'test', 'production')
  ),
  CONSTRAINT nines_issuance_funding_evidence_identity_check CHECK (
    BTRIM(funding_evidence_identity) <> '' AND LENGTH(funding_evidence_identity) <= 256
  ),
  CONSTRAINT nines_issuance_hashes_check CHECK (
    funding_request_hash ~ '^[0-9a-f]{64}$' AND
    confirmation_event_payload_hash ~ '^[0-9a-f]{64}$' AND
    valuation_evidence_fingerprint ~ '^[0-9a-f]{64}$' AND
    evidence_fingerprint ~ '^[0-9a-f]{64}$' AND
    payload_hash ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT nines_issuance_funding_provider_check CHECK (
    BTRIM(funding_provider) <> '' AND LENGTH(funding_provider) <= 64 AND
    BTRIM(funding_provider_reference) <> '' AND LENGTH(funding_provider_reference) <= 256
  ),
  CONSTRAINT nines_issuance_valuation_check CHECK (
    BTRIM(valuation_completion_key) <> '' AND LENGTH(valuation_completion_key) <= 128 AND
    final_nzd_amount ~ '^(0|[1-9][0-9]*)\.[0-9]{2}$' AND
    final_nzd_minor_units > 0 AND
    valuation_profile_version = 'funding-nzd-valuation-profile-v1' AND
    calculation_policy_version = 'nzd-valuation-calculation-v1' AND
    rounding_policy_version = 'nzd-valuation-rounding-v1'
  ),
  CONSTRAINT nines_issuance_policy_check CHECK (
    issuance_policy_version = 'nzd-valuation-to-nines-par-v1' AND
    issued_currency = 'NINES' AND
    issued_scale = 6 AND
    issued_minor_units > 0 AND
    issued_minor_units <= 99999999999999999999::NUMERIC AND
    issued_minor_units = final_nzd_minor_units * 10000
  ),
  CONSTRAINT nines_issuance_time_check CHECK (
    created_at = authorized_at
  ),
  CONSTRAINT nines_issuance_correlation_check CHECK (
    BTRIM(correlation_id) <> '' AND LENGTH(correlation_id) <= 256 AND
    BTRIM(causation_id) <> '' AND LENGTH(causation_id) <= 256
  ),
  CONSTRAINT nines_issuance_payload_shape_check CHECK (
    JSONB_TYPEOF(payload) = 'object' AND
    (payload - ARRAY['schemaVersion','eventType','authorizationId','issuer','audience',
      'environment','playerId','funding','valuation','issuance','authorizedAt',
      'correlationId','causationId']) = '{}'::JSONB AND
    JSONB_TYPEOF(payload->'funding') = 'object' AND
    JSONB_TYPEOF(payload->'valuation') = 'object' AND
    JSONB_TYPEOF(payload->'issuance') = 'object' AND
    ((payload->'funding') - ARRAY['intentId','confirmationEventId','evidenceIdentity',
      'requestHash','confirmationPayloadHash','provider','paymentReference']) = '{}'::JSONB AND
    ((payload->'valuation') - ARRAY['workflowId','completedValuationId','completionKey',
      'evidenceFingerprint','valuedAt','profileVersion','finalNzdAmount',
      'finalNzdMinorUnits','calculationPolicyVersion','roundingPolicyVersion']) = '{}'::JSONB AND
    ((payload->'issuance') - ARRAY['policyVersion','currency','scale','minorUnits']) = '{}'::JSONB
  )
);

CREATE INDEX nines_issuance_authorizations_created_idx
  ON nines_issuance_authorizations (created_at DESC, id DESC);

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
    (OLD.state IN ('valuation_pending', 'valuation_retryable_failure') AND
     NEW.state IN ('valuation_retryable_failure', 'valuation_unavailable',
                   'valuation_completed', 'reconciliation_required')) OR
    (OLD.state = 'valuation_completed' AND
     NEW.state IN ('issuance_pending', 'reconciliation_required'))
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

CREATE OR REPLACE FUNCTION reject_nines_issuance_authorization_mutation()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'nines_issuance_authorizations is append only' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER nines_issuance_authorizations_append_only
  BEFORE UPDATE OR DELETE ON nines_issuance_authorizations
  FOR EACH ROW EXECUTE FUNCTION reject_nines_issuance_authorization_mutation();

CREATE OR REPLACE FUNCTION enforce_nines_issuance_authorization_evidence()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM funding_valuation_workflows AS workflow
    JOIN funding_nzd_valuation_completions AS link ON link.workflow_id = workflow.id
    JOIN completed_nzd_valuations AS valuation ON valuation.id = link.completed_valuation_id
    JOIN crypto_funding_intents AS funding ON funding.id = link.funding_intent_id
    JOIN crypto_provider_events AS confirmation ON confirmation.id = link.confirmation_event_id
    WHERE workflow.id = NEW.workflow_id
      AND workflow.state = 'issuance_pending'
      AND workflow.funding_intent_id = NEW.funding_intent_id
      AND workflow.player_id = NEW.player_id
      AND workflow.confirmation_event_id = NEW.confirmation_event_id
      AND workflow.valued_at = NEW.valued_at
      AND workflow.profile_version = NEW.valuation_profile_version
      AND workflow.calculation_policy_version = NEW.calculation_policy_version
      AND workflow.rounding_policy_version = NEW.rounding_policy_version
      AND workflow.future_issuance_policy_version = NEW.issuance_policy_version
      AND link.completed_valuation_id = NEW.completed_valuation_id
      AND link.funding_intent_id = NEW.funding_intent_id
      AND link.player_id = NEW.player_id
      AND link.confirmation_event_id = NEW.confirmation_event_id
      AND link.valued_at = NEW.valued_at
      AND link.profile_version = NEW.valuation_profile_version
      AND link.environment = NEW.environment
      AND funding.id = NEW.funding_intent_id
      AND funding.player_id = NEW.player_id
      AND funding.status = 'confirmed'
      AND funding.economic_processing_mode = 'nzd_valuation_v1'
      AND funding.request_hash = NEW.funding_request_hash
      AND funding.provider = NEW.funding_provider
      AND funding.provider_reference = NEW.funding_provider_reference
      AND confirmation.id = NEW.confirmation_event_id
      AND confirmation.funding_intent_id = funding.id
      AND confirmation.payload_hash = NEW.confirmation_event_payload_hash
      AND confirmation.processing_status = 'processed'
      AND confirmation.accepted_at = NEW.valued_at
      AND valuation.id = NEW.completed_valuation_id
      AND valuation.completion_key = NEW.valuation_completion_key
      AND valuation.evidence_fingerprint = NEW.valuation_evidence_fingerprint
      AND valuation.valued_at = NEW.valued_at
      AND valuation.final_nzd_amount = NEW.final_nzd_amount
      AND valuation.final_nzd_minor_units::NUMERIC = NEW.final_nzd_minor_units
      AND valuation.calculation_policy_version = NEW.calculation_policy_version
      AND valuation.rounding_policy_version = NEW.rounding_policy_version
      AND NEW.authorization_identity =
        'nines-issuance-authorization:v1:' || NEW.environment || ':' || NEW.funding_intent_id::TEXT
      AND NEW.funding_evidence_identity =
        'crypto-funding-confirmation:v1:' || NEW.funding_intent_id::TEXT || ':' || NEW.confirmation_event_id::TEXT
      AND NEW.causation_id = NEW.completed_valuation_id::TEXT
      AND NEW.authorized_at >= valuation.completed_at
      AND NOT EXISTS (
        SELECT 1 FROM crypto_funding_reconciliations AS reconciliation
        WHERE reconciliation.funding_intent_id = funding.id
      )
      AND NEW.payload->>'schemaVersion' = NEW.schema_version::TEXT
      AND NEW.payload->>'eventType' = NEW.event_type
      AND NEW.payload->>'authorizationId' = NEW.id::TEXT
      AND NEW.payload->>'issuer' = NEW.issuer
      AND NEW.payload->>'audience' = NEW.audience
      AND NEW.payload->>'environment' = NEW.environment
      AND NEW.payload->>'playerId' = NEW.player_id::TEXT
      AND NEW.payload#>>'{funding,intentId}' = NEW.funding_intent_id::TEXT
      AND NEW.payload#>>'{funding,confirmationEventId}' = NEW.confirmation_event_id::TEXT
      AND NEW.payload#>>'{funding,evidenceIdentity}' = NEW.funding_evidence_identity
      AND NEW.payload#>>'{funding,requestHash}' = NEW.funding_request_hash
      AND NEW.payload#>>'{funding,confirmationPayloadHash}' = NEW.confirmation_event_payload_hash
      AND NEW.payload#>>'{funding,provider}' = NEW.funding_provider
      AND NEW.payload#>>'{funding,paymentReference}' = NEW.funding_provider_reference
      AND NEW.payload#>>'{valuation,workflowId}' = NEW.workflow_id::TEXT
      AND NEW.payload#>>'{valuation,completedValuationId}' = NEW.completed_valuation_id::TEXT
      AND NEW.payload#>>'{valuation,completionKey}' = NEW.valuation_completion_key
      AND NEW.payload#>>'{valuation,evidenceFingerprint}' = NEW.valuation_evidence_fingerprint
      AND NEW.payload#>>'{valuation,valuedAt}' = TO_CHAR(NEW.valued_at AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      AND NEW.payload#>>'{valuation,profileVersion}' = NEW.valuation_profile_version
      AND NEW.payload#>>'{valuation,finalNzdAmount}' = NEW.final_nzd_amount
      AND NEW.payload#>>'{valuation,finalNzdMinorUnits}' = NEW.final_nzd_minor_units::TEXT
      AND NEW.payload#>>'{valuation,calculationPolicyVersion}' = NEW.calculation_policy_version
      AND NEW.payload#>>'{valuation,roundingPolicyVersion}' = NEW.rounding_policy_version
      AND NEW.payload#>>'{issuance,policyVersion}' = NEW.issuance_policy_version
      AND NEW.payload#>>'{issuance,currency}' = NEW.issued_currency
      AND NEW.payload#>>'{issuance,scale}' = NEW.issued_scale::TEXT
      AND NEW.payload#>>'{issuance,minorUnits}' = NEW.issued_minor_units::TEXT
      AND NEW.payload->>'authorizedAt' = TO_CHAR(NEW.authorized_at AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      AND NEW.payload->>'correlationId' = NEW.correlation_id
      AND NEW.payload->>'causationId' = NEW.causation_id
  ) THEN
    RAISE EXCEPTION 'NINES issuance authorization must match immutable funding and valuation evidence'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE CONSTRAINT TRIGGER nines_issuance_authorization_evidence_required
  AFTER INSERT ON nines_issuance_authorizations
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION enforce_nines_issuance_authorization_evidence();

CREATE OR REPLACE FUNCTION enforce_issuance_pending_authorization()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state = 'issuance_pending' AND NOT EXISTS (
    SELECT 1 FROM nines_issuance_authorizations AS issuance_evidence
    WHERE issuance_evidence.workflow_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'Issuance-pending workflow requires immutable authorization evidence'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE CONSTRAINT TRIGGER issuance_pending_authorization_required
  AFTER INSERT OR UPDATE OF state ON funding_valuation_workflows
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION enforce_issuance_pending_authorization();

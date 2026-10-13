ALTER TABLE valuation_rate_observations
  ADD COLUMN maximum_age_seconds INTEGER NULL,
  ADD COLUMN provider_valid_until TIMESTAMPTZ NULL,
  ADD COLUMN internal_valid_until TIMESTAMPTZ NULL;

ALTER TABLE valuation_rate_observations
  ADD CONSTRAINT valuation_rate_validity_evidence_check CHECK (
    (
      maximum_age_seconds IS NULL AND
      provider_valid_until IS NULL AND
      internal_valid_until IS NULL
    ) OR (
      maximum_age_seconds > 0 AND
      internal_valid_until = observed_at + make_interval(secs => maximum_age_seconds) AND
      (provider_valid_until IS NULL OR provider_valid_until > observed_at) AND
      valid_until = LEAST(internal_valid_until, COALESCE(provider_valid_until, internal_valid_until))
    )
  );

CREATE INDEX valuation_rate_scoped_pair_validity_idx
  ON valuation_rate_observations
    (provider, policy_version, base_asset, quote_currency, observed_at DESC, valid_until DESC);

CREATE TABLE completed_nzd_valuations (
  id UUID PRIMARY KEY,
  completion_key TEXT NOT NULL UNIQUE,
  evidence_fingerprint TEXT NOT NULL,
  source_asset TEXT NOT NULL,
  source_amount TEXT NOT NULL,
  valued_at TIMESTAMPTZ NOT NULL,
  provider TEXT NOT NULL,
  rate_selection_policy_version TEXT NOT NULL,
  validity_policy_version TEXT NOT NULL,
  calculation_policy_version TEXT NOT NULL,
  rounding_policy_version TEXT NOT NULL,
  gross_nzd_amount TEXT NOT NULL,
  final_nzd_amount TEXT NOT NULL,
  final_nzd_minor_units TEXT NOT NULL,
  completed_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT completed_nzd_key_check CHECK (BTRIM(completion_key) <> '' AND LENGTH(completion_key) <= 128),
  CONSTRAINT completed_nzd_fingerprint_check CHECK (evidence_fingerprint ~ '^[0-9a-f]{64}$'),
  CONSTRAINT completed_nzd_source_asset_check CHECK (source_asset ~ '^[A-Z][A-Z0-9]{1,11}$'),
  CONSTRAINT completed_nzd_source_amount_check CHECK (
    LENGTH(source_amount) <= 96 AND
    source_amount ~ '^(0|[1-9][0-9]*)(\.[0-9]+)?$' AND
    source_amount !~ '^0(\.0+)?$'
  ),
  CONSTRAINT completed_nzd_provider_check CHECK (BTRIM(provider) <> '' AND LENGTH(provider) <= 64),
  CONSTRAINT completed_nzd_policy_check CHECK (
    BTRIM(rate_selection_policy_version) <> '' AND LENGTH(rate_selection_policy_version) <= 128 AND
    BTRIM(validity_policy_version) <> '' AND LENGTH(validity_policy_version) <= 128 AND
    BTRIM(calculation_policy_version) <> '' AND LENGTH(calculation_policy_version) <= 128 AND
    BTRIM(rounding_policy_version) <> '' AND LENGTH(rounding_policy_version) <= 128
  ),
  CONSTRAINT completed_nzd_gross_check CHECK (
    LENGTH(gross_nzd_amount) <= 194 AND
    gross_nzd_amount ~ '^(0|[1-9][0-9]*)(\.[0-9]+)?$' AND
    gross_nzd_amount !~ '^0(\.0+)?$'
  ),
  CONSTRAINT completed_nzd_final_check CHECK (final_nzd_amount ~ '^(0|[1-9][0-9]*)\.[0-9]{2}$'),
  CONSTRAINT completed_nzd_minor_check CHECK (final_nzd_minor_units ~ '^(0|[1-9][0-9]*)$'),
  CONSTRAINT completed_nzd_timestamp_check CHECK (completed_at >= valued_at AND created_at = completed_at)
);

CREATE TABLE completed_nzd_valuation_legs (
  valuation_id UUID NOT NULL REFERENCES completed_nzd_valuations (id) ON DELETE RESTRICT,
  position SMALLINT NOT NULL,
  rate_observation_id UUID NOT NULL REFERENCES valuation_rate_observations (id) ON DELETE RESTRICT,
  observation_fingerprint TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_reference TEXT NULL,
  base_asset TEXT NOT NULL,
  quote_currency TEXT NOT NULL,
  rate_decimal TEXT NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL,
  maximum_age_seconds INTEGER NOT NULL,
  provider_valid_until TIMESTAMPTZ NULL,
  internal_valid_until TIMESTAMPTZ NOT NULL,
  effective_valid_until TIMESTAMPTZ NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
  PRIMARY KEY (valuation_id, position),
  CONSTRAINT completed_nzd_leg_position_check CHECK (position >= 0 AND position < 8),
  CONSTRAINT completed_nzd_leg_fingerprint_check CHECK (observation_fingerprint ~ '^[0-9a-f]{64}$'),
  CONSTRAINT completed_nzd_leg_provider_check CHECK (BTRIM(provider) <> '' AND LENGTH(provider) <= 64),
  CONSTRAINT completed_nzd_leg_reference_check CHECK (
    provider_reference IS NULL OR (BTRIM(provider_reference) <> '' AND LENGTH(provider_reference) <= 256)
  ),
  CONSTRAINT completed_nzd_leg_base_check CHECK (base_asset ~ '^[A-Z][A-Z0-9]{1,11}$'),
  CONSTRAINT completed_nzd_leg_quote_check CHECK (quote_currency ~ '^[A-Z][A-Z0-9]{1,11}$'),
  CONSTRAINT completed_nzd_leg_rate_check CHECK (
    LENGTH(rate_decimal) <= 96 AND
    rate_decimal ~ '^(0|[1-9][0-9]*)(\.[0-9]+)?$' AND
    rate_decimal !~ '^0(\.0+)?$'
  ),
  CONSTRAINT completed_nzd_leg_validity_check CHECK (
    maximum_age_seconds > 0 AND
    internal_valid_until = observed_at + make_interval(secs => maximum_age_seconds) AND
    (provider_valid_until IS NULL OR provider_valid_until > observed_at) AND
    effective_valid_until = LEAST(internal_valid_until, COALESCE(provider_valid_until, internal_valid_until))
  ),
  CONSTRAINT completed_nzd_leg_received_check CHECK (received_at >= observed_at),
  CONSTRAINT completed_nzd_leg_metadata_check CHECK (
    JSONB_TYPEOF(metadata) = 'object' AND
    (metadata - ARRAY['feed', 'route', 'source']) = '{}'::JSONB AND
    (metadata->'feed' IS NULL OR (JSONB_TYPEOF(metadata->'feed') = 'string' AND LENGTH(metadata->>'feed') <= 128)) AND
    (metadata->'route' IS NULL OR (JSONB_TYPEOF(metadata->'route') = 'string' AND LENGTH(metadata->>'route') <= 128)) AND
    (metadata->'source' IS NULL OR (JSONB_TYPEOF(metadata->'source') = 'string' AND LENGTH(metadata->>'source') <= 128))
  )
);

CREATE INDEX completed_nzd_valuations_created_idx
  ON completed_nzd_valuations (created_at DESC, id DESC);
CREATE INDEX completed_nzd_legs_observation_idx
  ON completed_nzd_valuation_legs (rate_observation_id, valuation_id);

CREATE OR REPLACE FUNCTION reject_completed_nzd_valuation_mutation()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append only', TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER completed_nzd_valuations_append_only
  BEFORE UPDATE OR DELETE ON completed_nzd_valuations
  FOR EACH ROW EXECUTE FUNCTION reject_completed_nzd_valuation_mutation();

CREATE TRIGGER completed_nzd_valuation_legs_append_only
  BEFORE UPDATE OR DELETE ON completed_nzd_valuation_legs
  FOR EACH ROW EXECUTE FUNCTION reject_completed_nzd_valuation_mutation();

CREATE OR REPLACE FUNCTION enforce_completed_nzd_leg_evidence()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM valuation_rate_observations AS observation
    JOIN completed_nzd_valuations AS valuation ON valuation.id = NEW.valuation_id
    WHERE observation.id = NEW.rate_observation_id
      AND observation.fingerprint = NEW.observation_fingerprint
      AND observation.provider = NEW.provider
      AND observation.provider_reference IS NOT DISTINCT FROM NEW.provider_reference
      AND observation.base_asset = NEW.base_asset
      AND observation.quote_currency = NEW.quote_currency
      AND observation.rate_decimal = NEW.rate_decimal
      AND observation.observed_at = NEW.observed_at
      AND observation.received_at = NEW.received_at
      AND observation.maximum_age_seconds = NEW.maximum_age_seconds
      AND observation.provider_valid_until IS NOT DISTINCT FROM NEW.provider_valid_until
      AND observation.internal_valid_until = NEW.internal_valid_until
      AND observation.valid_until = NEW.effective_valid_until
      AND observation.metadata = NEW.metadata
      AND valuation.provider = observation.provider
      AND valuation.validity_policy_version = observation.policy_version
      AND observation.observed_at <= valuation.valued_at
      AND observation.received_at <= valuation.valued_at
      AND observation.valid_until > valuation.valued_at
  ) THEN
    RAISE EXCEPTION 'Completed valuation leg does not match immutable rate evidence'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER completed_nzd_leg_evidence_required
  BEFORE INSERT ON completed_nzd_valuation_legs
  FOR EACH ROW EXECUTE FUNCTION enforce_completed_nzd_leg_evidence();

CREATE OR REPLACE FUNCTION enforce_completed_nzd_route()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  target_id UUID;
  source_asset_value TEXT;
  leg_count INTEGER;
  first_base TEXT;
  last_quote TEXT;
BEGIN
  target_id := COALESCE(
    (TO_JSONB(NEW)->>'id')::UUID,
    (TO_JSONB(NEW)->>'valuation_id')::UUID
  );
  SELECT valuation.source_asset, COUNT(leg.position),
         MIN(leg.base_asset) FILTER (WHERE leg.position = 0),
         MIN(leg.quote_currency) FILTER (
           WHERE leg.position = (SELECT MAX(last_leg.position)
                                 FROM completed_nzd_valuation_legs AS last_leg
                                 WHERE last_leg.valuation_id = target_id))
    INTO source_asset_value, leg_count, first_base, last_quote
  FROM completed_nzd_valuations AS valuation
  LEFT JOIN completed_nzd_valuation_legs AS leg ON leg.valuation_id = valuation.id
  WHERE valuation.id = target_id
  GROUP BY valuation.source_asset;

  IF leg_count < 1 OR leg_count > 8 OR first_base <> source_asset_value OR last_quote <> 'NZD' OR
     EXISTS (
       SELECT 1
       FROM completed_nzd_valuation_legs AS current_leg
       LEFT JOIN completed_nzd_valuation_legs AS next_leg
         ON next_leg.valuation_id = current_leg.valuation_id
        AND next_leg.position = current_leg.position + 1
       WHERE current_leg.valuation_id = target_id
         AND current_leg.position < leg_count - 1
         AND (next_leg.position IS NULL OR current_leg.quote_currency <> next_leg.base_asset)
     ) OR
     EXISTS (
       SELECT 1 FROM generate_series(0, leg_count - 1) AS expected(position)
       WHERE NOT EXISTS (
         SELECT 1 FROM completed_nzd_valuation_legs AS leg
         WHERE leg.valuation_id = target_id AND leg.position = expected.position
       )
     )
  THEN
    RAISE EXCEPTION 'Completed valuation requires a contiguous route from source asset to NZD'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE CONSTRAINT TRIGGER completed_nzd_valuation_route_required
  AFTER INSERT ON completed_nzd_valuations
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION enforce_completed_nzd_route();

CREATE CONSTRAINT TRIGGER completed_nzd_valuation_leg_route_required
  AFTER INSERT ON completed_nzd_valuation_legs
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION enforce_completed_nzd_route();

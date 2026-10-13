CREATE TABLE valuation_rate_observations (
  id UUID PRIMARY KEY,
  provider TEXT NOT NULL,
  base_asset TEXT NOT NULL,
  quote_currency TEXT NOT NULL,
  rate_decimal TEXT NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL,
  valid_until TIMESTAMPTZ NOT NULL,
  provider_reference TEXT NULL,
  policy_version TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
  fingerprint TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT valuation_rate_provider_check CHECK (BTRIM(provider) <> '' AND LENGTH(provider) <= 64),
  CONSTRAINT valuation_rate_base_check CHECK (base_asset ~ '^[A-Z][A-Z0-9]{1,11}$'),
  CONSTRAINT valuation_rate_quote_check CHECK (quote_currency ~ '^[A-Z][A-Z0-9]{1,11}$'),
  CONSTRAINT valuation_rate_decimal_check CHECK (
    LENGTH(rate_decimal) <= 96 AND
    rate_decimal ~ '^(0|[1-9][0-9]*)(\.[0-9]+)?$' AND
    rate_decimal !~ '^0(\.0+)?$'
  ),
  CONSTRAINT valuation_rate_timestamp_check CHECK (
    received_at >= observed_at AND valid_until > observed_at AND created_at = received_at
  ),
  CONSTRAINT valuation_rate_reference_check CHECK (
    provider_reference IS NULL OR (BTRIM(provider_reference) <> '' AND LENGTH(provider_reference) <= 256)
  ),
  CONSTRAINT valuation_rate_policy_check CHECK (BTRIM(policy_version) <> '' AND LENGTH(policy_version) <= 128),
  CONSTRAINT valuation_rate_metadata_object CHECK (JSONB_TYPEOF(metadata) = 'object'),
  CONSTRAINT valuation_rate_metadata_keys_check CHECK (
    (metadata - ARRAY['feed', 'route', 'source']) = '{}'::JSONB
  ),
  CONSTRAINT valuation_rate_metadata_values_check CHECK (
    (metadata->'feed' IS NULL OR (JSONB_TYPEOF(metadata->'feed') = 'string' AND LENGTH(metadata->>'feed') <= 128)) AND
    (metadata->'route' IS NULL OR (JSONB_TYPEOF(metadata->'route') = 'string' AND LENGTH(metadata->>'route') <= 128)) AND
    (metadata->'source' IS NULL OR (JSONB_TYPEOF(metadata->'source') = 'string' AND LENGTH(metadata->>'source') <= 128))
  ),
  CONSTRAINT valuation_rate_fingerprint_check CHECK (fingerprint ~ '^[0-9a-f]{64}$')
);

CREATE UNIQUE INDEX valuation_rate_provider_reference_unique
  ON valuation_rate_observations (provider, provider_reference)
  WHERE provider_reference IS NOT NULL;

CREATE INDEX valuation_rate_pair_validity_idx
  ON valuation_rate_observations (base_asset, quote_currency, observed_at DESC, valid_until DESC);

CREATE OR REPLACE FUNCTION reject_valuation_rate_observation_mutation()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'valuation_rate_observations is append only' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER valuation_rate_observations_append_only
  BEFORE UPDATE OR DELETE ON valuation_rate_observations
  FOR EACH ROW EXECUTE FUNCTION reject_valuation_rate_observation_mutation();

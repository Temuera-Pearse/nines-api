import type { QueryResultRow } from 'pg'
import type { QueryExecutor } from '../../shared/db/transaction.js'
import type {
  IsoTimestamp,
  ValuationRateObservation,
  ValuationRateSelection,
} from '../domain/ValuationRateObservation.js'
import type {
  StoreValuationRateObservationResult,
  ValuationRateObservationRepository,
} from './ValuationRateObservationRepository.js'

interface ObservationRow extends QueryResultRow {
  id: string
  provider: string
  base_asset: string
  quote_currency: string
  rate_decimal: string
  observed_at: Date
  received_at: Date
  maximum_age_seconds: number | null
  provider_valid_until: Date | null
  internal_valid_until: Date | null
  valid_until: Date
  provider_reference: string | null
  policy_version: string
  metadata: Record<string, string>
  fingerprint: string
  created_at: Date
}

const COLUMNS = `
  id, provider, base_asset, quote_currency, rate_decimal, observed_at,
  received_at, maximum_age_seconds, provider_valid_until, internal_valid_until,
  valid_until, provider_reference, policy_version, metadata, fingerprint, created_at
`

function mapObservation(row: ObservationRow): ValuationRateObservation {
  return Object.freeze({
    id: row.id,
    provider: row.provider,
    baseAsset: row.base_asset,
    quoteCurrency: row.quote_currency,
    rateDecimal: row.rate_decimal,
    observedAt: row.observed_at.toISOString(),
    receivedAt: row.received_at.toISOString(),
    maximumAgeSeconds: row.maximum_age_seconds,
    providerValidUntil: row.provider_valid_until?.toISOString() ?? null,
    internalValidUntil: row.internal_valid_until?.toISOString() ?? null,
    validUntil: row.valid_until.toISOString(),
    providerReference: row.provider_reference,
    policyVersion: row.policy_version,
    metadata: Object.freeze({ ...row.metadata }),
    fingerprint: row.fingerprint,
    createdAt: row.created_at.toISOString(),
  })
}

export class PostgresValuationRateObservationRepository
implements ValuationRateObservationRepository {
  async store(
    observation: ValuationRateObservation,
    executor: QueryExecutor,
  ): Promise<StoreValuationRateObservationResult> {
    const result = await executor.query<ObservationRow>(
      `INSERT INTO valuation_rate_observations
        (id, provider, base_asset, quote_currency, rate_decimal, observed_at,
         received_at, maximum_age_seconds, provider_valid_until, internal_valid_until,
         valid_until, provider_reference, policy_version, metadata, fingerprint, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16)
       ON CONFLICT (fingerprint) DO NOTHING
       RETURNING ${COLUMNS}`,
      [observation.id, observation.provider, observation.baseAsset,
        observation.quoteCurrency, observation.rateDecimal, observation.observedAt,
        observation.receivedAt, observation.maximumAgeSeconds, observation.providerValidUntil,
        observation.internalValidUntil, observation.validUntil, observation.providerReference,
        observation.policyVersion, JSON.stringify(observation.metadata), observation.fingerprint,
        observation.createdAt],
    )
    if (result.rows[0]) return { observation: mapObservation(result.rows[0]), inserted: true }
    const existing = await executor.query<ObservationRow>(
      `SELECT ${COLUMNS} FROM valuation_rate_observations WHERE fingerprint = $1`,
      [observation.fingerprint],
    )
    if (!existing.rows[0]) throw new Error('Valuation observation conflict could not be resolved')
    return { observation: mapObservation(existing.rows[0]), inserted: false }
  }

  async findLatestValid(selection: ValuationRateSelection, baseAsset: string,
    quoteCurrency: string, at: IsoTimestamp,
    executor: QueryExecutor, maximumAgeSeconds?: number): Promise<ValuationRateObservation | null> {
    const result = await executor.query<ObservationRow>(
      `SELECT ${COLUMNS}
       FROM valuation_rate_observations
       WHERE provider = $1 AND policy_version = $2
         AND base_asset = $3 AND quote_currency = $4
         AND observed_at <= $5 AND received_at <= $5 AND valid_until > $5
         AND ($6::INTEGER IS NULL OR
              observed_at + make_interval(secs => $6::INTEGER) > $5)
       ORDER BY observed_at DESC, received_at DESC, id DESC
       LIMIT 1`,
      [selection.provider, selection.policyVersion, baseAsset, quoteCurrency, at,
        maximumAgeSeconds ?? null],
    )
    return result.rows[0] ? mapObservation(result.rows[0]) : null
  }

  async findLatest(selection: ValuationRateSelection, baseAsset: string,
    quoteCurrency: string, at: IsoTimestamp,
    executor: QueryExecutor, maximumAgeSeconds?: number): Promise<ValuationRateObservation | null> {
    const result = await executor.query<ObservationRow>(
      `SELECT ${COLUMNS}
       FROM valuation_rate_observations
       WHERE provider = $1 AND policy_version = $2
         AND base_asset = $3 AND quote_currency = $4
         AND observed_at <= $5 AND received_at <= $5
         AND ($6::INTEGER IS NULL OR
              observed_at + make_interval(secs => $6::INTEGER) > $5)
       ORDER BY observed_at DESC, received_at DESC, id DESC
       LIMIT 1`,
      [selection.provider, selection.policyVersion, baseAsset, quoteCurrency, at,
        maximumAgeSeconds ?? null],
    )
    return result.rows[0] ? mapObservation(result.rows[0]) : null
  }

  async findById(id: string, executor: QueryExecutor): Promise<ValuationRateObservation | null> {
    const result = await executor.query<ObservationRow>(
      `SELECT ${COLUMNS} FROM valuation_rate_observations WHERE id = $1`, [id],
    )
    return result.rows[0] ? mapObservation(result.rows[0]) : null
  }
}

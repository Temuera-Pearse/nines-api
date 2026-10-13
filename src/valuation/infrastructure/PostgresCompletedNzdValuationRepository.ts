import type { QueryResultRow } from 'pg'
import type { QueryExecutor } from '../../shared/db/transaction.js'
import type {
  CompletedNzdValuation,
  CompletedNzdValuationLeg,
} from '../domain/CompletedNzdValuation.js'
import {
  CompletedValuationIdentityConflictError,
  type CompletedNzdValuationRepository,
  type StoreCompletedNzdValuationResult,
} from './CompletedNzdValuationRepository.js'

interface ValuationRow extends QueryResultRow {
  id: string
  completion_key: string
  evidence_fingerprint: string
  source_asset: string
  source_amount: string
  valued_at: Date
  provider: string
  rate_selection_policy_version: CompletedNzdValuation['rateSelectionPolicyVersion']
  validity_policy_version: string
  calculation_policy_version: CompletedNzdValuation['calculationPolicyVersion']
  rounding_policy_version: string
  gross_nzd_amount: string
  final_nzd_amount: string
  final_nzd_minor_units: string
  completed_at: Date
  created_at: Date
}

interface LegRow extends QueryResultRow {
  position: number
  rate_observation_id: string
  observation_fingerprint: string
  provider: string
  provider_reference: string | null
  base_asset: string
  quote_currency: string
  rate_decimal: string
  observed_at: Date
  received_at: Date
  maximum_age_seconds: number
  provider_valid_until: Date | null
  internal_valid_until: Date
  effective_valid_until: Date
  metadata: Record<string, string>
}

const VALUATION_COLUMNS = `id, completion_key, evidence_fingerprint, source_asset,
  source_amount, valued_at, provider, rate_selection_policy_version,
  validity_policy_version, calculation_policy_version, rounding_policy_version,
  gross_nzd_amount, final_nzd_amount, final_nzd_minor_units, completed_at, created_at`

function mapLeg(row: LegRow): CompletedNzdValuationLeg {
  return Object.freeze({
    position: row.position,
    observationId: row.rate_observation_id,
    observationFingerprint: row.observation_fingerprint,
    provider: row.provider,
    providerReference: row.provider_reference,
    baseAsset: row.base_asset,
    quoteCurrency: row.quote_currency,
    rateDecimal: row.rate_decimal,
    observedAt: row.observed_at.toISOString(),
    receivedAt: row.received_at.toISOString(),
    maximumAgeSeconds: row.maximum_age_seconds,
    providerValidUntil: row.provider_valid_until?.toISOString() ?? null,
    internalValidUntil: row.internal_valid_until.toISOString(),
    effectiveValidUntil: row.effective_valid_until.toISOString(),
    metadata: Object.freeze({ ...row.metadata }),
  })
}

async function mapValuation(
  row: ValuationRow,
  executor: QueryExecutor,
): Promise<CompletedNzdValuation> {
  const legs = await executor.query<LegRow>(
    `SELECT position, rate_observation_id, observation_fingerprint, provider,
       provider_reference, base_asset, quote_currency, rate_decimal, observed_at,
       received_at, maximum_age_seconds, provider_valid_until, internal_valid_until,
       effective_valid_until, metadata
     FROM completed_nzd_valuation_legs
     WHERE valuation_id = $1
     ORDER BY position`,
    [row.id],
  )
  return Object.freeze({
    id: row.id,
    completionKey: row.completion_key,
    evidenceFingerprint: row.evidence_fingerprint,
    sourceAsset: row.source_asset,
    sourceAmount: row.source_amount,
    valuedAt: row.valued_at.toISOString(),
    provider: row.provider,
    rateSelectionPolicyVersion: row.rate_selection_policy_version,
    validityPolicyVersion: row.validity_policy_version,
    calculationPolicyVersion: row.calculation_policy_version,
    roundingPolicyVersion: row.rounding_policy_version,
    grossNzdAmount: row.gross_nzd_amount,
    finalNzdAmount: row.final_nzd_amount,
    finalNzdMinorUnits: row.final_nzd_minor_units,
    legs: Object.freeze(legs.rows.map(mapLeg)),
    completedAt: row.completed_at.toISOString(),
    createdAt: row.created_at.toISOString(),
  })
}

export class PostgresCompletedNzdValuationRepository
implements CompletedNzdValuationRepository {
  async store(valuation: CompletedNzdValuation,
    executor: QueryExecutor): Promise<StoreCompletedNzdValuationResult> {
    const inserted = await executor.query<ValuationRow>(
      `INSERT INTO completed_nzd_valuations
        (${VALUATION_COLUMNS})
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT (completion_key) DO NOTHING
       RETURNING ${VALUATION_COLUMNS}`,
      [valuation.id, valuation.completionKey, valuation.evidenceFingerprint,
        valuation.sourceAsset, valuation.sourceAmount, valuation.valuedAt,
        valuation.provider, valuation.rateSelectionPolicyVersion,
        valuation.validityPolicyVersion, valuation.calculationPolicyVersion,
        valuation.roundingPolicyVersion, valuation.grossNzdAmount,
        valuation.finalNzdAmount, valuation.finalNzdMinorUnits,
        valuation.completedAt, valuation.createdAt],
    )
    if (inserted.rows[0]) {
      for (const leg of valuation.legs) {
        await executor.query(
          `INSERT INTO completed_nzd_valuation_legs
            (valuation_id, position, rate_observation_id, observation_fingerprint,
             provider, provider_reference, base_asset, quote_currency, rate_decimal,
             observed_at, received_at, maximum_age_seconds, provider_valid_until,
             internal_valid_until, effective_valid_until, metadata)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb)`,
          [valuation.id, leg.position, leg.observationId, leg.observationFingerprint,
            leg.provider, leg.providerReference, leg.baseAsset, leg.quoteCurrency,
            leg.rateDecimal, leg.observedAt, leg.receivedAt, leg.maximumAgeSeconds,
            leg.providerValidUntil, leg.internalValidUntil, leg.effectiveValidUntil,
            JSON.stringify(leg.metadata)],
        )
      }
      return { valuation: await mapValuation(inserted.rows[0], executor), inserted: true }
    }

    const existing = await this.findByCompletionKey(valuation.completionKey, executor)
    if (!existing) throw new Error('Completed valuation conflict could not be resolved')
    if (existing.evidenceFingerprint !== valuation.evidenceFingerprint) {
      throw new CompletedValuationIdentityConflictError()
    }
    return { valuation: existing, inserted: false }
  }

  async findById(id: string, executor: QueryExecutor): Promise<CompletedNzdValuation | null> {
    const result = await executor.query<ValuationRow>(
      `SELECT ${VALUATION_COLUMNS} FROM completed_nzd_valuations WHERE id = $1`, [id])
    return result.rows[0] ? mapValuation(result.rows[0], executor) : null
  }

  async findByCompletionKey(completionKey: string,
    executor: QueryExecutor): Promise<CompletedNzdValuation | null> {
    const result = await executor.query<ValuationRow>(
      `SELECT ${VALUATION_COLUMNS} FROM completed_nzd_valuations WHERE completion_key = $1`,
      [completionKey])
    return result.rows[0] ? mapValuation(result.rows[0], executor) : null
  }
}

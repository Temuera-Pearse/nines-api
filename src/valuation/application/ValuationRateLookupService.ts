import type { QueryExecutor } from '../../shared/db/transaction.js'
import type { AppLogger } from '../../shared/observability/logger.js'
import {
  normalizeIsoTimestamp,
  normalizePolicyVersion,
  normalizeProviderName,
  normalizeValuationUnit,
  type ValuationRateObservation,
} from '../domain/ValuationRateObservation.js'
import type { ValuationRateObservationRepository } from '../infrastructure/ValuationRateObservationRepository.js'

export type ValuationRateLookupResult =
  | { readonly status: 'valid'; readonly observation: ValuationRateObservation }
  | { readonly status: 'stale'; readonly observation: ValuationRateObservation }
  | { readonly status: 'unavailable' }

export interface ValuationRateLookupInput {
  provider: string
  policyVersion: string
  baseAsset: string
  quoteCurrency: string
  at?: Date | string
  maximumAgeSeconds?: number
}

export class ValuationRateLookupService {
  constructor(
    private readonly executor: QueryExecutor,
    private readonly repository: ValuationRateObservationRepository,
    private readonly logger: AppLogger,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async find(input: ValuationRateLookupInput): Promise<ValuationRateLookupResult> {
    const selection = {
      provider: normalizeProviderName(input.provider),
      policyVersion: normalizePolicyVersion(input.policyVersion),
    }
    const baseAsset = normalizeValuationUnit(input.baseAsset, 'Valuation base asset')
    const quoteCurrency = normalizeValuationUnit(input.quoteCurrency, 'Valuation quote currency')
    const at = normalizeIsoTimestamp(input.at ?? this.clock(), 'Valuation lookup timestamp')
    if (input.maximumAgeSeconds !== undefined &&
        (!Number.isSafeInteger(input.maximumAgeSeconds) || input.maximumAgeSeconds <= 0)) {
      throw new Error('Valuation lookup maximum age must be a positive safe integer')
    }
    const valid = await this.repository.findLatestValid(
      selection, baseAsset, quoteCurrency, at, this.executor, input.maximumAgeSeconds)
    if (valid) return { status: 'valid', observation: valid }

    const latest = await this.repository.findLatest(
      selection, baseAsset, quoteCurrency, at, this.executor, input.maximumAgeSeconds)
    if (latest) {
      this.logger.warn({ event: 'valuation_rate_stale', baseAsset, quoteCurrency,
        observationId: latest.id, provider: latest.provider,
        policyVersion: latest.policyVersion, validUntil: latest.validUntil })
      return { status: 'stale', observation: latest }
    }
    this.logger.warn({ event: 'valuation_rate_unavailable', ...selection, baseAsset, quoteCurrency })
    return { status: 'unavailable' }
  }
}

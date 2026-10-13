import { createHash, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { withTransaction } from '../../shared/db/transaction.js'
import type { AppLogger } from '../../shared/observability/logger.js'
import { formatExactDecimal, parseValuationRate } from '../domain/ExactDecimal.js'
import {
  normalizeValuationUnit,
  VALUATION_RATE_POLICY_VERSION,
  type ValuationMetadata,
  type ValuationRateObservation,
} from '../domain/ValuationRateObservation.js'
import type { ValuationRateObservationRepository } from '../infrastructure/ValuationRateObservationRepository.js'
import {
  type NzdValuationProvider,
  ValuationPairUnavailableError,
} from '../providers/NzdValuationProvider.js'

export type ValuationRateRefreshResult =
  | { readonly status: 'refreshed'; readonly observation: ValuationRateObservation; readonly inserted: boolean }
  | { readonly status: 'stale'; readonly observation: ValuationRateObservation; readonly inserted: boolean }
  | { readonly status: 'unavailable' }
  | { readonly status: 'provider_failure'; readonly retryable: boolean }

const SAFE_METADATA_KEYS = new Set(['feed', 'route', 'source'])

function normalizeMetadata(metadata: Readonly<Record<string, unknown>>): ValuationMetadata {
  const safe: Record<string, string> = {}
  for (const [key, value] of Object.entries(metadata).sort(([left], [right]) => left.localeCompare(right))) {
    if (SAFE_METADATA_KEYS.has(key) && typeof value === 'string' && value.length <= 128) safe[key] = value
  }
  return Object.freeze(safe)
}

function validDate(value: Date, label: string): Date {
  const copy = new Date(value)
  if (!Number.isFinite(copy.getTime())) throw new Error(`${label} is invalid`)
  return copy
}

function boundedText(value: string, label: string, maximum: number): string {
  const normalized = value.trim()
  if (!normalized || normalized.length > maximum) throw new Error(`${label} is invalid`)
  return normalized
}

function fingerprint(observation: Omit<ValuationRateObservation, 'id' | 'fingerprint' | 'createdAt'>): string {
  return createHash('sha256').update(JSON.stringify([
    observation.provider, observation.baseAsset, observation.quoteCurrency,
    observation.rateDecimal, observation.observedAt, observation.maximumAgeSeconds,
    observation.providerValidUntil, observation.internalValidUntil,
    observation.validUntil, observation.providerReference,
    observation.policyVersion, observation.metadata,
  ])).digest('hex')
}

export class ValuationRateRefreshService {
  constructor(
    private readonly pool: Pool,
    private readonly repository: ValuationRateObservationRepository,
    private readonly provider: NzdValuationProvider,
    private readonly maximumRateAgeSeconds: number,
    private readonly logger: AppLogger,
    private readonly clock: () => Date = () => new Date(),
    private readonly createId: () => string = randomUUID,
  ) {
    if (!Number.isSafeInteger(maximumRateAgeSeconds) || maximumRateAgeSeconds <= 0) {
      throw new Error('Maximum valuation rate age must be a positive safe integer')
    }
  }

  async refresh(base: string, quote: string, correlationId: string): Promise<ValuationRateRefreshResult> {
    const baseAsset = normalizeValuationUnit(base, 'Valuation base asset')
    const quoteCurrency = normalizeValuationUnit(quote, 'Valuation quote currency')
    let raw
    try {
      // This provider call intentionally occurs before acquiring a database client/transaction.
      raw = await this.provider.getRateObservation({ baseAsset, quoteCurrency, correlationId })
    } catch (error) {
      if (error instanceof ValuationPairUnavailableError) {
        this.logger.warn({ event: 'valuation_rate_unavailable', provider: this.provider.providerName,
          baseAsset, quoteCurrency, correlationId })
        return { status: 'unavailable' }
      }
      const retryable = error instanceof Error && 'retryable' in error && error.retryable === true
      this.logger.error({ event: 'valuation_rate_refresh_failed', provider: this.provider.providerName,
        baseAsset, quoteCurrency, correlationId, retryable,
        providerErrorName: error instanceof Error ? error.name : 'UnknownProviderError' })
      return { status: 'provider_failure', retryable }
    }

    let observation: ValuationRateObservation
    try {
      const receivedAt = validDate(this.clock(), 'Valuation receipt timestamp')
      const observedAt = validDate(raw.observedAt, 'Valuation observation timestamp')
      if (observedAt > receivedAt) throw new Error('Valuation observation timestamp is in the future')
      if (raw.provider !== this.provider.providerName) throw new Error('Valuation provider identity mismatch')
      if (normalizeValuationUnit(raw.baseAsset, 'Valuation base asset') !== baseAsset ||
          normalizeValuationUnit(raw.quoteCurrency, 'Valuation quote currency') !== quoteCurrency) {
        throw new Error('Valuation provider returned an unexpected pair')
      }
      const maximumValidUntil = new Date(observedAt.getTime() + this.maximumRateAgeSeconds * 1_000)
      const providerValidUntil = raw.validUntil
        ? validDate(raw.validUntil, 'Valuation validity timestamp') : maximumValidUntil
      if (providerValidUntil <= observedAt) {
        throw new Error('Provider valuation validity must end after observation')
      }
      const validUntil = providerValidUntil < maximumValidUntil ? providerValidUntil : maximumValidUntil
      const providerReference = raw.providerReference === null ? null
        : boundedText(raw.providerReference, 'Valuation provider reference', 256)
      const withoutIdentity = {
        provider: boundedText(raw.provider, 'Valuation provider', 64),
        baseAsset,
        quoteCurrency,
        rateDecimal: formatExactDecimal(parseValuationRate(raw.rateDecimal)),
        observedAt: observedAt.toISOString(),
        receivedAt: receivedAt.toISOString(),
        maximumAgeSeconds: this.maximumRateAgeSeconds,
        providerValidUntil: raw.validUntil ? providerValidUntil.toISOString() : null,
        internalValidUntil: maximumValidUntil.toISOString(),
        validUntil: validUntil.toISOString(),
        providerReference,
        policyVersion: VALUATION_RATE_POLICY_VERSION,
        metadata: normalizeMetadata(raw.metadata as Readonly<Record<string, unknown>>),
      }
      observation = Object.freeze({
        id: this.createId(),
        ...withoutIdentity,
        fingerprint: fingerprint(withoutIdentity),
        createdAt: receivedAt.toISOString(),
      })
    } catch (error) {
      this.logger.error({ event: 'valuation_rate_refresh_failed', provider: this.provider.providerName,
        baseAsset, quoteCurrency, correlationId, retryable: false, err: error })
      return { status: 'provider_failure', retryable: false }
    }

    try {
      const stored = await withTransaction(this.pool, (client) => this.repository.store(observation, client))
      this.logger.info({ event: 'valuation_rate_refresh_succeeded', provider: stored.observation.provider,
        baseAsset, quoteCurrency, correlationId, observationId: stored.observation.id,
        validUntil: stored.observation.validUntil, inserted: stored.inserted })
      if (Date.parse(stored.observation.validUntil) <= Date.parse(stored.observation.receivedAt)) {
        this.logger.warn({ event: 'valuation_rate_stale', provider: stored.observation.provider,
          baseAsset, quoteCurrency, correlationId, observationId: stored.observation.id,
          validUntil: stored.observation.validUntil })
        return { status: 'stale', ...stored }
      }
      return { status: 'refreshed', ...stored }
    } catch (error) {
      this.logger.error({ event: 'valuation_rate_refresh_failed', provider: this.provider.providerName,
        baseAsset, quoteCurrency, correlationId, retryable: true, err: error })
      throw error
    }
  }
}

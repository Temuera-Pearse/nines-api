import { formatExactDecimal, parseValuationRate } from '../domain/ExactDecimal.js'
import { normalizeValuationUnit, type ValuationMetadata } from '../domain/ValuationRateObservation.js'
import {
  type GetValuationRateInput,
  type NzdValuationProvider,
  type ProviderRateObservation,
  ValuationPairUnavailableError,
  ValuationProviderError,
} from './NzdValuationProvider.js'

export interface FakeValuationRate {
  baseAsset: string
  quoteCurrency: string
  rateDecimal: string
  observedAt?: Date
  validUntil?: Date
  /** Undefined creates the fake's deterministic reference; null explicitly models no safe upstream identity. */
  providerReference?: string | null
  metadata?: Readonly<Record<string, unknown>>
}

const SAFE_METADATA_KEYS = new Set(['feed', 'route', 'source'])

function safeMetadata(value: Readonly<Record<string, unknown>> | undefined): ValuationMetadata {
  const result: Record<string, string> = {}
  for (const [key, item] of Object.entries(value ?? {}).sort(([left], [right]) => left.localeCompare(right))) {
    if (SAFE_METADATA_KEYS.has(key) && typeof item === 'string' && item.length <= 128) result[key] = item
  }
  return Object.freeze(result)
}

function pair(baseAsset: string, quoteCurrency: string): string {
  return `${normalizeValuationUnit(baseAsset, 'Valuation base asset')}/${normalizeValuationUnit(quoteCurrency, 'Valuation quote currency')}`
}

export class FakeNzdValuationProvider implements NzdValuationProvider {
  readonly providerName = 'fake'
  private readonly rates = new Map<string, FakeValuationRate>()
  private failure: Error | null = null

  constructor(rates: readonly FakeValuationRate[], private readonly clock: () => Date = () => new Date()) {
    for (const rate of rates) this.rates.set(pair(rate.baseAsset, rate.quoteCurrency), rate)
  }

  failWith(error: Error = new ValuationProviderError('Fake valuation provider failure', true)): void {
    this.failure = error
  }

  recover(): void {
    this.failure = null
  }

  async getRateObservation(input: GetValuationRateInput): Promise<ProviderRateObservation> {
    if (this.failure) throw this.failure
    const baseAsset = normalizeValuationUnit(input.baseAsset, 'Valuation base asset')
    const quoteCurrency = normalizeValuationUnit(input.quoteCurrency, 'Valuation quote currency')
    const configured = this.rates.get(pair(baseAsset, quoteCurrency))
    if (!configured) throw new ValuationPairUnavailableError(baseAsset, quoteCurrency)
    const observedAt = configured.observedAt ? new Date(configured.observedAt) : this.clock()
    const stablePair = `${baseAsset.toLowerCase()}-${quoteCurrency.toLowerCase()}`
    return Object.freeze({
      provider: this.providerName,
      baseAsset,
      quoteCurrency,
      rateDecimal: formatExactDecimal(parseValuationRate(configured.rateDecimal)),
      observedAt,
      validUntil: configured.validUntil ? new Date(configured.validUntil) : undefined,
      providerReference: configured.providerReference === undefined
        ? `fake-${stablePair}-${observedAt.toISOString()}` : configured.providerReference,
      metadata: safeMetadata(configured.metadata),
    })
  }
}

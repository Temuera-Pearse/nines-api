import type { ValuationMetadata } from '../domain/ValuationRateObservation.js'

export interface GetValuationRateInput {
  baseAsset: string
  quoteCurrency: string
  correlationId: string
}

export interface ProviderRateObservation {
  provider: string
  baseAsset: string
  quoteCurrency: string
  rateDecimal: string
  observedAt: Date
  validUntil?: Date
  /**
   * Supply only when the reference is globally unique within this provider's
   * namespace across every asset pair and route. Return null otherwise; never
   * manufacture a reference with weaker identity semantics.
   */
  providerReference: string | null
  /** Adapter-normalized metadata only; raw provider payloads must never be returned here. */
  metadata: ValuationMetadata
}

export interface NzdValuationProvider {
  readonly providerName: string
  getRateObservation(input: GetValuationRateInput): Promise<ProviderRateObservation>
}

export class ValuationProviderError extends Error {
  constructor(message: string, readonly retryable: boolean, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ValuationProviderError'
  }
}

export class ValuationPairUnavailableError extends ValuationProviderError {
  constructor(baseAsset: string, quoteCurrency: string) {
    super(`Valuation pair ${baseAsset}/${quoteCurrency} is unavailable`, false)
    this.name = 'ValuationPairUnavailableError'
  }
}

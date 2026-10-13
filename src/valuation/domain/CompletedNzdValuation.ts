import type { IsoTimestamp, ValuationMetadata } from './ValuationRateObservation.js'

export const NZD_RATE_SELECTION_POLICY = 'nzd-rate-selection-v1'
export const NZD_VALUATION_CALCULATION_POLICY = 'nzd-valuation-calculation-v1'

export interface CompletedNzdValuationLeg {
  readonly position: number
  readonly observationId: string
  readonly observationFingerprint: string
  readonly provider: string
  readonly providerReference: string | null
  readonly baseAsset: string
  readonly quoteCurrency: string
  readonly rateDecimal: string
  readonly observedAt: IsoTimestamp
  readonly receivedAt: IsoTimestamp
  readonly maximumAgeSeconds: number
  readonly providerValidUntil: IsoTimestamp | null
  readonly internalValidUntil: IsoTimestamp
  readonly effectiveValidUntil: IsoTimestamp
  readonly metadata: ValuationMetadata
}

export interface CompletedNzdValuation {
  readonly id: string
  readonly completionKey: string
  readonly evidenceFingerprint: string
  readonly sourceAsset: string
  readonly sourceAmount: string
  readonly valuedAt: IsoTimestamp
  readonly provider: string
  readonly rateSelectionPolicyVersion: typeof NZD_RATE_SELECTION_POLICY
  readonly validityPolicyVersion: string
  readonly calculationPolicyVersion: typeof NZD_VALUATION_CALCULATION_POLICY
  readonly roundingPolicyVersion: string
  readonly grossNzdAmount: string
  readonly finalNzdAmount: string
  readonly finalNzdMinorUnits: string
  readonly legs: readonly CompletedNzdValuationLeg[]
  readonly completedAt: IsoTimestamp
  readonly createdAt: IsoTimestamp
}

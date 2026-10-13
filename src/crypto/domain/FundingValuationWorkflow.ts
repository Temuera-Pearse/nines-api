import {
  NZD_RATE_SELECTION_POLICY,
  NZD_VALUATION_CALCULATION_POLICY,
} from '../../valuation/domain/CompletedNzdValuation.js'
import { NZD_OUTPUT_SCALE, NZD_VALUATION_ROUNDING_POLICY } from '../../valuation/domain/NzdValuation.js'
import {
  normalizePolicyVersion,
  normalizeProviderName,
  normalizeValuationUnit,
  VALUATION_RATE_POLICY_VERSION,
} from '../../valuation/domain/ValuationRateObservation.js'

export const LEGACY_FUNDING_PROCESSING_MODE = 'legacy_usdc_to_nines_v1' as const
export const NZD_VALUATION_FUNDING_PROCESSING_MODE = 'nzd_valuation_v1' as const

export type CryptoFundingEconomicProcessingMode =
  | typeof LEGACY_FUNDING_PROCESSING_MODE
  | typeof NZD_VALUATION_FUNDING_PROCESSING_MODE

export const FUNDING_NZD_VALUATION_PROFILE_VERSION = 'funding-nzd-valuation-profile-v1' as const
export const FUTURE_NZD_ISSUANCE_POLICY_VERSION = 'nzd-valuation-to-nines-par-v1' as const

export const FUNDING_VALUATION_WORKFLOW_STATES = [
  'valuation_pending',
  'valuation_retryable_failure',
  'valuation_unavailable',
  'valuation_completed',
  'issuance_pending',
  'issuance_completed',
  'reconciliation_required',
] as const

export type FundingValuationWorkflowState =
  (typeof FUNDING_VALUATION_WORKFLOW_STATES)[number]

export interface FundingValuationRoutePair {
  readonly position: number
  readonly baseAsset: string
  readonly quoteCurrency: string
}

export interface FundingValuationProfileSnapshot {
  readonly profileVersion: typeof FUNDING_NZD_VALUATION_PROFILE_VERSION
  readonly valuationProvider: string
  readonly route: readonly FundingValuationRoutePair[]
  readonly rateSelectionPolicyVersion: typeof NZD_RATE_SELECTION_POLICY
  readonly validityPolicyVersion: typeof VALUATION_RATE_POLICY_VERSION
  readonly maximumRateAgeSeconds: number
  readonly calculationPolicyVersion: typeof NZD_VALUATION_CALCULATION_POLICY
  readonly roundingPolicyVersion: typeof NZD_VALUATION_ROUNDING_POLICY
  readonly outputCurrency: 'NZD'
  readonly outputScale: typeof NZD_OUTPUT_SCALE
  readonly futureIssuancePolicyVersion: typeof FUTURE_NZD_ISSUANCE_POLICY_VERSION
}

export interface FundingValuationWorkflow {
  readonly id: string
  readonly fundingIntentId: string
  readonly playerId: string
  readonly confirmationEventRecordId: string
  readonly valuedAt: string
  readonly state: FundingValuationWorkflowState
  readonly profile: FundingValuationProfileSnapshot
  readonly version: number
  readonly attemptCount: number
  readonly leaseToken: string | null
  readonly leaseExpiresAt: string | null
  readonly nextAttemptAt: string | null
  readonly lastErrorCode: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

export interface FundingValuationClaim {
  readonly workflow: FundingValuationWorkflow
  readonly sourceAsset: string
  readonly sourceAmount: string
}

export function createFundingValuationProfileSnapshot(input: {
  provider: string
  route: readonly Readonly<{ baseAsset: string; quoteCurrency: string }>[]
  maximumRateAgeSeconds: number
}): FundingValuationProfileSnapshot {
  if (!Number.isSafeInteger(input.maximumRateAgeSeconds) || input.maximumRateAgeSeconds <= 0) {
    throw new Error('Funding valuation maximum rate age must be a positive safe integer')
  }
  if (input.route.length < 1 || input.route.length > 8) {
    throw new Error('Funding valuation route must contain between one and eight pairs')
  }
  const route = input.route.map((pair, position) => Object.freeze({
    position,
    baseAsset: normalizeValuationUnit(pair.baseAsset, 'Funding valuation route base asset'),
    quoteCurrency: normalizeValuationUnit(pair.quoteCurrency, 'Funding valuation route quote currency'),
  }))
  for (let position = 0; position < route.length; position += 1) {
    const pair = route[position]!
    if (pair.baseAsset === pair.quoteCurrency) {
      throw new Error('Funding valuation route pair must change currency')
    }
    if (position > 0 && route[position - 1]!.quoteCurrency !== pair.baseAsset) {
      throw new Error('Funding valuation route must be contiguous')
    }
  }
  if (route.at(-1)?.quoteCurrency !== 'NZD') {
    throw new Error('Funding valuation route must terminate in NZD')
  }
  return Object.freeze({
    profileVersion: FUNDING_NZD_VALUATION_PROFILE_VERSION,
    valuationProvider: normalizeProviderName(input.provider),
    route: Object.freeze(route),
    rateSelectionPolicyVersion: NZD_RATE_SELECTION_POLICY,
    validityPolicyVersion: normalizePolicyVersion(VALUATION_RATE_POLICY_VERSION) as typeof VALUATION_RATE_POLICY_VERSION,
    maximumRateAgeSeconds: input.maximumRateAgeSeconds,
    calculationPolicyVersion: NZD_VALUATION_CALCULATION_POLICY,
    roundingPolicyVersion: NZD_VALUATION_ROUNDING_POLICY,
    outputCurrency: 'NZD',
    outputScale: NZD_OUTPUT_SCALE,
    futureIssuancePolicyVersion: FUTURE_NZD_ISSUANCE_POLICY_VERSION,
  })
}

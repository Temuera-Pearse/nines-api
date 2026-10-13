import { createHash, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { withTransaction } from '../../shared/db/transaction.js'
import {
  NZD_RATE_SELECTION_POLICY,
  NZD_VALUATION_CALCULATION_POLICY,
  type CompletedNzdValuation,
  type CompletedNzdValuationLeg,
} from '../domain/CompletedNzdValuation.js'
import { calculateNzdValuation } from '../domain/NzdValuation.js'
import {
  normalizeIsoTimestamp,
  normalizePolicyVersion,
  normalizeProviderName,
  normalizeValuationUnit,
  type ValuationRateObservation,
} from '../domain/ValuationRateObservation.js'
import type {
  CompletedNzdValuationRepository,
  StoreCompletedNzdValuationResult,
} from '../infrastructure/CompletedNzdValuationRepository.js'

export interface CompleteNzdValuationInput {
  completionKey: string
  sourceAsset: string
  sourceAmount: string
  valuedAt: Date | string
  provider: string
  validityPolicyVersion: string
  rateObservations: readonly ValuationRateObservation[]
}

export interface BuildCompletedNzdValuationDependencies {
  readonly completedAt: Date | string
  readonly id: string
}

function evidenceFingerprint(value: Omit<CompletedNzdValuation,
  'id' | 'completionKey' | 'evidenceFingerprint' | 'completedAt' | 'createdAt'>): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function buildCompletedNzdValuation(input: CompleteNzdValuationInput,
  dependencies: BuildCompletedNzdValuationDependencies): CompletedNzdValuation {
  const completionKey = input.completionKey.trim()
  if (!completionKey || completionKey.length > 128) {
    throw new Error('Completed valuation key is invalid')
  }
  const sourceAsset = normalizeValuationUnit(input.sourceAsset, 'Valuation source asset')
  const provider = normalizeProviderName(input.provider)
  const validityPolicyVersion = normalizePolicyVersion(input.validityPolicyVersion)
  const valuedAt = normalizeIsoTimestamp(input.valuedAt, 'Valuation request timestamp')

  const legs: CompletedNzdValuationLeg[] = input.rateObservations.map((observation, position) => {
    if (observation.provider !== provider || observation.policyVersion !== validityPolicyVersion) {
      throw new Error('Valuation observation is outside the selected provider or policy')
    }
    if (observation.maximumAgeSeconds === null || observation.internalValidUntil === null) {
      throw new Error('Valuation observation lacks auditable validity evidence')
    }
    if (observation.observedAt > valuedAt || observation.receivedAt > valuedAt ||
        observation.validUntil <= valuedAt) {
      throw new Error('Valuation observation is not valid at the valuation timestamp')
    }
    return Object.freeze({
      position,
      observationId: observation.id,
      observationFingerprint: observation.fingerprint,
      provider: observation.provider,
      providerReference: observation.providerReference,
      baseAsset: observation.baseAsset,
      quoteCurrency: observation.quoteCurrency,
      rateDecimal: observation.rateDecimal,
      observedAt: observation.observedAt,
      receivedAt: observation.receivedAt,
      maximumAgeSeconds: observation.maximumAgeSeconds,
      providerValidUntil: observation.providerValidUntil,
      internalValidUntil: observation.internalValidUntil,
      effectiveValidUntil: observation.validUntil,
      metadata: observation.metadata,
    })
  })
  const calculated = calculateNzdValuation({ sourceAsset, externalAmount: input.sourceAmount,
    rateObservations: input.rateObservations })
  const completedAt = normalizeIsoTimestamp(dependencies.completedAt, 'Valuation completion timestamp')
  if (completedAt < valuedAt) throw new Error('Valuation completion cannot precede its request')
  const evidence = {
    sourceAsset,
    sourceAmount: calculated.externalAmount,
    valuedAt,
    provider,
    rateSelectionPolicyVersion: NZD_RATE_SELECTION_POLICY,
    validityPolicyVersion,
    calculationPolicyVersion: NZD_VALUATION_CALCULATION_POLICY,
    roundingPolicyVersion: calculated.roundingPolicy,
    grossNzdAmount: calculated.grossNzdAmount,
    finalNzdAmount: calculated.finalNzdAmount,
    finalNzdMinorUnits: calculated.finalNzdMinorUnits,
    legs: Object.freeze(legs),
  } as const
  return Object.freeze({
    id: dependencies.id,
    completionKey,
    evidenceFingerprint: evidenceFingerprint(evidence),
    ...evidence,
    completedAt,
    createdAt: completedAt,
  })
}

export class CompleteNzdValuationService {
  constructor(
    private readonly pool: Pool,
    private readonly repository: CompletedNzdValuationRepository,
    private readonly clock: () => Date = () => new Date(),
    private readonly createId: () => string = randomUUID,
  ) {}

  async execute(input: CompleteNzdValuationInput): Promise<StoreCompletedNzdValuationResult> {
    const valuation = buildCompletedNzdValuation(input,
      { completedAt: this.clock(), id: this.createId() })
    return withTransaction(this.pool, (client) => this.repository.store(valuation, client))
  }
}

import type { QueryExecutor } from '../../shared/db/transaction.js'
import type {
  NinesEnvironment,
  NinesIssuanceAuthorization,
} from '../domain/NinesIssuanceAuthorization.js'

export interface NinesIssuanceCandidate {
  readonly workflowId: string
  readonly workflowVersion: number
  readonly leaseToken: string
  readonly fundingIntentId: string
  readonly playerId: string
  readonly confirmationEventId: string
  readonly fundingRequestHash: string
  readonly confirmationEventPayloadHash: string
  readonly fundingProvider: string
  readonly fundingProviderReference: string
  readonly fundingStatus: string
  readonly economicProcessingMode: string
  readonly confirmationProcessingStatus: string
  readonly confirmationAcceptedAt: string | null
  readonly completedValuationId: string
  readonly valuationCompletionKey: string
  readonly valuationEvidenceFingerprint: string
  readonly valuedAt: string
  readonly finalNzdAmount: string
  readonly finalNzdMinorUnits: string
  readonly valuationProfileVersion: string
  readonly calculationPolicyVersion: string
  readonly roundingPolicyVersion: string
  readonly issuancePolicyVersion: string
  readonly completionEnvironment: NinesEnvironment
  readonly completedAt: string
  readonly reconciliationCount: number
}

export interface StoreNinesIssuanceAuthorizationResult {
  readonly authorization: NinesIssuanceAuthorization
  readonly inserted: boolean
}

export interface NinesIssuanceAuthorizationRepository {
  claimNext(input: { leaseToken: string; now: string; leaseExpiresAt: string },
    executor: QueryExecutor): Promise<NinesIssuanceCandidate | null>
  store(authorization: NinesIssuanceAuthorization,
    executor: QueryExecutor): Promise<StoreNinesIssuanceAuthorizationResult>
  findById(id: string, executor: QueryExecutor): Promise<NinesIssuanceAuthorization | null>
  finishClaim(input: {
    workflowId: string
    leaseToken: string
    expectedVersion: number
    state: 'valuation_completed' | 'issuance_pending' | 'reconciliation_required'
    now: string
    errorCode: string | null
  }, executor: QueryExecutor): Promise<void>
}

export class NinesIssuanceAuthorizationIdentityConflictError extends Error {
  constructor() {
    super('NINES issuance authorization identity was reused with different evidence')
    this.name = 'NinesIssuanceAuthorizationIdentityConflictError'
  }
}

export class NinesIssuanceAuthorizationLeaseLostError extends Error {
  constructor() {
    super('NINES issuance authorization workflow lease was lost')
    this.name = 'NinesIssuanceAuthorizationLeaseLostError'
  }
}

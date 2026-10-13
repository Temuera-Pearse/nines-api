import type { QueryExecutor } from '../../shared/db/transaction.js'
import type {
  FundingValuationClaim,
  FundingValuationWorkflow,
  FundingValuationWorkflowState,
} from '../domain/FundingValuationWorkflow.js'

export interface StoreFundingValuationWorkflowResult {
  readonly workflow: FundingValuationWorkflow
  readonly inserted: boolean
}

export interface FundingValuationWorkflowRepository {
  store(workflow: FundingValuationWorkflow,
    executor: QueryExecutor): Promise<StoreFundingValuationWorkflowResult>
  findByFundingIntentId(fundingIntentId: string,
    executor: QueryExecutor): Promise<FundingValuationWorkflow | null>
  claimNext(input: {
    leaseToken: string
    now: string
    leaseExpiresAt: string
  }, executor: QueryExecutor): Promise<FundingValuationClaim | null>
  finishClaim(input: {
    workflowId: string
    leaseToken: string
    expectedVersion: number
    state: Extract<FundingValuationWorkflowState,
      'valuation_retryable_failure' | 'valuation_unavailable' |
      'valuation_completed' | 'reconciliation_required'>
    now: string
    nextAttemptAt: string | null
    errorCode: string | null
  }, executor: QueryExecutor): Promise<FundingValuationWorkflow>
  storeCompletionLink(input: FundingValuationCompletionLink,
    executor: QueryExecutor): Promise<{ readonly inserted: boolean }>
}

export interface FundingValuationCompletionLink {
  readonly workflowId: string
  readonly completedValuationId: string
  readonly fundingIntentId: string
  readonly playerId: string
  readonly confirmationEventId: string
  readonly sourceAsset: string
  readonly sourceAmount: string
  readonly valuedAt: string
  readonly profileVersion: string
  readonly environment: 'development' | 'test' | 'production'
  readonly createdAt: string
}

export class FundingValuationWorkflowIdentityConflictError extends Error {
  constructor() {
    super('Funding valuation workflow identity was reused with different evidence')
    this.name = 'FundingValuationWorkflowIdentityConflictError'
  }
}

export class FundingValuationWorkflowLeaseLostError extends Error {
  constructor() {
    super('Funding valuation workflow lease is no longer owned by this worker')
    this.name = 'FundingValuationWorkflowLeaseLostError'
  }
}

export class FundingValuationCompletionIdentityConflictError extends Error {
  constructor() {
    super('Funding valuation completion link was reused with different evidence')
    this.name = 'FundingValuationCompletionIdentityConflictError'
  }
}

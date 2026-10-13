import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import type { FundingValuationClaim } from '../../crypto/domain/FundingValuationWorkflow.js'
import {
  FundingValuationCompletionIdentityConflictError,
  FundingValuationWorkflowLeaseLostError,
  type FundingValuationWorkflowRepository,
} from '../../crypto/infrastructure/FundingValuationWorkflowRepository.js'
import { withTransaction } from '../../shared/db/transaction.js'
import type { AppLogger } from '../../shared/observability/logger.js'
import { buildCompletedNzdValuation } from './CompleteNzdValuationService.js'
import { ValuationRateLookupService } from './ValuationRateLookupService.js'
import {
  CompletedValuationIdentityConflictError,
  type CompletedNzdValuationRepository,
} from '../infrastructure/CompletedNzdValuationRepository.js'
import type { ValuationRateObservationRepository } from '../infrastructure/ValuationRateObservationRepository.js'

export type FundingValuationProcessingResult =
  | { readonly status: 'no_work' }
  | { readonly status: 'completed'; readonly workflowId: string; readonly valuationId: string;
      readonly inserted: boolean }
  | { readonly status: 'unavailable'; readonly workflowId: string }
  | { readonly status: 'retryable_failure'; readonly workflowId: string; readonly errorCode: string }
  | { readonly status: 'reconciliation_required'; readonly workflowId: string;
      readonly errorCode: string }
  | { readonly status: 'lease_lost'; readonly workflowId: string }

const DEFAULT_LEASE_MS = 60_000
const DEFAULT_RETRY_DELAY_MS = 5_000

function isTransientDatabaseError(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code ?? '') : ''
  return code.startsWith('08') || code.startsWith('40') || code === '55P03' ||
    code === '57014' || code === '57P01' || code.startsWith('53')
}

function completionKey(environment: 'development' | 'test' | 'production',
  fundingIntentId: string): string {
  return `funding-nzd-valuation:v1:${environment}:${fundingIntentId}`
}

export class ProcessFundingValuationWorkflowService {
  constructor(
    private readonly pool: Pool,
    private readonly workflows: FundingValuationWorkflowRepository,
    private readonly observations: ValuationRateObservationRepository,
    private readonly completions: CompletedNzdValuationRepository,
    private readonly environment: 'development' | 'test' | 'production',
    private readonly logger: AppLogger,
    private readonly clock: () => Date = () => new Date(),
    private readonly createId: () => string = randomUUID,
    private readonly leaseMs = DEFAULT_LEASE_MS,
    private readonly retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  ) {}

  async executeOne(): Promise<FundingValuationProcessingResult> {
    const claimedAt = this.clock()
    const leaseToken = randomUUID()
    const claim = await withTransaction(this.pool, (client) => this.workflows.claimNext({
      leaseToken,
      now: claimedAt.toISOString(),
      leaseExpiresAt: new Date(claimedAt.getTime() + this.leaseMs).toISOString(),
    }, client))
    if (!claim) return { status: 'no_work' }

    try {
      const observations = []
      const lookup = new ValuationRateLookupService(this.pool, this.observations,
        this.logger, this.clock)
      for (const pair of claim.workflow.profile.route) {
        const result = await lookup.find({
          provider: claim.workflow.profile.valuationProvider,
          policyVersion: claim.workflow.profile.validityPolicyVersion,
          baseAsset: pair.baseAsset,
          quoteCurrency: pair.quoteCurrency,
          at: claim.workflow.valuedAt,
          maximumAgeSeconds: claim.workflow.profile.maximumRateAgeSeconds,
        })
        if (result.status !== 'valid') return this.markUnavailable(claim)
        observations.push(result.observation)
      }

      const completedAt = this.clock()
      const valuation = buildCompletedNzdValuation({
        completionKey: completionKey(this.environment, claim.workflow.fundingIntentId),
        sourceAsset: claim.sourceAsset,
        sourceAmount: claim.sourceAmount,
        valuedAt: claim.workflow.valuedAt,
        provider: claim.workflow.profile.valuationProvider,
        validityPolicyVersion: claim.workflow.profile.validityPolicyVersion,
        rateObservations: observations,
      }, { completedAt, id: this.createId() })

      return await withTransaction(this.pool, async (client) => {
        const stored = await this.completions.store(valuation, client)
        await this.workflows.storeCompletionLink({
          workflowId: claim.workflow.id,
          completedValuationId: stored.valuation.id,
          fundingIntentId: claim.workflow.fundingIntentId,
          playerId: claim.workflow.playerId,
          confirmationEventId: claim.workflow.confirmationEventRecordId,
          sourceAsset: claim.sourceAsset,
          sourceAmount: claim.sourceAmount,
          valuedAt: claim.workflow.valuedAt,
          profileVersion: claim.workflow.profile.profileVersion,
          environment: this.environment,
          createdAt: stored.valuation.completedAt,
        }, client)
        await this.workflows.finishClaim({
          workflowId: claim.workflow.id,
          leaseToken: claim.workflow.leaseToken!,
          expectedVersion: claim.workflow.version,
          state: 'valuation_completed',
          now: completedAt.toISOString(),
          nextAttemptAt: null,
          errorCode: null,
        }, client)
        return { status: 'completed', workflowId: claim.workflow.id,
          valuationId: stored.valuation.id, inserted: stored.inserted } as const
      })
    } catch (error) {
      if (error instanceof FundingValuationWorkflowLeaseLostError) {
        return { status: 'lease_lost', workflowId: claim.workflow.id }
      }
      if (error instanceof CompletedValuationIdentityConflictError ||
          error instanceof FundingValuationCompletionIdentityConflictError ||
          !isTransientDatabaseError(error)) {
        return this.markReconciliation(claim, 'VALUATION_EVIDENCE_CONFLICT', error)
      }
      return this.markRetryable(claim, 'VALUATION_TRANSIENT_FAILURE', error)
    }
  }

  private async markUnavailable(claim: FundingValuationClaim):
  Promise<FundingValuationProcessingResult> {
    const now = this.clock().toISOString()
    try {
      await withTransaction(this.pool, (client) => this.workflows.finishClaim({
        workflowId: claim.workflow.id,
        leaseToken: claim.workflow.leaseToken!,
        expectedVersion: claim.workflow.version,
        state: 'valuation_unavailable',
        now,
        nextAttemptAt: null,
        errorCode: 'VALUATION_HISTORICAL_RATE_UNAVAILABLE',
      }, client))
      return { status: 'unavailable', workflowId: claim.workflow.id }
    } catch (error) {
      if (error instanceof FundingValuationWorkflowLeaseLostError) {
        return { status: 'lease_lost', workflowId: claim.workflow.id }
      }
      throw error
    }
  }

  private async markRetryable(claim: FundingValuationClaim, errorCode: string,
    error: unknown): Promise<FundingValuationProcessingResult> {
    const now = this.clock()
    this.logger.warn({ event: 'funding_valuation_retryable_failure',
      workflowId: claim.workflow.id, errorCode, err: error })
    try {
      await withTransaction(this.pool, (client) => this.workflows.finishClaim({
        workflowId: claim.workflow.id,
        leaseToken: claim.workflow.leaseToken!,
        expectedVersion: claim.workflow.version,
        state: 'valuation_retryable_failure',
        now: now.toISOString(),
        nextAttemptAt: new Date(now.getTime() + this.retryDelayMs).toISOString(),
        errorCode,
      }, client))
      return { status: 'retryable_failure', workflowId: claim.workflow.id, errorCode }
    } catch (finishError) {
      if (finishError instanceof FundingValuationWorkflowLeaseLostError) {
        return { status: 'lease_lost', workflowId: claim.workflow.id }
      }
      throw finishError
    }
  }

  private async markReconciliation(claim: FundingValuationClaim, errorCode: string,
    error: unknown): Promise<FundingValuationProcessingResult> {
    this.logger.error({ event: 'funding_valuation_reconciliation_required',
      workflowId: claim.workflow.id, errorCode, err: error })
    try {
      await withTransaction(this.pool, (client) => this.workflows.finishClaim({
        workflowId: claim.workflow.id,
        leaseToken: claim.workflow.leaseToken!,
        expectedVersion: claim.workflow.version,
        state: 'reconciliation_required',
        now: this.clock().toISOString(),
        nextAttemptAt: null,
        errorCode,
      }, client))
      return { status: 'reconciliation_required', workflowId: claim.workflow.id, errorCode }
    } catch (finishError) {
      if (finishError instanceof FundingValuationWorkflowLeaseLostError) {
        return { status: 'lease_lost', workflowId: claim.workflow.id }
      }
      throw finishError
    }
  }
}

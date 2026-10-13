import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { withTransaction } from '../../shared/db/transaction.js'
import type { AppLogger } from '../../shared/observability/logger.js'
import {
  buildNinesIssuanceAuthorization,
  NinesIssuancePolicyError,
  type NinesEnvironment,
} from '../domain/NinesIssuanceAuthorization.js'
import {
  NinesIssuanceAuthorizationIdentityConflictError,
  NinesIssuanceAuthorizationLeaseLostError,
  type NinesIssuanceAuthorizationRepository,
  type NinesIssuanceCandidate,
} from '../infrastructure/NinesIssuanceAuthorizationRepository.js'

export type AuthorizeNinesIssuanceResult =
  | { readonly status: 'no_work' }
  | { readonly status: 'authorized'; readonly workflowId: string;
      readonly authorizationId: string; readonly inserted: boolean }
  | { readonly status: 'retryable_failure'; readonly workflowId: string;
      readonly errorCode: string }
  | { readonly status: 'reconciliation_required'; readonly workflowId: string;
      readonly errorCode: string }
  | { readonly status: 'lease_lost'; readonly workflowId: string }

const DEFAULT_LEASE_MS = 60_000

function isTransientDatabaseError(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code ?? '') : ''
  return code.startsWith('08') || code.startsWith('40') || code === '55P03' ||
    code === '57014' || code === '57P01' || code.startsWith('53')
}

export class AuthorizeNinesIssuanceService {
  constructor(
    private readonly pool: Pool,
    private readonly repository: NinesIssuanceAuthorizationRepository,
    private readonly environment: NinesEnvironment,
    private readonly logger: AppLogger,
    private readonly clock: () => Date = () => new Date(),
    private readonly leaseMs = DEFAULT_LEASE_MS,
  ) {}

  async executeOne(): Promise<AuthorizeNinesIssuanceResult> {
    const claimedAt = this.clock()
    const claim = await withTransaction(this.pool, (client) => this.repository.claimNext({
      leaseToken: randomUUID(),
      now: claimedAt.toISOString(),
      leaseExpiresAt: new Date(claimedAt.getTime() + this.leaseMs).toISOString(),
    }, client))
    if (!claim) return { status: 'no_work' }

    try {
      const preconditionError = this.preconditionError(claim)
      if (preconditionError) return this.markReconciliation(claim, preconditionError)
      const authorizedAt = this.clock()
      if (authorizedAt.toISOString() < claim.completedAt) {
        return this.markReconciliation(claim, 'ISSUANCE_TIMESTAMP_INVALID')
      }
      const authorization = buildNinesIssuanceAuthorization({
        environment: this.environment,
        workflowId: claim.workflowId,
        fundingIntentId: claim.fundingIntentId,
        playerId: claim.playerId,
        confirmationEventId: claim.confirmationEventId,
        fundingRequestHash: claim.fundingRequestHash,
        confirmationEventPayloadHash: claim.confirmationEventPayloadHash,
        fundingProvider: claim.fundingProvider,
        fundingProviderReference: claim.fundingProviderReference,
        completedValuationId: claim.completedValuationId,
        valuationCompletionKey: claim.valuationCompletionKey,
        valuationEvidenceFingerprint: claim.valuationEvidenceFingerprint,
        valuedAt: claim.valuedAt,
        finalNzdAmount: claim.finalNzdAmount,
        finalNzdMinorUnits: claim.finalNzdMinorUnits,
        valuationProfileVersion: claim.valuationProfileVersion,
        calculationPolicyVersion: claim.calculationPolicyVersion,
        roundingPolicyVersion: claim.roundingPolicyVersion,
        issuancePolicyVersion: claim.issuancePolicyVersion,
        authorizedAt,
        correlationId: `nines-issuance-authorization-${randomUUID()}`,
      })
      return await withTransaction(this.pool, async (client) => {
        const stored = await this.repository.store(authorization, client)
        await this.repository.finishClaim({
          workflowId: claim.workflowId,
          leaseToken: claim.leaseToken,
          expectedVersion: claim.workflowVersion,
          state: 'issuance_pending',
          now: authorizedAt.toISOString(),
          errorCode: null,
        }, client)
        return { status: 'authorized', workflowId: claim.workflowId,
          authorizationId: stored.authorization.id, inserted: stored.inserted } as const
      })
    } catch (error) {
      if (error instanceof NinesIssuanceAuthorizationLeaseLostError) {
        return { status: 'lease_lost', workflowId: claim.workflowId }
      }
      if (error instanceof NinesIssuancePolicyError) {
        return this.markReconciliation(claim, error.code, error)
      }
      if (error instanceof NinesIssuanceAuthorizationIdentityConflictError ||
          !isTransientDatabaseError(error)) {
        return this.markReconciliation(claim, 'ISSUANCE_EVIDENCE_CONFLICT', error)
      }
      return this.markRetryable(claim, 'ISSUANCE_TRANSIENT_FAILURE', error)
    }
  }

  private preconditionError(claim: NinesIssuanceCandidate): string | null {
    if (claim.completionEnvironment !== this.environment) return 'ISSUANCE_ENVIRONMENT_MISMATCH'
    if (claim.fundingStatus !== 'confirmed' ||
        claim.economicProcessingMode !== 'nzd_valuation_v1' ||
        claim.confirmationProcessingStatus !== 'processed' ||
        claim.confirmationAcceptedAt !== claim.valuedAt) {
      return 'ISSUANCE_FUNDING_EVIDENCE_MISMATCH'
    }
    if (claim.reconciliationCount > 0) return 'ISSUANCE_RECONCILIATION_BLOCKED'
    return null
  }

  private async markRetryable(claim: NinesIssuanceCandidate, errorCode: string,
    error: unknown): Promise<AuthorizeNinesIssuanceResult> {
    this.logger.warn({ event: 'nines_issuance_authorization_retryable_failure',
      workflowId: claim.workflowId, errorCode, err: error })
    try {
      await withTransaction(this.pool, (client) => this.repository.finishClaim({
        workflowId: claim.workflowId,
        leaseToken: claim.leaseToken,
        expectedVersion: claim.workflowVersion,
        state: 'valuation_completed',
        now: this.clock().toISOString(),
        errorCode,
      }, client))
      return { status: 'retryable_failure', workflowId: claim.workflowId, errorCode }
    } catch (finishError) {
      if (finishError instanceof NinesIssuanceAuthorizationLeaseLostError) {
        return { status: 'lease_lost', workflowId: claim.workflowId }
      }
      throw finishError
    }
  }

  private async markReconciliation(claim: NinesIssuanceCandidate, errorCode: string,
    error?: unknown): Promise<AuthorizeNinesIssuanceResult> {
    this.logger.error({ event: 'nines_issuance_authorization_reconciliation_required',
      workflowId: claim.workflowId, errorCode, err: error })
    try {
      await withTransaction(this.pool, (client) => this.repository.finishClaim({
        workflowId: claim.workflowId,
        leaseToken: claim.leaseToken,
        expectedVersion: claim.workflowVersion,
        state: 'reconciliation_required',
        now: this.clock().toISOString(),
        errorCode,
      }, client))
      return { status: 'reconciliation_required', workflowId: claim.workflowId, errorCode }
    } catch (finishError) {
      if (finishError instanceof NinesIssuanceAuthorizationLeaseLostError) {
        return { status: 'lease_lost', workflowId: claim.workflowId }
      }
      throw finishError
    }
  }
}

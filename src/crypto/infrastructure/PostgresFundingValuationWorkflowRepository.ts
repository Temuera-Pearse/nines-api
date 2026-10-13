import type { QueryResultRow } from 'pg'
import type { QueryExecutor } from '../../shared/db/transaction.js'
import type {
  FundingValuationClaim,
  FundingValuationProfileSnapshot,
  FundingValuationRoutePair,
  FundingValuationWorkflow,
  FundingValuationWorkflowState,
} from '../domain/FundingValuationWorkflow.js'
import {
  FundingValuationCompletionIdentityConflictError,
  FundingValuationWorkflowIdentityConflictError,
  FundingValuationWorkflowLeaseLostError,
  type FundingValuationCompletionLink,
  type FundingValuationWorkflowRepository,
  type StoreFundingValuationWorkflowResult,
} from './FundingValuationWorkflowRepository.js'

interface WorkflowRow extends QueryResultRow {
  id: string
  funding_intent_id: string
  player_id: string
  confirmation_event_id: string
  valued_at: Date
  state: FundingValuationWorkflowState
  profile_version: FundingValuationProfileSnapshot['profileVersion']
  valuation_provider: string
  rate_selection_policy_version: FundingValuationProfileSnapshot['rateSelectionPolicyVersion']
  validity_policy_version: FundingValuationProfileSnapshot['validityPolicyVersion']
  maximum_rate_age_seconds: number
  calculation_policy_version: FundingValuationProfileSnapshot['calculationPolicyVersion']
  rounding_policy_version: FundingValuationProfileSnapshot['roundingPolicyVersion']
  output_currency: FundingValuationProfileSnapshot['outputCurrency']
  output_scale: FundingValuationProfileSnapshot['outputScale']
  future_issuance_policy_version: FundingValuationProfileSnapshot['futureIssuancePolicyVersion']
  version: number
  attempt_count: number
  lease_token: string | null
  lease_expires_at: Date | null
  next_attempt_at: Date | null
  last_error_code: string | null
  created_at: Date
  updated_at: Date
}

interface RouteRow extends QueryResultRow {
  position: number
  base_asset: string
  quote_currency: string
}

const COLUMNS = `id, funding_intent_id, player_id, confirmation_event_id, valued_at,
  state, profile_version, valuation_provider, rate_selection_policy_version,
  validity_policy_version, maximum_rate_age_seconds, calculation_policy_version,
  rounding_policy_version, output_currency, output_scale,
  future_issuance_policy_version, version, attempt_count, lease_token,
  lease_expires_at, next_attempt_at, last_error_code, created_at, updated_at`

async function mapWorkflow(row: WorkflowRow, executor: QueryExecutor): Promise<FundingValuationWorkflow> {
  const routeResult = await executor.query<RouteRow>(
    `SELECT position, base_asset, quote_currency
     FROM funding_valuation_workflow_route_pairs
     WHERE workflow_id = $1 ORDER BY position`, [row.id])
  const route: readonly FundingValuationRoutePair[] = Object.freeze(routeResult.rows.map((pair) =>
    Object.freeze({ position: pair.position, baseAsset: pair.base_asset,
      quoteCurrency: pair.quote_currency })))
  return Object.freeze({
    id: row.id,
    fundingIntentId: row.funding_intent_id,
    playerId: row.player_id,
    confirmationEventRecordId: row.confirmation_event_id,
    valuedAt: row.valued_at.toISOString(),
    state: row.state,
    profile: Object.freeze({
      profileVersion: row.profile_version,
      valuationProvider: row.valuation_provider,
      route,
      rateSelectionPolicyVersion: row.rate_selection_policy_version,
      validityPolicyVersion: row.validity_policy_version,
      maximumRateAgeSeconds: row.maximum_rate_age_seconds,
      calculationPolicyVersion: row.calculation_policy_version,
      roundingPolicyVersion: row.rounding_policy_version,
      outputCurrency: row.output_currency,
      outputScale: row.output_scale,
      futureIssuancePolicyVersion: row.future_issuance_policy_version,
    }),
    version: row.version,
    attemptCount: row.attempt_count,
    leaseToken: row.lease_token,
    leaseExpiresAt: row.lease_expires_at?.toISOString() ?? null,
    nextAttemptAt: row.next_attempt_at?.toISOString() ?? null,
    lastErrorCode: row.last_error_code,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  })
}

function sameEvidence(left: FundingValuationWorkflow, right: FundingValuationWorkflow): boolean {
  const { id: _leftId, ...leftEvidence } = left
  const { id: _rightId, ...rightEvidence } = right
  return JSON.stringify(leftEvidence) === JSON.stringify(rightEvidence)
}

export class PostgresFundingValuationWorkflowRepository
implements FundingValuationWorkflowRepository {
  async store(workflow: FundingValuationWorkflow,
    executor: QueryExecutor): Promise<StoreFundingValuationWorkflowResult> {
    const { profile } = workflow
    const result = await executor.query<WorkflowRow>(
      `INSERT INTO funding_valuation_workflows
        (${COLUMNS})
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)
       ON CONFLICT (funding_intent_id) DO NOTHING
       RETURNING ${COLUMNS}`,
      [workflow.id, workflow.fundingIntentId, workflow.playerId,
        workflow.confirmationEventRecordId, workflow.valuedAt, workflow.state,
        profile.profileVersion, profile.valuationProvider,
        profile.rateSelectionPolicyVersion, profile.validityPolicyVersion,
        profile.maximumRateAgeSeconds, profile.calculationPolicyVersion,
        profile.roundingPolicyVersion, profile.outputCurrency, profile.outputScale,
        profile.futureIssuancePolicyVersion, workflow.version, workflow.attemptCount,
        workflow.leaseToken, workflow.leaseExpiresAt, workflow.nextAttemptAt,
        workflow.lastErrorCode, workflow.createdAt, workflow.updatedAt],
    )
    if (result.rows[0]) {
      for (const pair of profile.route) {
        await executor.query(
          `INSERT INTO funding_valuation_workflow_route_pairs
             (workflow_id, position, base_asset, quote_currency)
           VALUES ($1,$2,$3,$4)`,
          [workflow.id, pair.position, pair.baseAsset, pair.quoteCurrency])
      }
      return { workflow: await mapWorkflow(result.rows[0], executor), inserted: true }
    }
    const existing = await this.findByFundingIntentId(workflow.fundingIntentId, executor)
    if (!existing) throw new Error('Funding valuation workflow conflict could not be resolved')
    if (!sameEvidence(existing, workflow)) throw new FundingValuationWorkflowIdentityConflictError()
    return { workflow: existing, inserted: false }
  }

  async findByFundingIntentId(fundingIntentId: string,
    executor: QueryExecutor): Promise<FundingValuationWorkflow | null> {
    const result = await executor.query<WorkflowRow>(
      `SELECT ${COLUMNS} FROM funding_valuation_workflows WHERE funding_intent_id = $1`,
      [fundingIntentId])
    return result.rows[0] ? mapWorkflow(result.rows[0], executor) : null
  }

  async claimNext(input: { leaseToken: string; now: string; leaseExpiresAt: string },
    executor: QueryExecutor): Promise<FundingValuationClaim | null> {
    const result = await executor.query<WorkflowRow>(
      `WITH candidate AS (
         SELECT id FROM funding_valuation_workflows
         WHERE state IN ('valuation_pending','valuation_retryable_failure')
           AND COALESCE(next_attempt_at, '-infinity'::timestamptz) <= $2
           AND (lease_token IS NULL OR lease_expires_at <= $2)
         ORDER BY created_at, id
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       UPDATE funding_valuation_workflows AS workflow
       SET lease_token=$1, lease_expires_at=$3,
           attempt_count=workflow.attempt_count+1,
           version=workflow.version+1, updated_at=$2
       FROM candidate
       WHERE workflow.id=candidate.id
       RETURNING workflow.*`,
      [input.leaseToken, input.now, input.leaseExpiresAt])
    if (!result.rows[0]) return null
    const workflow = await mapWorkflow(result.rows[0], executor)
    const funding = await executor.query<QueryResultRow & {
      asset: string
      requested_amount: string
    }>('SELECT asset, requested_amount FROM crypto_funding_intents WHERE id=$1',
    [workflow.fundingIntentId])
    if (!funding.rows[0]) throw new Error('Claimed funding valuation workflow has no funding intent')
    return Object.freeze({ workflow, sourceAsset: funding.rows[0].asset,
      sourceAmount: funding.rows[0].requested_amount })
  }

  async finishClaim(input: {
    workflowId: string
    leaseToken: string
    expectedVersion: number
    state: 'valuation_retryable_failure' | 'valuation_unavailable' |
      'valuation_completed' | 'reconciliation_required'
    now: string
    nextAttemptAt: string | null
    errorCode: string | null
  }, executor: QueryExecutor): Promise<FundingValuationWorkflow> {
    const result = await executor.query<WorkflowRow>(
      `UPDATE funding_valuation_workflows
       SET state=$4, lease_token=NULL, lease_expires_at=NULL, next_attempt_at=$6,
           last_error_code=$7, version=version+1, updated_at=$5
       WHERE id=$1 AND lease_token=$2 AND version=$3
         AND state IN ('valuation_pending','valuation_retryable_failure')
       RETURNING ${COLUMNS}`,
      [input.workflowId, input.leaseToken, input.expectedVersion, input.state,
        input.now, input.nextAttemptAt, input.errorCode])
    if (!result.rows[0]) throw new FundingValuationWorkflowLeaseLostError()
    return mapWorkflow(result.rows[0], executor)
  }

  async storeCompletionLink(input: FundingValuationCompletionLink,
    executor: QueryExecutor): Promise<{ readonly inserted: boolean }> {
    const inserted = await executor.query(
      `INSERT INTO funding_nzd_valuation_completions
        (workflow_id,completed_valuation_id,funding_intent_id,player_id,
         confirmation_event_id,source_asset,source_amount,valued_at,profile_version,
         environment,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (workflow_id) DO NOTHING
       RETURNING workflow_id`,
      [input.workflowId, input.completedValuationId, input.fundingIntentId,
        input.playerId, input.confirmationEventId, input.sourceAsset,
        input.sourceAmount, input.valuedAt, input.profileVersion,
        input.environment, input.createdAt])
    if (inserted.rowCount) return { inserted: true }
    const existing = await executor.query<QueryResultRow & {
      completed_valuation_id: string
      funding_intent_id: string
      player_id: string
      confirmation_event_id: string
      source_asset: string
      source_amount: string
      valued_at: Date
      profile_version: string
      environment: string
      created_at: Date
    }>(`SELECT completed_valuation_id,funding_intent_id,player_id,confirmation_event_id,
              source_asset,source_amount,valued_at,profile_version,environment,created_at
       FROM funding_nzd_valuation_completions WHERE workflow_id=$1`, [input.workflowId])
    const row = existing.rows[0]
    if (!row || row.completed_valuation_id !== input.completedValuationId ||
        row.funding_intent_id !== input.fundingIntentId || row.player_id !== input.playerId ||
        row.confirmation_event_id !== input.confirmationEventId ||
        row.source_asset !== input.sourceAsset || row.source_amount !== input.sourceAmount ||
        row.valued_at.toISOString() !== input.valuedAt ||
        row.profile_version !== input.profileVersion || row.environment !== input.environment ||
        row.created_at.toISOString() !== input.createdAt) {
      throw new FundingValuationCompletionIdentityConflictError()
    }
    return { inserted: false }
  }
}

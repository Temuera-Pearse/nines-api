import type { QueryResultRow } from 'pg'
import type { QueryExecutor } from '../../shared/db/transaction.js'
import type {
  NinesIssuanceAuthorization,
  NinesIssuanceAuthorizationV1,
} from '../domain/NinesIssuanceAuthorization.js'
import {
  NinesIssuanceAuthorizationIdentityConflictError,
  NinesIssuanceAuthorizationLeaseLostError,
  type NinesIssuanceAuthorizationRepository,
  type NinesIssuanceCandidate,
  type StoreNinesIssuanceAuthorizationResult,
} from './NinesIssuanceAuthorizationRepository.js'

interface CandidateRow extends QueryResultRow {
  workflow_id: string
  workflow_version: number
  lease_token: string
  funding_intent_id: string
  player_id: string
  confirmation_event_id: string
  funding_request_hash: string
  confirmation_event_payload_hash: string
  funding_provider: string
  funding_provider_reference: string
  funding_status: string
  economic_processing_mode: string
  confirmation_processing_status: string
  confirmation_accepted_at: Date | null
  completed_valuation_id: string
  valuation_completion_key: string
  valuation_evidence_fingerprint: string
  valued_at: Date
  final_nzd_amount: string
  final_nzd_minor_units: string
  valuation_profile_version: string
  calculation_policy_version: string
  rounding_policy_version: string
  issuance_policy_version: string
  completion_environment: NinesIssuanceCandidate['completionEnvironment']
  completed_at: Date
  reconciliation_count: number
}

interface AuthorizationRow extends QueryResultRow {
  id: string
  authorization_identity: string
  funding_intent_id: string
  workflow_id: string
  completed_valuation_id: string
  evidence_fingerprint: string
  payload: NinesIssuanceAuthorizationV1
  payload_hash: string
  created_at: Date
}

function mapAuthorization(row: AuthorizationRow): NinesIssuanceAuthorization {
  return Object.freeze({
    id: row.id,
    authorizationIdentity: row.authorization_identity,
    fundingIntentId: row.funding_intent_id,
    workflowId: row.workflow_id,
    completedValuationId: row.completed_valuation_id,
    evidenceFingerprint: row.evidence_fingerprint,
    payload: Object.freeze({ ...row.payload }),
    payloadHash: row.payload_hash,
    createdAt: row.created_at.toISOString(),
  })
}

export class PostgresNinesIssuanceAuthorizationRepository
implements NinesIssuanceAuthorizationRepository {
  async claimNext(input: { leaseToken: string; now: string; leaseExpiresAt: string },
    executor: QueryExecutor): Promise<NinesIssuanceCandidate | null> {
    const claimed = await executor.query<QueryResultRow & { id: string }>(
      `WITH candidate AS (
         SELECT workflow.id
         FROM funding_valuation_workflows AS workflow
         WHERE workflow.state='valuation_completed'
           AND (workflow.lease_token IS NULL OR workflow.lease_expires_at <= $2)
           AND NOT EXISTS (
             SELECT 1 FROM nines_issuance_authorizations AS issuance_evidence
             WHERE issuance_evidence.workflow_id=workflow.id
           )
         ORDER BY workflow.updated_at,workflow.id
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       UPDATE funding_valuation_workflows AS workflow
       SET lease_token=$1,lease_expires_at=$3,
           attempt_count=workflow.attempt_count+1,
           version=workflow.version+1,updated_at=$2
       FROM candidate
       WHERE workflow.id=candidate.id
       RETURNING workflow.id`,
      [input.leaseToken, input.now, input.leaseExpiresAt])
    if (!claimed.rows[0]) return null
    const result = await executor.query<CandidateRow>(
      `SELECT workflow.id AS workflow_id,workflow.version AS workflow_version,
         workflow.lease_token,workflow.funding_intent_id,workflow.player_id,
         workflow.confirmation_event_id,funding.request_hash AS funding_request_hash,
         confirmation.payload_hash AS confirmation_event_payload_hash,
         funding.provider AS funding_provider,
         funding.provider_reference AS funding_provider_reference,
         funding.status AS funding_status,funding.economic_processing_mode,
         confirmation.processing_status AS confirmation_processing_status,
         confirmation.accepted_at AS confirmation_accepted_at,
         valuation.id AS completed_valuation_id,
         valuation.completion_key AS valuation_completion_key,
         valuation.evidence_fingerprint AS valuation_evidence_fingerprint,
         workflow.valued_at,valuation.final_nzd_amount,
         valuation.final_nzd_minor_units::TEXT AS final_nzd_minor_units,
         workflow.profile_version AS valuation_profile_version,
         workflow.calculation_policy_version,workflow.rounding_policy_version,
         workflow.future_issuance_policy_version AS issuance_policy_version,
         link.environment AS completion_environment,valuation.completed_at,
         (SELECT COUNT(*)::INT FROM crypto_funding_reconciliations AS reconciliation
          WHERE reconciliation.funding_intent_id=funding.id) AS reconciliation_count
       FROM funding_valuation_workflows AS workflow
       JOIN funding_nzd_valuation_completions AS link ON link.workflow_id=workflow.id
       JOIN completed_nzd_valuations AS valuation ON valuation.id=link.completed_valuation_id
       JOIN crypto_funding_intents AS funding ON funding.id=workflow.funding_intent_id
       JOIN crypto_provider_events AS confirmation ON confirmation.id=workflow.confirmation_event_id
       WHERE workflow.id=$1`, [claimed.rows[0].id])
    const row = result.rows[0]
    if (!row || !row.lease_token || !row.funding_provider_reference) {
      throw new Error('Claimed issuance workflow lacks immutable completion evidence')
    }
    return Object.freeze({
      workflowId: row.workflow_id,
      workflowVersion: row.workflow_version,
      leaseToken: row.lease_token,
      fundingIntentId: row.funding_intent_id,
      playerId: row.player_id,
      confirmationEventId: row.confirmation_event_id,
      fundingRequestHash: row.funding_request_hash,
      confirmationEventPayloadHash: row.confirmation_event_payload_hash,
      fundingProvider: row.funding_provider,
      fundingProviderReference: row.funding_provider_reference,
      fundingStatus: row.funding_status,
      economicProcessingMode: row.economic_processing_mode,
      confirmationProcessingStatus: row.confirmation_processing_status,
      confirmationAcceptedAt: row.confirmation_accepted_at?.toISOString() ?? null,
      completedValuationId: row.completed_valuation_id,
      valuationCompletionKey: row.valuation_completion_key,
      valuationEvidenceFingerprint: row.valuation_evidence_fingerprint,
      valuedAt: row.valued_at.toISOString(),
      finalNzdAmount: row.final_nzd_amount,
      finalNzdMinorUnits: row.final_nzd_minor_units,
      valuationProfileVersion: row.valuation_profile_version,
      calculationPolicyVersion: row.calculation_policy_version,
      roundingPolicyVersion: row.rounding_policy_version,
      issuancePolicyVersion: row.issuance_policy_version,
      completionEnvironment: row.completion_environment,
      completedAt: row.completed_at.toISOString(),
      reconciliationCount: row.reconciliation_count,
    })
  }

  async store(authorization: NinesIssuanceAuthorization,
    executor: QueryExecutor): Promise<StoreNinesIssuanceAuthorizationResult> {
    const { payload } = authorization
    const inserted = await executor.query<AuthorizationRow>(
      `INSERT INTO nines_issuance_authorizations
        (id,authorization_identity,schema_version,event_type,issuer,audience,environment,
         workflow_id,funding_intent_id,player_id,confirmation_event_id,
         funding_evidence_identity,funding_request_hash,confirmation_event_payload_hash,
         funding_provider,funding_provider_reference,completed_valuation_id,
         valuation_completion_key,valuation_evidence_fingerprint,valued_at,
         final_nzd_amount,final_nzd_minor_units,valuation_profile_version,
         calculation_policy_version,rounding_policy_version,issuance_policy_version,
         issued_currency,issued_scale,issued_minor_units,authorized_at,correlation_id,
         causation_id,evidence_fingerprint,payload,payload_hash,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,
         $19,$20,$21,$22::NUMERIC,$23,$24,$25,$26,$27,$28,$29::NUMERIC,$30,$31,$32,
         $33,$34::JSONB,$35,$36)
       ON CONFLICT DO NOTHING
       RETURNING id,authorization_identity,funding_intent_id,workflow_id,
         completed_valuation_id,evidence_fingerprint,payload,payload_hash,created_at`,
      [authorization.id, authorization.authorizationIdentity, payload.schemaVersion,
        payload.eventType, payload.issuer, payload.audience, payload.environment,
        payload.valuation.workflowId, payload.funding.intentId, payload.playerId,
        payload.funding.confirmationEventId, payload.funding.evidenceIdentity,
        payload.funding.requestHash, payload.funding.confirmationPayloadHash,
        payload.funding.provider, payload.funding.paymentReference,
        payload.valuation.completedValuationId, payload.valuation.completionKey,
        payload.valuation.evidenceFingerprint, payload.valuation.valuedAt,
        payload.valuation.finalNzdAmount, payload.valuation.finalNzdMinorUnits,
        payload.valuation.profileVersion, payload.valuation.calculationPolicyVersion,
        payload.valuation.roundingPolicyVersion, payload.issuance.policyVersion,
        payload.issuance.currency, payload.issuance.scale, payload.issuance.minorUnits,
        payload.authorizedAt, payload.correlationId, payload.causationId,
        authorization.evidenceFingerprint, JSON.stringify(payload),
        authorization.payloadHash, authorization.createdAt])
    if (inserted.rows[0]) {
      return { authorization: mapAuthorization(inserted.rows[0]), inserted: true }
    }
    const existing = await executor.query<AuthorizationRow>(
      `SELECT id,authorization_identity,funding_intent_id,workflow_id,
         completed_valuation_id,evidence_fingerprint,payload,payload_hash,created_at
       FROM nines_issuance_authorizations
       WHERE id=$1 OR workflow_id=$2 OR funding_intent_id=$3 OR completed_valuation_id=$4
       LIMIT 1`, [authorization.id, authorization.workflowId,
        authorization.fundingIntentId, authorization.completedValuationId])
    if (!existing.rows[0] ||
        existing.rows[0].evidence_fingerprint !== authorization.evidenceFingerprint) {
      throw new NinesIssuanceAuthorizationIdentityConflictError()
    }
    return { authorization: mapAuthorization(existing.rows[0]), inserted: false }
  }

  async findById(id: string, executor: QueryExecutor):
  Promise<NinesIssuanceAuthorization | null> {
    const result = await executor.query<AuthorizationRow>(
      `SELECT id,authorization_identity,funding_intent_id,workflow_id,
         completed_valuation_id,evidence_fingerprint,payload,payload_hash,created_at
       FROM nines_issuance_authorizations WHERE id=$1`, [id])
    return result.rows[0] ? mapAuthorization(result.rows[0]) : null
  }

  async finishClaim(input: {
    workflowId: string
    leaseToken: string
    expectedVersion: number
    state: 'valuation_completed' | 'issuance_pending' | 'reconciliation_required'
    now: string
    errorCode: string | null
  }, executor: QueryExecutor): Promise<void> {
    const result = await executor.query(
      `UPDATE funding_valuation_workflows
       SET state=$4,lease_token=NULL,lease_expires_at=NULL,last_error_code=$6,
           version=version+1,updated_at=$5
       WHERE id=$1 AND lease_token=$2 AND version=$3 AND state='valuation_completed'
       RETURNING id`, [input.workflowId, input.leaseToken, input.expectedVersion,
        input.state, input.now, input.errorCode])
    if (!result.rowCount) throw new NinesIssuanceAuthorizationLeaseLostError()
  }
}

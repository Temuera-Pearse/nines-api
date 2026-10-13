import { createHash, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { PostgresAuditRepository } from '../src/audit/PostgresAuditRepository.js'
import { CreateCryptoFundingIntentService, type CryptoAssetPolicy } from '../src/crypto/application/CreateCryptoFundingIntentService.js'
import { ProcessCryptoProviderEventService } from '../src/crypto/application/ProcessCryptoProviderEventService.js'
import { TransitionCryptoFundingService } from '../src/crypto/application/TransitionCryptoFundingService.js'
import {
  createFundingValuationProfileSnapshot,
  NZD_VALUATION_FUNDING_PROCESSING_MODE,
  type FundingValuationProfileSnapshot,
} from '../src/crypto/domain/FundingValuationWorkflow.js'
import { PostgresCryptoFundingRepository } from '../src/crypto/infrastructure/PostgresCryptoFundingRepository.js'
import { PostgresFundingValuationWorkflowRepository } from '../src/crypto/infrastructure/PostgresFundingValuationWorkflowRepository.js'
import { FakeCryptoFundingProvider } from '../src/crypto/providers/FakeCryptoFundingProvider.js'
import { EvaluateEligibilityService } from '../src/eligibility/application/EvaluateEligibilityService.js'
import { PostgresEligibilityDecisionRepository } from '../src/eligibility/infrastructure/PostgresEligibilityDecisionRepository.js'
import { PostgresRestrictionRepository } from '../src/eligibility/infrastructure/PostgresRestrictionRepository.js'
import { TransitionKycStatusService } from '../src/kyc/application/TransitionKycStatusService.js'
import { PostgresKycManualReviewRepository } from '../src/kyc/infrastructure/PostgresKycManualReviewRepository.js'
import { PostgresKycProfileRepository } from '../src/kyc/infrastructure/PostgresKycProfileRepository.js'
import { PostgresKycStatusReader } from '../src/kyc/infrastructure/PostgresKycStatusReader.js'
import { PostgresKycStatusTransitionRepository } from '../src/kyc/infrastructure/PostgresKycStatusTransitionRepository.js'
import { PostgresPlayerRepository } from '../src/players/infrastructure/PostgresPlayerRepository.js'
import type { QueryExecutor } from '../src/shared/db/transaction.js'
import { withTransaction } from '../src/shared/db/transaction.js'
import { createSilentLogger } from '../src/shared/observability/logger.js'
import { AuthorizeNinesIssuanceService } from '../src/issuance/application/AuthorizeNinesIssuanceService.js'
import { NinesIssuanceDeliveryWorker } from '../src/issuance/application/NinesIssuanceDeliveryWorker.js'
import { buildNinesIssuanceAuthorization } from '../src/issuance/domain/NinesIssuanceAuthorization.js'
import {
  NinesIssuanceAuthorizationIdentityConflictError,
  type NinesIssuanceAuthorizationRepository,
  type NinesIssuanceCandidate,
} from '../src/issuance/infrastructure/NinesIssuanceAuthorizationRepository.js'
import { PostgresNinesIssuanceAuthorizationRepository } from '../src/issuance/infrastructure/PostgresNinesIssuanceAuthorizationRepository.js'
import { ProcessFundingValuationWorkflowService } from '../src/valuation/application/ProcessFundingValuationWorkflowService.js'
import { buildCompletedNzdValuation } from '../src/valuation/application/CompleteNzdValuationService.js'
import type { CompletedNzdValuation } from '../src/valuation/domain/CompletedNzdValuation.js'
import { VALUATION_RATE_POLICY_VERSION,
  type ValuationRateObservation, type ValuationRateSelection } from '../src/valuation/domain/ValuationRateObservation.js'
import { CompletedValuationIdentityConflictError,
  type CompletedNzdValuationRepository } from '../src/valuation/infrastructure/CompletedNzdValuationRepository.js'
import { PostgresCompletedNzdValuationRepository } from '../src/valuation/infrastructure/PostgresCompletedNzdValuationRepository.js'
import { PostgresValuationRateObservationRepository } from '../src/valuation/infrastructure/PostgresValuationRateObservationRepository.js'
import type { StoreValuationRateObservationResult,
  ValuationRateObservationRepository } from '../src/valuation/infrastructure/ValuationRateObservationRepository.js'
import { createTestPool, resetAndMigrateTestDatabase, truncatePhase1Tables } from './support/database.js'

const WEBHOOK_SECRET = 'stage2-integration-secret'
const fundingPolicy: CryptoAssetPolicy = { asset: 'USDC', decimals: 6,
  minimumAmount: '1', maximumAmount: '100000' }
const logger = createSilentLogger()
const audit = new PostgresAuditRepository()
const fundingRepository = new PostgresCryptoFundingRepository()
const workflowRepository = new PostgresFundingValuationWorkflowRepository()
const observationRepository = new PostgresValuationRateObservationRepository()
const completionRepository = new PostgresCompletedNzdValuationRepository()
const authorizationRepository = new PostgresNinesIssuanceAuthorizationRepository()
const playerRepository = new PostgresPlayerRepository()
const fundingProvider = new FakeCryptoFundingProvider(WEBHOOK_SECRET)

let pool: Pool
let confirmationNow = new Date('2026-09-01T12:00:00.000Z')
let workerNow = new Date('2026-09-01T13:00:00.000Z')

const directProfile = () => createFundingValuationProfileSnapshot({ provider: 'historical-rates',
  route: [{ baseAsset: 'USDC', quoteCurrency: 'NZD' }], maximumRateAgeSeconds: 900 })
const multiLegProfile = () => createFundingValuationProfileSnapshot({ provider: 'historical-rates',
  route: [{ baseAsset: 'USDC', quoteCurrency: 'USD' },
    { baseAsset: 'USD', quoteCurrency: 'NZD' }], maximumRateAgeSeconds: 900 })

function fundingTransitions() {
  return new TransitionCryptoFundingService(fundingRepository, audit, () => confirmationNow)
}

function eligibility() {
  const profiles = new PostgresKycProfileRepository()
  return new EvaluateEligibilityService(pool, new PostgresRestrictionRepository(),
    new PostgresEligibilityDecisionRepository(), audit,
    new PostgresKycStatusReader(pool, profiles, audit,
      new TransitionKycStatusService(profiles, new PostgresKycStatusTransitionRepository(),
        new PostgresKycManualReviewRepository(), audit, () => confirmationNow),
      () => confirmationNow), () => confirmationNow)
}

async function createConfirmedWorkflow(profile: FundingValuationProfileSnapshot,
  amount = '100') {
  const playerId = randomUUID()
  await pool.query(`INSERT INTO players(id,account_status) VALUES ($1,'active')`, [playerId])
  await pool.query(`INSERT INTO player_kyc_profiles
    (id,player_id,status,verified_at,expires_at) VALUES ($1,$2,'verified',$3,$4)`,
  [randomUUID(), playerId, confirmationNow,
    new Date(confirmationNow.getTime() + 24 * 60 * 60_000)])
  const create = new CreateCryptoFundingIntentService(pool, playerRepository,
    fundingRepository, fundingTransitions(), audit, eligibility(), fundingProvider,
    true, [fundingPolicy], 60 * 60_000, () => confirmationNow,
    NZD_VALUATION_FUNDING_PROCESSING_MODE, profile)
  const intent = await create.execute({ playerId, asset: 'USDC', amount,
    idempotencyKey: randomUUID() }, { actorType: 'PLAYER', actorId: 'stage2-player',
    correlationId: randomUUID() })
  const eventId = randomUUID()
  const payload = fundingProvider.buildEvent({ providerEventId: eventId,
    providerReference: intent.provider.sessionReference!, fundingIntentId: intent.id,
    playerId, status: 'confirmed', occurredAt: confirmationNow,
    asset: intent.asset, amount: intent.amount })
  const events = new ProcessCryptoProviderEventService(pool, fundingRepository,
    workflowRepository, fundingTransitions(), audit, fundingProvider, [fundingPolicy],
    5 * 60_000, profile, () => confirmationNow)
  await events.execute({ payload, signature: WEBHOOK_SECRET },
    { actorType: 'PROVIDER', actorId: 'fake', correlationId: randomUUID() })
  const workflow = await workflowRepository.findByFundingIntentId(intent.id, pool)
  if (!workflow) throw new Error('Expected confirmed funding valuation workflow')
  return { intent, workflow, playerId }
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

async function insertObservation(input: {
  provider?: string
  policyVersion?: string
  baseAsset: string
  quoteCurrency: string
  rateDecimal: string
  observedAt: Date
  receivedAt?: Date
  maximumAgeSeconds?: number
}): Promise<string> {
  const id = randomUUID()
  const provider = input.provider ?? 'historical-rates'
  const policyVersion = input.policyVersion ?? VALUATION_RATE_POLICY_VERSION
  const receivedAt = input.receivedAt ?? input.observedAt
  const maximumAgeSeconds = input.maximumAgeSeconds ?? 900
  const validUntil = new Date(input.observedAt.getTime() + maximumAgeSeconds * 1_000)
  await pool.query(`INSERT INTO valuation_rate_observations
    (id,provider,base_asset,quote_currency,rate_decimal,observed_at,received_at,
     maximum_age_seconds,provider_valid_until,internal_valid_until,valid_until,
     provider_reference,policy_version,metadata,fingerprint,created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL,$9,$9,$10,$11,'{}'::jsonb,$12,$7)`,
  [id, provider, input.baseAsset, input.quoteCurrency, input.rateDecimal,
    input.observedAt, receivedAt, maximumAgeSeconds, validUntil, `rate-${id}`,
    policyVersion, hash(id)])
  return id
}

function processor(options: {
  observations?: ValuationRateObservationRepository
  completions?: CompletedNzdValuationRepository
  leaseMs?: number
  retryDelayMs?: number
} = {}) {
  return new ProcessFundingValuationWorkflowService(pool, workflowRepository,
    options.observations ?? observationRepository,
    options.completions ?? completionRepository, 'test', logger, () => workerNow,
    randomUUID, options.leaseMs ?? 60_000, options.retryDelayMs ?? 5_000)
}

function authorizationProcessor(repository: NinesIssuanceAuthorizationRepository =
  authorizationRepository) {
  return new AuthorizeNinesIssuanceService(pool, repository, 'test', logger,
    () => workerNow, 60_000)
}

async function completeDirectValuation(amount = '100', rateDecimal = '1.2345') {
  const funding = await createConfirmedWorkflow(directProfile(), amount)
  await insertObservation({ baseAsset: 'USDC', quoteCurrency: 'NZD', rateDecimal,
    observedAt: new Date(confirmationNow.getTime() - 60_000) })
  await expect(processor().executeOne()).resolves.toMatchObject({ status: 'completed' })
  return funding
}

class ThrowAfterAuthorizationStore extends PostgresNinesIssuanceAuthorizationRepository {
  override async store(...args: Parameters<PostgresNinesIssuanceAuthorizationRepository['store']>):
  Promise<never> {
    await super.store(...args)
    throw Object.assign(new Error('authorization serialization retry'), { code: '40001' })
  }
}

class ConflictingAuthorizationStore extends PostgresNinesIssuanceAuthorizationRepository {
  override async store(): Promise<never> {
    throw new NinesIssuanceAuthorizationIdentityConflictError()
  }
}

class UnsupportedPolicyClaimRepository extends PostgresNinesIssuanceAuthorizationRepository {
  override async claimNext(...args: Parameters<PostgresNinesIssuanceAuthorizationRepository['claimNext']>) {
    const claim = await super.claimNext(...args)
    return claim ? Object.freeze({ ...claim, issuancePolicyVersion: 'unsupported-policy' }) : null
  }
}

function authorizationFromClaim(claim: NinesIssuanceCandidate,
  overrides: Partial<Parameters<typeof buildNinesIssuanceAuthorization>[0]> = {}) {
  return buildNinesIssuanceAuthorization({
    environment: 'test', workflowId: claim.workflowId,
    fundingIntentId: claim.fundingIntentId, playerId: claim.playerId,
    confirmationEventId: claim.confirmationEventId,
    fundingRequestHash: claim.fundingRequestHash,
    confirmationEventPayloadHash: claim.confirmationEventPayloadHash,
    fundingProvider: claim.fundingProvider,
    fundingProviderReference: claim.fundingProviderReference,
    completedValuationId: claim.completedValuationId,
    valuationCompletionKey: claim.valuationCompletionKey,
    valuationEvidenceFingerprint: claim.valuationEvidenceFingerprint,
    valuedAt: claim.valuedAt, finalNzdAmount: claim.finalNzdAmount,
    finalNzdMinorUnits: claim.finalNzdMinorUnits,
    valuationProfileVersion: claim.valuationProfileVersion,
    calculationPolicyVersion: claim.calculationPolicyVersion,
    roundingPolicyVersion: claim.roundingPolicyVersion,
    issuancePolicyVersion: claim.issuancePolicyVersion,
    authorizedAt: workerNow, correlationId: randomUUID(), ...overrides,
  })
}

class TransientObservationRepository implements ValuationRateObservationRepository {
  async store(observation: ValuationRateObservation,
    executor: QueryExecutor): Promise<StoreValuationRateObservationResult> {
    return observationRepository.store(observation, executor)
  }
  async findLatestValid(_selection: ValuationRateSelection, _base: string, _quote: string,
    _at: string, _executor: QueryExecutor): Promise<ValuationRateObservation | null> {
    throw Object.assign(new Error('serialization retry'), { code: '40001' })
  }
  async findLatest(_selection: ValuationRateSelection, _base: string, _quote: string,
    _at: string, _executor: QueryExecutor): Promise<ValuationRateObservation | null> {
    return null
  }
  findById(id: string, executor: QueryExecutor) {
    return observationRepository.findById(id, executor)
  }
}

class ThrowAfterCompletionStore implements CompletedNzdValuationRepository {
  async store(valuation: CompletedNzdValuation, executor: QueryExecutor): Promise<never> {
    await completionRepository.store(valuation, executor)
    throw Object.assign(new Error('commit path serialization retry'), { code: '40001' })
  }
  findById(id: string, executor: QueryExecutor) {
    return completionRepository.findById(id, executor)
  }
  findByCompletionKey(key: string, executor: QueryExecutor) {
    return completionRepository.findByCompletionKey(key, executor)
  }
}

class ConflictingCompletionRepository implements CompletedNzdValuationRepository {
  async store(): Promise<never> { throw new CompletedValuationIdentityConflictError() }
  findById(id: string, executor: QueryExecutor) {
    return completionRepository.findById(id, executor)
  }
  findByCompletionKey(key: string, executor: QueryExecutor) {
    return completionRepository.findByCompletionKey(key, executor)
  }
}

beforeAll(async () => { pool = createTestPool(); await resetAndMigrateTestDatabase(pool) })
beforeEach(async () => {
  confirmationNow = new Date('2026-09-01T12:00:00.000Z')
  workerNow = new Date('2026-09-01T13:00:00.000Z')
  await truncatePhase1Tables(pool)
})
afterAll(async () => pool.end())

describe('funding valuation orchestration', () => {
  it('completes a delayed direct valuation exactly without issuance or Financial effects', async () => {
    const { intent, workflow, playerId } = await createConfirmedWorkflow(directProfile(), '12.345678')
    await insertObservation({ baseAsset: 'USDC', quoteCurrency: 'NZD', rateDecimal: '1.625',
      observedAt: new Date(confirmationNow.getTime() - 60_000) })
    const beforePlayer = await pool.query('SELECT * FROM players WHERE id=$1', [playerId])

    await expect(processor().executeOne()).resolves.toMatchObject({ status: 'completed',
      workflowId: workflow.id, inserted: true })
    const evidence = await pool.query(`SELECT valuation.completion_key,valuation.source_amount,
      valuation.valued_at,valuation.gross_nzd_amount,valuation.final_nzd_amount,
      valuation.final_nzd_minor_units,link.funding_intent_id,link.confirmation_event_id
      FROM completed_nzd_valuations valuation
      JOIN funding_nzd_valuation_completions link
        ON link.completed_valuation_id=valuation.id`)
    expect(evidence.rows[0]).toMatchObject({
      completion_key: `funding-nzd-valuation:v1:test:${intent.id}`,
      source_amount: '12.345678', gross_nzd_amount: '20.06172675',
      final_nzd_amount: '20.06', final_nzd_minor_units: '2006',
      funding_intent_id: intent.id, confirmation_event_id: workflow.confirmationEventRecordId,
    })
    expect(evidence.rows[0].valued_at.toISOString()).toBe(workflow.valuedAt)
    expect((await workflowRepository.findByFundingIntentId(intent.id, pool))?.state)
      .toBe('valuation_completed')
    expect((await pool.query(`SELECT COUNT(*)::int AS count FROM financial_funding_instructions`))
      .rows[0].count).toBe(0)
    expect((await pool.query(`SELECT to_regclass('public.issuance_authorizations') AS relation`))
      .rows[0].relation).toBeNull()
    expect((await pool.query('SELECT * FROM players WHERE id=$1', [playerId])).rows)
      .toEqual(beforePlayer.rows)
  })

  it('completes the frozen multi-leg route with ordered immutable observation evidence', async () => {
    const { intent } = await createConfirmedWorkflow(multiLegProfile(), '100')
    const observedAt = new Date(confirmationNow.getTime() - 60_000)
    const first = await insertObservation({ baseAsset: 'USDC', quoteCurrency: 'USD',
      rateDecimal: '0.99999999', observedAt })
    const second = await insertObservation({ baseAsset: 'USD', quoteCurrency: 'NZD',
      rateDecimal: '1.68473829', observedAt })
    await expect(processor().executeOne()).resolves.toMatchObject({ status: 'completed' })
    const result = await pool.query(`SELECT valuation.gross_nzd_amount,valuation.final_nzd_amount,
      ARRAY_AGG(leg.rate_observation_id ORDER BY leg.position) AS observation_ids
      FROM completed_nzd_valuations valuation JOIN completed_nzd_valuation_legs leg
        ON leg.valuation_id=valuation.id
      GROUP BY valuation.id`)
    expect(result.rows[0]).toEqual({ gross_nzd_amount: '168.47382731526171',
      final_nzd_amount: '168.47', observation_ids: [first, second] })
    await expect(processor().executeOne()).resolves.toEqual({ status: 'no_work' })
    expect((await pool.query(`SELECT COUNT(*)::int AS count FROM completed_nzd_valuations
      WHERE completion_key=$1`, [`funding-nzd-valuation:v1:test:${intent.id}`])).rows[0].count).toBe(1)
  })

  it.each([
    ['received after valuedAt', { observedDelta: -60_000, receivedDelta: 1 }],
    ['observed after valuedAt', { observedDelta: 1, receivedDelta: 1 }],
    ['expired before valuedAt', { observedDelta: -901_000, receivedDelta: -901_000 }],
    ['wrong provider', { observedDelta: -60_000, receivedDelta: -60_000, provider: 'other' }],
    ['wrong policy', { observedDelta: -60_000, receivedDelta: -60_000, policy: 'other-policy' }],
  ])('marks unavailable when the only observation is %s', async (_label, condition) => {
    const { intent, workflow } = await createConfirmedWorkflow(directProfile())
    await insertObservation({ provider: condition.provider,
      policyVersion: condition.policy, baseAsset: 'USDC', quoteCurrency: 'NZD',
      rateDecimal: '1.5',
      observedAt: new Date(confirmationNow.getTime() + condition.observedDelta),
      receivedAt: new Date(confirmationNow.getTime() + condition.receivedDelta),
      maximumAgeSeconds: _label === 'expired before valuedAt' ? 3600 : undefined })
    await expect(processor().executeOne()).resolves.toEqual({ status: 'unavailable',
      workflowId: workflow.id })
    const stored = await workflowRepository.findByFundingIntentId(intent.id, pool)
    expect(stored).toMatchObject({ state: 'valuation_unavailable',
      lastErrorCode: 'VALUATION_HISTORICAL_RATE_UNAVAILABLE' })
    expect((await pool.query('SELECT COUNT(*)::int AS count FROM completed_nzd_valuations'))
      .rows[0].count).toBe(0)
  })

  it('does not substitute an observation from a different route', async () => {
    const { workflow } = await createConfirmedWorkflow(directProfile())
    await insertObservation({ baseAsset: 'USDC', quoteCurrency: 'USD', rateDecimal: '1',
      observedAt: new Date(confirmationNow.getTime() - 60_000) })
    await expect(processor().executeOne()).resolves.toEqual({ status: 'unavailable',
      workflowId: workflow.id })
  })

  it('recovers an expired lease after a worker crash', async () => {
    const { workflow } = await createConfirmedWorkflow(directProfile())
    const firstToken = randomUUID()
    const first = await withTransaction(pool, (client) => workflowRepository.claimNext({
      leaseToken: firstToken, now: workerNow.toISOString(),
      leaseExpiresAt: new Date(workerNow.getTime() + 1_000).toISOString(),
    }, client))
    expect(first?.workflow).toMatchObject({ id: workflow.id, attemptCount: 1,
      leaseToken: firstToken })
    expect(await withTransaction(pool, (client) => workflowRepository.claimNext({
      leaseToken: randomUUID(), now: workerNow.toISOString(),
      leaseExpiresAt: new Date(workerNow.getTime() + 1_000).toISOString(),
    }, client))).toBeNull()
    workerNow = new Date(workerNow.getTime() + 1_001)
    const recovered = await withTransaction(pool, (client) => workflowRepository.claimNext({
      leaseToken: randomUUID(), now: workerNow.toISOString(),
      leaseExpiresAt: new Date(workerNow.getTime() + 1_000).toISOString(),
    }, client))
    expect(recovered?.workflow).toMatchObject({ id: workflow.id, attemptCount: 2 })
  })

  it('allows only one of eight competing workers to complete the workflow', async () => {
    const { intent } = await createConfirmedWorkflow(directProfile())
    await insertObservation({ baseAsset: 'USDC', quoteCurrency: 'NZD', rateDecimal: '1.5',
      observedAt: new Date(confirmationNow.getTime() - 60_000) })
    const results = await Promise.all(Array.from({ length: 8 }, () => processor().executeOne()))
    expect(results.filter(({ status }) => status === 'completed')).toHaveLength(1)
    expect(results.filter(({ status }) => status === 'no_work')).toHaveLength(7)
    expect((await pool.query(`SELECT COUNT(*)::int AS count
      FROM funding_nzd_valuation_completions WHERE funding_intent_id=$1`, [intent.id]))
      .rows[0].count).toBe(1)
  })

  it('records transient lookup failure as retryable without changing frozen evidence', async () => {
    const { intent, workflow } = await createConfirmedWorkflow(directProfile())
    await expect(processor({ observations: new TransientObservationRepository() }).executeOne())
      .resolves.toMatchObject({ status: 'retryable_failure',
        errorCode: 'VALUATION_TRANSIENT_FAILURE' })
    const failed = await workflowRepository.findByFundingIntentId(intent.id, pool)
    expect(failed).toMatchObject({ state: 'valuation_retryable_failure',
      valuedAt: workflow.valuedAt, profile: workflow.profile })
    await insertObservation({ baseAsset: 'USDC', quoteCurrency: 'NZD', rateDecimal: '1.5',
      observedAt: new Date(confirmationNow.getTime() - 60_000) })
    workerNow = new Date(workerNow.getTime() + 5_001)
    await expect(processor().executeOne()).resolves.toMatchObject({ status: 'completed' })
  })

  it('rolls back completion evidence and remains retryable when completion persistence fails', async () => {
    const { intent } = await createConfirmedWorkflow(directProfile())
    await insertObservation({ baseAsset: 'USDC', quoteCurrency: 'NZD', rateDecimal: '1.5',
      observedAt: new Date(confirmationNow.getTime() - 60_000) })
    await expect(processor({ completions: new ThrowAfterCompletionStore() }).executeOne())
      .resolves.toMatchObject({ status: 'retryable_failure' })
    expect((await pool.query('SELECT COUNT(*)::int AS count FROM completed_nzd_valuations'))
      .rows[0].count).toBe(0)
    expect((await pool.query('SELECT COUNT(*)::int AS count FROM funding_nzd_valuation_completions'))
      .rows[0].count).toBe(0)
    expect((await workflowRepository.findByFundingIntentId(intent.id, pool))?.state)
      .toBe('valuation_retryable_failure')
  })

  it('fails closed into reconciliation on conflicting completed evidence', async () => {
    const { intent } = await createConfirmedWorkflow(directProfile())
    await insertObservation({ baseAsset: 'USDC', quoteCurrency: 'NZD', rateDecimal: '1.5',
      observedAt: new Date(confirmationNow.getTime() - 60_000) })
    await expect(processor({ completions: new ConflictingCompletionRepository() }).executeOne())
      .resolves.toMatchObject({ status: 'reconciliation_required',
        errorCode: 'VALUATION_EVIDENCE_CONFLICT' })
    expect((await workflowRepository.findByFundingIntentId(intent.id, pool))?.state)
      .toBe('reconciliation_required')
  })

  it('enforces atomic completion linkage and immutable evidence in PostgreSQL', async () => {
    const { intent } = await createConfirmedWorkflow(directProfile())
    const claimed = await withTransaction(pool, (client) => workflowRepository.claimNext({
      leaseToken: randomUUID(), now: workerNow.toISOString(),
      leaseExpiresAt: new Date(workerNow.getTime() + 60_000).toISOString(),
    }, client))
    if (!claimed) throw new Error('Expected claim')
    await expect(withTransaction(pool, (client) => workflowRepository.finishClaim({
      workflowId: claimed.workflow.id, leaseToken: claimed.workflow.leaseToken!,
      expectedVersion: claimed.workflow.version, state: 'valuation_completed',
      now: workerNow.toISOString(), nextAttemptAt: null, errorCode: null,
    }, client))).rejects.toMatchObject({ code: '23514' })

    await insertObservation({ baseAsset: 'USDC', quoteCurrency: 'NZD', rateDecimal: '1.5',
      observedAt: new Date(confirmationNow.getTime() - 60_000) })
    workerNow = new Date(workerNow.getTime() + 60_001)
    await expect(processor().executeOne()).resolves.toMatchObject({ status: 'completed' })
    const valuation = await pool.query(`SELECT completed_valuation_id FROM
      funding_nzd_valuation_completions WHERE funding_intent_id=$1`, [intent.id])
    await expect(pool.query(`UPDATE completed_nzd_valuations SET final_nzd_amount='1.00'
      WHERE id=$1`, [valuation.rows[0].completed_valuation_id])).rejects.toMatchObject({ code: '55000' })
    await expect(pool.query(`UPDATE funding_nzd_valuation_completions SET player_id=$2
      WHERE funding_intent_id=$1`, [intent.id, randomUUID()])).rejects.toMatchObject({ code: '55000' })
  })

  it('rejects a completed valuation linked to mismatched funding identity', async () => {
    const { workflow } = await createConfirmedWorkflow(directProfile())
    const observationId = await insertObservation({ baseAsset: 'USDC', quoteCurrency: 'NZD',
      rateDecimal: '1.5', observedAt: new Date(confirmationNow.getTime() - 60_000) })
    const observation = await observationRepository.findById(observationId, pool)
    if (!observation) throw new Error('Expected observation')
    const claim = await withTransaction(pool, (client) => workflowRepository.claimNext({
      leaseToken: randomUUID(), now: workerNow.toISOString(),
      leaseExpiresAt: new Date(workerNow.getTime() + 60_000).toISOString(),
    }, client))
    if (!claim) throw new Error('Expected claim')
    const valuation = buildCompletedNzdValuation({
      completionKey: `funding-nzd-valuation:v1:test:${workflow.fundingIntentId}`,
      sourceAsset: claim.sourceAsset, sourceAmount: claim.sourceAmount,
      valuedAt: workflow.valuedAt, provider: workflow.profile.valuationProvider,
      validityPolicyVersion: workflow.profile.validityPolicyVersion,
      rateObservations: [observation],
    }, { id: randomUUID(), completedAt: workerNow })
    const otherPlayer = randomUUID()
    await pool.query(`INSERT INTO players(id,account_status) VALUES ($1,'active')`, [otherPlayer])
    await expect(withTransaction(pool, async (client) => {
      await completionRepository.store(valuation, client)
      await workflowRepository.storeCompletionLink({
        workflowId: workflow.id, completedValuationId: valuation.id,
        fundingIntentId: workflow.fundingIntentId, playerId: otherPlayer,
        confirmationEventId: workflow.confirmationEventRecordId,
        sourceAsset: claim.sourceAsset, sourceAmount: claim.sourceAmount,
        valuedAt: workflow.valuedAt, profileVersion: workflow.profile.profileVersion,
        environment: 'test', createdAt: valuation.completedAt,
      }, client)
      await workflowRepository.finishClaim({ workflowId: workflow.id,
        leaseToken: claim.workflow.leaseToken!, expectedVersion: claim.workflow.version,
        state: 'valuation_completed', now: workerNow.toISOString(),
        nextAttemptAt: null, errorCode: null }, client)
    })).rejects.toMatchObject({ code: '23514' })
    expect((await pool.query('SELECT COUNT(*)::int AS count FROM completed_nzd_valuations'))
      .rows[0].count).toBe(0)
  })
})

describe('NINES issuance authorization', () => {
  it('creates exact immutable authorization evidence and stops at issuance_pending', async () => {
    const { intent, workflow, playerId } = await completeDirectValuation('100', '1.2345')
    const beforePlayer = await pool.query('SELECT * FROM players WHERE id=$1', [playerId])
    const result = await authorizationProcessor().executeOne()
    expect(result).toMatchObject({ status: 'authorized', workflowId: workflow.id,
      inserted: true })
    const stored = await pool.query(`SELECT id,authorization_identity,schema_version,event_type,
      environment,funding_intent_id,player_id,completed_valuation_id,final_nzd_amount,
      final_nzd_minor_units::TEXT,issuance_policy_version,issued_currency,issued_scale,
      issued_minor_units::TEXT,payload,payload_hash,evidence_fingerprint
      FROM nines_issuance_authorizations WHERE funding_intent_id=$1`, [intent.id])
    expect(stored.rows[0]).toMatchObject({
      id: result.status === 'authorized' ? result.authorizationId : '',
      authorization_identity: `nines-issuance-authorization:v1:test:${intent.id}`,
      schema_version: 1, event_type: 'nines_issuance_authorized', environment: 'test',
      funding_intent_id: intent.id, player_id: playerId,
      final_nzd_amount: '123.45', final_nzd_minor_units: '12345',
      issuance_policy_version: 'nzd-valuation-to-nines-par-v1',
      issued_currency: 'NINES', issued_scale: 6, issued_minor_units: '123450000',
      payload: { schemaVersion: 1, eventType: 'nines_issuance_authorized',
        audience: 'nines-financial', playerId,
        issuance: { policyVersion: 'nzd-valuation-to-nines-par-v1',
          currency: 'NINES', scale: 6, minorUnits: '123450000' } },
    })
    expect(stored.rows[0].payload_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(stored.rows[0].evidence_fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect((await workflowRepository.findByFundingIntentId(intent.id, pool))?.state)
      .toBe('issuance_pending')
    expect((await pool.query('SELECT COUNT(*)::int AS count FROM financial_funding_instructions'))
      .rows[0].count).toBe(0)
    expect((await pool.query(`SELECT to_regclass('public.ledger_entries') AS relation`))
      .rows[0].relation).toBeNull()
    expect((await pool.query('SELECT * FROM players WHERE id=$1', [playerId])).rows)
      .toEqual(beforePlayer.rows)
  })

  it('converges eight concurrent authorization attempts on one deterministic record', async () => {
    const { intent } = await completeDirectValuation()
    const results = await Promise.all(Array.from({ length: 8 }, () =>
      authorizationProcessor().executeOne()))
    expect(results.filter(({ status }) => status === 'authorized')).toHaveLength(1)
    expect(results.filter(({ status }) => status === 'no_work')).toHaveLength(7)
    expect((await pool.query(`SELECT COUNT(*)::int AS count
      FROM nines_issuance_authorizations WHERE funding_intent_id=$1`, [intent.id]))
      .rows[0].count).toBe(1)
    await expect(authorizationProcessor().executeOne()).resolves.toEqual({ status: 'no_work' })
  })

  it('converges equivalent repository replay and rejects conflicting replay', async () => {
    await completeDirectValuation()
    const result = await authorizationProcessor().executeOne()
    if (result.status !== 'authorized') throw new Error('Expected authorization')
    const existing = await authorizationRepository.findById(result.authorizationId, pool)
    if (!existing) throw new Error('Expected stored authorization')
    await expect(withTransaction(pool, (client) => authorizationRepository.store(existing, client)))
      .resolves.toMatchObject({ inserted: false, authorization: { id: existing.id } })
    await expect(withTransaction(pool, (client) => authorizationRepository.store({ ...existing,
      evidenceFingerprint: 'f'.repeat(64) }, client)))
      .rejects.toBeInstanceOf(NinesIssuanceAuthorizationIdentityConflictError)
  })

  it.each([
    ['0.00001', 'ISSUANCE_ZERO_VALUE'],
    ['100000000000000000', 'ISSUANCE_AMOUNT_OUT_OF_RANGE'],
  ])('reconciles non-authorizable completed valuation at rate %s', async (rate, errorCode) => {
    const amount = errorCode === 'ISSUANCE_AMOUNT_OUT_OF_RANGE' ? '100000' : '1'
    const { intent } = await completeDirectValuation(amount, rate)
    await expect(authorizationProcessor().executeOne()).resolves.toMatchObject({
      status: 'reconciliation_required', errorCode })
    expect((await workflowRepository.findByFundingIntentId(intent.id, pool))?.state)
      .toBe('reconciliation_required')
    expect((await pool.query('SELECT COUNT(*)::int AS count FROM nines_issuance_authorizations'))
      .rows[0].count).toBe(0)
  })

  it('rolls back authorization and safely releases the workflow after transient failure', async () => {
    const { intent } = await completeDirectValuation()
    await expect(authorizationProcessor(new ThrowAfterAuthorizationStore()).executeOne())
      .resolves.toMatchObject({ status: 'retryable_failure',
        errorCode: 'ISSUANCE_TRANSIENT_FAILURE' })
    expect((await pool.query('SELECT COUNT(*)::int AS count FROM nines_issuance_authorizations'))
      .rows[0].count).toBe(0)
    expect((await workflowRepository.findByFundingIntentId(intent.id, pool))?.state)
      .toBe('valuation_completed')
    await expect(authorizationProcessor().executeOne()).resolves.toMatchObject({
      status: 'authorized', inserted: true })
  })

  it('fails closed on conflicting authorization and unsupported frozen policy', async () => {
    const first = await completeDirectValuation()
    await expect(authorizationProcessor(new ConflictingAuthorizationStore()).executeOne())
      .resolves.toMatchObject({ status: 'reconciliation_required',
        errorCode: 'ISSUANCE_EVIDENCE_CONFLICT' })
    expect((await workflowRepository.findByFundingIntentId(first.intent.id, pool))?.state)
      .toBe('reconciliation_required')

    await truncatePhase1Tables(pool)
    const second = await completeDirectValuation()
    await expect(authorizationProcessor(new UnsupportedPolicyClaimRepository()).executeOne())
      .resolves.toMatchObject({ status: 'reconciliation_required',
        errorCode: 'ISSUANCE_POLICY_UNSUPPORTED' })
    expect((await workflowRepository.findByFundingIntentId(second.intent.id, pool))?.state)
      .toBe('reconciliation_required')
  })

  it('rejects issuance_pending without authorization and keeps authorization append-only', async () => {
    const { intent } = await completeDirectValuation()
    const claim = await withTransaction(pool, (client) => authorizationRepository.claimNext({
      leaseToken: randomUUID(), now: workerNow.toISOString(),
      leaseExpiresAt: new Date(workerNow.getTime() + 60_000).toISOString(),
    }, client))
    if (!claim) throw new Error('Expected authorization claim')
    await expect(withTransaction(pool, (client) => authorizationRepository.finishClaim({
      workflowId: claim.workflowId, leaseToken: claim.leaseToken,
      expectedVersion: claim.workflowVersion, state: 'issuance_pending',
      now: workerNow.toISOString(), errorCode: null,
    }, client))).rejects.toMatchObject({ code: '23514' })
    workerNow = new Date(workerNow.getTime() + 60_001)
    const authorized = await authorizationProcessor().executeOne()
    if (authorized.status !== 'authorized') throw new Error('Expected authorization')
    await expect(pool.query(`UPDATE nines_issuance_authorizations
      SET issued_minor_units=1 WHERE id=$1`, [authorized.authorizationId]))
      .rejects.toMatchObject({ code: '55000' })
    await expect(pool.query('DELETE FROM nines_issuance_authorizations WHERE id=$1',
      [authorized.authorizationId])).rejects.toMatchObject({ code: '55000' })
    expect((await workflowRepository.findByFundingIntentId(intent.id, pool))?.state)
      .toBe('issuance_pending')
  })

  it.each(['player', 'funding', 'valuation'] as const)(
    'rejects an authorization with mismatched %s identity', async (mismatch) => {
      const first = await completeDirectValuation()
      const firstClaim = await withTransaction(pool, (client) => authorizationRepository.claimNext({
        leaseToken: randomUUID(), now: workerNow.toISOString(),
        leaseExpiresAt: new Date(workerNow.getTime() + 60_000).toISOString(),
      }, client))
      if (!firstClaim) throw new Error('Expected first claim')
      workerNow = new Date(workerNow.getTime() + 1)
      const second = await completeDirectValuation()
      const otherPlayer = second.playerId
      const otherCompletion = await pool.query<{ completed_valuation_id: string }>(
        `SELECT completed_valuation_id FROM funding_nzd_valuation_completions
         WHERE funding_intent_id=$1`, [second.intent.id])
      const overrides = mismatch === 'player' ? { playerId: otherPlayer }
        : mismatch === 'funding' ? { fundingIntentId: second.intent.id }
          : { completedValuationId: otherCompletion.rows[0].completed_valuation_id }
      const authorization = authorizationFromClaim(firstClaim, overrides)
      await expect(withTransaction(pool, async (client) => {
        await authorizationRepository.store(authorization, client)
        await authorizationRepository.finishClaim({ workflowId: firstClaim.workflowId,
          leaseToken: firstClaim.leaseToken, expectedVersion: firstClaim.workflowVersion,
          state: 'issuance_pending', now: workerNow.toISOString(), errorCode: null }, client)
      })).rejects.toMatchObject({ code: '23514' })
      expect((await pool.query(`SELECT COUNT(*)::int AS count
        FROM nines_issuance_authorizations WHERE workflow_id=$1`, [first.workflow.id]))
        .rows[0].count).toBe(0)
    })

  it('rejects profile mutation and ignores legacy funding', async () => {
    const { intent } = await completeDirectValuation()
    await expect(pool.query(`UPDATE funding_valuation_workflows
      SET future_issuance_policy_version='other-policy' WHERE funding_intent_id=$1`,
    [intent.id])).rejects.toMatchObject({ code: '55000' })
    await truncatePhase1Tables(pool)

    const playerId = randomUUID()
    await pool.query(`INSERT INTO players(id,account_status) VALUES ($1,'active')`, [playerId])
    await pool.query(`INSERT INTO player_kyc_profiles
      (id,player_id,status,verified_at,expires_at) VALUES ($1,$2,'verified',$3,$4)`,
    [randomUUID(), playerId, confirmationNow,
      new Date(confirmationNow.getTime() + 24 * 60 * 60_000)])
    const create = new CreateCryptoFundingIntentService(pool, playerRepository,
      fundingRepository, fundingTransitions(), audit, eligibility(), fundingProvider,
      true, [fundingPolicy], 60 * 60_000, () => confirmationNow)
    const legacy = await create.execute({ playerId, asset: 'USDC', amount: '100',
      idempotencyKey: randomUUID() }, { actorType: 'PLAYER', actorId: 'legacy-player',
      correlationId: randomUUID() })
    const payload = fundingProvider.buildEvent({ providerEventId: randomUUID(),
      providerReference: legacy.provider.sessionReference!, fundingIntentId: legacy.id,
      playerId, status: 'confirmed', occurredAt: confirmationNow,
      asset: legacy.asset, amount: legacy.amount })
    await new ProcessCryptoProviderEventService(pool, fundingRepository, workflowRepository,
      fundingTransitions(), audit, fundingProvider, [fundingPolicy], 5 * 60_000,
      directProfile(), () => confirmationNow).execute({ payload, signature: WEBHOOK_SECRET },
    { actorType: 'PROVIDER', actorId: 'fake', correlationId: randomUUID() })
    await expect(authorizationProcessor().executeOne()).resolves.toEqual({ status: 'no_work' })
    expect((await pool.query(`SELECT COUNT(*)::int AS count
      FROM financial_funding_instructions WHERE funding_intent_id=$1`, [legacy.id]))
      .rows[0].count).toBe(1)
    expect((await pool.query('SELECT COUNT(*)::int AS count FROM nines_issuance_authorizations'))
      .rows[0].count).toBe(0)
  })
})

describe('NINES issuance delivery and completion', () => {
  const secret = 'stage4-financial-auth-secret-at-least-32-characters'

  async function pendingAuthorization() {
    const created = await completeDirectValuation('100', '1.2345')
    const authorized = await authorizationProcessor().executeOne()
    if (authorized.status !== 'authorized') throw new Error('Expected authorization')
    const row = await pool.query<{ id: string; payload: Record<string, unknown>; payload_hash: string }>(
      `SELECT id,payload,payload_hash FROM nines_issuance_authorizations WHERE id=$1`,
    [authorized.authorizationId])
    return { ...created, authorization: row.rows[0]! }
  }

  function acknowledgement(payload: any, payloadHash: string,
    result: 'accepted' | 'already_consumed' = 'accepted') {
    return { schemaVersion: 1, eventType: 'nines_issuance_consumed', issuer: 'nines-financial',
      audience: 'nines-api', environment: 'test', authorizationId: payload.authorizationId,
      authorizationPayloadHash: payloadHash, financialConsumptionId: randomUUID(),
      ledgerTransactionId: `txn_${randomUUID()}`, playerId: payload.playerId,
      issuance: { currency: payload.issuance.currency, scale: payload.issuance.scale,
        minorUnits: payload.issuance.minorUnits },
      processedAt: '2026-09-01T13:01:00.000Z', result,
      correlationId: payload.correlationId, causationId: payload.authorizationId }
  }

  it('durably validates acknowledgement and atomically completes issuance', async () => {
    const pending = await pendingAuthorization()
    const fetcher: typeof fetch = async (_input, init) => {
      const payload = JSON.parse(String(init?.body))
      return new Response(JSON.stringify(acknowledgement(payload, pending.authorization.payload_hash)),
        { status: 201, headers: { 'content-type': 'application/json' } })
    }
    const worker = new NinesIssuanceDeliveryWorker(pool, 'https://financial.test', 'test',
      secret, 'test-key', logger, 1000, fetcher)
    await expect(worker.processOne()).resolves.toBe('acknowledged')
    const stored = await pool.query<{ state: string; delivery_status: string; acknowledgements: number }>(
      `SELECT workflow.state,delivery.delivery_status,
       (SELECT COUNT(*)::int FROM nines_issuance_acknowledgements acknowledgement
        WHERE acknowledgement.authorization_id=auth_evidence.id) acknowledgements
       FROM funding_valuation_workflows workflow
       JOIN nines_issuance_authorizations auth_evidence ON auth_evidence.workflow_id=workflow.id
       JOIN nines_issuance_deliveries delivery ON delivery.authorization_id=auth_evidence.id
       WHERE auth_evidence.id=$1`, [pending.authorization.id])
    expect(stored.rows[0]).toEqual({ state: 'issuance_completed',
      delivery_status: 'acknowledged', acknowledgements: 1 })
    await expect(pool.query(`UPDATE nines_issuance_acknowledgements SET minor_units=1
      WHERE authorization_id=$1`, [pending.authorization.id])).rejects.toMatchObject({ code: '55000' })
  })

  it('recovers timeout-after-Financial-commit with immutable payload and fresh nonce', async () => {
    const pending = await pendingAuthorization()
    const consumptionId = randomUUID(); const ledgerId = `txn_${randomUUID()}`
    const bodies: string[] = []; const requestIds: string[] = []; let attempt = 0
    const fetcher: typeof fetch = async (_input, init) => {
      bodies.push(String(init?.body))
      requestIds.push((init?.headers as Record<string,string>)['x-nines-request-id'])
      attempt += 1
      if (attempt === 1) throw new Error('response lost after Financial commit')
      const payload = JSON.parse(String(init?.body))
      return new Response(JSON.stringify({
        ...acknowledgement(payload, pending.authorization.payload_hash, 'already_consumed'),
        financialConsumptionId: consumptionId, ledgerTransactionId: ledgerId,
      }), { status: 200 })
    }
    const worker = new NinesIssuanceDeliveryWorker(pool, 'https://financial.test', 'test',
      secret, 'test-key', logger, 1000, fetcher)
    await expect(worker.processOne()).resolves.toBe('retry_wait')
    await pool.query(`UPDATE nines_issuance_deliveries SET next_attempt_at=NOW()
      WHERE authorization_id=$1`, [pending.authorization.id])
    await expect(worker.processOne()).resolves.toBe('acknowledged')
    expect(bodies).toHaveLength(2)
    expect(bodies[0]).toBe(bodies[1])
    expect(requestIds[0]).not.toBe(requestIds[1])
    const result = await pool.query<{ attempts: number; acknowledgements: number; state: string }>(
      `SELECT delivery.attempt_count attempts,
       (SELECT COUNT(*)::int FROM nines_issuance_acknowledgements ack
        WHERE ack.authorization_id=delivery.authorization_id) acknowledgements,workflow.state
       FROM nines_issuance_deliveries delivery JOIN funding_valuation_workflows workflow
       ON workflow.id=delivery.workflow_id WHERE delivery.authorization_id=$1`,
    [pending.authorization.id])
    expect(result.rows[0]).toEqual({ attempts: 2, acknowledgements: 1, state: 'issuance_completed' })
  })

  it('converges eight delivery workers and rejects mismatched acknowledgement evidence', async () => {
    const pending = await pendingAuthorization()
    let calls = 0
    const fetcher: typeof fetch = async (_input, init) => {
      calls += 1
      const payload = JSON.parse(String(init?.body))
      return new Response(JSON.stringify(acknowledgement(payload, pending.authorization.payload_hash)),
        { status: 201 })
    }
    const workers = Array.from({ length: 8 }, () => new NinesIssuanceDeliveryWorker(pool,
      'https://financial.test', 'test', secret, 'test-key', logger, 1000, fetcher))
    const results = await Promise.all(workers.map((worker) => worker.processOne()))
    expect(results.filter((result) => result === 'acknowledged')).toHaveLength(1)
    expect(results.filter((result) => result === 'no_work')).toHaveLength(7)
    expect(calls).toBe(1)

    await truncatePhase1Tables(pool)
    const mismatched = await pendingAuthorization()
    const badFetcher: typeof fetch = async (_input, init) => {
      const payload = JSON.parse(String(init?.body))
      return new Response(JSON.stringify({
        ...acknowledgement(payload, mismatched.authorization.payload_hash),
        playerId: randomUUID(),
      }), { status: 201 })
    }
    const badWorker = new NinesIssuanceDeliveryWorker(pool, 'https://financial.test', 'test',
      secret, 'test-key', logger, 1000, badFetcher)
    await expect(badWorker.processOne()).resolves.toBe('reconciliation_required')
    expect((await workflowRepository.findByFundingIntentId(mismatched.intent.id, pool))?.state)
      .toBe('reconciliation_required')
    expect((await pool.query('SELECT COUNT(*)::int AS count FROM nines_issuance_acknowledgements'))
      .rows[0].count).toBe(0)
  })

  it('rejects issuance_completed without acknowledgement evidence', async () => {
    const pending = await pendingAuthorization()
    await expect(withTransaction(pool, async (client) => {
      const token = randomUUID()
      const claimed = await client.query<{ version: number }>(`UPDATE funding_valuation_workflows SET
        lease_token=$2,lease_expires_at=NOW()+INTERVAL '60 seconds',attempt_count=attempt_count+1,
        version=version+1,updated_at=NOW() WHERE id=$1 RETURNING version`,
      [pending.workflow.id, token])
      await client.query(`UPDATE funding_valuation_workflows SET state='issuance_completed',
        lease_token=NULL,lease_expires_at=NULL,version=version+1,updated_at=NOW()
        WHERE id=$1 AND lease_token=$2 AND version=$3`,
      [pending.workflow.id, token, claimed.rows[0]!.version])
    })).rejects.toMatchObject({ code: '23514' })
  })
})

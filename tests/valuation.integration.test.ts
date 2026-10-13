import { createHash, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { CompleteNzdValuationService } from '../src/valuation/application/CompleteNzdValuationService.js'
import { ValuationRateLookupService } from '../src/valuation/application/ValuationRateLookupService.js'
import { ValuationRateRefreshService } from '../src/valuation/application/ValuationRateRefreshService.js'
import { VALUATION_RATE_POLICY_VERSION } from '../src/valuation/domain/ValuationRateObservation.js'
import { CompletedValuationIdentityConflictError } from '../src/valuation/infrastructure/CompletedNzdValuationRepository.js'
import { PostgresCompletedNzdValuationRepository } from '../src/valuation/infrastructure/PostgresCompletedNzdValuationRepository.js'
import { PostgresValuationRateObservationRepository } from '../src/valuation/infrastructure/PostgresValuationRateObservationRepository.js'
import { FakeNzdValuationProvider } from '../src/valuation/providers/FakeNzdValuationProvider.js'
import { createSilentLogger } from '../src/shared/observability/logger.js'
import { createTestPool, resetAndMigrateTestDatabase, truncatePhase1Tables } from './support/database.js'

const logger = createSilentLogger()
const rateRepository = new PostgresValuationRateObservationRepository()
const completionRepository = new PostgresCompletedNzdValuationRepository()
const standardScope = { provider: 'fake', policyVersion: VALUATION_RATE_POLICY_VERSION }

function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

async function insertObservation(pool: Pool, input: {
  provider: string
  policyVersion: string
  baseAsset: string
  quoteCurrency: string
  rateDecimal: string
  observedAt: Date
  receivedAt?: Date
  maximumAgeSeconds?: number
  providerReference?: string | null
  metadata?: Record<string, unknown>
}): Promise<string> {
  const id = randomUUID()
  const maximumAgeSeconds = input.maximumAgeSeconds ?? 3600
  const receivedAt = input.receivedAt ?? input.observedAt
  const internalValidUntil = new Date(input.observedAt.getTime() + maximumAgeSeconds * 1000)
  await pool.query(
    `INSERT INTO valuation_rate_observations
      (id,provider,base_asset,quote_currency,rate_decimal,observed_at,received_at,
       maximum_age_seconds,provider_valid_until,internal_valid_until,valid_until,
       provider_reference,policy_version,metadata,fingerprint,created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL,$9,$9,$10,$11,$12::jsonb,$13,$7)`,
    [id, input.provider, input.baseAsset, input.quoteCurrency, input.rateDecimal,
      input.observedAt, receivedAt, maximumAgeSeconds, internalValidUntil,
      input.providerReference ?? null, input.policyVersion,
      JSON.stringify(input.metadata ?? {}), fingerprint(`${id}:${input.rateDecimal}`)],
  )
  return id
}

describe('valuation PostgreSQL infrastructure', () => {
  let pool: Pool

  beforeAll(async () => {
    pool = createTestPool()
    await resetAndMigrateTestDatabase(pool)
  })
  beforeEach(async () => truncatePhase1Tables(pool))
  afterAll(async () => pool.end())

  it('stores exact auditable validity evidence, deduplicates replay, and retains immutable history', async () => {
    const firstAt = new Date('2026-04-01T00:00:00.000Z')
    const providerExpiry = new Date('2026-04-01T00:45:00.000Z')
    const firstProvider = new FakeNzdValuationProvider([{ baseAsset: 'USD', quoteCurrency: 'NZD',
      rateDecimal: '1.684738290000', observedAt: firstAt, validUntil: providerExpiry,
      providerReference: 'market-tick-1' }])
    const firstRefresh = new ValuationRateRefreshService(pool, rateRepository, firstProvider, 3600,
      logger, () => firstAt, randomUUID)
    const first = await firstRefresh.refresh('USD', 'NZD', 'corr-1')
    expect(first).toMatchObject({ status: 'refreshed', inserted: true, observation: {
      rateDecimal: '1.68473829', maximumAgeSeconds: 3600,
      providerValidUntil: providerExpiry.toISOString(),
      internalValidUntil: '2026-04-01T01:00:00.000Z',
      validUntil: providerExpiry.toISOString(),
    } })
    expect(await firstRefresh.refresh('USD', 'NZD', 'corr-2'))
      .toMatchObject({ status: 'refreshed', inserted: false })

    const secondAt = new Date('2026-04-01T00:30:00.000Z')
    const secondProvider = new FakeNzdValuationProvider([{ baseAsset: 'USD', quoteCurrency: 'NZD',
      rateDecimal: '1.7', observedAt: secondAt, providerReference: 'market-tick-2' }])
    await new ValuationRateRefreshService(pool, rateRepository, secondProvider, 3600,
      logger, () => secondAt, randomUUID).refresh('USD', 'NZD', 'corr-3')
    expect((await pool.query(`SELECT rate_decimal FROM valuation_rate_observations
      ORDER BY observed_at`)).rows.map(({ rate_decimal }) => rate_decimal))
      .toEqual(['1.68473829', '1.7'])

    const id = first.status === 'refreshed' ? first.observation.id : ''
    await expect(pool.query('UPDATE valuation_rate_observations SET rate_decimal=$2 WHERE id=$1',
      [id, '2'])).rejects.toThrow(/append only/)
    await expect(pool.query('DELETE FROM valuation_rate_observations WHERE id=$1', [id]))
      .rejects.toThrow(/append only/)
  })

  it('isolates lookups by provider and policy and respects historical time boundaries', async () => {
    const lookup = new ValuationRateLookupService(pool, rateRepository, logger)
    await insertObservation(pool, { provider: 'fake', policyVersion: VALUATION_RATE_POLICY_VERSION,
      baseAsset: 'USD', quoteCurrency: 'NZD', rateDecimal: '1.5',
      observedAt: new Date('2026-04-01T10:00:00.000Z'), maximumAgeSeconds: 3600 })
    await insertObservation(pool, { provider: 'other-provider', policyVersion: VALUATION_RATE_POLICY_VERSION,
      baseAsset: 'USD', quoteCurrency: 'NZD', rateDecimal: '9',
      observedAt: new Date('2026-04-01T11:20:00.000Z') })
    await insertObservation(pool, { provider: 'fake', policyVersion: 'other-policy',
      baseAsset: 'USD', quoteCurrency: 'NZD', rateDecimal: '8',
      observedAt: new Date('2026-04-01T11:25:00.000Z') })
    await insertObservation(pool, { provider: 'fake', policyVersion: VALUATION_RATE_POLICY_VERSION,
      baseAsset: 'USD', quoteCurrency: 'NZD', rateDecimal: '1.6',
      observedAt: new Date('2026-04-01T12:00:00.000Z') })
    await insertObservation(pool, { provider: 'fake', policyVersion: VALUATION_RATE_POLICY_VERSION,
      baseAsset: 'CAD', quoteCurrency: 'NZD', rateDecimal: '1.2',
      observedAt: new Date('2026-04-01T10:00:00.000Z'),
      receivedAt: new Date('2026-04-01T12:00:00.000Z') })

    expect(await lookup.find({ ...standardScope, baseAsset: 'USD', quoteCurrency: 'NZD',
      at: '2026-04-01T10:30:00.000Z' }))
      .toMatchObject({ status: 'valid', observation: { rateDecimal: '1.5' } })
    const stale = await lookup.find({ ...standardScope, baseAsset: 'USD', quoteCurrency: 'NZD',
      at: '2026-04-01T11:30:00.000Z' })
    expect(stale).toMatchObject({ status: 'stale', observation: { rateDecimal: '1.5' } })
    const valid = await lookup.find({ provider: 'other-provider',
      policyVersion: VALUATION_RATE_POLICY_VERSION, baseAsset: 'USD', quoteCurrency: 'NZD',
      at: '2026-04-01T11:30:00.000Z' })
    expect(valid).toMatchObject({ status: 'valid', observation: { rateDecimal: '9' } })
    expect(await lookup.find({ ...standardScope, baseAsset: 'USD', quoteCurrency: 'NZD',
      at: '2026-04-01T09:59:59.999Z' })).toEqual({ status: 'unavailable' })
    expect(await lookup.find({ ...standardScope, baseAsset: 'EUR', quoteCurrency: 'NZD',
      at: '2026-04-01T11:30:00.000Z' })).toEqual({ status: 'unavailable' })
    expect(await lookup.find({ ...standardScope, baseAsset: 'CAD', quoteCurrency: 'NZD',
      at: '2026-04-01T11:30:00.000Z' })).toEqual({ status: 'unavailable' })
    expect(await lookup.find({ provider: 'fake', policyVersion: 'missing-policy',
      baseAsset: 'USD', quoteCurrency: 'NZD', at: '2026-04-01T11:30:00.000Z' }))
      .toEqual({ status: 'unavailable' })
  })

  it('filters metadata and rejects malformed rows and conflicting provider identities', async () => {
    const at = new Date('2026-04-01T12:00:00.000Z')
    const provider = new FakeNzdValuationProvider([{ baseAsset: 'ETH', quoteCurrency: 'NZD',
      rateDecimal: '5432.1000', observedAt: at, providerReference: 'global-ref-1',
      metadata: { source: 'fixture', feed: 'test-feed', secret: 'discard' } }])
    await new ValuationRateRefreshService(pool, rateRepository, provider, 120, logger,
      () => at).refresh('ETH', 'NZD', 'metadata')
    expect((await pool.query(`SELECT metadata FROM valuation_rate_observations
      WHERE provider_reference='global-ref-1'`)).rows[0].metadata)
      .toEqual({ feed: 'test-feed', source: 'fixture' })

    const conflictProvider = new FakeNzdValuationProvider([{ baseAsset: 'ETH', quoteCurrency: 'NZD',
      rateDecimal: '6000', observedAt: at, providerReference: 'global-ref-1' }])
    await expect(new ValuationRateRefreshService(pool, rateRepository, conflictProvider, 120,
      logger, () => at).refresh('ETH', 'NZD', 'conflict')).rejects.toMatchObject({ code: '23505' })

    await expect(insertObservation(pool, { provider: 'direct', policyVersion: 'policy',
      baseAsset: 'USD', quoteCurrency: 'NZD', rateDecimal: '0', observedAt: at }))
      .rejects.toMatchObject({ code: '23514' })
    await expect(insertObservation(pool, { provider: 'direct', policyVersion: 'policy',
      baseAsset: 'USD', quoteCurrency: 'NZD', rateDecimal: '1', observedAt: at,
      metadata: { arbitrary: 'payload' } })).rejects.toMatchObject({ code: '23514' })
  })

  it('preserves existing observations when provider refresh fails', async () => {
    const at = new Date('2026-04-01T12:00:00.000Z')
    const provider = new FakeNzdValuationProvider([{ baseAsset: 'BTC', quoteCurrency: 'NZD',
      rateDecimal: '123456.789', observedAt: at }])
    const refresh = new ValuationRateRefreshService(pool, rateRepository, provider, 60,
      logger, () => at)
    await refresh.refresh('BTC', 'NZD', 'before-failure')
    const before = await pool.query(`SELECT * FROM valuation_rate_observations`)
    provider.failWith()
    expect(await refresh.refresh('BTC', 'NZD', 'failure'))
      .toEqual({ status: 'provider_failure', retryable: true })
    const after = await pool.query(`SELECT * FROM valuation_rate_observations`)
    expect(after.rows).toEqual(before.rows)
  })

  it('persists immutable, idempotent completed multi-leg valuation evidence', async () => {
    const at = new Date('2026-04-01T12:00:00.000Z')
    const fake = new FakeNzdValuationProvider([
      { baseAsset: 'USDC', quoteCurrency: 'USD', rateDecimal: '1', observedAt: at,
        providerReference: 'usdc-usd-1' },
      { baseAsset: 'USD', quoteCurrency: 'NZD', rateDecimal: '1.68473829', observedAt: at,
        providerReference: 'usd-nzd-1' },
    ])
    const refresh = new ValuationRateRefreshService(pool, rateRepository, fake, 3600,
      logger, () => at)
    const first = await refresh.refresh('USDC', 'USD', 'leg-1')
    const second = await refresh.refresh('USD', 'NZD', 'leg-2')
    if (first.status !== 'refreshed' || second.status !== 'refreshed') {
      throw new Error('Expected valid rate observations')
    }
    const complete = new CompleteNzdValuationService(pool, completionRepository,
      () => at, () => '11111111-1111-4111-8111-111111111111')
    const input = { completionKey: 'future-funding-evidence-1', sourceAsset: 'USDC',
      sourceAmount: '100.000000', valuedAt: at, provider: 'fake',
      validityPolicyVersion: VALUATION_RATE_POLICY_VERSION,
      rateObservations: [first.observation, second.observation] }
    const created = await complete.execute(input)
    expect(created).toMatchObject({ inserted: true, valuation: {
      sourceAmount: '100', grossNzdAmount: '168.473829', finalNzdAmount: '168.47',
      finalNzdMinorUnits: '16847', legs: [
        { position: 0, observationId: first.observation.id, maximumAgeSeconds: 3600 },
        { position: 1, observationId: second.observation.id, maximumAgeSeconds: 3600 },
      ],
    } })
    expect(await complete.execute(input)).toMatchObject({ inserted: false,
      valuation: { id: created.valuation.id } })
    await expect(complete.execute({ ...input, sourceAmount: '101' }))
      .rejects.toBeInstanceOf(CompletedValuationIdentityConflictError)
    await expect(pool.query(`UPDATE completed_nzd_valuations SET final_nzd_amount='1.00'
      WHERE id=$1`, [created.valuation.id])).rejects.toThrow(/append only/)
    await expect(pool.query(`DELETE FROM completed_nzd_valuation_legs WHERE valuation_id=$1`,
      [created.valuation.id])).rejects.toThrow(/append only/)
  })
})

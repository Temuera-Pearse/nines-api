import express from 'express'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'

import { createLocalPlayerFixtureRouter } from './localPlayerFixtureRoutes.js'
import { errorHandler } from '../../shared/http/errorHandler.js'

const secret = 'local-player-fixture-test-secret-v1'

function app(options: { kycStatus?: string; accountStatus?: string } = {}) {
  const getCurrentPlayer = { execute: vi.fn()
    .mockResolvedValueOnce({ playerId: 'player-1', kycStatus: options.kycStatus ?? 'verified',
      accountStatus: options.accountStatus ?? 'restricted' })
    .mockResolvedValue({ playerId: 'player-1', kycStatus: 'verified', accountStatus: 'active',
      permissions: { placeWager: true } }) }
  const changeAccountStatus = { execute: vi.fn(async () => ({ id: 'player-1',
    accountStatus: 'active' })) }
  const application = express()
  application.use(express.json())
  application.use((request: any, _response, next) => {
    request.context = { correlationId: 'fixture-correlation', logger: {
      warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn(), fatal: vi.fn(),
    } }
    next()
  })
  application.use(createLocalPlayerFixtureRouter({
    requireIdentity: ((request: any, _response: any, next: any) => {
      request.identity = { subject: 'auth0|fixture-player' }
      next()
    }) as never,
    getCurrentPlayer: getCurrentPlayer as never,
    changeAccountStatus: changeAccountStatus as never,
    secret,
  }))
  application.use(errorHandler)
  return { application, getCurrentPlayer, changeAccountStatus }
}

describe('local player activation fixture', () => {
  it('rejects missing and incorrect fixture authentication', async () => {
    const missing = await request(app().application).post('/activate').send({})
    expect(missing.status).toBe(403)
    expect(missing.body.error.code).toBe('LOCAL_PLAYER_FIXTURE_AUTH_FAILED')

    const incorrect = await request(app().application).post('/activate')
      .set('x-nines-local-fixture-secret', 'incorrect-secret-that-is-long-enough').send({})
    expect(incorrect.status).toBe(403)
    expect(incorrect.body.error.code).toBe('LOCAL_PLAYER_FIXTURE_AUTH_FAILED')
  })

  it('requires verified KYC before using the audited status transition', async () => {
    const harness = app({ kycStatus: 'pending' })
    const response = await request(harness.application).post('/activate')
      .set('x-nines-local-fixture-secret', secret).send({})
    expect(response.status).toBe(409)
    expect(response.body.error.code).toBe('LOCAL_PLAYER_FIXTURE_KYC_REQUIRED')
    expect(harness.changeAccountStatus.execute).not.toHaveBeenCalled()
  })

  it('activates only the authenticated player and is safely repeatable', async () => {
    const harness = app()
    const response = await request(harness.application).post('/activate')
      .set('x-nines-local-fixture-secret', secret).send({})
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ playerId: 'player-1', accountStatus: 'active' })
    expect(harness.changeAccountStatus.execute).toHaveBeenCalledWith({
      playerId: 'player-1', toStatus: 'active',
      reasonCode: 'LOCAL_PLAYER_FIXTURE_ACTIVATION',
    }, {
      actorType: 'local_fixture', actorId: 'auth0|fixture-player',
      correlationId: 'fixture-correlation',
    })

    const alreadyActive = app({ accountStatus: 'active' })
    expect((await request(alreadyActive.application).post('/activate')
      .set('x-nines-local-fixture-secret', secret).send({})).status).toBe(200)
    expect(alreadyActive.changeAccountStatus.execute).not.toHaveBeenCalled()
  })
})

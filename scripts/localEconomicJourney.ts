import { createServer, type Server } from 'node:http'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { Client, Pool } from 'pg'

import { HmacServiceAuthenticator } from '../src/shared/security/ServiceMessageAuthentication.js'
import { canonicalizeJson, type CanonicalJson } from '../src/shared/contracts/canonicalJson.js'

const apiDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const workspaceDirectory = path.resolve(apiDirectory, '..')
const backendDirectory = path.join(workspaceDirectory, 'nines-back-end')
const financialDirectory = path.join(workspaceDirectory, 'nines-financial')
const frontendDirectory = path.join(workspaceDirectory, 'nines-front-end')

const postgresBase = 'postgresql://nines_p2:nines_p2_local_only@127.0.0.1:55432'
const databaseNames = {
  api: 'nines_api_p12_test',
  backend: 'nines_backend_p12_test',
  financial: 'nines_financial_p12_test',
} as const
const databaseUrls = Object.fromEntries(Object.entries(databaseNames)
  .map(([service, name]) => [service, `${postgresBase}/${name}`])) as Record<keyof typeof databaseNames, string>

const ports = { issuer: 3210, backend: 3211, api: 3212, financial: 3213,
  frontend: 3214 } as const
const origins = {
  issuer: `http://127.0.0.1:${ports.issuer}/`,
  backend: `http://127.0.0.1:${ports.backend}`,
  api: `http://127.0.0.1:${ports.api}`,
  financial: `http://127.0.0.1:${ports.financial}`,
  frontend: `http://127.0.0.1:${ports.frontend}`,
} as const
const audience = 'https://nines-api.p12.local'
const apiFinancialKey = 'p12-api-financial-v1'
const apiFinancialSecret = 'p12-local-api-to-financial-hmac-secret-v1'
const apiBackendKey = 'p12-api-backend-v1'
const apiBackendSecret = 'p12-local-api-to-backend-hmac-secret-v1'
const backendFinancialKey = 'p12-backend-financial-v1'
const backendFinancialSecret = 'p12-local-backend-to-financial-hmac-secret-v1'
const cryptoWebhookSecret = 'p12-local-fake-crypto-webhook-secret'
const localPlayerFixtureSecret = 'p12-local-player-fixture-secret-v1'
const fixedRaceSeed = 'p12-economic-journey'
const expectedWinner = 'horse-2'
const issuedMinor = 100_000_000n
const stakeMinor = 20_000_000n

type JsonObject = Record<string, unknown>
type ManagedProcess = { name: string; process: ChildProcessWithoutNullStreams; log: string[] }
type RecoveryHooks = {
  restartApi(): Promise<void>
  stopFinancial(): Promise<void>
  startFinancial(): Promise<void>
  restartFinancial(): Promise<void>
  restartBackend(): Promise<void>
  restartPostgres(): Promise<void>
}
const children: ManagedProcess[] = []
const processRecoveryEnabled = process.env.NINES_P13_PROCESS_RECOVERY === '1'
const withdrawalJourneyEnabled = process.env.NINES_P15_WITHDRAWAL === '1'
const browserJourneyEnabled = process.env.NINES_P16_BROWSER === '1'

type BrowserControl = {
  stopApi(): Promise<void>
  startApi(): Promise<void>
  stopFinancial(): Promise<void>
  startFinancial(): Promise<void>
  reconcile(playerId: string): Promise<JsonObject>
}
let browserControl: BrowserControl | null = null
const browserControlSecret = randomUUID()

function baseEnvironment(): NodeJS.ProcessEnv {
  return { ...process.env, NODE_ENV: 'development' }
}

async function resetDatabases(): Promise<void> {
  const control = new Client({ connectionString: `${postgresBase}/postgres` })
  await control.connect()
  try {
    for (const databaseName of Object.values(databaseNames)) {
      assert.match(databaseName, /^nines_(api|backend|financial)_p12_test$/)
      await control.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()', [databaseName])
      await control.query(`DROP DATABASE IF EXISTS ${databaseName}`)
      await control.query(`CREATE DATABASE ${databaseName} OWNER nines_p2`)
    }
  } finally {
    await control.end()
  }
}

async function removeDatabases(): Promise<void> {
  const control = new Client({ connectionString: `${postgresBase}/postgres` })
  await control.connect()
  try {
    for (const databaseName of Object.values(databaseNames)) {
      assert.match(databaseName, /^nines_(api|backend|financial)_p12_test$/)
      await control.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()', [databaseName])
      await control.query(`DROP DATABASE IF EXISTS ${databaseName}`)
    }
  } finally {
    await control.end()
  }
}

async function run(command: string, args: string[], cwd: string,
  environment: NodeJS.ProcessEnv): Promise<void> {
  const child = spawn(command, args, { cwd, env: environment, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', (chunk) => { output += String(chunk) })
  child.stderr.on('data', (chunk) => { output += String(chunk) })
  const [code] = await once(child, 'exit') as [number | null]
  if (code !== 0) throw new Error(`${command} ${args.join(' ')} failed (${code})\n${output}`)
}

async function migrate(): Promise<void> {
  await run(process.execPath, ['--import', 'tsx', 'src/cli/migrate.ts'], apiDirectory,
    { ...baseEnvironment(), DATABASE_URL: databaseUrls.api, AUTH0_ISSUER: origins.issuer,
      AUTH0_AUDIENCE: audience })
  await run(path.join(backendDirectory, 'node_modules/.bin/tsx'), ['scripts/migrate.ts'],
    backendDirectory, { ...baseEnvironment(), DATABASE_URL: databaseUrls.backend,
      NINES_RACE_DATA_PERSISTENCE_ENABLED: 'true' })
  await run(path.join(financialDirectory, 'node_modules/.bin/tsx'), ['scripts/migrate.ts'],
    financialDirectory, { ...baseEnvironment(), DATABASE_URL: databaseUrls.financial })
}

function startService(name: string, cwd: string, environment: NodeJS.ProcessEnv): ManagedProcess {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd, env: environment, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const managed = { name, process: child, log: [] as string[] }
  const capture = (chunk: Buffer) => {
    managed.log.push(...String(chunk).split('\n').filter(Boolean))
    if (managed.log.length > 80) managed.log.splice(0, managed.log.length - 80)
  }
  child.stdout.on('data', capture)
  child.stderr.on('data', capture)
  children.push(managed)
  return managed
}

async function stopService(managed: ManagedProcess): Promise<void> {
  const child = managed.process
  if (child.exitCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 5_000))])
  if (child.exitCode === null) child.kill('SIGKILL')
}

async function stopServices(): Promise<void> {
  await Promise.all(children.map(stopService))
}

async function waitFor(url: string, process?: ManagedProcess, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (process?.process.exitCode !== null) {
      throw new Error(`${process.name} exited before readiness\n${process.log.join('\n')}`)
    }
    try {
      const response = await fetch(url)
      if (response.ok) return
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`Timed out waiting for ${url}${process ? `\n${process.log.join('\n')}` : ''}`)
}

async function jsonRequest(url: string, options: RequestInit = {}): Promise<{status: number; body: any}> {
  const response = await fetch(url, options)
  const body = await response.json().catch(() => null)
  return { status: response.status, body }
}

function bearer(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...extra }
}

async function poll<T>(description: string, work: () => Promise<T>,
  ready: (value: T) => boolean, timeoutMs = 90_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let latest: T | undefined
  while (Date.now() < deadline) {
    latest = await work()
    if (ready(latest)) return latest
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`Timed out waiting for ${description}: ${JSON.stringify(latest)}`)
}

async function waitForPostgres(timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let latest: unknown
  while (Date.now() < deadline) {
    const client = new Client({ connectionString: `${postgresBase}/postgres`,
      connectionTimeoutMillis: 1_000 })
    try {
      await client.connect()
      await client.query('SELECT 1')
      return
    } catch (error) {
      latest = error
    } finally {
      await client.end().catch(() => {})
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`Timed out waiting for PostgreSQL recovery: ${String(latest)}`)
}

interface LocalBrowserSession {
  accessToken: string
  subject: string
  name: string
  email: string
  identity: 'player-a' | 'player-b'
}

async function startIssuer(): Promise<{ server: Server; token: string;
  sessions: Record<'player-a' | 'player-b', LocalBrowserSession> }> {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const key = await exportJWK(publicKey)
  Object.assign(key, { kid: 'p12-local-key', alg: 'RS256', use: 'sig' })
  const createSession = async (identity: 'player-a' | 'player-b', subject: string,
    name: string, email: string): Promise<LocalBrowserSession> => ({
      accessToken: await new SignJWT({ email, email_verified: true, name })
        .setProtectedHeader({ alg: 'RS256', kid: 'p12-local-key' })
        .setIssuer(origins.issuer).setAudience(audience).setSubject(subject)
        .setIssuedAt().setExpirationTime('30m').sign(privateKey),
      subject, name, email, identity,
    })
  const sessions = {
    'player-a': await createSession('player-a', 'local|p16-player-a',
      'P1.6 Player A', 'p16-player-a@nines.local'),
    'player-b': await createSession('player-b', 'local|p16-player-b',
      'P1.6 Player B', 'p16-player-b@nines.local'),
  } as const
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', origins.issuer)
    if (url.pathname === '/.well-known/jwks.json') {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ keys: [key] }))
      return
    }
    if (url.pathname === '/__local-auth/session' && request.method === 'GET') {
      const identity = url.searchParams.get('identity')
      const session = identity === 'player-a' || identity === 'player-b'
        ? sessions[identity] : null
      if (!session) {
        response.statusCode = 400
        response.end(JSON.stringify({ error: 'unknown local identity' }))
        return
      }
      response.setHeader('cache-control', 'no-store')
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(session))
      return
    }
    if (url.pathname.startsWith('/__p16/control/')) {
      if (request.headers['x-p16-control-secret'] !== browserControlSecret || !browserControl) {
        response.statusCode = 403
        response.end(JSON.stringify({ error: 'forbidden' }))
        return
      }
      const action = url.pathname.slice('/__p16/control/'.length)
      void (async () => {
        try {
          if (request.method === 'POST' && action === 'api/stop') await browserControl!.stopApi()
          else if (request.method === 'POST' && action === 'api/start') await browserControl!.startApi()
          else if (request.method === 'POST' && action === 'financial/stop') {
            await browserControl!.stopFinancial()
          } else if (request.method === 'POST' && action === 'financial/start') {
            await browserControl!.startFinancial()
          } else if (request.method === 'GET' && action === 'reconciliation') {
            const playerId = url.searchParams.get('playerId') ?? ''
            const result = await browserControl!.reconcile(playerId)
            response.setHeader('content-type', 'application/json')
            response.end(JSON.stringify(result))
            return
          } else {
            response.statusCode = 404
            response.end(JSON.stringify({ error: 'unknown control action' }))
            return
          }
          response.setHeader('content-type', 'application/json')
          response.end(JSON.stringify({ ok: true }))
        } catch (error) {
          response.statusCode = 500
          response.end(JSON.stringify({ error: String(error) }))
        }
      })()
      return
    }
    response.statusCode = 404
    response.end()
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(ports.issuer, '127.0.0.1', resolve)
  })
  return { server, token: sessions['player-a'].accessToken, sessions }
}

async function prepareBrowserPlayer(session: LocalBrowserSession,
  fundingNines: string): Promise<string> {
  const token = session.accessToken
  const identityKey = session.identity
  const me = await jsonRequest(`${origins.api}/v1/me`, { headers: bearer(token) })
  assert.equal(me.status, 200)
  const playerId = String(me.body.playerId)
  const kyc = await jsonRequest(`${origins.api}/v1/me/kyc/sessions`, {
    method: 'POST', headers: bearer(token, {
      'idempotency-key': `p16-${identityKey}-kyc`,
    }), body: '{}',
  })
  assert.equal(kyc.status, 200)
  const outcome = await jsonRequest(`${origins.api}/dev/kyc/mock/${kyc.body.sessionId}/outcome`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ outcome: 'pass' }),
  })
  assert.equal(outcome.status, 200)
  const activation = await jsonRequest(`${origins.api}/dev/player-fixtures/activate`, {
    method: 'POST', headers: bearer(token, {
      'x-nines-local-fixture-secret': localPlayerFixtureSecret,
    }), body: '{}',
  })
  assert.equal(activation.status, 200)
  assert.equal(activation.body.accountStatus, 'active')
  assert.equal(activation.body.permissions.placeWager, true)
  assert.equal(activation.body.permissions.withdraw, true)

  const funding = await jsonRequest(`${origins.api}/v1/crypto/funding-intents`, {
    method: 'POST', headers: bearer(token, {
      'idempotency-key': `p16-${identityKey}-funding`,
    }), body: JSON.stringify({ asset: 'USDC', amount: fundingNines }),
  })
  assert.equal(funding.status, 200)
  const confirmation = await jsonRequest(`${origins.api}/internal/provider-events/crypto/fake`, {
    method: 'POST', headers: { 'content-type': 'application/json',
      'x-crypto-provider-signature': cryptoWebhookSecret },
    body: JSON.stringify({ providerEventId: `p16-${identityKey}-funding-confirmed`,
      providerReference: funding.body.provider.sessionReference,
      fundingIntentId: funding.body.id, eventType: 'funding.confirmed', status: 'confirmed',
      occurredAt: new Date().toISOString(), asset: 'USDC', amount: fundingNines }),
  })
  assert.equal(confirmation.status, 200)
  const expectedMinor = `${BigInt(fundingNines) * 1_000_000n}`
  await poll(`ledger-backed funding for ${identityKey}`, async () =>
    (await jsonRequest(`${origins.api}/v1/gameplay`, { headers: bearer(token) })).body,
  (state) => state?.balance?.availableMinor === expectedMinor, 30_000)
  return playerId
}

function startFrontend(): ManagedProcess {
  const child = spawn(path.join(frontendDirectory, 'node_modules/.bin/vite'), [
    '--mode', 'p16-local', '--host', '127.0.0.1', '--port', String(ports.frontend),
    '--strictPort', '--open', 'false',
  ], {
    cwd: frontendDirectory,
    env: { ...baseEnvironment(), BROWSER: 'none',
      VITE_PUBLIC_VIEWER_MODE: 'false', VITE_AUTH_ENABLED: 'true',
      VITE_LOCAL_AUTH_ENABLED: 'true',
      VITE_LOCAL_AUTH_SESSION_URL: '/__local-auth/session',
      VITE_AUTH0_AUDIENCE: audience, VITE_NINES_API_URL: '/',
      VITE_KYC_UI_ENABLED: 'false', VITE_DEV_PROXY_TARGET: origins.backend,
      NINES_API_PROXY_TARGET: origins.api, NINES_LOCAL_AUTH_PROXY_TARGET: origins.issuer,
      VITE_NINES_BACKEND_URL: '/', VITE_API_URL: '/', VITE_NINES_WS_URL: '',
      VITE_WS_URL: '', VITE_WS_PATH: '/ws', VITE_WS_MODE: 'plain' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const managed = { name: 'frontend', process: child, log: [] as string[] }
  const capture = (chunk: Buffer) => {
    managed.log.push(...String(chunk).split('\n').filter(Boolean))
    if (managed.log.length > 80) managed.log.splice(0, managed.log.length - 80)
  }
  child.stdout.on('data', capture)
  child.stderr.on('data', capture)
  children.push(managed)
  return managed
}

async function runBrowserTests(playerIds: { playerA: string; playerB: string }): Promise<void> {
  await run(path.join(frontendDirectory, 'node_modules/.bin/playwright'), [
    'test', '--config', 'playwright.p16.config.ts',
  ], frontendDirectory, { ...baseEnvironment(), P16_BASE_URL: origins.frontend,
    P16_CONTROL_URL: origins.issuer, P16_CONTROL_SECRET: browserControlSecret,
    P16_PLAYER_A_ID: playerIds.playerA, P16_PLAYER_B_ID: playerIds.playerB,
    P16_EXPECTED_WINNER: expectedWinner })
}

function serviceEnvironments() {
  const financial = {
    ...baseEnvironment(), PORT: String(ports.financial), NINES_BIND_HOST: '127.0.0.1',
    DATABASE_URL: databaseUrls.financial, NINES_LEGACY_DEPOSIT_PROVIDER_ENABLED: 'false',
    NINES_API_FUNDING_ATTESTATIONS_ENABLED: 'true', NINES_API_PLAYER_GAMEPLAY_ENABLED: 'true',
    NINES_API_PLAYER_WITHDRAWALS_ENABLED: 'true', NINES_LOCAL_WITHDRAWAL_COMPLETION_DELAY_MS: '500',
    NINES_API_AUTH_KEY_ID: apiFinancialKey, NINES_API_AUTH_HMAC_SECRET: apiFinancialSecret,
    NINES_BACKEND_WAGER_INTAKE_ENABLED: 'true', NINES_BACKEND_RACE_LIFECYCLE_ENABLED: 'true',
    NINES_BACKEND_RACE_RESULT_ENABLED: 'true', NINES_RACE_RESULT_RECOVERY_ENABLED: 'true',
    NINES_BACKEND_AUTH_KEY_ID: backendFinancialKey,
    NINES_BACKEND_AUTH_HMAC_SECRET: backendFinancialSecret,
    NINES_SECURITY_EVIDENCE_DELIVERY_ENABLED: 'false',
  }
  const backend = {
    ...baseEnvironment(), PORT: String(ports.backend), DATABASE_URL: databaseUrls.backend,
    NINES_SIMULATION_MODE: 'false', NINES_RACE_DATA_PERSISTENCE_ENABLED: 'true',
    NINES_API_PLAYER_WAGER_ENABLED: '1', NINES_API_AUTH_KEY_ID: apiBackendKey,
    NINES_API_AUTH_HMAC_SECRET: apiBackendSecret, NINES_FINANCIAL_BASE_URL: origins.financial,
    NINES_FINANCIAL_AUTH_KEY_ID: backendFinancialKey,
    NINES_FINANCIAL_AUTH_HMAC_SECRET: backendFinancialSecret,
    NINES_FINANCIAL_RACE_LIFECYCLE_ENABLED: 'true', NINES_RACE_HOUSE_TAKE_BPS: '1000',
    NINES_FINANCIAL_RACE_LIFECYCLE_POLL_INTERVAL_MS: '100',
    NINES_FINANCIAL_RACE_LIFECYCLE_TIMEOUT_MS: '3000',
    NINES_FINANCIAL_RACE_LIFECYCLE_MAX_ATTEMPTS: '3', NINES_FINANCIAL_WAGER_TIMEOUT_MS: '3000',
    NINES_FINANCIAL_WAGER_MAX_ATTEMPTS: '2', BUS_PROVIDER: 'memory', BROADCAST_ROLE: 'leader',
    LEADER_ELECTION: '0', RATE_LIMIT_PROVIDER: 'memory', FIXED_SEED: fixedRaceSeed,
    SEED_MODE: 'deterministic',
  }
  const api = {
    ...baseEnvironment(), PORT: String(ports.api), DATABASE_URL: databaseUrls.api,
    AUTH0_ISSUER: origins.issuer, AUTH0_AUDIENCE: audience,
    CORS_ORIGIN: browserJourneyEnabled ? origins.frontend : 'http://127.0.0.1:5173',
    KYC_PROVIDER: 'fake',
    ENABLE_FAKE_KYC_TEST_ROUTES: 'true', PUBLIC_API_BASE_URL: origins.api,
    ENABLE_LOCAL_PLAYER_FIXTURE_ROUTES: 'true',
    LOCAL_PLAYER_FIXTURE_SECRET: localPlayerFixtureSecret,
    CRYPTO_FUNDING_ENABLED: 'true', CRYPTO_PROVIDER: 'fake',
    CRYPTO_SUPPORTED_ASSETS: 'USDC:6', CRYPTO_FAKE_WEBHOOK_SECRET: cryptoWebhookSecret,
    CRYPTO_FUNDING_ECONOMIC_PROCESSING_MODE: 'legacy_usdc_to_nines_v1',
    FINANCIAL_FUNDING_ATTESTATION_DELIVERY_ENABLED: 'true',
    FINANCIAL_SERVICE_BASE_URL: origins.financial, FINANCIAL_AUTH_KEY_ID: apiFinancialKey,
    FINANCIAL_AUTH_HMAC_SECRET: apiFinancialSecret, PLAYER_GAMEPLAY_ENABLED: 'true',
    PLAYER_WITHDRAWALS_ENABLED: 'true',
    NINES_BACKEND_SERVICE_BASE_URL: origins.backend, NINES_BACKEND_AUTH_KEY_ID: apiBackendKey,
    NINES_BACKEND_AUTH_HMAC_SECRET: apiBackendSecret,
    SECURITY_EVIDENCE_DELIVERY_ENABLED: 'false', SERVICE_DELIVERY_POLL_INTERVAL_MS: '100',
  }
  return { financial, backend, api }
}

async function journey(token: string, recoveryHooks?: RecoveryHooks): Promise<JsonObject> {
  const apiPool = new Pool({ connectionString: databaseUrls.api })
  const backendPool = new Pool({ connectionString: databaseUrls.backend })
  const financialPool = new Pool({ connectionString: databaseUrls.financial })
  try {
    const me = await jsonRequest(`${origins.api}/v1/me`, { headers: bearer(token) })
    assert.equal(me.status, 200)
    assert.equal(me.body.accountStatus, 'restricted')
    const playerId = String(me.body.playerId)

    const kyc = await jsonRequest(`${origins.api}/v1/me/kyc/sessions`, {
      method: 'POST', headers: bearer(token, { 'idempotency-key': 'p12-kyc' }), body: '{}',
    })
    assert.equal(kyc.status, 200)
    const outcome = await jsonRequest(`${origins.api}/dev/kyc/mock/${kyc.body.sessionId}/outcome`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ outcome: 'pass' }),
    })
    assert.equal(outcome.status, 200)
    assert.equal(outcome.body.kycStatus, 'verified')
    const activation = await jsonRequest(`${origins.api}/dev/player-fixtures/activate`, {
      method: 'POST', headers: bearer(token,
        { 'x-nines-local-fixture-secret': localPlayerFixtureSecret }), body: '{}',
    })
    assert.equal(activation.status, 200)
    assert.equal(activation.body.accountStatus, 'active')
    const eligible = await jsonRequest(`${origins.api}/v1/me`, { headers: bearer(token) })
    assert.equal(eligible.body.permissions.placeWager, true)

    const funding = await jsonRequest(`${origins.api}/v1/crypto/funding-intents`, {
      method: 'POST', headers: bearer(token, { 'idempotency-key': 'p12-funding' }),
      body: JSON.stringify({ asset: 'USDC', amount: '100' }),
    })
    assert.equal(funding.status, 200)
    const confirmedAt = new Date().toISOString()
    const confirmation = await jsonRequest(`${origins.api}/internal/provider-events/crypto/fake`, {
      method: 'POST', headers: { 'content-type': 'application/json',
        'x-crypto-provider-signature': cryptoWebhookSecret },
      body: JSON.stringify({ providerEventId: 'p12-funding-confirmed',
        providerReference: funding.body.provider.sessionReference, fundingIntentId: funding.body.id,
        eventType: 'funding.confirmed', status: 'confirmed', occurredAt: confirmedAt,
        asset: 'USDC', amount: '100' }),
    })
    assert.equal(confirmation.status, 200)
    assert.equal(confirmation.body.fundingStatus, 'confirmed')

    if (recoveryHooks) await recoveryHooks.restartApi()

    const funded = await poll('ledger-backed NINES issuance', async () =>
      (await jsonRequest(`${origins.api}/v1/gameplay`, { headers: bearer(token) })).body,
    (state) => state?.balance?.availableMinor === issuedMinor.toString(), 30_000)
    assert.equal(funded.balance.lockedMinor, '0')

    const race = await poll('an open deterministic authoritative race', async () => {
      const response = await jsonRequest(`${origins.backend}/race/current`)
      return response.status === 200 ? response.body : null
    }, (current) => Boolean(current?.raceRef && current?.entrants?.some(
      (entry: {id?: string}) => entry.id === expectedWinner) &&
      Date.parse(current.bettingClosesAt) - Date.now() >
        (recoveryHooks ? 12_000 : 4_000)), 90_000)
    assert.equal(race.phase === 'idle' || race.phase === 'countdown', true)
    const raceRef = String(race.raceRef)

    const place = (idempotencyKey: string, amount: bigint, selectionId = expectedWinner) =>
      jsonRequest(`${origins.api}/v1/wagers`, { method: 'POST',
        headers: bearer(token, { 'idempotency-key': idempotencyKey }),
        body: JSON.stringify({ raceRef, selectionId, stakeMinor: amount.toString() }) })

    const insufficient = await place('p12-insufficient', issuedMinor + 1n)
    assert.equal(insufficient.status, 200)
    assert.equal(insufficient.body.result, 'rejected')
    assert.equal(insufficient.body.rejectionCode, 'INSUFFICIENT_FUNDS')

    if (recoveryHooks) {
      await recoveryHooks.stopFinancial()
      const unavailable = await place('p12-wager', stakeMinor)
      assert.ok(unavailable.status >= 500)
      await recoveryHooks.startFinancial()
    }
    const accepted = await place('p12-wager', stakeMinor)
    assert.equal(accepted.status, 200)
    assert.equal(accepted.body.result, 'accepted')
    if (recoveryHooks) {
      await recoveryHooks.restartFinancial()
      await recoveryHooks.restartPostgres()
    }
    const duplicate = await place('p12-wager', stakeMinor)
    assert.equal(duplicate.status, 200)
    assert.equal(duplicate.body.result, 'replayed')
    assert.equal(duplicate.body.betId, accepted.body.betId)
    assert.equal(duplicate.body.reservationTransactionId, accepted.body.reservationTransactionId)

    const reserved = await jsonRequest(`${origins.api}/v1/gameplay?raceRef=${raceRef}`,
      { headers: bearer(token) })
    assert.equal(reserved.status, 200)
    assert.equal(reserved.body.balance.availableMinor, (issuedMinor - stakeMinor).toString())
    assert.equal(reserved.body.balance.lockedMinor, stakeMinor.toString())

    await poll('authoritative wager close', async () =>
      (await jsonRequest(`${origins.backend}/race/current`)).body,
    (current) => current?.raceRef === raceRef && ['race_running', 'race_finished', 'results_showing'].includes(current.phase),
    45_000)
    if (recoveryHooks) await recoveryHooks.restartBackend()
    const closed = await place('p12-after-close', 1_000_000n)
    assert.equal(closed.status, 200)
    assert.equal(closed.body.result, 'rejected')
    assert.ok(['BETTING_WINDOW_CLOSED', 'POOL_NOT_OPEN'].includes(closed.body.rejectionCode))

    if (recoveryHooks) {
      await recoveryHooks.stopFinancial()
      const pendingResult = await poll('durable result awaiting Financial recovery', async () => {
        const result = await backendPool.query<{delivered_at: Date | null}>(
          'SELECT delivered_at FROM race_result_outbox WHERE race_ref=$1', [raceRef])
        return result.rows[0] ?? null
      }, (result) => Boolean(result && result.delivered_at === null), 45_000)
      assert.equal(pendingResult!.delivered_at, null)
      await recoveryHooks.startFinancial()
    }

    const settled = await poll('authoritative result delivery and settlement', async () =>
      (await jsonRequest(`${origins.api}/v1/gameplay?raceRef=${raceRef}`,
        { headers: bearer(token) })).body,
    (state) => state?.wagers?.some((wager: JsonObject) =>
      wager.betId === accepted.body.betId && wager.settlementStatus === 'completed'), 45_000)
    const wager = settled.wagers.find((entry: JsonObject) => entry.betId === accepted.body.betId)
    assert.equal(wager.winningSelectionId, expectedWinner)
    assert.equal(wager.status, 'settled_win')
    const payoutMinor = BigInt(wager.payoutMinor)
    assert.equal(settled.balance.availableMinor,
      (issuedMinor - stakeMinor + payoutMinor).toString())
    assert.equal(settled.balance.lockedMinor, '0')

    const outbox = await backendPool.query<{payload: CanonicalJson}>(
      'SELECT payload FROM race_result_outbox WHERE race_ref=$1 AND delivered_at IS NOT NULL', [raceRef])
    assert.equal(outbox.rowCount, 1)
    const resultPayload = outbox.rows[0]!.payload
    const authenticator = new HmacServiceAuthenticator({ serviceId: 'nines-back-end',
      keyId: backendFinancialKey, secret: backendFinancialSecret, environment: 'development' })
    const resultPath = '/internal/v1/race-results'
    const replayResult = await jsonRequest(`${origins.financial}${resultPath}`, { method: 'POST',
      headers: { ...authenticator.sign('POST', resultPath, resultPayload),
        'content-type': 'application/json' }, body: canonicalizeJson(resultPayload) })
    assert.equal(replayResult.status, 200)
    assert.equal(replayResult.body.result, 'replayed')

    const reconciliation = await financialPool.query<{
      available_minor: string; locked_minor: string; bet_status: string; stake_minor: string;
      completed_settlements: string; reservations: string; captures: string; payouts: string;
      ledger_mismatches: string; unbalanced_transactions: string; nonterminal_bets: string;
      payout_minor: string;
      house_take_minor: string; net_pool_minor: string; accepted_stake_minor: string;
    }>(`SELECT
      (SELECT balance_minor::text FROM account_balances WHERE account_id=pa.available_account_id) available_minor,
      (SELECT balance_minor::text FROM account_balances WHERE account_id=pa.locked_account_id) locked_minor,
      (SELECT status FROM financial_bets WHERE bet_id=$2) bet_status,
      (SELECT stake_minor::text FROM financial_bets WHERE bet_id=$2) stake_minor,
      (SELECT count(*)::text FROM settlement_runs WHERE race_id=pool.race_id AND status='completed') completed_settlements,
      (SELECT count(*)::text FROM ledger_transactions WHERE transaction_type='bet_reserve' AND reference_id=$2) reservations,
      (SELECT count(*)::text FROM ledger_transactions WHERE transaction_type='bet_capture' AND reference_id=$2) captures,
      (SELECT count(*)::text FROM ledger_transactions WHERE transaction_type='settlement_payout' AND reference_id=$2) payouts,
      (SELECT count(*)::text FROM account_balances balance WHERE balance.balance_minor < 0 OR
        balance.total_debits_minor <> COALESCE((SELECT sum(entry.amount_minor) FROM ledger_entries entry
          WHERE entry.account_id=balance.account_id AND entry.direction='debit'),0) OR
        balance.total_credits_minor <> COALESCE((SELECT sum(entry.amount_minor) FROM ledger_entries entry
          WHERE entry.account_id=balance.account_id AND entry.direction='credit'),0) OR
        balance.balance_minor <> CASE balance.normal_balance
          WHEN 'debit' THEN balance.total_debits_minor-balance.total_credits_minor
          ELSE balance.total_credits_minor-balance.total_debits_minor END) ledger_mismatches,
      (SELECT count(*)::text FROM (SELECT transaction_id FROM ledger_entries GROUP BY transaction_id
        HAVING sum(CASE WHEN direction='debit' THEN amount_minor ELSE 0 END) <>
          sum(CASE WHEN direction='credit' THEN amount_minor ELSE 0 END)) broken) unbalanced_transactions,
      (SELECT count(*)::text FROM financial_bets WHERE race_id=pool.race_id AND status IN ('accepted','settlement_pending')) nonterminal_bets,
      COALESCE((SELECT item->>'payoutMinor' FROM settlement_runs run,
        jsonb_array_elements(run.result_snapshot->'settledBets') item
        WHERE run.race_id=pool.race_id AND run.status='completed' AND item->>'betId'=$2 LIMIT 1),'0') payout_minor,
      (SELECT house_take_minor::text FROM settlement_runs WHERE race_id=pool.race_id AND status='completed') house_take_minor,
      (SELECT net_pool_minor::text FROM settlement_runs WHERE race_id=pool.race_id AND status='completed') net_pool_minor,
      (SELECT total_pool_minor::text FROM settlement_runs WHERE race_id=pool.race_id AND status='completed') accepted_stake_minor
      FROM player_accounts pa CROSS JOIN LATERAL
        (SELECT race_id FROM race_pools WHERE race_ref=$3) pool
      WHERE pa.user_id=$1 AND pa.currency='NINES'`, [playerId, accepted.body.betId, raceRef])
    assert.equal(reconciliation.rowCount, 1)
    const row = reconciliation.rows[0]!
    assert.equal(row.available_minor, settled.balance.availableMinor)
    assert.equal(row.locked_minor, '0')
    assert.equal(row.bet_status, 'settled_win')
    assert.equal(row.stake_minor, stakeMinor.toString())
    assert.equal(row.completed_settlements, '1')
    assert.equal(row.reservations, '1')
    assert.equal(row.captures, '1')
    assert.equal(row.payouts, '1')
    assert.equal(row.ledger_mismatches, '0')
    assert.equal(row.unbalanced_transactions, '0')
    assert.equal(row.nonterminal_bets, '0')
    assert.equal(row.payout_minor, payoutMinor.toString())
    assert.equal(row.accepted_stake_minor, stakeMinor.toString())
    assert.equal(row.house_take_minor, (stakeMinor / 10n).toString())
    assert.equal(row.net_pool_minor, (stakeMinor - stakeMinor / 10n).toString())
    assert.equal(payoutMinor, stakeMinor - stakeMinor / 10n)

    const rejectedEffects = await financialPool.query<{rejected_bets: string; transactions: string}>(
      `SELECT (SELECT count(*)::text FROM financial_bets WHERE bet_id IN ($1,$2) AND status='rejected') rejected_bets,
       (SELECT count(*)::text FROM ledger_transactions WHERE reference_id IN ($1,$2)) transactions`,
      [insufficient.body.betId, closed.body.betId])
    assert.deepEqual(rejectedEffects.rows[0], { rejected_bets: '2', transactions: '0' })

    const identityEvidence = await apiPool.query<{
      identities: string; verified_profiles: string; activation_transitions: string;
      activation_audits: string;
    }>(
      `SELECT (SELECT count(*)::text FROM authentication_identities WHERE player_id=$1) identities,
       (SELECT count(*)::text FROM player_kyc_profiles WHERE player_id=$1 AND status='verified') verified_profiles,
       (SELECT count(*)::text FROM player_account_status_transitions WHERE player_id=$1
         AND from_status='restricted' AND to_status='active'
         AND reason_code='LOCAL_PLAYER_FIXTURE_ACTIVATION' AND actor_type='local_fixture') activation_transitions,
       (SELECT count(*)::text FROM audit_events WHERE player_id=$1
         AND action='player.account_status_changed' AND outcome='success'
         AND reason_code='LOCAL_PLAYER_FIXTURE_ACTIVATION' AND actor_type='local_fixture') activation_audits`,
      [playerId])
    assert.deepEqual(identityEvidence.rows[0], { identities: '1', verified_profiles: '1',
      activation_transitions: '1', activation_audits: '1' })

    let withdrawalReport: JsonObject | null = null
    if (withdrawalJourneyEnabled) {
      const amountMinor = 10_000_000n
      const requestWithdrawal = () => jsonRequest(`${origins.api}/v1/withdrawals`, {
        method: 'POST', headers: bearer(token, { 'idempotency-key': 'p15-withdrawal' }),
        body: JSON.stringify({ amountMinor: amountMinor.toString() }),
      })
      const requested = await requestWithdrawal()
      assert.equal(requested.status, 201)
      assert.equal(requested.body.withdrawals[0].status, 'provider_pending')
      assert.equal(requested.body.balance.availableMinor,
        (BigInt(row.available_minor) - amountMinor).toString())
      assert.equal(requested.body.balance.lockedMinor, amountMinor.toString())
      const duplicateWithdrawal = await requestWithdrawal()
      assert.equal(duplicateWithdrawal.status, 201)
      assert.equal(duplicateWithdrawal.body.withdrawals[0].withdrawalRequestId,
        requested.body.withdrawals[0].withdrawalRequestId)
      if (recoveryHooks) await recoveryHooks.restartFinancial()
      const completedWithdrawal = await poll('local simulated withdrawal completion', async () =>
        (await jsonRequest(`${origins.api}/v1/withdrawals`, { headers: bearer(token) })).body,
      (state) => state?.withdrawals?.some((entry: JsonObject) =>
        entry.withdrawalRequestId === requested.body.withdrawals[0].withdrawalRequestId &&
        entry.status === 'completed'), 30_000)
      assert.equal(completedWithdrawal.balance.availableMinor,
        (BigInt(row.available_minor) - amountMinor).toString())
      assert.equal(completedWithdrawal.balance.lockedMinor, '0')
      const withdrawalLedger = await financialPool.query<{
        reserves: string; finalizations: string; available_minor: string; locked_minor: string;
        negative_balances: string; unbalanced_transactions: string;
      }>(`SELECT
        (SELECT count(*)::text FROM ledger_transactions WHERE transaction_type='withdrawal_reserve'
          AND reference_id=$2) reserves,
        (SELECT count(*)::text FROM ledger_transactions WHERE transaction_type='withdrawal_finalized'
          AND reference_id=$2) finalizations,
        (SELECT balance_minor::text FROM account_balances WHERE account_id=pa.available_account_id) available_minor,
        (SELECT balance_minor::text FROM account_balances WHERE account_id=pa.locked_account_id) locked_minor,
        (SELECT count(*)::text FROM account_balances WHERE balance_minor < 0) negative_balances,
        (SELECT count(*)::text FROM (SELECT transaction_id FROM ledger_entries GROUP BY transaction_id
          HAVING sum(CASE WHEN direction='debit' THEN amount_minor ELSE 0 END) <>
            sum(CASE WHEN direction='credit' THEN amount_minor ELSE 0 END)) broken) unbalanced_transactions
        FROM player_accounts pa WHERE pa.user_id=$1 AND pa.currency='NINES'`,
      [playerId, requested.body.withdrawals[0].withdrawalRequestId])
      assert.deepEqual(withdrawalLedger.rows[0], { reserves: '1', finalizations: '1',
        available_minor: completedWithdrawal.balance.availableMinor, locked_minor: '0',
        negative_balances: '0', unbalanced_transactions: '0' })
      withdrawalReport = { withdrawalRequestId: requested.body.withdrawals[0].withdrawalRequestId,
        amountMinor: amountMinor.toString(), initialAvailableMinor: row.available_minor,
        finalAvailableMinor: completedWithdrawal.balance.availableMinor,
        duplicateRequestId: duplicateWithdrawal.body.withdrawals[0].withdrawalRequestId,
        status: 'completed', lockedMinor: '0', ledgerMismatches: 0,
        unbalancedTransactions: 0, financialRestarted: Boolean(recoveryHooks) }
    }

    return { playerId, raceRef, winner: wager.winningSelectionId,
      initialBalanceMinor: issuedMinor.toString(), stakeMinor: stakeMinor.toString(),
      payoutMinor: payoutMinor.toString(), houseTakeMinor: row.house_take_minor,
      finalBalanceMinor: row.available_minor, duplicateWagerResult: duplicate.body.result,
      duplicateResultDelivery: replayResult.body.result, lockedMinor: row.locked_minor,
      ledgerMismatches: Number(row.ledger_mismatches),
      unbalancedTransactions: Number(row.unbalanced_transactions),
      processRecovery: Boolean(recoveryHooks), ...(withdrawalReport ? { withdrawal: withdrawalReport } : {}) }
  } finally {
    await Promise.all([apiPool.end(), backendPool.end(), financialPool.end()])
  }
}

async function main(): Promise<void> {
  let issuer: Awaited<ReturnType<typeof startIssuer>> | null = null
  try {
    await resetDatabases()
    issuer = await startIssuer()
    await migrate()
    const environment = serviceEnvironments()
    let financial = startService('financial', financialDirectory, environment.financial)
    await waitFor(`${origins.financial}/ready`, financial)
    let backend = startService('backend', backendDirectory, environment.backend)
    await waitFor(`${origins.backend}/health`, backend)
    let api = startService('api', apiDirectory, environment.api)
    await waitFor(`${origins.api}/health/ready`, api)
    if (browserJourneyEnabled) {
      const playerA = await prepareBrowserPlayer(issuer.sessions['player-a'], '100')
      const playerB = await prepareBrowserPlayer(issuer.sessions['player-b'], '40')
      const startApi = async () => {
        if (api.process.exitCode === null) return
        api = startService('api', apiDirectory, environment.api)
        await waitFor(`${origins.api}/health/ready`, api)
      }
      const startFinancial = async () => {
        if (financial.process.exitCode === null) return
        financial = startService('financial', financialDirectory, environment.financial)
        await waitFor(`${origins.financial}/ready`, financial)
      }
      browserControl = {
        stopApi: () => stopService(api),
        startApi,
        stopFinancial: () => stopService(financial),
        startFinancial,
        reconcile: async (playerId) => {
          assert.match(playerId, /^[0-9a-f-]{36}$/i)
          const pool = new Pool({ connectionString: databaseUrls.financial })
          try {
            const result = await pool.query<{
              available_minor: string; locked_minor: string; negative_balances: string;
              unbalanced_transactions: string; withdrawal_reserves: string;
              withdrawal_finalizations: string; accepted_bet_reservations: string;
            }>(`SELECT
              coalesce((SELECT balance_minor FROM account_balances
                WHERE account_id=pa.available_account_id), 0)::text available_minor,
              coalesce((SELECT balance_minor FROM account_balances
                WHERE account_id=pa.locked_account_id), 0)::text locked_minor,
              (SELECT count(*)::text FROM account_balances WHERE balance_minor < 0) negative_balances,
              (SELECT count(*)::text FROM (SELECT transaction_id FROM ledger_entries
                GROUP BY transaction_id HAVING
                sum(CASE WHEN direction='debit' THEN amount_minor ELSE 0 END) <>
                sum(CASE WHEN direction='credit' THEN amount_minor ELSE 0 END)) broken)
                unbalanced_transactions,
              (SELECT count(*)::text FROM withdrawal_requests wr JOIN ledger_transactions lt
                ON lt.reference_id=wr.withdrawal_request_id
                WHERE wr.player_id=$1 AND lt.transaction_type='withdrawal_reserve') withdrawal_reserves,
              (SELECT count(*)::text FROM withdrawal_requests wr JOIN ledger_transactions lt
                ON lt.reference_id=wr.withdrawal_request_id
                WHERE wr.player_id=$1 AND lt.transaction_type='withdrawal_finalized')
                withdrawal_finalizations,
              (SELECT count(*)::text FROM financial_bets fb JOIN ledger_transactions lt
                ON lt.reference_id=fb.bet_id WHERE fb.user_id=$1 AND
                lt.transaction_type='bet_reserve') accepted_bet_reservations
              FROM player_accounts pa WHERE pa.user_id=$1 AND pa.currency='NINES'`, [playerId])
            assert.equal(result.rowCount, 1)
            return result.rows[0] as unknown as JsonObject
          } finally {
            await pool.end()
          }
        },
      }
      const frontend = startFrontend()
      await waitFor(origins.frontend, frontend)
      await runBrowserTests({ playerA, playerB })
      const playerAReconciliation = await browserControl.reconcile(playerA)
      const playerBReconciliation = await browserControl.reconcile(playerB)
      process.stdout.write(`${JSON.stringify({ event: 'p16-browser-journey-pass',
        playerA, playerB, playerAReconciliation, playerBReconciliation }, null, 2)}\n`)
      return
    }
    const recoveryHooks: RecoveryHooks | undefined = processRecoveryEnabled ? {
      restartApi: async () => {
        await stopService(api)
        api = startService('api', apiDirectory, environment.api)
        await waitFor(`${origins.api}/health/ready`, api)
      },
      stopFinancial: async () => { await stopService(financial) },
      startFinancial: async () => {
        if (financial.process.exitCode === null) return
        financial = startService('financial', financialDirectory, environment.financial)
        await waitFor(`${origins.financial}/ready`, financial)
      },
      restartFinancial: async () => {
        await stopService(financial)
        financial = startService('financial', financialDirectory, environment.financial)
        await waitFor(`${origins.financial}/ready`, financial)
      },
      restartBackend: async () => {
        await stopService(backend)
        backend = startService('backend', backendDirectory, environment.backend)
        await waitFor(`${origins.backend}/health`, backend)
      },
      restartPostgres: async () => {
        const container = process.env.NINES_P13_POSTGRES_CONTAINER?.trim()
        if (!container || !/^[A-Za-z0-9_.-]+$/.test(container)) {
          throw new Error('NINES_P13_POSTGRES_CONTAINER must name the disposable local PostgreSQL container')
        }
        await run('docker', ['restart', container], workspaceDirectory, baseEnvironment())
        await waitForPostgres()
        await waitFor(`${origins.financial}/ready`, financial)
        await waitFor(`${origins.backend}/health`, backend)
        await waitFor(`${origins.api}/health/ready`, api)
      },
    } : undefined
    const report = await journey(issuer.token, recoveryHooks)
    const event = withdrawalJourneyEnabled ? 'p15-withdrawal-journey-pass' :
      processRecoveryEnabled ? 'p13-process-recovery-pass' : 'p12-economic-journey-pass'
    process.stdout.write(`${JSON.stringify({ event, ...report }, null, 2)}\n`)
  } catch (error) {
    for (const child of children) {
      process.stderr.write(`\n[${child.name} tail]\n${child.log.join('\n')}\n`)
    }
    throw error
  } finally {
    browserControl = null
    await stopServices()
    if (issuer) await new Promise<void>((resolve) => issuer!.server.close(() => resolve()))
    await removeDatabases().catch((error) => {
      process.stderr.write(`Disposable database cleanup failed: ${String(error)}\n`)
    })
  }
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exitCode = 1
})

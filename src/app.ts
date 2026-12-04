import express, { type RequestHandler } from 'express'
import type { Pool } from 'pg'
import type { AppConfig } from './config/config.js'
import { createAuth0JwtVerifier, requireAuth0Identity, type VerifyBearerToken } from './auth/auth0Jwt.js'
import { createAuthRoutes } from './auth/authRoutes.js'
import { PostgresAuditRepository } from './audit/PostgresAuditRepository.js'
import { CreateCryptoFundingIntentService, type CryptoAssetPolicy } from './crypto/application/CreateCryptoFundingIntentService.js'
import { GetCryptoFundingIntentService } from './crypto/application/GetCryptoFundingIntentService.js'
import { ProcessCryptoProviderEventService } from './crypto/application/ProcessCryptoProviderEventService.js'
import { TransitionCryptoFundingService } from './crypto/application/TransitionCryptoFundingService.js'
import { PostgresCryptoFundingRepository } from './crypto/infrastructure/PostgresCryptoFundingRepository.js'
import { FakeCryptoFundingProvider } from './crypto/providers/FakeCryptoFundingProvider.js'
import type { CryptoFundingProvider } from './crypto/providers/CryptoFundingProvider.js'
import { createFundingValuationProfileSnapshot } from './crypto/domain/FundingValuationWorkflow.js'
import { PostgresFundingValuationWorkflowRepository } from './crypto/infrastructure/PostgresFundingValuationWorkflowRepository.js'
import { EvaluateEligibilityService } from './eligibility/application/EvaluateEligibilityService.js'
import { PostgresEligibilityDecisionRepository } from './eligibility/infrastructure/PostgresEligibilityDecisionRepository.js'
import { PostgresRestrictionRepository } from './eligibility/infrastructure/PostgresRestrictionRepository.js'
import { GetKycProfileService } from './kyc/application/GetKycProfileService.js'
import { MockHostedKycService } from './kyc/application/MockHostedKycService.js'
import { ProcessKycProviderEventService } from './kyc/application/ProcessKycProviderEventService.js'
import { StartKycVerificationService } from './kyc/application/StartKycVerificationService.js'
import { TransitionKycStatusService } from './kyc/application/TransitionKycStatusService.js'
import { PostgresKycManualReviewRepository } from './kyc/infrastructure/PostgresKycManualReviewRepository.js'
import { PostgresKycProfileRepository } from './kyc/infrastructure/PostgresKycProfileRepository.js'
import { PostgresKycProviderEventRepository } from './kyc/infrastructure/PostgresKycProviderEventRepository.js'
import { PostgresKycSessionRepository } from './kyc/infrastructure/PostgresKycSessionRepository.js'
import { PostgresKycStatusReader } from './kyc/infrastructure/PostgresKycStatusReader.js'
import { PostgresKycStatusTransitionRepository } from './kyc/infrastructure/PostgresKycStatusTransitionRepository.js'
import { FakeKycProvider } from './kyc/providers/FakeKycProvider.js'
import type { KycProvider } from './kyc/providers/KycProvider.js'
import { EligibilityPermissionService } from './permissions/EligibilityPermissionService.js'
import { GetCurrentPlayerService } from './players/application/GetCurrentPlayerService.js'
import { ResolveOrCreatePlayerService } from './players/application/ResolveOrCreatePlayerService.js'
import { PostgresAuthenticationIdentityRepository } from './players/infrastructure/PostgresAuthenticationIdentityRepository.js'
import { PostgresPlayerRepository } from './players/infrastructure/PostgresPlayerRepository.js'
import { createHealthRouter } from './routes/healthRoutes.js'
import {
  createMockKycRouter,
  type MockHostedKycOperations,
} from './routes/dev/mockKycRoutes.js'
import { createV1Router } from './routes/v1/meRoutes.js'
import { createCryptoProviderEventRouter } from './routes/internal/cryptoProviderEventRoutes.js'
import { errorHandler } from './shared/http/errorHandler.js'
import { notFoundHandler } from './shared/http/notFoundHandler.js'
import { createRequestContextMiddleware } from './shared/http/requestContext.js'
import type { AppLogger } from './shared/observability/logger.js'
import { PlayerGameplayGateway } from './gameplay/PlayerGameplayGateway.js'
import { PlayerWithdrawalGateway } from './withdrawals/PlayerWithdrawalGateway.js'
import { ChangeAccountStatusService } from './players/application/ChangeAccountStatusService.js'
import { PostgresAccountStatusTransitionRepository } from './players/infrastructure/PostgresAccountStatusTransitionRepository.js'
import { createLocalPlayerFixtureRouter } from './routes/dev/localPlayerFixtureRoutes.js'
import { createAdminBffRouter } from './admin/adminBffRoutes.js'
import { AdminServiceGateway, type AdminServiceGatewayContract } from './admin/AdminServiceGateway.js'
import { anonymousConnectionActor, authenticatedPlayerActor, OperationalSecurityGateway,
  type OperationalSecurityGatewayContract } from './security/OperationalSecurityGateway.js'

export function createCorsMiddleware(allowedOrigins: readonly string[]): RequestHandler {
  return (request, response, next) => {
    const origin = request.header('origin')
    if (origin && (allowedOrigins.includes('*') || allowedOrigins.includes(origin))) {
      response.setHeader('Access-Control-Allow-Origin', origin)
      response.setHeader('Vary', 'Origin')
    }
    response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Correlation-Id, Idempotency-Key')
    response.setHeader('Access-Control-Expose-Headers', 'X-Correlation-Id, Deprecation, Link')
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    if (request.method === 'OPTIONS') {
      response.status(204).send()
      return
    }
    next()
  }
}

export interface CreateAppDependencies {
  config: AppConfig
  pool: Pool
  logger: AppLogger
  verifyBearerToken?: VerifyBearerToken
  getCurrentPlayer?: GetCurrentPlayerService
  kycProvider?: KycProvider
  mockHostedKyc?: MockHostedKycOperations
  cryptoFundingProvider?: CryptoFundingProvider
  clock?: () => Date
  gameplayGateway?: PlayerGameplayGateway
  withdrawalGateway?: PlayerWithdrawalGateway
  adminGateway?: AdminServiceGatewayContract
  operationalSecurity?: OperationalSecurityGatewayContract
}

export function isMockHostedKycEnabled(config: AppConfig): boolean {
  return (
    config.environment !== 'production' &&
    config.kyc.enableFakeTestRoutes
  )
}

export function createApp(dependencies: CreateAppDependencies) {
  const { config, pool, logger } = dependencies
  const verifier =
    dependencies.verifyBearerToken ??
    createAuth0JwtVerifier({ issuer: config.auth0.issuer, audience: config.auth0.audience })
  const resolver = new ResolveOrCreatePlayerService(
    pool,
    new PostgresPlayerRepository(),
    new PostgresAuthenticationIdentityRepository(),
    new PostgresAuditRepository(),
    logger,
  )
  const restrictionRepository = new PostgresRestrictionRepository()
  const kycProfiles = new PostgresKycProfileRepository()
  const kycSessions = new PostgresKycSessionRepository()
  const kycTransitions = new PostgresKycStatusTransitionRepository()
  const kycReviews = new PostgresKycManualReviewRepository()
  const clock = dependencies.clock ?? (() => new Date())
  const transitionKycStatus = new TransitionKycStatusService(
    kycProfiles,
    kycTransitions,
    kycReviews,
    new PostgresAuditRepository(),
    clock,
  )
  const kycStatuses = new PostgresKycStatusReader(
    pool,
    kycProfiles,
    new PostgresAuditRepository(),
    transitionKycStatus,
    clock,
  )
  const kycProvider =
    dependencies.kycProvider ??
    new FakeKycProvider(
      config.kyc.sessionTtlMinutes * 60_000,
      clock,
      config.kyc.enableFakeTestRoutes
        ? config.kyc.publicApiBaseUrl
        : null,
    )
  const eligibility = new EvaluateEligibilityService(
    pool,
    restrictionRepository,
    new PostgresEligibilityDecisionRepository(),
    new PostgresAuditRepository(),
    kycStatuses,
    clock,
  )
  const cryptoRepository = new PostgresCryptoFundingRepository()
  const fundingValuationWorkflows = new PostgresFundingValuationWorkflowRepository()
  const cryptoTransitions = new TransitionCryptoFundingService(
    cryptoRepository,
    new PostgresAuditRepository(),
    clock,
  )
  const cryptoProvider = dependencies.cryptoFundingProvider ??
    (config.crypto.fundingEnabled && config.crypto.provider === 'fake' && config.crypto.fakeWebhookSecret
      ? new FakeCryptoFundingProvider(config.crypto.fakeWebhookSecret)
      : null)
  const cryptoAssetPolicies: CryptoAssetPolicy[] = config.crypto.supportedAssets.map((asset) => ({
    ...asset,
    minimumAmount: config.crypto.minimumAmount,
    maximumAmount: config.crypto.maximumAmount,
  }))
  const fundingValuationProfile = config.valuation.provider
    ? createFundingValuationProfileSnapshot({ provider: config.valuation.provider,
      route: config.valuation.fundingRoute,
      maximumRateAgeSeconds: config.valuation.maximumRateAgeSeconds })
    : null
  const createCryptoFundingIntent = new CreateCryptoFundingIntentService(
    pool,
    new PostgresPlayerRepository(),
    cryptoRepository,
    cryptoTransitions,
    new PostgresAuditRepository(),
    eligibility,
    cryptoProvider,
    config.crypto.fundingEnabled,
    cryptoAssetPolicies,
    config.crypto.intentTtlMinutes * 60_000,
    clock,
    config.crypto.economicProcessingMode,
    fundingValuationProfile,
  )
  const getCryptoFundingIntent = new GetCryptoFundingIntentService(pool, cryptoRepository)
  const getCurrentPlayer =
    dependencies.getCurrentPlayer ??
    new GetCurrentPlayerService(
      resolver,
      new EligibilityPermissionService(eligibility),
    )
  const getKycProfile = new GetKycProfileService(
    pool,
    new PostgresPlayerRepository(),
    kycProfiles,
    kycSessions,
    new PostgresAuditRepository(),
    transitionKycStatus,
  )
  const startKycVerification = new StartKycVerificationService(
    pool,
    new PostgresPlayerRepository(),
    kycProfiles,
    kycSessions,
    transitionKycStatus,
    new PostgresAuditRepository(),
    eligibility,
    kycProvider,
    clock,
  )
  const operationalSecurity = dependencies.operationalSecurity ??
    (config.serviceDelivery.operationalSecurityEnabled ? new OperationalSecurityGateway({
      environment: config.environment, baseUrl: config.serviceDelivery.securityBaseUrl!,
      keyId: config.serviceDelivery.securityKeyId!, secret: config.serviceDelivery.securityHmacSecret!, clock,
    }) : undefined)
  const baseRequireIdentity = requireAuth0Identity(verifier, logger, operationalSecurity
    ? ({ category, correlationId }) => operationalSecurity.record({
      actor: { type: 'anonymous', id: null }, eventType: 'authentication_failure', outcome: 'denied',
      correlationId, metadata: { category },
    }) : undefined)
  const requireIdentity: RequestHandler = operationalSecurity
    ? (request, response, next) => operationalSecurity.guard('authentication', anonymousConnectionActor)(
      request, response, (error?: unknown) => error ? next(error) : baseRequireIdentity(request, response, next))
    : baseRequireIdentity
  const gameplayGateway = dependencies.gameplayGateway ??
    (config.gameplay.enabled ? new PlayerGameplayGateway({
      environment: config.environment,
      financial: {
        baseUrl: config.serviceDelivery.financialBaseUrl!,
        keyId: config.serviceDelivery.financialKeyId!,
        secret: config.serviceDelivery.financialHmacSecret!,
      },
      backend: {
        baseUrl: config.gameplay.backendBaseUrl!,
        keyId: config.gameplay.backendKeyId!,
        secret: config.gameplay.backendHmacSecret!,
      },
      clock,
    }) : undefined)
  const withdrawalGateway = dependencies.withdrawalGateway ??
    (config.withdrawals.enabled ? new PlayerWithdrawalGateway({
      environment: config.environment,
      baseUrl: config.serviceDelivery.financialBaseUrl!,
      keyId: config.serviceDelivery.financialKeyId!,
      secret: config.serviceDelivery.financialHmacSecret!,
      clock,
    }) : undefined)
  const adminGateway = dependencies.adminGateway ??
    (config.adminBff.enabled ? new AdminServiceGateway({
      environment: config.environment,
      financial: { baseUrl: config.serviceDelivery.financialBaseUrl!,
        keyId: config.serviceDelivery.financialKeyId!,
        secret: config.serviceDelivery.financialHmacSecret! },
      backend: { baseUrl: config.gameplay.backendBaseUrl!,
        keyId: config.gameplay.backendKeyId!, secret: config.gameplay.backendHmacSecret! },
      ...(config.serviceDelivery.operationalSecurityEnabled ? { security: {
        baseUrl: config.serviceDelivery.securityBaseUrl!, keyId: config.serviceDelivery.securityKeyId!,
        secret: config.serviceDelivery.securityHmacSecret!,
      } } : {}),
      clock,
    }) : undefined)

  const app = express()
  app.disable('x-powered-by')
  app.use(createRequestContextMiddleware(logger))
  app.use(createCorsMiddleware(config.cors.allowedOrigins))
  app.use(express.json({
    limit: '100kb',
    verify: (request, _response, buffer) => {
      ;(request as express.Request & { rawBody?: Buffer }).rawBody = Buffer.from(buffer)
    },
  }))

  app.use('/health', createHealthRouter(pool, logger))
  app.get('/health', (_request, response) => {
    response.setHeader('Deprecation', 'true')
    response.setHeader('Link', '</health/live>; rel="successor-version"')
    response.status(200).json({ status: 'live', service: 'nines-api' })
  })
  if (config.adminBff.enabled) {
    if (!adminGateway) throw new Error('Admin BFF requires authenticated service gateways')
    app.use('/v1/admin', createAdminBffRouter({ config: config.adminBff,
      requireIdentity, pool, gateway: adminGateway,
      securityGuard: operationalSecurity?.guard('administration', (request) => ({
        type: 'administrator', id: request.identity?.subject ?? null })),
      operationalSecurity }))
  }
  app.use(
    '/v1',
    createV1Router({
      requireIdentity,
      getCurrentPlayer,
      resolvePlayer: resolver,
      getKycProfile,
      startKycVerification,
      createCryptoFundingIntent,
      getCryptoFundingIntent,
      gameplayGateway,
      withdrawalGateway,
      wagerSecurityGuard: operationalSecurity?.guard('wager', authenticatedPlayerActor),
      withdrawalSecurityGuard: operationalSecurity?.guard('withdrawal', authenticatedPlayerActor),
      fundingSecurityGuard: operationalSecurity?.guard('funding', authenticatedPlayerActor),
      operationalSecurity,
      clock,
    }),
  )
  if (cryptoProvider) {
    const processCryptoProviderEvent = new ProcessCryptoProviderEventService(
      pool,
      cryptoRepository,
      fundingValuationWorkflows,
      cryptoTransitions,
      new PostgresAuditRepository(),
      cryptoProvider,
      cryptoAssetPolicies,
      config.crypto.providerMaxFutureSkewSeconds * 1_000,
      fundingValuationProfile,
      clock,
      config.environment,
    )
    app.use('/internal', createCryptoProviderEventRouter(cryptoProvider.providerName, processCryptoProviderEvent))
  }
  app.use('/auth', createAuthRoutes(requireIdentity, getCurrentPlayer))
  if (isMockHostedKycEnabled(config)) {
    if (!config.kyc.publicApiBaseUrl) {
      throw new Error(
        'Hosted mock KYC routes require PUBLIC_API_BASE_URL',
      )
    }
    const mockHostedKyc =
      dependencies.mockHostedKyc ??
      (() => {
        if (!(kycProvider instanceof FakeKycProvider)) {
          throw new Error('Hosted mock KYC routes require the fake provider')
        }
        const processKycProviderEvent = new ProcessKycProviderEventService(
          pool,
          kycProfiles,
          kycSessions,
          new PostgresKycProviderEventRepository(),
          transitionKycStatus,
          new PostgresAuditRepository(),
          kycProvider,
          config.kyc.verificationTtlDays * 24 * 60 * 60_000,
          clock,
          config.kyc.providerMaxFutureSkewSeconds * 1_000,
        )
        return new MockHostedKycService(
          pool,
          kycSessions,
          kycProfiles,
          kycProvider,
          processKycProviderEvent,
          clock,
        )
      })()
    app.use(
      '/dev/kyc/mock',
      createMockKycRouter(mockHostedKyc),
    )
  }
  if (config.localPlayerFixtures.enabled) {
    if (!config.localPlayerFixtures.secret) {
      throw new Error('Local player fixture routes require an authentication secret')
    }
    app.use('/dev/player-fixtures', createLocalPlayerFixtureRouter({
      requireIdentity,
      getCurrentPlayer,
      changeAccountStatus: new ChangeAccountStatusService(
        pool,
        new PostgresPlayerRepository(),
        new PostgresAccountStatusTransitionRepository(),
        new PostgresAuditRepository(),
      ),
      secret: config.localPlayerFixtures.secret,
    }))
  }
  app.use(notFoundHandler)
  app.use(errorHandler)
  return app
}

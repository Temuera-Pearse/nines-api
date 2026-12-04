import { randomUUID } from 'node:crypto'
import { Router, type RequestHandler } from 'express'
import type { Pool } from 'pg'
import type { AuthenticatedRequest } from '../auth/auth0Jwt.js'
import type { AuthenticatedIdentity } from '../auth/AuthenticatedIdentity.js'
import type { AppConfig } from '../config/config.js'
import type { AdminRole } from '../config/env.js'
import { PostgresAuditRepository } from '../audit/PostgresAuditRepository.js'
import { AppError, isAppError } from '../shared/http/AppError.js'
import { requireRequestContext } from '../shared/http/requestContext.js'
import { permissionsForRole, roleHasPermission, type AdminPermission } from './AdminAuthorization.js'
import type { AdminService, AdminServiceGatewayContract } from './AdminServiceGateway.js'
import type { OperationalSecurityGatewayContract } from '../security/OperationalSecurityGateway.js'

interface AdminPrincipal {
  subject: string
  displayName: string
  email: string | null
  role: AdminRole
}

const exactRoutes: Readonly<Record<string, Readonly<{
  service: AdminService
  downstreamPath: string
  permission: AdminPermission
  action: string
}>>> = {
  '/mission-control/financial/admin/health': { service: 'financial',
    downstreamPath: '/internal/v1/admin/health', permission: 'view_mission_control',
    action: 'admin.mission_control.financial.health.read' },
  '/mission-control/financial/admin/treasury/summary': { service: 'financial',
    downstreamPath: '/internal/v1/admin/treasury/summary', permission: 'view_mission_control',
    action: 'admin.mission_control.financial.treasury.read' },
  '/mission-control/financial/admin/settlements/recent': { service: 'financial',
    downstreamPath: '/internal/v1/admin/settlements/recent', permission: 'view_mission_control',
    action: 'admin.mission_control.financial.settlements.read' },
  '/mission-control/financial/admin/deposits/pending': { service: 'financial',
    downstreamPath: '/internal/v1/admin/deposits/pending', permission: 'view_mission_control',
    action: 'admin.mission_control.financial.deposits.read' },
  '/mission-control/financial/admin/withdrawals/pending': { service: 'financial',
    downstreamPath: '/internal/v1/admin/withdrawals/pending', permission: 'view_mission_control',
    action: 'admin.mission_control.financial.withdrawals.read' },
  '/mission-control/financial/admin/reconciliation/summary': { service: 'financial',
    downstreamPath: '/internal/v1/admin/reconciliation/summary', permission: 'view_mission_control',
    action: 'admin.mission_control.financial.reconciliation.read' },
  '/mission-control/backend/admin/race/overview': { service: 'backend',
    downstreamPath: '/internal/v1/admin/race/overview', permission: 'view_mission_control',
    action: 'admin.mission_control.race.overview.read' },
  '/treasury/summary': { service: 'financial',
    downstreamPath: '/internal/v1/admin/treasury/summary', permission: 'view_treasury',
    action: 'admin.treasury.summary.read' },
  '/security/events': { service: 'security',
    downstreamPath: '/internal/v1/admin/security-events', permission: 'view_audit',
    action: 'admin.security.events.read' },
}

function asyncHandler(handler: RequestHandler): RequestHandler {
  return (request, response, next) => { void Promise.resolve(handler(request, response, next)).catch(next) }
}

export function createAdminBffRouter(options: {
  config: AppConfig['adminBff']
  requireIdentity: RequestHandler
  pool: Pool
  gateway: AdminServiceGatewayContract
  securityGuard?: RequestHandler
  operationalSecurity?: OperationalSecurityGatewayContract
}): Router {
  const router = Router()
  const audit = new PostgresAuditRepository()

  router.use(options.requireIdentity)
  if (options.securityGuard) router.use(options.securityGuard)

  async function principal(request: AuthenticatedRequest): Promise<AdminPrincipal> {
    const identity = request.identity as AuthenticatedIdentity
    const configured = options.config.principals[identity.subject]
    if (!configured) {
      await options.operationalSecurity?.record({
        actor: { type: 'player', id: identity.subject }, eventType: 'administrative_access_violation',
        outcome: 'denied', correlationId: requireRequestContext(request).correlationId,
        metadata: { operation: 'admin_bff_access' },
      })
      throw new AppError({ status: 403, code: 'ADMIN_ACCESS_DENIED',
        message: `Authenticated subject ${identity.subject} is not an administrator`,
        publicMessage: 'Administrator access is required' })
    }
    return { subject: identity.subject, email: identity.email,
      displayName: configured.displayName ?? identity.displayName ?? 'Administrator', role: configured.role }
  }

  async function appendAudit(request: AuthenticatedRequest, actor: AdminPrincipal,
    action: string, outcome: 'success' | 'denied' | 'failure', reasonCode: string | null,
    target: { service: AdminService; path: string }): Promise<void> {
    try {
      await audit.append({ id: randomUUID(), actorType: 'administrator', actorId: actor.subject,
        playerId: null, action, outcome, reasonCode,
        correlationId: requireRequestContext(request).correlationId,
        metadata: { targetService: target.service, targetPath: target.path, adminRole: actor.role } }, options.pool)
    } catch (error) {
      throw new AppError({ status: 503, code: 'ADMIN_AUDIT_UNAVAILABLE',
        message: 'A durable administrative audit record could not be written',
        publicMessage: 'Administrative operation is temporarily unavailable', cause: error })
    }
  }

  router.get('/session', asyncHandler(async (request: AuthenticatedRequest, response) => {
    const actor = await principal(request)
    response.status(200).json({ adminUserId: actor.subject, displayName: actor.displayName,
      email: actor.email, role: actor.role, permissions: permissionsForRole(actor.role) })
  }))

  for (const [path, route] of Object.entries(exactRoutes)) {
    router.get(path, asyncHandler(async (request: AuthenticatedRequest, response) => {
      const actor = await principal(request)
      if (!roleHasPermission(actor.role, route.permission)) {
        await appendAudit(request, actor, route.action, 'denied', 'INSUFFICIENT_PERMISSION',
          { service: route.service, path: route.downstreamPath })
        throw new AppError({ status: 403, code: 'ADMIN_PERMISSION_DENIED',
          message: `${actor.subject} lacks ${route.permission}`,
          publicMessage: 'You do not have permission for this administrative operation' })
      }
      try {
        const payload = await options.gateway.get(route.service, route.downstreamPath)
        await appendAudit(request, actor, route.action, 'success', null,
          { service: route.service, path: route.downstreamPath })
        response.status(200).json(payload)
      } catch (error) {
        if (isAppError(error) && error.code === 'ADMIN_AUDIT_UNAVAILABLE') throw error
        await appendAudit(request, actor, route.action, 'failure',
          isAppError(error) ? error.code : 'ADMIN_SERVICE_FAILURE',
          { service: route.service, path: route.downstreamPath })
        throw error
      }
    }))
  }

  return router
}

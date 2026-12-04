import type { AdminRole } from '../config/env.js'

export const adminPermissions = [
  'view_mission_control', 'view_treasury', 'manage_treasury_reviews',
  'view_operations', 'manage_discrepancies', 'view_risk', 'manage_risk',
  'view_players', 'view_infrastructure_health', 'view_audit',
] as const

export type AdminPermission = typeof adminPermissions[number]

const permissionsByRole: Readonly<Record<AdminRole, readonly AdminPermission[]>> = {
  viewer: ['view_mission_control', 'view_infrastructure_health'],
  support: ['view_mission_control', 'view_players', 'view_infrastructure_health'],
  treasury_operator: ['view_mission_control', 'view_treasury', 'manage_treasury_reviews',
    'view_players', 'view_infrastructure_health'],
  treasury_admin: ['view_mission_control', 'view_treasury', 'manage_treasury_reviews',
    'view_players', 'view_operations', 'view_infrastructure_health', 'view_audit'],
  risk_admin: ['view_mission_control', 'view_risk', 'manage_risk', 'view_players',
    'view_operations', 'view_infrastructure_health', 'view_audit'],
  operations_admin: ['view_mission_control', 'view_operations', 'manage_discrepancies',
    'view_players', 'view_infrastructure_health', 'view_audit'],
}

export function permissionsForRole(role: AdminRole): readonly AdminPermission[] {
  return permissionsByRole[role]
}

export function roleHasPermission(role: AdminRole, permission: AdminPermission): boolean {
  return permissionsByRole[role].includes(permission)
}

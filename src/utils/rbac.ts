export type RoleCode =
  | 'super_admin'
  | 'owner'
  | 'md'
  | 'accounts_manager'
  | 'architect'
  | 'estimator'
  | 'pm'
  | 'employee'
  | 'viewer';

export interface RoleDefinition {
  code: RoleCode | string;
  name: string;
  description: string;
  permissions: string[];
}

export function parseRolePermissions(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item));
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
    } catch {
      return [];
    }
  }
  return [];
}

export const ROLE_RANK: Record<string, number> = {
  super_admin: 100,
  owner: 90,
  md: 80,
  accounts_manager: 60,
  pm: 50,
  estimator: 40,
  architect: 30,
  employee: 20,
  viewer: 10,
};

export function getRoleRank(roleCode?: string | null): number {
  if (!roleCode) return 0;
  return ROLE_RANK[roleCode] ?? 0;
}

export function canAssignRole(actorRole: string | undefined, targetRole: string): boolean {
  if (!actorRole || !(targetRole in ROLE_RANK)) return false;
  if (targetRole === 'super_admin' && actorRole !== 'super_admin') return false;
  return getRoleRank(actorRole) >= getRoleRank(targetRole);
}

export function isAdminRole(roleCode?: string | null): boolean {
  return roleCode === 'super_admin' || roleCode === 'owner' || roleCode === 'md';
}

export function hasPermission(
  permissions: readonly string[] | undefined,
  permission: string,
  roleCode?: string | null
): boolean {
  if (isAdminRole(roleCode)) return true;
  return Array.isArray(permissions) && permissions.includes(permission);
}

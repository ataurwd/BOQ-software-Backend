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

export function hasPermission(permissions: readonly string[] | undefined, permission: string): boolean {
  return Array.isArray(permissions) && permissions.includes(permission);
}

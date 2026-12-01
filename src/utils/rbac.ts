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
  code: RoleCode;
  name: string;
  description: string;
  permissions: string[];
}

export const ALL_PERMISSIONS = [
  'dashboard.view',
  'dashboard.financial',
  'projects.view',
  'projects.edit',
  'boq.view',
  'boq.edit',
  'boq.approve',
  'quotations.view',
  'quotations.edit',
  'quotations.expose_cost',
  'materials.view',
  'materials.edit',
  'expenses.view',
  'expenses.create',
  'expenses.approve',
  'ledger.view',
  'ledger.post',
  'invoices.view',
  'invoices.manage',
  'payments.manage',
  'profitability.view',
  'reports.client',
  'reports.financial',
  'users.manage',
  'settings.manage',
] as const;

export const SYSTEM_ROLES: RoleDefinition[] = [
  {
    code: 'super_admin',
    name: 'Super Admin',
    description: 'Platform-wide administration and multi-company control',
    permissions: [...ALL_PERMISSIONS],
  },
  {
    code: 'owner',
    name: 'Company Owner / CEO',
    description: 'Full company, project, estimation, and confidential financial access',
    permissions: [...ALL_PERMISSIONS],
  },
  {
    code: 'md',
    name: 'Managing Director',
    description: 'Executive project and financial oversight across all modules',
    permissions: ALL_PERMISSIONS.filter((p) => p !== 'settings.manage'),
  },
  {
    code: 'accounts_manager',
    name: 'Accounts Manager',
    description: 'Company ledger, expense posting, invoices, payments, and P&L reporting',
    permissions: [
      'dashboard.view',
      'dashboard.financial',
      'projects.view',
      'boq.view',
      'quotations.view',
      'materials.view',
      'expenses.view',
      'expenses.create',
      'expenses.approve',
      'ledger.view',
      'ledger.post',
      'invoices.view',
      'invoices.manage',
      'payments.manage',
      'profitability.view',
      'reports.client',
      'reports.financial',
    ],
  },
  {
    code: 'architect',
    name: 'Interior Architect',
    description: 'Projects, room measurements, design documents, BOQ, and quotations',
    permissions: [
      'dashboard.view',
      'projects.view',
      'projects.edit',
      'boq.view',
      'boq.edit',
      'quotations.view',
      'quotations.edit',
      'materials.view',
      'reports.client',
    ],
  },
  {
    code: 'estimator',
    name: 'Estimator',
    description: 'BOQ preparation, feet-inch measurements, material & rate library, quotations',
    permissions: [
      'dashboard.view',
      'projects.view',
      'boq.view',
      'boq.edit',
      'boq.approve',
      'quotations.view',
      'quotations.edit',
      'materials.view',
      'materials.edit',
      'reports.client',
    ],
  },
  {
    code: 'pm',
    name: 'Project Manager',
    description: 'Site execution progress, site expense submission, purchase orders, variations',
    permissions: [
      'dashboard.view',
      'projects.view',
      'projects.edit',
      'boq.view',
      'materials.view',
      'expenses.view',
      'expenses.create',
      'reports.client',
    ],
  },
  {
    code: 'employee',
    name: 'Employee',
    description: 'Assigned project activities, measurement entry, and basic view access',
    permissions: ['dashboard.view', 'projects.view', 'boq.view', 'materials.view', 'expenses.view'],
  },
  {
    code: 'viewer',
    name: 'Viewer',
    description: 'Authorized read-only access to permitted projects and client reports',
    permissions: ['dashboard.view', 'projects.view', 'boq.view', 'quotations.view', 'reports.client'],
  },
];

export function roleHasPermission(roleCode: string, permission: string): boolean {
  const found = SYSTEM_ROLES.find((r) => r.code === roleCode);
  if (!found) return false;
  return found.permissions.includes(permission);
}

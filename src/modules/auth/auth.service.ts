import crypto from 'crypto';
import { Request } from 'express';
import { z } from 'zod';
import {
  UserModel,
  CompanyModel,
  CompanyMembershipModel,
  CompanySettingsModel,
  ProjectModel,
  RoleModel,
  AuditLogModel,
  ActivityHistoryModel,
  createDoc,
  normalizeDoc,
  normalizeDocs,
} from '../../db/models.ts';
import { bootstrapCompanyDefaults } from '../../db/bootstrap.ts';
import { CacheKeys, warmCache } from '../../lib/cache.ts';
import {
  getCachedRoleInfo,
  hashPassword,
  verifyPassword,
  signJwtToken,
  verifyJwtToken,
  parseCookie,
} from '../../middleware/auth.ts';
import { HttpError } from '../../middleware/errorHandler.ts';

export const loginSchema = z.object({
  identifier: z.string().min(2),
  password: z.string().min(4),
  rememberMe: z.boolean().optional(),
  twoFactorCode: z.string().optional(),
});

export const registerSchema = z.object({
  companyName: z.string().min(2).max(120),
  fullName: z.string().min(2).max(100),
  email: z.string().email(),
  phone: z.string().optional(),
  password: z.string().min(6),
});

export async function getDemoMeta() {
  return warmCache.getOrSet(CacheKeys.demoMeta(), 120_000, async () => {
    const demoCompany = normalizeDoc<any>(await CompanyModel.findOne({ isDemo: true }).select('name').lean());
    if (!demoCompany) {
      return { available: false, roles: [] };
    }
    const [memRows, roleDocs, projectRows] = await Promise.all([
      CompanyMembershipModel.find({ companyId: demoCompany.id, status: 'active' }).select('roleCode').lean(),
      RoleModel.find({}).select('code name').lean(),
      ProjectModel.find({ companyId: demoCompany.id }).select('name').limit(4).lean(),
    ]);
    const roleMap = new Map(normalizeDocs<any>(roleDocs).map((r) => [r.code, r.name]));
    const uniqueRoleCodes = Array.from(new Set(memRows.map((m: any) => String(m.roleCode))));
    const roles = uniqueRoleCodes.map((code) => ({
      roleCode: code,
      roleName: roleMap.get(code) || code,
    }));
    const projectNames = projectRows.map((p: any) => p.name).filter(Boolean);
    return {
      available: roles.length > 0,
      companyName: demoCompany.name,
      projectNames,
      roles,
    };
  });
}

export async function createDemoSession(requestedRoleCode: string) {
  const roleCode = typeof requestedRoleCode === 'string' && requestedRoleCode ? requestedRoleCode : 'owner';
  const demoCompany = normalizeDoc<any>(await CompanyModel.findOne({ isDemo: true }).lean());
  if (!demoCompany) {
    throw new HttpError(500, 'Demo workspace unavailable');
  }

  const memRows = normalizeDocs<any>(
    await CompanyMembershipModel.find({ companyId: demoCompany.id, status: 'active' })
      .select('userId roleCode')
      .lean()
  );
  const pickedMem = memRows.find((m) => m.roleCode === roleCode) || memRows[0];
  if (!pickedMem) {
    throw new HttpError(500, 'Demo user unavailable');
  }

  const [pickedUserDoc, roleDef] = await Promise.all([
    UserModel.findById(pickedMem.userId).select('uid email fullName').lean(),
    getCachedRoleInfo(pickedMem.roleCode),
  ]);
  const pickedUser = normalizeDoc<any>(pickedUserDoc);
  if (!pickedUser) {
    throw new HttpError(500, 'Demo user unavailable');
  }

  const token = signJwtToken({
    userId: pickedUser.id,
    uid: pickedUser.uid,
    email: pickedUser.email,
    fullName: pickedUser.fullName,
    companyId: demoCompany.id,
    companyName: demoCompany.name,
    roleCode: pickedMem.roleCode,
    isDemo: true,
  });

  // Fire-and-forget login timestamp update so response latency isn't blocked
  UserModel.updateOne({ _id: pickedUser.id }, { $set: { lastLoginAt: new Date() } }).catch(() => {});

  return {
    token,
    user: {
      id: pickedUser.id,
      email: pickedUser.email,
      fullName: pickedUser.fullName,
      roleCode: pickedMem.roleCode,
      roleName: roleDef.name,
      permissions: roleDef.permissions,
    },
    company: demoCompany,
  };
}

export async function loginWithCredentials(input: z.infer<typeof loginSchema>, ipAddress: string) {
  const cleanId = input.identifier.trim().toLowerCase();
  const userRow = normalizeDoc<any>(
    await UserModel.findOne({ $or: [{ email: cleanId }, { username: cleanId }] }).lean()
  );

  if (!userRow || !userRow.isActive || !userRow.passwordHash || !verifyPassword(input.password, userRow.passwordHash)) {
    throw new HttpError(401, 'Invalid email/username or password');
  }

  if (userRow.twoFactorEnabled) {
    if (!input.twoFactorCode || !userRow.twoFactorCode || input.twoFactorCode !== userRow.twoFactorCode) {
      return {
        requires2FA: true as const,
        message: 'Two-factor verification code required.',
      };
    }
  }

  const activeMem = normalizeDoc<any>(
    await CompanyMembershipModel.findOne({ userId: userRow.id, status: 'active' }).lean()
  );
  if (!activeMem) {
    throw new HttpError(403, 'No active company membership assigned.');
  }

  const [companyDoc, roleDef] = await Promise.all([
    CompanyModel.findById(activeMem.companyId).lean(),
    getCachedRoleInfo(activeMem.roleCode),
  ]);
  const company = normalizeDoc<any>(companyDoc);
  if (!company) {
    throw new HttpError(403, 'No active company membership assigned.');
  }

  const token = signJwtToken(
    {
      userId: userRow.id,
      uid: userRow.uid,
      email: userRow.email,
      fullName: userRow.fullName,
      companyId: company.id,
      companyName: company.name,
      roleCode: activeMem.roleCode,
      isDemo: Boolean(company.isDemo),
    },
    input.rememberMe === false ? 60 * 60 * 8 : undefined
  );

  await Promise.all([
    UserModel.updateOne({ _id: userRow.id }, { $set: { lastLoginAt: new Date() } }),
    createDoc(AuditLogModel, {
      companyId: company.id,
      userId: userRow.id,
      userEmail: userRow.email,
      action: 'LOGIN',
      entityType: 'user',
      entityId: userRow.id,
      ipAddress,
    }),
  ]);

  return {
    requires2FA: false as const,
    token,
    user: {
      id: userRow.id,
      email: userRow.email,
      fullName: userRow.fullName,
      roleCode: activeMem.roleCode,
      roleName: roleDef.name,
      permissions: roleDef.permissions,
    },
    companyId: company.id,
    company,
  };
}

export async function registerCompanyWorkspace(input: z.infer<typeof registerSchema>) {
  const emailLower = input.email.trim().toLowerCase();
  const existing = await UserModel.findOne({ email: emailLower }).select('_id').lean();
  if (existing) {
    throw new HttpError(409, 'An account with this email already exists.');
  }

  const companyCode = `CMP-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const newCompany = await createDoc<any>(CompanyModel, {
    name: input.companyName.trim(),
    code: companyCode,
    email: emailLower,
    phone: input.phone || '',
    isDemo: false,
  });

  await bootstrapCompanyDefaults(newCompany.id);

  const newUser = await createDoc<any>(UserModel, {
    uid: `local-${crypto.randomUUID()}`,
    email: emailLower,
    username: emailLower.split('@')[0],
    fullName: input.fullName.trim(),
    phone: input.phone || '',
    passwordHash: hashPassword(input.password),
    emailVerified: true,
    isActive: true,
    lastLoginAt: new Date(),
  });

  await Promise.all([
    createDoc(CompanyMembershipModel, {
      companyId: newCompany.id,
      userId: newUser.id,
      roleCode: 'owner',
      department: 'Executive',
      status: 'active',
    }),
    createDoc(ActivityHistoryModel, {
      companyId: newCompany.id,
      userId: newUser.id,
      userName: newUser.fullName,
      actionType: 'COMPANY_CREATED',
      title: `Registered ${newCompany.name}`,
      details: 'Initialized double-entry Chart of Accounts and BOQ workspace defaults.',
    }),
  ]);

  const roleDef = await getCachedRoleInfo('owner');
  const token = signJwtToken({
    userId: newUser.id,
    uid: newUser.uid,
    email: newUser.email,
    fullName: newUser.fullName,
    companyId: newCompany.id,
    companyName: newCompany.name,
    roleCode: 'owner',
    isDemo: false,
  });

  return {
    token,
    user: {
      id: newUser.id,
      email: newUser.email,
      fullName: newUser.fullName,
      roleCode: 'owner',
      roleName: roleDef.name,
      permissions: roleDef.permissions,
    },
    company: newCompany,
  };
}

export async function generateResetCode(rawEmail: string) {
  const email = rawEmail.trim().toLowerCase();
  if (!email) throw new HttpError(400, 'Email is required');
  const userRow = normalizeDoc<any>(await UserModel.findOne({ email }).select('_id').lean());
  if (!userRow) {
    return { message: 'If that email exists, a reset code has been generated.' };
  }
  const resetCode = crypto.randomInt(100000, 999999).toString();
  await UserModel.updateOne(
    { _id: userRow.id },
    {
      $set: {
        resetToken: resetCode,
        resetTokenExpiresAt: new Date(Date.now() + 30 * 60 * 1000),
      },
    }
  );
  return {
    message: 'Password reset verification code generated.',
    previewResetCode: resetCode,
  };
}

export async function confirmResetPassword(emailRaw: string, codeRaw: string, newPassword: string) {
  const email = emailRaw.trim().toLowerCase();
  const code = codeRaw.trim();
  if (!email || !code || newPassword.length < 6) {
    throw new HttpError(400, 'Email, reset code, and password (min 6 chars) are required.');
  }
  const userRow = normalizeDoc<any>(
    await UserModel.findOne({ email }).select('_id resetToken resetTokenExpiresAt').lean()
  );
  if (
    !userRow ||
    userRow.resetToken !== code ||
    !userRow.resetTokenExpiresAt ||
    new Date(userRow.resetTokenExpiresAt) < new Date()
  ) {
    throw new HttpError(400, 'Invalid or expired reset code.');
  }
  await UserModel.updateOne(
    { _id: userRow.id },
    {
      $set: {
        passwordHash: hashPassword(newPassword),
        resetToken: '',
        resetTokenExpiresAt: null,
        updatedAt: new Date(),
      },
    }
  );
  return { message: 'Password updated successfully. You may now sign in.' };
}

export async function resolveSessionFromRequest(req: Request) {
  const cookieToken = parseCookie(req, 'boqwiz_session');
  const authHeader = req.headers.authorization;
  const token =
    authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : cookieToken || '';

  if (!token) return { authenticated: false };
  const session = verifyJwtToken(token);
  if (!session) return { authenticated: false };

  const requestedCompanyId = (req.headers['x-company-id'] as string) || session.companyId;
  const [userDoc, memRaw, requestedCompanyDoc, requestedSettingsDoc] = await Promise.all([
    UserModel.findById(session.userId)
      .select('email fullName phone twoFactorEnabled emailVerified isActive')
      .lean(),
    CompanyMembershipModel.find({ userId: session.userId }).select('companyId roleCode status').lean(),
    CompanyModel.findById(requestedCompanyId).lean(),
    CompanySettingsModel.findOne({ companyId: requestedCompanyId }).lean(),
  ]);
  const userRow = normalizeDoc<any>(userDoc);
  if (!userRow || !userRow.isActive) return { authenticated: false };

  const memRows = normalizeDocs<any>(memRaw);
  const compIdsToFetch = memRows
    .map((m) => m.companyId)
    .filter((id) => id !== requestedCompanyId || !requestedCompanyDoc);
  const extraComps =
    compIdsToFetch.length > 0
      ? normalizeDocs<any>(await CompanyModel.find({ _id: { $in: compIdsToFetch } }).lean())
      : [];
  const compMap = new Map<string, any>(extraComps.map((c) => [c.id, c]));
  const reqComp = normalizeDoc<any>(requestedCompanyDoc);
  if (reqComp) compMap.set(reqComp.id, reqComp);

  const memberships = memRows
    .map((m) => {
      const comp = compMap.get(m.companyId);
      if (!comp) return null;
      return {
        companyId: comp.id,
        companyName: comp.name,
        isDemo: Boolean(comp.isDemo),
        roleCode: m.roleCode,
        status: m.status,
      };
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x));

  const activeMem =
    memberships.find((m) => m.companyId === requestedCompanyId && m.status === 'active') ||
    memberships.find((m) => m.companyId === session.companyId && m.status === 'active');
  if (!activeMem) return { authenticated: false };

  const company = compMap.get(activeMem.companyId);
  if (!company) return { authenticated: false };

  const [settingsDoc, roleDef] = await Promise.all([
    activeMem.companyId === requestedCompanyId && requestedSettingsDoc !== undefined
      ? Promise.resolve(requestedSettingsDoc)
      : CompanySettingsModel.findOne({ companyId: activeMem.companyId }).lean(),
    getCachedRoleInfo(activeMem.roleCode),
  ]);

  return {
    authenticated: true,
    token,
    user: {
      id: userRow.id,
      email: userRow.email,
      fullName: userRow.fullName,
      phone: userRow.phone || '',
      twoFactorEnabled: userRow.twoFactorEnabled || false,
      emailVerified: userRow.emailVerified ?? true,
      roleCode: activeMem.roleCode,
      roleName: roleDef.name,
      permissions: roleDef.permissions,
    },
    company,
    settings: normalizeDoc<any>(settingsDoc),
    companies: memberships.filter((m) => m.status === 'active'),
  };
}

export async function loadUserProfileWorkspace(userId: string, companyId: string, roleCode: string) {
  const [companyDoc, settingsDoc, userDoc, memRows, roleDef] = await Promise.all([
    CompanyModel.findById(companyId).lean(),
    CompanySettingsModel.findOne({ companyId }).lean(),
    UserModel.findById(userId).select('email fullName phone twoFactorEnabled emailVerified').lean(),
    CompanyMembershipModel.find({ userId }).select('companyId roleCode').lean(),
    getCachedRoleInfo(roleCode),
  ]);

  const company = normalizeDoc<any>(companyDoc);
  const settings = normalizeDoc<any>(settingsDoc);
  const userRow = normalizeDoc<any>(userDoc);
  const memDocs = normalizeDocs<any>(memRows);
  const compDocs = normalizeDocs<any>(
    await CompanyModel.find({ _id: { $in: memDocs.map((m) => m.companyId) } })
      .select('name isDemo')
      .lean()
  );
  const compMap = new Map(compDocs.map((c) => [c.id, c]));

  const memberships = memDocs
    .map((m) => {
      const comp = compMap.get(m.companyId);
      if (!comp) return null;
      return {
        companyId: comp.id,
        companyName: comp.name,
        isDemo: Boolean(comp.isDemo),
        roleCode: m.roleCode,
      };
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x));

  return {
    user: {
      id: userId,
      email: userRow?.email,
      fullName: userRow?.fullName,
      phone: userRow?.phone || '',
      twoFactorEnabled: userRow?.twoFactorEnabled || false,
      emailVerified: userRow?.emailVerified ?? true,
      roleCode,
      roleName: roleDef.name,
      permissions: roleDef.permissions,
    },
    company,
    settings,
    companies: memberships,
  };
}

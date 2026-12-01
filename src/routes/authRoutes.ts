import crypto from 'crypto';
import { Router } from 'express';
import { z } from 'zod';
import {
  UserModel,
  CompanyModel,
  CompanyMembershipModel,
  CompanySettingsModel,
  RoleModel,
  ProjectModel,
  AuditLogModel,
  ActivityHistoryModel,
  createDoc,
  normalizeDoc,
  normalizeDocs,
} from '../db/models.ts';
import {
  AuthRequest,
  requireAuth,
  hashPassword,
  verifyPassword,
  signSessionToken,
  verifySessionToken,
  parseCookie,
  setSessionCookie,
  clearSessionCookie,
} from '../middleware/auth.ts';
import { bootstrapCompanyDefaults } from '../db/bootstrap.ts';
import { parseRolePermissions } from '../utils/rbac.ts';

export const authRouter = Router();

async function loadRoleInfo(code: string): Promise<{ code: string; name: string; permissions: string[] }> {
  const roleDoc = normalizeDoc<any>(await RoleModel.findOne({ code }).lean());
  if (!roleDoc) {
    return { code, name: code, permissions: [] };
  }
  return {
    code: roleDoc.code,
    name: roleDoc.name,
    permissions: parseRolePermissions(roleDoc.permissionsJson),
  };
}

authRouter.get('/demo-meta', async (_req, res) => {
  try {
    const demoCompany = normalizeDoc<any>(await CompanyModel.findOne({ isDemo: true }).lean());
    if (!demoCompany) {
      return res.json({ available: false, roles: [] });
    }
    const [memRows, roleDocs, projectRows] = await Promise.all([
      CompanyMembershipModel.find({ companyId: demoCompany.id, status: 'active' }).lean(),
      RoleModel.find({}).lean(),
      ProjectModel.find({ companyId: demoCompany.id }).select('name').limit(4).lean(),
    ]);
    const roleMap = new Map(normalizeDocs<any>(roleDocs).map((r) => [r.code, r.name]));
    const uniqueRoleCodes = Array.from(new Set(memRows.map((m: any) => String(m.roleCode))));
    const roles = uniqueRoleCodes.map((code) => ({
      roleCode: code,
      roleName: roleMap.get(code) || code,
    }));
    const projectNames = projectRows.map((p: any) => p.name).filter(Boolean);
    res.json({
      available: roles.length > 0,
      companyName: demoCompany.name,
      projectNames,
      roles,
    });
  } catch (error) {
    console.error('Demo meta failed:', error);
    res.status(500).json({ error: 'Failed to load demo metadata' });
  }
});

authRouter.post('/demo-session', async (req, res) => {
  try {
    const roleCode = typeof req.body?.roleCode === 'string' ? req.body.roleCode : 'owner';
    const demoCompany = normalizeDoc<any>(await CompanyModel.findOne({ isDemo: true }).lean());
    if (!demoCompany) {
      return res.status(500).json({ error: 'Demo workspace unavailable' });
    }

    const memRows = normalizeDocs<any>(
      await CompanyMembershipModel.find({ companyId: demoCompany.id }).lean()
    );
    const userIds = memRows.map((m) => m.userId);
    const userDocs = normalizeDocs<any>(await UserModel.find({ _id: { $in: userIds } }).lean());
    const userMap = new Map(userDocs.map((u) => [u.id, u]));

    const memberships = memRows
      .map((m) => {
        const u = userMap.get(m.userId);
        if (!u) return null;
        return {
          userId: u.id,
          uid: u.uid,
          email: u.email,
          fullName: u.fullName,
          roleCode: m.roleCode,
        };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));

    const picked = memberships.find((m) => m.roleCode === roleCode) || memberships[0];
    if (!picked) {
      return res.status(500).json({ error: 'Demo user unavailable' });
    }

    const token = signSessionToken({
      userId: picked.userId,
      uid: picked.uid,
      email: picked.email,
      companyId: demoCompany.id,
      roleCode: picked.roleCode,
      isDemo: true,
    });

    setSessionCookie(res, token, true, req);
    await UserModel.updateOne({ _id: picked.userId }, { $set: { lastLoginAt: new Date() } });

    const roleDef = await loadRoleInfo(picked.roleCode);
    res.json({
      token,
      user: {
        id: picked.userId,
        email: picked.email,
        fullName: picked.fullName,
        roleCode: picked.roleCode,
        roleName: roleDef.name,
        permissions: roleDef.permissions,
      },
      company: demoCompany,
    });
  } catch (error) {
    console.error('Demo session failed:', error);
    res.status(500).json({ error: 'Failed to initialize demo workspace' });
  }
});

const loginSchema = z.object({
  identifier: z.string().min(2),
  password: z.string().min(4),
  rememberMe: z.boolean().optional(),
  twoFactorCode: z.string().optional(),
});

authRouter.post('/login', async (req, res) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid login credentials format' });
    }

    const { identifier, password, rememberMe = true, twoFactorCode } = parsed.data;
    const cleanId = identifier.trim().toLowerCase();

    const userRow = normalizeDoc<any>(
      await UserModel.findOne({ $or: [{ email: cleanId }, { username: cleanId }] }).lean()
    );

    if (!userRow || !userRow.isActive || !userRow.passwordHash || !verifyPassword(password, userRow.passwordHash)) {
      return res.status(401).json({ error: 'Invalid email/username or password' });
    }

    if (userRow.twoFactorEnabled) {
      if (!twoFactorCode || !userRow.twoFactorCode || twoFactorCode !== userRow.twoFactorCode) {
        return res.status(200).json({
          requires2FA: true,
          message: 'Two-factor verification code required.',
        });
      }
    }

    const activeMem = normalizeDoc<any>(
      await CompanyMembershipModel.findOne({ userId: userRow.id, status: 'active' }).lean()
    );
    const company = activeMem
      ? normalizeDoc<any>(await CompanyModel.findById(activeMem.companyId).lean())
      : null;

    if (!activeMem || !company) {
      return res.status(403).json({ error: 'No active company membership assigned to this user' });
    }

    const token = signSessionToken({
      userId: userRow.id,
      uid: userRow.uid,
      email: userRow.email,
      companyId: company.id,
      roleCode: activeMem.roleCode,
      isDemo: Boolean(company.isDemo),
    });

    if (rememberMe) {
      setSessionCookie(res, token, true, req);
    }

    await UserModel.updateOne({ _id: userRow.id }, { $set: { lastLoginAt: new Date() } });
    await createDoc(AuditLogModel, {
      companyId: company.id,
      userId: userRow.id,
      userEmail: userRow.email,
      action: 'LOGIN',
      entityType: 'user',
      entityId: userRow.id,
      ipAddress: req.ip || '',
    });

    const roleDef = await loadRoleInfo(activeMem.roleCode);
    res.json({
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
    });
  } catch (error) {
    console.error('Login failed:', error);
    res.status(500).json({ error: 'Login failed due to a server error' });
  }
});

const registerSchema = z.object({
  companyName: z.string().min(2).max(120),
  fullName: z.string().min(2).max(100),
  email: z.string().email(),
  phone: z.string().optional(),
  password: z.string().min(6),
});

authRouter.post('/register', async (req, res) => {
  try {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Please provide valid company name, full name, email, and password (min 6 chars).' });
    }

    const emailLower = parsed.data.email.trim().toLowerCase();
    const existing = await UserModel.findOne({ email: emailLower }).lean();
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const companyCode = `CMP-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const newCompany = await createDoc<any>(CompanyModel, {
      name: parsed.data.companyName.trim(),
      code: companyCode,
      email: emailLower,
      phone: parsed.data.phone || '',
      isDemo: false,
    });

    await bootstrapCompanyDefaults(newCompany.id);

    const newUser = await createDoc<any>(UserModel, {
      uid: `local-${crypto.randomUUID()}`,
      email: emailLower,
      username: emailLower.split('@')[0],
      fullName: parsed.data.fullName.trim(),
      phone: parsed.data.phone || '',
      passwordHash: hashPassword(parsed.data.password),
      emailVerified: true,
      isActive: true,
      lastLoginAt: new Date(),
    });

    await createDoc(CompanyMembershipModel, {
      companyId: newCompany.id,
      userId: newUser.id,
      roleCode: 'owner',
      department: 'Executive',
      status: 'active',
    });

    await createDoc(ActivityHistoryModel, {
      companyId: newCompany.id,
      userId: newUser.id,
      userName: newUser.fullName,
      actionType: 'COMPANY_CREATED',
      title: `Registered ${newCompany.name}`,
      details: 'Initialized double-entry Chart of Accounts and Bangladeshi BOQ defaults.',
    });

    const token = signSessionToken({
      userId: newUser.id,
      uid: newUser.uid,
      email: newUser.email,
      companyId: newCompany.id,
      roleCode: 'owner',
      isDemo: false,
    });
    setSessionCookie(res, token, true, req);

    const roleDef = await loadRoleInfo('owner');
    res.status(201).json({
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
    });
  } catch (error) {
    console.error('Company registration failed:', error);
    res.status(500).json({ error: 'Registration failed' });
  }
});

authRouter.post('/forgot-password', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email) return res.status(400).json({ error: 'Email is required' });
    const userRow = normalizeDoc<any>(await UserModel.findOne({ email }).lean());
    if (!userRow) {
      return res.json({ message: 'If that email exists, a reset code has been generated.' });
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

    res.json({
      message: 'Password reset verification code generated.',
      previewResetCode: resetCode,
    });
  } catch (error) {
    console.error('Forgot password error:', error);
    res.status(500).json({ error: 'Failed to generate reset code' });
  }
});

authRouter.post('/reset-password', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const code = String(req.body?.code || '').trim();
    const newPassword = String(req.body?.newPassword || '');
    if (!email || !code || newPassword.length < 6) {
      return res.status(400).json({ error: 'Email, reset code, and password (min 6 chars) are required.' });
    }
    const userRow = normalizeDoc<any>(await UserModel.findOne({ email }).lean());
    if (
      !userRow ||
      userRow.resetToken !== code ||
      !userRow.resetTokenExpiresAt ||
      new Date(userRow.resetTokenExpiresAt) < new Date()
    ) {
      return res.status(400).json({ error: 'Invalid or expired reset code.' });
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

    res.json({ message: 'Password updated successfully. You may now sign in.' });
  } catch (error) {
    console.error('Reset password error:', error);
    res.status(500).json({ error: 'Failed to reset password' });
  }
});

authRouter.post('/logout', (req, res) => {
  clearSessionCookie(res, req);
  res.json({ ok: true });
});

authRouter.get('/session', async (req, res) => {
  try {
    const cookieToken = parseCookie(req, 'boqwiz_session');
    const authHeader = req.headers.authorization;
    const token =
      authHeader && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : cookieToken || '';

    if (!token || !token.startsWith('bwz.')) {
      return res.json({ authenticated: false });
    }
    const session = verifySessionToken(token);
    if (!session) {
      return res.json({ authenticated: false });
    }

    const requestedCompanyId = (req.headers['x-company-id'] as string) || session.companyId;
    const userRow = normalizeDoc<any>(await UserModel.findById(session.userId).lean());
    if (!userRow || !userRow.isActive) {
      return res.json({ authenticated: false });
    }

    const memRows = normalizeDocs<any>(await CompanyMembershipModel.find({ userId: userRow.id }).lean());
    const compDocs = normalizeDocs<any>(
      await CompanyModel.find({ _id: { $in: memRows.map((m) => m.companyId) } }).lean()
    );
    const compMap = new Map(compDocs.map((c) => [c.id, c]));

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

    if (!activeMem) {
      return res.json({ authenticated: false });
    }

    const company = compMap.get(activeMem.companyId);
    const settings = normalizeDoc<any>(await CompanySettingsModel.findOne({ companyId: activeMem.companyId }).lean());
    if (!company) {
      return res.json({ authenticated: false });
    }

    const roleDef = await loadRoleInfo(activeMem.roleCode);
    return res.json({
      authenticated: true,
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
      settings,
      companies: memberships.filter((m) => m.status === 'active'),
    });
  } catch {
    return res.json({ authenticated: false });
  }
});

authRouter.get('/me', requireAuth, async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const [companyDoc, settingsDoc, userDoc, memRows] = await Promise.all([
      CompanyModel.findById(u.companyId).lean(),
      CompanySettingsModel.findOne({ companyId: u.companyId }).lean(),
      UserModel.findById(u.userId).lean(),
      CompanyMembershipModel.find({ userId: u.userId }).lean(),
    ]);

    const company = normalizeDoc<any>(companyDoc);
    const settings = normalizeDoc<any>(settingsDoc);
    const userRow = normalizeDoc<any>(userDoc);
    const memDocs = normalizeDocs<any>(memRows);
    const compDocs = normalizeDocs<any>(
      await CompanyModel.find({ _id: { $in: memDocs.map((m) => m.companyId) } }).lean()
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

    const roleDef = await loadRoleInfo(u.roleCode);
    res.json({
      user: {
        id: u.userId,
        email: u.email,
        fullName: userRow?.fullName || u.fullName,
        phone: userRow?.phone || '',
        twoFactorEnabled: userRow?.twoFactorEnabled || false,
        emailVerified: userRow?.emailVerified ?? true,
        roleCode: u.roleCode,
        roleName: roleDef.name,
        permissions: roleDef.permissions,
      },
      company,
      settings,
      companies: memberships,
    });
  } catch (error) {
    console.error('Fetch /me error:', error);
    res.status(500).json({ error: 'Failed to load profile' });
  }
});

authRouter.patch('/profile', requireAuth, async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const fullName = typeof req.body?.fullName === 'string' ? req.body.fullName.trim() : undefined;
    const phone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : undefined;
    const twoFactorEnabled = typeof req.body?.twoFactorEnabled === 'boolean' ? req.body.twoFactorEnabled : undefined;
    const nextTwoFactorCode =
      twoFactorEnabled === true ? crypto.randomInt(100000, 999999).toString() : twoFactorEnabled === false ? '' : undefined;

    await UserModel.updateOne(
      { _id: u.userId },
      {
        $set: {
          ...(fullName ? { fullName } : {}),
          ...(phone !== undefined ? { phone } : {}),
          ...(twoFactorEnabled !== undefined
            ? { twoFactorEnabled, twoFactorCode: nextTwoFactorCode }
            : {}),
          updatedAt: new Date(),
        },
      }
    );

    res.json({ ok: true, ...(nextTwoFactorCode ? { twoFactorCode: nextTwoFactorCode } : {}) });
  } catch (error) {
    console.error('Update profile error:', error);
    res.status(500).json({ error: 'Failed to update profile' });
  }
});

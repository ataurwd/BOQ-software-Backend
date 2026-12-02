import crypto from 'crypto';
import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { env } from '../../config/env.ts';
import {
  UserModel,
  CompanyModel,
  CompanyMembershipModel,
  CompanySettingsModel,
  CompanyInviteModel,
  ProjectModel,
  RoleModel,
  SessionModel,
  AuditLogModel,
  ActivityHistoryModel,
  createDoc,
  normalizeDoc,
  normalizeDocs,
} from '../../db/models.ts';
import { bootstrapCompanyDefaults } from '../../db/bootstrap.ts';
import { CacheKeys, warmCache } from '../../lib/cache.ts';
import { getFirebaseAdminAuth, isFirebaseAdminConfigured } from '../../lib/firebase-admin.ts';
import { sendTransactionalEmail } from '../../lib/mailer.ts';
import {
  buildOtpAuthUri,
  decryptSecretAtRest,
  encryptSecretAtRest,
  generateRecoveryCodes,
  generateTotpSecret,
  hashOpaqueToken,
  timingSafeHashEquals,
  verifyTotpCode,
} from '../../lib/totp.ts';
import {
  CSRF_COOKIE_NAME,
  JwtClaims,
  REFRESH_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  generateCsrfToken,
  getCachedRoleInfo,
  hashPasswordAsync,
  parseCookieValues,
  setAuthCookies,
  sign2FaChallengeToken,
  signJwtToken,
  verify2FaChallengeToken,
  verifyJwtToken,
  verifyPasswordAsync,
} from '../../middleware/auth.ts';
import { HttpError } from '../../middleware/errorHandler.ts';

const MAX_FAILED_LOGINS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const RESET_TOKEN_TTL_MS = 15 * 60 * 1000;
const MAX_RESET_ATTEMPTS = 5;

const COMMON_WEAK_PASSWORDS = new Set([
  '1234567890',
  'password123',
  'qwerty12345',
  'admin12345',
  'boqwiz1234',
  'welcome123',
]);

export function assertStrongPassword(password: string) {
  if (password.length < 10 || password.length > 128) {
    throw new HttpError(400, 'Password must be between 10 and 128 characters.');
  }
  if (COMMON_WEAK_PASSWORDS.has(password.toLowerCase())) {
    throw new HttpError(400, 'This password is too common. Please choose a stronger password.');
  }
}

export const loginSchema = z.object({
  identifier: z.string().trim().min(2).max(200),
  password: z.string().min(1).max(128),
  rememberMe: z.boolean().optional(),
  twoFactorCode: z.string().trim().max(32).optional(),
  challengeToken: z.string().trim().max(1024).optional(),
});

export const registerSchema = z.object({
  companyName: z.string().trim().min(2).max(120),
  fullName: z.string().trim().min(2).max(100),
  email: z.string().trim().email().max(200),
  phone: z.string().trim().max(40).optional(),
  password: z.string().min(10).max(128),
});

export const forgotPasswordSchema = z.object({
  email: z.string().trim().email().max(200),
});

export const resetPasswordSchema = z.object({
  email: z.string().trim().email().max(200),
  code: z.string().trim().min(16).max(256),
  newPassword: z.string().min(10).max(128),
});

export const acceptInviteSchema = z.object({
  token: z.string().trim().min(16).max(256),
  fullName: z.string().trim().min(2).max(100).optional(),
  password: z.string().min(10).max(128).optional(),
});

export async function issueSessionTokens(params: {
  user: any;
  company: any;
  membership: any;
  rememberMe?: boolean;
  ipAddress?: string;
  userAgent?: string;
}) {
  const { user, company, membership, rememberMe = true, ipAddress = '', userAgent = '' } = params;
  const rawRefreshToken = crypto.randomBytes(32).toString('hex');
  const refreshTokenHash = hashOpaqueToken(rawRefreshToken);
  const ttlMs = (rememberMe ? env.jwtRefreshExpiresInSeconds : 60 * 60 * 8) * 1000;

  const sessionDoc = await createDoc<any>(SessionModel, {
    userId: user.id,
    companyId: company.id,
    refreshTokenHash,
    rememberMe,
    ipAddress: ipAddress.slice(0, 64),
    userAgent: userAgent.slice(0, 200),
    revokedAt: null,
    expiresAt: new Date(Date.now() + ttlMs),
  });

  const accessToken = signJwtToken({
    userId: user.id,
    uid: user.uid,
    email: user.email,
    fullName: user.fullName,
    companyId: company.id,
    companyName: company.name,
    roleCode: membership.roleCode,
    isDemo: Boolean(company.isDemo),
    sid: sessionDoc.id,
    tv: Number(user.tokenVersion || 1),
    mtv: Number(membership.tokenVersion || 1),
  });

  const csrfToken = generateCsrfToken();

  return {
    sessionId: sessionDoc.id,
    accessToken,
    refreshToken: rawRefreshToken,
    csrfToken,
    rememberMe,
  };
}

export async function getDemoMeta() {
  if (!env.enableDemoMode) {
    return { available: false, demoModeEnabled: false, roles: [] };
  }
  return warmCache.getOrSet(CacheKeys.demoMeta(), 120_000, async () => {
    const demoCompany = normalizeDoc<any>(await CompanyModel.findOne({ isDemo: true }).select('name').lean());
    if (!demoCompany) {
      return { available: false, demoModeEnabled: true, roles: [] };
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
      demoModeEnabled: true,
      companyName: demoCompany.name,
      projectNames,
      roles,
    };
  });
}

export async function createDemoSession(requestedRoleCode: unknown, ipAddress = '', userAgent = '') {
  if (!env.enableDemoMode) {
    throw new HttpError(403, 'Demo workspace access is disabled in this environment.');
  }
  const roleCode = typeof requestedRoleCode === 'string' && requestedRoleCode.trim() ? requestedRoleCode.trim() : 'owner';
  const demoCompany = normalizeDoc<any>(await CompanyModel.findOne({ isDemo: true }).lean());
  if (!demoCompany) {
    throw new HttpError(404, 'Demo workspace unavailable');
  }

  const memRows = normalizeDocs<any>(
    await CompanyMembershipModel.find({ companyId: demoCompany.id, status: 'active' })
      .select('userId roleCode tokenVersion')
      .lean()
  );
  const pickedMem = memRows.find((m) => m.roleCode === roleCode) || memRows[0];
  if (!pickedMem) {
    throw new HttpError(404, 'Demo user unavailable');
  }

  const [pickedUserDoc, roleDef] = await Promise.all([
    UserModel.findById(pickedMem.userId).select('uid email fullName tokenVersion').lean(),
    getCachedRoleInfo(pickedMem.roleCode),
  ]);
  const pickedUser = normalizeDoc<any>(pickedUserDoc);
  if (!pickedUser) {
    throw new HttpError(404, 'Demo user unavailable');
  }

  const issued = await issueSessionTokens({
    user: pickedUser,
    company: demoCompany,
    membership: pickedMem,
    rememberMe: true,
    ipAddress,
    userAgent,
  });

  UserModel.updateOne({ _id: pickedUser.id }, { $set: { lastLoginAt: new Date() } }).catch(() => {});

  return {
    issued,
    csrfToken: issued.csrfToken,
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

async function verifyUserSecondFactor(userRow: any, rawCode: string): Promise<boolean> {
  const code = rawCode.trim();
  if (!code) return false;

  // 1. Verify RFC 6238 TOTP code with replay prevention
  if (userRow.twoFactorSecretEnc) {
    const secret = decryptSecretAtRest(userRow.twoFactorSecretEnc);
    if (secret) {
      const matchedStep = verifyTotpCode(secret, code, {
        lastUsedStep: Number(userRow.twoFactorLastStep || 0),
      });
      if (matchedStep !== null) {
        await UserModel.updateOne({ _id: userRow.id }, { $set: { twoFactorLastStep: matchedStep } });
        return true;
      }
    }
  }

  // 2. Fallback: verify one-time recovery code (atomically consume on match)
  const hashes: string[] = Array.isArray(userRow.twoFactorRecoveryHashes) ? userRow.twoFactorRecoveryHashes : [];
  const normalizedCode = code.toUpperCase();
  const matchedHash = hashes.find((h) => timingSafeHashEquals(normalizedCode, h));
  if (matchedHash) {
    await UserModel.updateOne(
      { _id: userRow.id },
      { $pull: { twoFactorRecoveryHashes: matchedHash } }
    );
    return true;
  }

  return false;
}

export async function loginWithCredentials(
  input: z.infer<typeof loginSchema>,
  ipAddress: string,
  userAgent = ''
) {
  let userRow: any = null;
  let rememberMe = input.rememberMe !== false;

  // Step 2 of 2FA flow: validate pre-auth challengeToken + TOTP code
  if (input.challengeToken) {
    const challenge = verify2FaChallengeToken(input.challengeToken);
    if (!challenge) {
      throw new HttpError(401, 'Two-factor challenge expired. Please sign in again.');
    }
    rememberMe = challenge.rememberMe;
    userRow = normalizeDoc<any>(await UserModel.findById(challenge.userId).lean());
    if (!userRow || !userRow.isActive) {
      throw new HttpError(401, 'Invalid credentials');
    }
    if (userRow.lockedUntil && new Date(userRow.lockedUntil) > new Date()) {
      throw new HttpError(429, 'Account temporarily locked due to too many failed attempts. Try again later.');
    }
    const ok2fa = await verifyUserSecondFactor(userRow, input.twoFactorCode || '');
    if (!ok2fa) {
      const nextFails = Number(userRow.failedLoginAttempts || 0) + 1;
      await UserModel.updateOne(
        { _id: userRow.id },
        {
          $set: {
            failedLoginAttempts: nextFails,
            ...(nextFails >= MAX_FAILED_LOGINS ? { lockedUntil: new Date(Date.now() + LOCKOUT_MS) } : {}),
          },
        }
      );
      throw new HttpError(401, 'Invalid two-factor authentication code.');
    }
  } else {
    const cleanId = input.identifier.trim().toLowerCase();
    userRow = normalizeDoc<any>(
      await UserModel.findOne({ $or: [{ email: cleanId }, { username: cleanId }] }).lean()
    );

    if (userRow?.lockedUntil && new Date(userRow.lockedUntil) > new Date()) {
      throw new HttpError(429, 'Account temporarily locked due to too many failed attempts. Try again later.');
    }

    const passwordValid =
      Boolean(userRow && userRow.isActive && userRow.passwordHash) &&
      (await verifyPasswordAsync(input.password, userRow.passwordHash));

    if (!passwordValid) {
      if (userRow) {
        const nextFails = Number(userRow.failedLoginAttempts || 0) + 1;
        await UserModel.updateOne(
          { _id: userRow.id },
          {
            $set: {
              failedLoginAttempts: nextFails,
              ...(nextFails >= MAX_FAILED_LOGINS ? { lockedUntil: new Date(Date.now() + LOCKOUT_MS) } : {}),
            },
          }
        );
      }
      throw new HttpError(401, 'Invalid email/username or password');
    }

    if (userRow.twoFactorEnabled && userRow.twoFactorSecretEnc) {
      if (!input.twoFactorCode) {
        return {
          requires2FA: true as const,
          challengeToken: sign2FaChallengeToken(userRow.id, rememberMe),
          message: 'Enter the 6-digit code from your authenticator app or a recovery code.',
        };
      }
      const ok2fa = await verifyUserSecondFactor(userRow, input.twoFactorCode);
      if (!ok2fa) {
        const nextFails = Number(userRow.failedLoginAttempts || 0) + 1;
        await UserModel.updateOne(
          { _id: userRow.id },
          {
            $set: {
              failedLoginAttempts: nextFails,
              ...(nextFails >= MAX_FAILED_LOGINS ? { lockedUntil: new Date(Date.now() + LOCKOUT_MS) } : {}),
            },
          }
        );
        throw new HttpError(401, 'Invalid two-factor authentication code.');
      }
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

  const issued = await issueSessionTokens({
    user: userRow,
    company,
    membership: activeMem,
    rememberMe,
    ipAddress,
    userAgent,
  });

  await Promise.all([
    UserModel.updateOne(
      { _id: userRow.id },
      { $set: { lastLoginAt: new Date(), failedLoginAttempts: 0, lockedUntil: null } }
    ),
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
    issued,
    csrfToken: issued.csrfToken,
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

/**
 * Exchanges a verified Firebase ID token for a first-party revocable backend session.
 * NEVER grants owner access to the demo company; new Google users get their own isolated workspace.
 */
export async function loginWithFirebaseIdToken(idToken: string, ipAddress = '', userAgent = '') {
  if (!isFirebaseAdminConfigured) {
    throw new HttpError(503, 'Firebase authentication is not configured on this server.');
  }
  if (!idToken || typeof idToken !== 'string' || idToken.length > 8192) {
    throw new HttpError(400, 'Invalid Firebase ID token');
  }

  const adminAuth = await getFirebaseAdminAuth();
  const decoded = await adminAuth.verifyIdToken(idToken, true);
  if (!decoded.email || decoded.email_verified !== true) {
    throw new HttpError(403, 'A verified email address is required for Google sign-in.');
  }

  const emailLower = decoded.email.trim().toLowerCase();
  const fullName = (decoded.name || emailLower.split('@')[0] || 'Workspace User').trim().slice(0, 100);

  let userRow = normalizeDoc<any>(
    await UserModel.findOne({ $or: [{ uid: decoded.uid }, { email: emailLower }] }).lean()
  );

  if (!userRow) {
    userRow = await createDoc<any>(UserModel, {
      uid: decoded.uid,
      email: emailLower,
      username: emailLower.split('@')[0],
      fullName,
      emailVerified: true,
      isActive: true,
      tokenVersion: 1,
      lastLoginAt: new Date(),
    });
  } else {
    if (!userRow.isActive) {
      throw new HttpError(403, 'This user account is suspended.');
    }
    await UserModel.updateOne(
      { _id: userRow.id },
      { $set: { lastLoginAt: new Date(), emailVerified: true, updatedAt: new Date() } }
    );
  }

  let activeMem = normalizeDoc<any>(
    await CompanyMembershipModel.findOne({ userId: userRow.id, status: 'active' }).lean()
  );

  if (!activeMem) {
    // Provision an isolated personal company workspace — NEVER attach to demo or other tenants
    const companyCode = `CMP-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const newCompany = await createDoc<any>(CompanyModel, {
      name: `${fullName}'s Studio`,
      code: companyCode,
      email: emailLower,
      isDemo: false,
    });
    await bootstrapCompanyDefaults(newCompany.id);
    activeMem = await createDoc<any>(CompanyMembershipModel, {
      companyId: newCompany.id,
      userId: userRow.id,
      roleCode: 'owner',
      department: 'Executive',
      status: 'active',
      tokenVersion: 1,
    });
  }

  const [companyDoc, roleDef] = await Promise.all([
    CompanyModel.findById(activeMem.companyId).lean(),
    getCachedRoleInfo(activeMem.roleCode),
  ]);
  const company = normalizeDoc<any>(companyDoc);
  if (!company) {
    throw new HttpError(403, 'No active company workspace found.');
  }

  const issued = await issueSessionTokens({
    user: userRow,
    company,
    membership: activeMem,
    rememberMe: true,
    ipAddress,
    userAgent,
  });

  return {
    issued,
    csrfToken: issued.csrfToken,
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

export async function registerCompanyWorkspace(
  input: z.infer<typeof registerSchema>,
  ipAddress = '',
  userAgent = ''
) {
  assertStrongPassword(input.password);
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

  const passwordHash = await hashPasswordAsync(input.password);
  const newUser = await createDoc<any>(UserModel, {
    uid: `local-${crypto.randomUUID()}`,
    email: emailLower,
    username: emailLower.split('@')[0],
    fullName: input.fullName.trim(),
    phone: input.phone || '',
    passwordHash,
    emailVerified: true,
    isActive: true,
    tokenVersion: 1,
    lastLoginAt: new Date(),
  });

  const [membership] = await Promise.all([
    createDoc<any>(CompanyMembershipModel, {
      companyId: newCompany.id,
      userId: newUser.id,
      roleCode: 'owner',
      department: 'Executive',
      status: 'active',
      tokenVersion: 1,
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
  const issued = await issueSessionTokens({
    user: newUser,
    company: newCompany,
    membership,
    rememberMe: true,
    ipAddress,
    userAgent,
  });

  return {
    issued,
    csrfToken: issued.csrfToken,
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

/**
 * Generates a high-entropy password reset token, stores ONLY its SHA-256 hash,
 * dispatches it out-of-band via email, and ALWAYS returns an identical non-enumerating message.
 */
export async function generateResetCode(rawEmail: string) {
  const email = rawEmail.trim().toLowerCase();
  if (!email || !email.includes('@')) throw new HttpError(400, 'A valid email is required.');

  const uniformResponse = {
    message: 'If an account exists for that email, a password reset link has been sent.',
  };

  const userRow = normalizeDoc<any>(await UserModel.findOne({ email, isActive: true }).select('_id fullName').lean());
  if (!userRow) {
    return uniformResponse;
  }

  const rawResetToken = crypto.randomBytes(32).toString('hex');
  const resetTokenHash = hashOpaqueToken(rawResetToken);

  await UserModel.updateOne(
    { _id: userRow.id },
    {
      $set: {
        resetToken: '', // Never store plaintext token
        resetTokenHash,
        resetTokenExpiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS),
        resetTokenAttempts: 0,
      },
    }
  );

  const resetUrl = `${env.appBaseUrl}/?resetToken=${encodeURIComponent(rawResetToken)}&email=${encodeURIComponent(email)}`;
  await sendTransactionalEmail({
    to: email,
    subject: 'BOQ WIZ — Password Reset Request',
    text: `Hello ${userRow.fullName || ''},\n\nUse the following link (valid for 15 minutes) to reset your BOQ WIZ password:\n${resetUrl}\n\nReset token: ${rawResetToken}\n\nIf you did not request this, you can safely ignore this email.`,
    html: `<p>Hello ${String(userRow.fullName || '').replace(/[<>&"]/g, '')},</p><p>Use the link below (valid for 15 minutes) to reset your BOQ WIZ password:</p><p><a href="${resetUrl}">Reset Password</a></p><p>Or paste this token in the app: <code>${rawResetToken}</code></p><p>If you did not request this, you may safely ignore this email.</p>`,
  });

  return uniformResponse;
}

export async function confirmResetPassword(emailRaw: string, codeRaw: string, newPassword: string) {
  const email = emailRaw.trim().toLowerCase();
  const code = codeRaw.trim();
  if (!email || !code) {
    throw new HttpError(400, 'Email and reset token are required.');
  }
  assertStrongPassword(newPassword);

  const userRow = normalizeDoc<any>(
    await UserModel.findOne({ email, isActive: true })
      .select('_id resetTokenHash resetTokenExpiresAt resetTokenAttempts')
      .lean()
  );

  if (
    !userRow ||
    !userRow.resetTokenHash ||
    !userRow.resetTokenExpiresAt ||
    new Date(userRow.resetTokenExpiresAt) < new Date()
  ) {
    throw new HttpError(400, 'Invalid or expired reset token.');
  }

  if (Number(userRow.resetTokenAttempts || 0) >= MAX_RESET_ATTEMPTS) {
    await UserModel.updateOne(
      { _id: userRow.id },
      { $set: { resetTokenHash: '', resetTokenExpiresAt: null, resetTokenAttempts: 0 } }
    );
    throw new HttpError(400, 'Reset token invalidated due to too many failed attempts. Please request a new one.');
  }

  if (!timingSafeHashEquals(code, userRow.resetTokenHash)) {
    await UserModel.updateOne({ _id: userRow.id }, { $inc: { resetTokenAttempts: 1 } });
    throw new HttpError(400, 'Invalid or expired reset token.');
  }

  const passwordHash = await hashPasswordAsync(newPassword);
  await Promise.all([
    UserModel.updateOne(
      { _id: userRow.id },
      {
        $set: {
          passwordHash,
          resetToken: '',
          resetTokenHash: '',
          resetTokenExpiresAt: null,
          resetTokenAttempts: 0,
          failedLoginAttempts: 0,
          lockedUntil: null,
          updatedAt: new Date(),
        },
        $inc: { tokenVersion: 1 },
      }
    ),
    SessionModel.updateMany({ userId: userRow.id, revokedAt: null }, { $set: { revokedAt: new Date() } }),
  ]);

  warmCache.invalidatePrefix(`authctx:${userRow.id}:`);
  return { message: 'Password updated successfully and all previous sessions were signed out.' };
}

export async function changeOwnPassword(
  req: Request,
  res: Response,
  authUser: {
    userId: string;
    uid: string;
    email: string;
    fullName: string;
    companyId: string;
    companyName: string;
    roleCode: string;
    isDemo: boolean;
    sessionId?: string;
    membershipTokenVersion: number;
  },
  currentPassword: string,
  newPassword: string
) {
  assertStrongPassword(newPassword);

  const userRow = normalizeDoc<any>(
    await UserModel.findById(authUser.userId).select('passwordHash tokenVersion').lean()
  );
  if (!userRow) throw new HttpError(404, 'User account not found');

  if (userRow.passwordHash) {
    if (!currentPassword) {
      throw new HttpError(400, 'Current password is required.');
    }
    const matches = await verifyPasswordAsync(currentPassword, userRow.passwordHash);
    if (!matches) {
      throw new HttpError(401, 'Current password is incorrect.');
    }
  }

  const passwordHash = await hashPasswordAsync(newPassword);
  const nextTokenVersion = Number(userRow.tokenVersion || 1) + 1;

  await Promise.all([
    UserModel.updateOne(
      { _id: authUser.userId },
      {
        $set: {
          passwordHash,
          failedLoginAttempts: 0,
          lockedUntil: null,
          updatedAt: new Date(),
        },
        $inc: { tokenVersion: 1 },
      }
    ),
    SessionModel.updateMany(
      {
        userId: authUser.userId,
        revokedAt: null,
        ...(authUser.sessionId ? { _id: mongoose.trusted({ $ne: authUser.sessionId }) } : {}),
      },
      { $set: { revokedAt: new Date() } }
    ),
    createDoc(AuditLogModel, {
      companyId: authUser.companyId,
      userId: authUser.userId,
      userEmail: authUser.email,
      action: 'PASSWORD_CHANGED',
      entityType: 'user',
      entityId: authUser.userId,
    }),
  ]);

  const accessToken = signJwtToken({
    userId: authUser.userId,
    uid: authUser.uid,
    email: authUser.email,
    fullName: authUser.fullName,
    companyId: authUser.companyId,
    companyName: authUser.companyName,
    roleCode: authUser.roleCode,
    isDemo: authUser.isDemo,
    sid: authUser.sessionId,
    tv: nextTokenVersion,
    mtv: authUser.membershipTokenVersion,
  });
  const csrfCandidates = parseCookieValues(req, CSRF_COOKIE_NAME);
  const csrfToken = csrfCandidates[csrfCandidates.length - 1] || generateCsrfToken();
  setAuthCookies(res, { accessToken, csrfToken, rememberMe: true }, req);
  warmCache.invalidatePrefix(`authctx:${authUser.userId}:`);

  return {
    ok: true,
    accessToken,
    csrfToken,
    message: 'Password updated successfully. Other active sessions were signed out.',
  };
}

/** Rotates the HttpOnly refresh cookie and mints a fresh 15-minute access cookie. */
export async function refreshSessionFromCookie(req: Request, res: Response) {
  const rawRefreshTokens = parseCookieValues(req, REFRESH_COOKIE_NAME);
  if (rawRefreshTokens.length === 0) return null;

  let existing: any = null;
  let refreshHash = '';
  for (const rawRefresh of rawRefreshTokens) {
    const candidateHash = hashOpaqueToken(rawRefresh);
    const found = normalizeDoc<any>(await SessionModel.findOne({ refreshTokenHash: candidateHash }).lean());
    if (found && !found.revokedAt && new Date(found.expiresAt) >= new Date()) {
      existing = found;
      refreshHash = candidateHash;
      break;
    }
  }
  if (!existing) {
    return null;
  }

  const [userDoc, memDoc, companyDoc] = await Promise.all([
    UserModel.findById(existing.userId).lean(),
    CompanyMembershipModel.findOne({
      userId: existing.userId,
      companyId: existing.companyId,
      status: 'active',
    }).lean(),
    CompanyModel.findById(existing.companyId).lean(),
  ]);

  const userRow = normalizeDoc<any>(userDoc);
  const memRow = normalizeDoc<any>(memDoc);
  const company = normalizeDoc<any>(companyDoc);

  if (!userRow || !userRow.isActive || !memRow || !company) {
    await SessionModel.updateOne({ _id: existing.id }, { $set: { revokedAt: new Date() } });
    return null;
  }

  // Rotate refresh token atomically
  const nextRawRefresh = crypto.randomBytes(32).toString('hex');
  const nextRefreshHash = hashOpaqueToken(nextRawRefresh);
  const ttlMs = (existing.rememberMe !== false ? env.jwtRefreshExpiresInSeconds : 60 * 60 * 8) * 1000;

  const updated = await SessionModel.findOneAndUpdate(
    { _id: existing.id, refreshTokenHash: refreshHash, revokedAt: null },
    { $set: { refreshTokenHash: nextRefreshHash, expiresAt: new Date(Date.now() + ttlMs) } },
    { new: true }
  ).lean();
  if (!updated) return null;

  const accessToken = signJwtToken({
    userId: userRow.id,
    uid: userRow.uid,
    email: userRow.email,
    fullName: userRow.fullName,
    companyId: company.id,
    companyName: company.name,
    roleCode: memRow.roleCode,
    isDemo: Boolean(company.isDemo),
    sid: existing.id,
    tv: Number(userRow.tokenVersion || 1),
    mtv: Number(memRow.tokenVersion || 1),
  });

  const csrfCandidates = parseCookieValues(req, CSRF_COOKIE_NAME);
  const existingCsrf = csrfCandidates[csrfCandidates.length - 1] || generateCsrfToken();
  setAuthCookies(
    res,
    {
      accessToken,
      refreshToken: nextRawRefresh,
      csrfToken: existingCsrf,
      rememberMe: existing.rememberMe !== false,
    },
    req
  );

  return {
    claims: {
      sub: userRow.id,
      userId: userRow.id,
      uid: userRow.uid,
      email: userRow.email,
      companyId: company.id,
      roleCode: memRow.roleCode,
      isDemo: Boolean(company.isDemo),
      sid: existing.id,
      tv: Number(userRow.tokenVersion || 1),
      mtv: Number(memRow.tokenVersion || 1),
    },
    accessToken,
    csrfToken: existingCsrf,
  };
}

export async function revokeSessionOnLogout(req: Request, allSessions = false) {
  const cookieAccessTokens = parseCookieValues(req, SESSION_COOKIE_NAME);
  const rawRefreshTokens = parseCookieValues(req, REFRESH_COOKIE_NAME);
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const accessCandidates = bearerToken ? [bearerToken, ...cookieAccessTokens] : cookieAccessTokens;

  let claims: JwtClaims | null = null;
  for (const candidate of accessCandidates) {
    const verified = verifyJwtToken(candidate);
    if (verified) {
      claims = verified;
      break;
    }
  }

  if (allSessions && claims?.userId) {
    await Promise.all([
      UserModel.updateOne({ _id: claims.userId }, { $inc: { tokenVersion: 1 } }),
      SessionModel.updateMany({ userId: claims.userId, revokedAt: null }, { $set: { revokedAt: new Date() } }),
    ]);
    warmCache.invalidatePrefix(`authctx:${claims.userId}:`);
    return;
  }

  if (claims?.sid) {
    await SessionModel.updateOne({ _id: claims.sid }, { $set: { revokedAt: new Date() } });
  }
  if (rawRefreshTokens.length > 0) {
    const hashes = rawRefreshTokens.map((t) => hashOpaqueToken(t));
    await SessionModel.updateMany(
      { refreshTokenHash: mongoose.trusted({ $in: hashes }) },
      { $set: { revokedAt: new Date() } }
    );
  }
  if (claims?.userId) {
    warmCache.invalidatePrefix(`authctx:${claims.userId}:`);
  }
}

/**
 * Resolves the active session for SPA hydration.
 * Transparently rotates expired access cookies using the HttpOnly refresh cookie.
 * NEVER echoes the raw JWT `token` back in JSON (preserves HttpOnly protection).
 */
export async function resolveSessionFromRequest(req: Request, res: Response) {
  const cookieTokens = parseCookieValues(req, SESSION_COOKIE_NAME);
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  let session: JwtClaims | null = null;
  let validCookieToken = '';
  if (bearerToken) {
    session = verifyJwtToken(bearerToken);
  } else {
    for (const candidate of cookieTokens) {
      const verified = verifyJwtToken(candidate);
      if (verified) {
        session = verified;
        validCookieToken = candidate;
        break;
      }
    }
  }

  const csrfCandidates = parseCookieValues(req, CSRF_COOKIE_NAME);
  let csrfToken = csrfCandidates[csrfCandidates.length - 1] || '';

  let refreshedAccessToken: string | undefined;
  if (!session) {
    const refreshed = await refreshSessionFromCookie(req, res);
    if (!refreshed) return { authenticated: false };
    session = refreshed.claims;
    csrfToken = refreshed.csrfToken;
    refreshedAccessToken = refreshed.accessToken;
  } else if (!csrfToken && validCookieToken) {
    csrfToken = generateCsrfToken();
    setAuthCookies(res, { accessToken: validCookieToken, csrfToken, rememberMe: true }, req);
  }

  const rawCompHeader = req.headers['x-company-id'];
  const requestedCompanyId =
    typeof rawCompHeader === 'string' && rawCompHeader.trim() && !rawCompHeader.trim().startsWith('$')
      ? rawCompHeader.trim()
      : session.companyId;

  const [userDoc, memRaw, requestedCompanyDoc, requestedSettingsDoc, sessionDoc] = await Promise.all([
    UserModel.findById(session.userId)
      .select('email fullName phone twoFactorEnabled emailVerified isActive tokenVersion')
      .lean(),
    CompanyMembershipModel.find({ userId: session.userId, status: 'active' })
      .select('companyId roleCode status tokenVersion')
      .lean(),
    CompanyModel.findById(requestedCompanyId).lean(),
    CompanySettingsModel.findOne({ companyId: requestedCompanyId }).lean(),
    session.sid ? SessionModel.findById(session.sid).select('revokedAt expiresAt').lean() : Promise.resolve(null),
  ]);

  const userRow = normalizeDoc<any>(userDoc);
  if (!userRow || !userRow.isActive) return { authenticated: false };
  if (typeof session.tv === 'number' && session.tv !== Number(userRow.tokenVersion || 1)) {
    return { authenticated: false };
  }
  if (session.sid) {
    const sDoc = sessionDoc as { revokedAt?: Date | null; expiresAt?: Date | null } | null;
    if (!sDoc || sDoc.revokedAt || (sDoc.expiresAt && new Date(sDoc.expiresAt) < new Date())) {
      return { authenticated: false };
    }
  }

  const memRows = normalizeDocs<any>(memRaw);
  const compIdsToFetch = memRows
    .map((m) => m.companyId)
    .filter((id) => id !== requestedCompanyId || !requestedCompanyDoc);
  const extraComps =
    compIdsToFetch.length > 0
      ? normalizeDocs<any>(await CompanyModel.find({ _id: mongoose.trusted({ $in: compIdsToFetch }) }).lean())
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
        tokenVersion: Number(m.tokenVersion || 1),
      };
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x));

  const activeMem =
    memberships.find((m) => m.companyId === requestedCompanyId) ||
    memberships.find((m) => m.companyId === session!.companyId);
  if (!activeMem) return { authenticated: false };

  if (
    activeMem.companyId === session.companyId &&
    typeof session.mtv === 'number' &&
    session.mtv !== activeMem.tokenVersion
  ) {
    return { authenticated: false };
  }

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
    csrfToken,
    ...(refreshedAccessToken ? { accessToken: refreshedAccessToken } : {}),
    user: {
      id: userRow.id,
      email: userRow.email,
      fullName: userRow.fullName,
      phone: userRow.phone || '',
      twoFactorEnabled: Boolean(userRow.twoFactorEnabled),
      emailVerified: userRow.emailVerified ?? true,
      roleCode: activeMem.roleCode,
      roleName: roleDef.name,
      permissions: roleDef.permissions,
    },
    company,
    settings: normalizeDoc<any>(settingsDoc),
    companies: memberships.map(({ tokenVersion: _tv, ...rest }) => rest),
  };
}

export async function loadUserProfileWorkspace(userId: string, companyId: string, roleCode: string) {
  const [companyDoc, settingsDoc, userDoc, memRows, roleDef] = await Promise.all([
    CompanyModel.findById(companyId).lean(),
    CompanySettingsModel.findOne({ companyId }).lean(),
    UserModel.findById(userId).select('email fullName phone twoFactorEnabled emailVerified').lean(),
    CompanyMembershipModel.find({ userId, status: 'active' }).select('companyId roleCode').lean(),
    getCachedRoleInfo(roleCode),
  ]);

  const company = normalizeDoc<any>(companyDoc);
  const settings = normalizeDoc<any>(settingsDoc);
  const userRow = normalizeDoc<any>(userDoc);
  const memDocs = normalizeDocs<any>(memRows);
  const compDocs = normalizeDocs<any>(
    await CompanyModel.find({ _id: mongoose.trusted({ $in: memDocs.map((m) => m.companyId) }) })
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
      twoFactorEnabled: Boolean(userRow?.twoFactorEnabled),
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

export async function initiateTotpEnrollment(userId: string, email: string) {
  const secret = generateTotpSecret();
  await UserModel.updateOne(
    { _id: userId },
    {
      $set: {
        twoFactorPendingSecretEnc: encryptSecretAtRest(secret),
        updatedAt: new Date(),
      },
    }
  );
  return {
    otpauthUri: buildOtpAuthUri(email, secret),
    manualSecret: secret,
  };
}

export async function confirmTotpEnrollment(userId: string, code: string) {
  const userRow = normalizeDoc<any>(
    await UserModel.findById(userId).select('twoFactorPendingSecretEnc').lean()
  );
  if (!userRow?.twoFactorPendingSecretEnc) {
    throw new HttpError(400, 'No pending two-factor setup found. Start setup first.');
  }
  const secret = decryptSecretAtRest(userRow.twoFactorPendingSecretEnc);
  if (!secret) {
    throw new HttpError(400, 'Two-factor setup expired. Please restart setup.');
  }
  const step = verifyTotpCode(secret, code);
  if (step === null) {
    throw new HttpError(400, 'Invalid authenticator code. Please verify your device clock and try again.');
  }

  const recovery = generateRecoveryCodes(8);
  await UserModel.updateOne(
    { _id: userId },
    {
      $set: {
        twoFactorEnabled: true,
        twoFactorCode: '',
        twoFactorSecretEnc: encryptSecretAtRest(secret),
        twoFactorPendingSecretEnc: '',
        twoFactorLastStep: step,
        twoFactorRecoveryHashes: recovery.hashes,
        updatedAt: new Date(),
      },
    }
  );
  warmCache.invalidatePrefix(`authctx:${userId}:`);
  return { enabled: true, recoveryCodes: recovery.plain };
}

export async function disableTotp(userId: string, password: string, totpCode?: string) {
  const userRow = normalizeDoc<any>(
    await UserModel.findById(userId).select('passwordHash twoFactorSecretEnc twoFactorLastStep twoFactorRecoveryHashes').lean()
  );
  if (!userRow) throw new HttpError(404, 'User not found');

  let verified = false;
  if (password && userRow.passwordHash) {
    verified = await verifyPasswordAsync(password, userRow.passwordHash);
  }
  if (!verified && totpCode) {
    verified = await verifyUserSecondFactor(userRow, totpCode);
  }
  if (!verified) {
    throw new HttpError(401, 'Current password or valid 2FA code is required to disable 2FA.');
  }

  await UserModel.updateOne(
    { _id: userId },
    {
      $set: {
        twoFactorEnabled: false,
        twoFactorCode: '',
        twoFactorSecretEnc: '',
        twoFactorPendingSecretEnc: '',
        twoFactorRecoveryHashes: [],
        updatedAt: new Date(),
      },
    }
  );
  warmCache.invalidatePrefix(`authctx:${userId}:`);
  return { enabled: false };
}

/** Consent-based workspace invitation acceptance (prevents forced cross-tenant membership). */
export async function acceptWorkspaceInvite(
  input: z.infer<typeof acceptInviteSchema>,
  ipAddress = '',
  userAgent = ''
) {
  const tokenHash = hashOpaqueToken(input.token);
  const invite = normalizeDoc<any>(
    await CompanyInviteModel.findOne({ tokenHash, status: 'pending' }).lean()
  );
  if (!invite || new Date(invite.expiresAt) < new Date()) {
    throw new HttpError(400, 'Invitation link is invalid or has expired.');
  }

  let userRow = normalizeDoc<any>(await UserModel.findOne({ email: invite.email }).lean());
  if (!userRow) {
    if (!input.password) {
      throw new HttpError(400, 'Please set a password (min 10 chars) to create your account and accept this invitation.');
    }
    assertStrongPassword(input.password);
    const passwordHash = await hashPasswordAsync(input.password);
    userRow = await createDoc<any>(UserModel, {
      uid: `invite-${crypto.randomUUID()}`,
      email: invite.email,
      username: invite.email.split('@')[0],
      fullName: (input.fullName || invite.fullName || invite.email.split('@')[0]).trim(),
      passwordHash,
      emailVerified: true,
      isActive: true,
      tokenVersion: 1,
      lastLoginAt: new Date(),
    });
  }

  let membership = normalizeDoc<any>(
    await CompanyMembershipModel.findOne({ companyId: invite.companyId, userId: userRow.id }).lean()
  );
  if (!membership) {
    membership = await createDoc<any>(CompanyMembershipModel, {
      companyId: invite.companyId,
      userId: userRow.id,
      roleCode: invite.roleCode,
      department: invite.department || 'General',
      status: 'active',
      invitedBy: invite.invitedBy,
      tokenVersion: 1,
    });
  } else if (membership.status !== 'active') {
    await CompanyMembershipModel.updateOne(
      { _id: membership.id },
      { $set: { status: 'active', roleCode: invite.roleCode }, $inc: { tokenVersion: 1 } }
    );
    membership.roleCode = invite.roleCode;
    membership.tokenVersion = Number(membership.tokenVersion || 1) + 1;
  }

  await CompanyInviteModel.updateOne({ _id: invite.id }, { $set: { status: 'accepted' } });
  warmCache.invalidatePrefix(`authctx:${userRow.id}:`);

  const [companyDoc, roleDef] = await Promise.all([
    CompanyModel.findById(invite.companyId).lean(),
    getCachedRoleInfo(membership.roleCode),
  ]);
  const company = normalizeDoc<any>(companyDoc);
  if (!company) throw new HttpError(404, 'Invited company no longer exists.');

  const issued = await issueSessionTokens({
    user: userRow,
    company,
    membership,
    rememberMe: true,
    ipAddress,
    userAgent,
  });

  return {
    issued,
    csrfToken: issued.csrfToken,
    user: {
      id: userRow.id,
      email: userRow.email,
      fullName: userRow.fullName,
      roleCode: membership.roleCode,
      roleName: roleDef.name,
      permissions: roleDef.permissions,
    },
    company,
  };
}

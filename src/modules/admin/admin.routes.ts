import crypto from 'crypto';
import { Router } from 'express';
import mongoose from 'mongoose';
import { env } from '../../config/env.ts';
import {
  RoleModel,
  PermissionModel,
  ExpenseCategoryModel,
  SystemDefaultModel,
  CompanyMembershipModel,
  CompanyInviteModel,
  UserModel,
  CompanyModel,
  CompanySettingsModel,
  SessionModel,
  ActivityHistoryModel,
  AuditLogModel,
  NotificationModel,
  ReportModel,
  createDoc,
  normalizeDoc,
  normalizeDocs,
} from '../../db/models.ts';
import { CacheKeys, warmCache } from '../../lib/cache.ts';
import { sendTransactionalEmail } from '../../lib/mailer.ts';
import { hashOpaqueToken } from '../../lib/totp.ts';
import {
  AuthRequest,
  CSRF_COOKIE_NAME,
  generateCsrfToken,
  hashPasswordAsync,
  parseCookieValues,
  requireAuth,
  requirePermission,
  setAuthCookies,
  signJwtToken,
} from '../../middleware/auth.ts';
import { asyncHandler, HttpError } from '../../middleware/errorHandler.ts';
import { canAssignRole, getRoleRank, hasPermission, isAdminRole, parseRolePermissions } from '../../utils/rbac.ts';
import {
  assertEnum,
  optionalString,
  parseBoundedNumber,
  sanitizeHttpUrl,
  sanitizeLogoUrl,
} from '../../utils/validation.ts';
import { assertStrongPassword } from '../auth/auth.service.ts';

export const adminRouter = Router();
adminRouter.use(requireAuth);

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// System Lookups & RBAC Metadata (cached in warm serverless isolates)
adminRouter.get(
  '/roles',
  asyncHandler(async (_req, res) => {
    const roles = await warmCache.getOrSet(CacheKeys.allRoles(), 120_000, async () => {
      const roleDocs = normalizeDocs<any>(await RoleModel.find({}).lean());
      return roleDocs
        .map((r) => ({
          code: r.code,
          name: r.name,
          description: r.description || '',
          rank: getRoleRank(r.code),
          permissions: parseRolePermissions(r.permissionsJson),
        }))
        .sort((a, b) => b.rank - a.rank);
    });
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.json(roles);
  })
);

adminRouter.get(
  '/permissions',
  requirePermission('users.manage'),
  asyncHandler(async (_req, res) => {
    const perms = normalizeDocs<any>(
      await PermissionModel.find({}).select('code module action description').sort({ module: 1, code: 1 }).lean()
    );
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.json(perms);
  })
);

adminRouter.get(
  '/expense-categories',
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const rows = await warmCache.getOrSet(CacheKeys.expenseCategories(u.companyId), 60_000, async () =>
      normalizeDocs<any>(
        await ExpenseCategoryModel.find({ companyId: u.companyId, isActive: mongoose.trusted({ $ne: false }) })
          .sort({ code: 1 })
          .lean()
      )
    );
    res.setHeader('Cache-Control', 'private, max-age=30');
    res.json(rows);
  })
);

adminRouter.get(
  '/lookups',
  asyncHandler(async (_req, res) => {
    const lookups = await warmCache.getOrSet(CacheKeys.lookups(), 120_000, async () => {
      const catalog = (await SystemDefaultModel.findOne({ key: 'project_catalog' }).lean()) as any;
      const data = catalog?.data || {};
      return {
        projectTypes: Array.isArray(data.projectTypes) ? data.projectTypes : [],
        projectStatuses: Array.isArray(data.projectStatuses) ? data.projectStatuses : [],
      };
    });
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.json(lookups);
  })
);

// Users & RBAC Management
adminRouter.get(
  '/users',
  requirePermission('users.manage'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const memRows = normalizeDocs<any>(
      await CompanyMembershipModel.find({ companyId: u.companyId }).sort({ createdAt: 1 }).lean()
    );
    const userDocs = normalizeDocs<any>(
      await UserModel.find({ _id: mongoose.trusted({ $in: memRows.map((m) => m.userId) }) })
        .select('email username fullName phone isActive twoFactorEnabled lockedUntil passwordHash lastLoginAt')
        .lean()
    );
    const userMap = new Map(userDocs.map((usr) => [usr.id, usr]));
    const now = new Date();

    const rows = memRows
      .map((m) => {
        const usr = userMap.get(m.userId);
        if (!usr) return null;
        const isLocked = Boolean(usr.lockedUntil && new Date(usr.lockedUntil) > now);
        return {
          membershipId: m.id,
          userId: usr.id,
          email: usr.email,
          username: usr.username || '',
          fullName: usr.fullName,
          phone: usr.phone || '',
          roleCode: m.roleCode,
          department: m.department || 'General',
          status: m.status,
          isActive: Boolean(usr.isActive),
          twoFactorEnabled: Boolean(usr.twoFactorEnabled),
          isLocked,
          lockedUntil: isLocked ? usr.lockedUntil : null,
          hasPassword: Boolean(usr.passwordHash),
          lastLoginAt: usr.lastLoginAt,
          joinedAt: m.joinedAt || m.createdAt,
          isSelf: usr.id === u.userId,
          canManage: getRoleRank(m.roleCode) <= getRoleRank(u.roleCode),
        };
      })
      .filter(Boolean);

    res.json(rows);
  })
);

/**
 * Directly provisions a new company user with an initial password and assigned RBAC role.
 * Enforces strict tenant isolation: never overwrites credentials of an account owned by another tenant.
 */
adminRouter.post(
  '/users',
  requirePermission('users.manage'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const rawEmail = optionalString(req.body?.email, 'email', 200).toLowerCase();
    const fullName = optionalString(req.body?.fullName, 'fullName', 100);
    const rawUsername = optionalString(req.body?.username, 'username', 64).toLowerCase();
    const phone = optionalString(req.body?.phone, 'phone', 40);
    const roleCode = optionalString(req.body?.roleCode, 'roleCode', 64, 'estimator') || 'estimator';
    const department = optionalString(req.body?.department, 'department', 100, 'General') || 'General';
    const status = assertEnum(req.body?.status, ['active', 'inactive', 'suspended'] as const, 'status', 'active');
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!rawEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
      throw new HttpError(400, 'Please enter a valid email address.');
    }
    if (!fullName || fullName.length < 2) {
      throw new HttpError(400, 'Full name must be at least 2 characters.');
    }
    assertStrongPassword(password);

    const roleDoc = await RoleModel.findOne({ code: roleCode }).select('_id code name').lean();
    if (!roleDoc) {
      throw new HttpError(400, `Unknown role code "${roleCode}"`);
    }
    if (!canAssignRole(u.roleCode, roleCode)) {
      throw new HttpError(403, `Your role "${u.roleCode}" cannot assign role "${roleCode}"`);
    }

    const existingUser = normalizeDoc<any>(await UserModel.findOne({ email: rawEmail }).select('_id').lean());
    if (existingUser) {
      const sameCompanyMem = await CompanyMembershipModel.findOne({
        companyId: u.companyId,
        userId: existingUser.id,
      })
        .select('_id')
        .lean();
      if (sameCompanyMem) {
        throw new HttpError(409, 'A user with this email already belongs to your company workspace.');
      }
      throw new HttpError(
        409,
        'An account with this email already exists on BOQ WIZ. Use "Invite Employee" so they can join with their existing credentials.'
      );
    }

    let username = rawUsername
      ? rawUsername.replace(/[^a-z0-9._-]/g, '')
      : rawEmail.split('@')[0].replace(/[^a-z0-9._-]/g, '') || 'user';
    if (rawUsername) {
      if (username.length < 2) {
        throw new HttpError(400, 'Username must be at least 2 alphanumeric characters (letters, digits, ., _, -).');
      }
      const usernameClash = await UserModel.findOne({
        $or: [{ username }, { email: username }],
      })
        .select('_id')
        .lean();
      if (usernameClash) {
        throw new HttpError(409, `Username "${username}" is already taken. Please choose another.`);
      }
    } else {
      const usernameClash = await UserModel.findOne({ username }).select('_id').lean();
      if (usernameClash) {
        username = `${username}_${crypto.randomBytes(2).toString('hex')}`;
      }
    }

    const passwordHash = await hashPasswordAsync(password);
    const createdUser = await createDoc<any>(UserModel, {
      uid: `local-${crypto.randomUUID()}`,
      email: rawEmail,
      username,
      fullName,
      phone,
      passwordHash,
      emailVerified: true,
      isActive: true,
      tokenVersion: 1,
    });

    const [membership] = await Promise.all([
      createDoc<any>(CompanyMembershipModel, {
        companyId: u.companyId,
        userId: createdUser.id,
        roleCode,
        department,
        status,
        invitedBy: u.userId,
        tokenVersion: 1,
      }),
      CompanyInviteModel.updateMany(
        { companyId: u.companyId, email: rawEmail, status: 'pending' },
        { $set: { status: 'accepted' } }
      ),
      createDoc(ActivityHistoryModel, {
        companyId: u.companyId,
        userId: u.userId,
        userName: u.fullName,
        actionType: 'USER_CREATED',
        title: `Created team account for ${fullName}`,
        details: `${rawEmail} assigned role ${roleCode} (${department}).`,
      }),
    ]);

    await createDoc(AuditLogModel, {
      companyId: u.companyId,
      userId: u.userId,
      userEmail: u.email,
      action: 'USER_CREATED',
      entityType: 'company_membership',
      entityId: membership.id,
      newValueJson: { email: rawEmail, username, roleCode, department, status },
    });

    warmCache.invalidate(CacheKeys.demoMeta());
    res.status(201).json({
      membershipId: membership.id,
      userId: createdUser.id,
      email: createdUser.email,
      username: createdUser.username,
      fullName: createdUser.fullName,
      phone: createdUser.phone || '',
      roleCode: membership.roleCode,
      department: membership.department,
      status: membership.status,
      isActive: true,
      twoFactorEnabled: false,
      isLocked: false,
      lockedUntil: null,
      hasPassword: true,
      lastLoginAt: null,
      joinedAt: membership.joinedAt || membership.createdAt,
      isSelf: false,
      canManage: true,
    });
  })
);

adminRouter.get(
  '/users/invites',
  requirePermission('users.manage'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const invites = normalizeDocs<any>(
      await CompanyInviteModel.find({ companyId: u.companyId, status: 'pending' })
        .select('email fullName roleCode department status expiresAt createdAt')
        .sort({ createdAt: -1 })
        .lean()
    );
    res.json(invites);
  })
);

adminRouter.delete(
  '/users/invites/:id',
  requirePermission('users.manage'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const del = await CompanyInviteModel.updateOne(
      { _id: req.params.id, companyId: u.companyId, status: 'pending' },
      { $set: { status: 'revoked' } }
    );
    if (!del.matchedCount) throw new HttpError(404, 'Pending invitation not found');
    res.json({ ok: true, id: req.params.id });
  })
);

/**
 * Sends a consent-based invitation token out-of-band without attaching existing cross-tenant users
 * silently or exposing their PII before they explicitly accept.
 */
adminRouter.post(
  '/users/invite',
  requirePermission('users.manage'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const rawEmail = optionalString(req.body?.email, 'email', 200).toLowerCase();
    const fullName = optionalString(req.body?.fullName, 'fullName', 100);
    const roleCode = optionalString(req.body?.roleCode, 'roleCode', 64, 'estimator') || 'estimator';
    const department = optionalString(req.body?.department, 'department', 100, 'General');

    if (!rawEmail || !rawEmail.includes('@') || !fullName) {
      throw new HttpError(400, 'Valid email and full name are required');
    }

    const roleDoc = await RoleModel.findOne({ code: roleCode }).select('_id code').lean();
    if (!roleDoc) {
      throw new HttpError(400, `Unknown role code "${roleCode}"`);
    }
    if (!canAssignRole(u.roleCode, roleCode)) {
      throw new HttpError(403, `Your role "${u.roleCode}" cannot assign role "${roleCode}"`);
    }

    // Check only whether this email is ALREADY a member of THIS company (never reveal other tenants' users)
    const existingUser = normalizeDoc<any>(await UserModel.findOne({ email: rawEmail }).select('_id').lean());
    if (existingUser) {
      const sameCompanyMem = await CompanyMembershipModel.findOne({
        companyId: u.companyId,
        userId: existingUser.id,
        status: 'active',
      })
        .select('_id')
        .lean();
      if (sameCompanyMem) {
        throw new HttpError(409, 'This user is already an active member of your company workspace.');
      }
    }

    // Revoke any stale pending invite for this email in this company before creating a fresh one
    await CompanyInviteModel.updateMany(
      { companyId: u.companyId, email: rawEmail, status: 'pending' },
      { $set: { status: 'revoked' } }
    );

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashOpaqueToken(rawToken);
    const invite = await createDoc<any>(CompanyInviteModel, {
      companyId: u.companyId,
      email: rawEmail,
      fullName,
      roleCode,
      department,
      invitedBy: u.userId,
      tokenHash,
      status: 'pending',
      expiresAt: new Date(Date.now() + INVITE_TTL_MS),
    });

    const inviteUrl = `${env.appBaseUrl}/?inviteToken=${encodeURIComponent(rawToken)}&email=${encodeURIComponent(rawEmail)}`;
    await sendTransactionalEmail({
      to: rawEmail,
      subject: `You're invited to join ${u.companyName} on BOQ WIZ`,
      text: `Hello ${fullName},\n\n${u.fullName} invited you to join ${u.companyName} as ${roleCode}.\nAccept your invitation (valid 7 days): ${inviteUrl}\n`,
      html: `<p>Hello ${fullName.replace(/[<>&"]/g, '')},</p><p>${u.fullName.replace(/[<>&"]/g, '')} invited you to join <strong>${u.companyName.replace(/[<>&"]/g, '')}</strong> as <strong>${roleCode}</strong>.</p><p><a href="${inviteUrl}">Accept Invitation</a></p>`,
    });

    await createDoc(AuditLogModel, {
      companyId: u.companyId,
      userId: u.userId,
      userEmail: u.email,
      action: 'USER_INVITED',
      entityType: 'company_invite',
      entityId: invite.id,
      newValueJson: { email: rawEmail, roleCode, department },
    });

    res.status(201).json({
      ok: true,
      invited: true,
      status: 'pending',
      inviteId: invite.id,
      email: rawEmail,
      roleCode,
    });
  })
);

adminRouter.patch(
  '/users/:membershipId/role',
  requirePermission('users.manage'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const target = normalizeDoc<any>(
      await CompanyMembershipModel.findOne({ _id: req.params.membershipId, companyId: u.companyId }).lean()
    );
    if (!target) throw new HttpError(404, 'Team member not found');

    const nextRoleCode =
      req.body?.roleCode !== undefined
        ? optionalString(req.body.roleCode, 'roleCode', 64)
        : target.roleCode;
    const nextStatus = assertEnum(
      req.body?.status,
      ['active', 'inactive', 'suspended'] as const,
      'status',
      target.status as 'active' | 'inactive' | 'suspended'
    );

    const roleDoc = await RoleModel.findOne({ code: nextRoleCode }).select('_id code').lean();
    if (!roleDoc) {
      throw new HttpError(400, `Unknown role code "${nextRoleCode}"`);
    }
    if (!canAssignRole(u.roleCode, nextRoleCode)) {
      throw new HttpError(403, `Your role "${u.roleCode}" cannot assign role "${nextRoleCode}"`);
    }
    if (getRoleRank(target.roleCode) > getRoleRank(u.roleCode)) {
      throw new HttpError(403, 'You cannot modify a member with a higher privilege role.');
    }

    // Protect the last remaining active owner from demotion or suspension
    const wasActiveOwner = target.roleCode === 'owner' && target.status === 'active';
    const willBeActiveOwner = nextRoleCode === 'owner' && nextStatus === 'active';
    if (wasActiveOwner && !willBeActiveOwner) {
      const otherOwners = await CompanyMembershipModel.countDocuments({
        companyId: u.companyId,
        roleCode: 'owner',
        status: 'active',
        _id: mongoose.trusted({ $ne: target.id }),
      });
      if (otherOwners === 0) {
        throw new HttpError(400, 'Cannot demote or suspend the last active company owner.');
      }
    }

    await CompanyMembershipModel.updateOne(
      { _id: target.id, companyId: u.companyId },
      {
        $set: { roleCode: nextRoleCode, status: nextStatus },
        $inc: { tokenVersion: 1 },
      }
    );

    if (nextStatus !== 'active') {
      await SessionModel.updateMany(
        { userId: target.userId, companyId: u.companyId, revokedAt: null },
        { $set: { revokedAt: new Date() } }
      );
    }

    await createDoc(AuditLogModel, {
      companyId: u.companyId,
      userId: u.userId,
      userEmail: u.email,
      action: 'USER_ROLE_UPDATED',
      entityType: 'company_membership',
      entityId: target.id,
      oldValueJson: { roleCode: target.roleCode, status: target.status },
      newValueJson: { roleCode: nextRoleCode, status: nextStatus },
    });

    warmCache.invalidatePrefix(`authctx:${target.userId}:`);
    warmCache.invalidate(CacheKeys.demoMeta());
    res.json({ ok: true });
  })
);

/**
 * Updates a company team member's profile details, department, RBAC role, status, or lockout state.
 */
adminRouter.patch(
  '/users/:membershipId',
  requirePermission('users.manage'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const target = normalizeDoc<any>(
      await CompanyMembershipModel.findOne({ _id: req.params.membershipId, companyId: u.companyId }).lean()
    );
    if (!target) throw new HttpError(404, 'Team member not found');

    if (getRoleRank(target.roleCode) > getRoleRank(u.roleCode)) {
      throw new HttpError(403, 'You cannot modify a member with a higher privilege role.');
    }

    const userRow = normalizeDoc<any>(
      await UserModel.findById(target.userId)
        .select('email username fullName phone lockedUntil failedLoginAttempts')
        .lean()
    );
    if (!userRow) throw new HttpError(404, 'User account not found');

    const nextRoleCode =
      req.body?.roleCode !== undefined
        ? optionalString(req.body.roleCode, 'roleCode', 64)
        : target.roleCode;
    const nextDepartment =
      req.body?.department !== undefined
        ? optionalString(req.body.department, 'department', 100, 'General') || 'General'
        : target.department;
    const nextStatus = assertEnum(
      req.body?.status,
      ['active', 'inactive', 'suspended'] as const,
      'status',
      target.status as 'active' | 'inactive' | 'suspended'
    );

    const roleDoc = await RoleModel.findOne({ code: nextRoleCode }).select('_id code').lean();
    if (!roleDoc) {
      throw new HttpError(400, `Unknown role code "${nextRoleCode}"`);
    }
    if (!canAssignRole(u.roleCode, nextRoleCode)) {
      throw new HttpError(403, `Your role "${u.roleCode}" cannot assign role "${nextRoleCode}"`);
    }

    if (target.userId === u.userId && nextStatus !== 'active') {
      throw new HttpError(400, 'You cannot suspend or deactivate your own active account.');
    }

    // Protect the last remaining active owner from demotion or suspension
    const wasActiveOwner = target.roleCode === 'owner' && target.status === 'active';
    const willBeActiveOwner = nextRoleCode === 'owner' && nextStatus === 'active';
    if (wasActiveOwner && !willBeActiveOwner) {
      const otherOwners = await CompanyMembershipModel.countDocuments({
        companyId: u.companyId,
        roleCode: 'owner',
        status: 'active',
        _id: mongoose.trusted({ $ne: target.id }),
      });
      if (otherOwners === 0) {
        throw new HttpError(400, 'Cannot demote or suspend the last active company owner.');
      }
    }

    const wantsFullName = req.body?.fullName !== undefined;
    const wantsPhone = req.body?.phone !== undefined;
    const wantsUsername = req.body?.username !== undefined;
    const wantsUnlock = req.body?.unlockAccount === true;
    const userUpdates: Record<string, any> = {};

    if (wantsFullName) {
      const nextFullName = optionalString(req.body.fullName, 'fullName', 100);
      if (nextFullName.length < 2) {
        throw new HttpError(400, 'Full name must be at least 2 characters.');
      }
      if (nextFullName !== userRow.fullName) {
        userUpdates.fullName = nextFullName;
      }
    }
    if (wantsPhone) {
      const nextPhone = optionalString(req.body.phone, 'phone', 40);
      if (nextPhone !== (userRow.phone || '')) {
        userUpdates.phone = nextPhone;
      }
    }
    if (wantsUsername) {
      const cleaned = optionalString(req.body.username, 'username', 64)
        .toLowerCase()
        .replace(/[^a-z0-9._-]/g, '');
      if (cleaned.length < 2) {
        throw new HttpError(400, 'Username must be at least 2 alphanumeric characters (letters, digits, ., _, -).');
      }
      if (cleaned !== (userRow.username || '').toLowerCase()) {
        const clash = await UserModel.findOne({
          _id: mongoose.trusted({ $ne: target.userId }),
          $or: [{ username: cleaned }, { email: cleaned }],
        })
          .select('_id')
          .lean();
        if (clash) {
          throw new HttpError(409, `Username "${cleaned}" is already in use.`);
        }
        userUpdates.username = cleaned;
      }
    }
    if (wantsUnlock) {
      userUpdates.failedLoginAttempts = 0;
      userUpdates.lockedUntil = null;
    }

    if (Object.keys(userUpdates).length > 0 && target.userId !== u.userId) {
      const otherMemberships = await CompanyMembershipModel.countDocuments({
        userId: target.userId,
        companyId: mongoose.trusted({ $ne: u.companyId }),
      });
      if (otherMemberships > 0) {
        throw new HttpError(
          403,
          'This user belongs to multiple company workspaces. Personal profile fields can only be updated by the user directly.'
        );
      }
    }

    const roleOrStatusChanged = nextRoleCode !== target.roleCode || nextStatus !== target.status;
    const ops: Array<Promise<unknown>> = [
      CompanyMembershipModel.updateOne(
        { _id: target.id, companyId: u.companyId },
        {
          $set: { roleCode: nextRoleCode, department: nextDepartment, status: nextStatus },
          ...(roleOrStatusChanged ? { $inc: { tokenVersion: 1 } } : {}),
        }
      ),
    ];

    if (Object.keys(userUpdates).length > 0) {
      ops.push(
        UserModel.updateOne(
          { _id: target.userId },
          { $set: { ...userUpdates, updatedAt: new Date() } }
        )
      );
    }

    if (nextStatus !== 'active') {
      ops.push(
        SessionModel.updateMany(
          { userId: target.userId, companyId: u.companyId, revokedAt: null },
          { $set: { revokedAt: new Date() } }
        )
      );
    }

    await Promise.all(ops);

    await createDoc(AuditLogModel, {
      companyId: u.companyId,
      userId: u.userId,
      userEmail: u.email,
      action: 'USER_UPDATED',
      entityType: 'company_membership',
      entityId: target.id,
      oldValueJson: {
        roleCode: target.roleCode,
        department: target.department,
        status: target.status,
      },
      newValueJson: {
        roleCode: nextRoleCode,
        department: nextDepartment,
        status: nextStatus,
        ...(wantsUnlock ? { unlocked: true } : {}),
      },
    });

    warmCache.invalidatePrefix(`authctx:${target.userId}:`);
    warmCache.invalidate(CacheKeys.demoMeta());
    res.json({ ok: true });
  })
);

/**
 * Allows a company admin to directly set or reset a team member's password and revoke active sessions.
 * Enforces role hierarchy and blocks cross-tenant password resets on multi-workspace accounts.
 */
adminRouter.patch(
  '/users/:membershipId/password',
  requirePermission('users.manage'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const target = normalizeDoc<any>(
      await CompanyMembershipModel.findOne({ _id: req.params.membershipId, companyId: u.companyId }).lean()
    );
    if (!target) throw new HttpError(404, 'Team member not found');

    if (getRoleRank(target.roleCode) > getRoleRank(u.roleCode)) {
      throw new HttpError(403, 'You cannot reset the password of a member with a higher privilege role.');
    }

    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
    assertStrongPassword(newPassword);

    const isSelf = target.userId === u.userId;
    if (!isSelf) {
      const otherMemberships = await CompanyMembershipModel.countDocuments({
        userId: target.userId,
        companyId: mongoose.trusted({ $ne: u.companyId }),
      });
      if (otherMemberships > 0) {
        throw new HttpError(
          403,
          'This user belongs to multiple company workspaces. They must reset their password via their own account.'
        );
      }
    }

    const userRow = normalizeDoc<any>(
      await UserModel.findById(target.userId).select('uid email fullName tokenVersion').lean()
    );
    if (!userRow) throw new HttpError(404, 'User account not found');

    const revokeSessions = req.body?.revokeSessions !== false;
    const passwordHash = await hashPasswordAsync(newPassword);
    const nextTokenVersion = Number(userRow.tokenVersion || 1) + (revokeSessions ? 1 : 0);

    const ops: Array<Promise<unknown>> = [
      UserModel.updateOne(
        { _id: target.userId },
        {
          $set: {
            passwordHash,
            failedLoginAttempts: 0,
            lockedUntil: null,
            resetToken: '',
            resetTokenHash: '',
            resetTokenExpiresAt: null,
            resetTokenAttempts: 0,
            updatedAt: new Date(),
          },
          ...(revokeSessions ? { $inc: { tokenVersion: 1 } } : {}),
        }
      ),
    ];

    if (revokeSessions) {
      ops.push(
        SessionModel.updateMany(
          {
            userId: target.userId,
            revokedAt: null,
            ...(isSelf && u.sessionId ? { _id: mongoose.trusted({ $ne: u.sessionId }) } : {}),
          },
          { $set: { revokedAt: new Date() } }
        )
      );
    }

    await Promise.all(ops);

    // If the admin updated their own password, immediately re-issue their access cookie with the new tokenVersion
    // so their active session continues smoothly while other devices are revoked.
    let reissuedAccessToken: string | undefined;
    let reissuedCsrfToken: string | undefined;
    if (isSelf && revokeSessions) {
      const accessToken = signJwtToken({
        userId: u.userId,
        uid: u.uid,
        email: u.email,
        fullName: u.fullName,
        companyId: u.companyId,
        companyName: u.companyName,
        roleCode: u.roleCode,
        isDemo: u.isDemo,
        sid: u.sessionId,
        tv: nextTokenVersion,
        mtv: u.membershipTokenVersion,
      });
      const csrfCandidates = parseCookieValues(req, CSRF_COOKIE_NAME);
      const csrfToken = csrfCandidates[csrfCandidates.length - 1] || generateCsrfToken();
      setAuthCookies(res, { accessToken, csrfToken, rememberMe: true }, req);
      reissuedAccessToken = accessToken;
      reissuedCsrfToken = csrfToken;
    }

    await createDoc(AuditLogModel, {
      companyId: u.companyId,
      userId: u.userId,
      userEmail: u.email,
      action: 'USER_PASSWORD_RESET',
      entityType: 'user',
      entityId: target.userId,
      newValueJson: { targetEmail: userRow.email, revokeSessions, selfChange: isSelf },
    });

    warmCache.invalidatePrefix(`authctx:${target.userId}:`);
    res.json({
      ok: true,
      sessionsRevoked: revokeSessions,
      ...(reissuedAccessToken ? { accessToken: reissuedAccessToken, csrfToken: reissuedCsrfToken } : {}),
    });
  })
);

// Company Settings
adminRouter.get(
  '/settings',
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const data = await warmCache.getOrSet(CacheKeys.settings(u.companyId), 60_000, async () => {
      const [companyDoc, settingsDoc] = await Promise.all([
        CompanyModel.findById(u.companyId).lean(),
        CompanySettingsModel.findOne({ companyId: u.companyId }).lean(),
      ]);
      return { company: normalizeDoc(companyDoc), settings: normalizeDoc(settingsDoc) };
    });
    res.json(data);
  })
);

adminRouter.put(
  '/settings',
  requirePermission('settings.manage'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const { company: cData, settings: sData } = req.body;
    const ops: Array<Promise<unknown>> = [];

    if (cData && typeof cData === 'object') {
      const safeLogoUrl =
        cData.logoUrl !== undefined ? sanitizeLogoUrl(cData.logoUrl) : undefined;
      const safeWebsite =
        cData.website !== undefined ? sanitizeHttpUrl(cData.website, 'website', true) : undefined;

      ops.push(
        CompanyModel.updateOne(
          { _id: u.companyId },
          {
            $set: {
              ...(cData.name !== undefined ? { name: optionalString(cData.name, 'company.name', 160) } : {}),
              ...(cData.tagline !== undefined ? { tagline: optionalString(cData.tagline, 'company.tagline', 240) } : {}),
              ...(cData.address !== undefined ? { address: optionalString(cData.address, 'company.address', 500) } : {}),
              ...(cData.phone !== undefined ? { phone: optionalString(cData.phone, 'company.phone', 60) } : {}),
              ...(cData.email !== undefined ? { email: optionalString(cData.email, 'company.email', 200) } : {}),
              ...(safeWebsite !== undefined ? { website: safeWebsite } : {}),
              ...(cData.binNumber !== undefined ? { binNumber: optionalString(cData.binNumber, 'company.binNumber', 80) } : {}),
              ...(cData.tinNumber !== undefined ? { tinNumber: optionalString(cData.tinNumber, 'company.tinNumber', 80) } : {}),
              ...(safeLogoUrl !== undefined ? { logoUrl: safeLogoUrl } : {}),
              updatedAt: new Date(),
            },
          }
        )
      );
    }
    if (sData && typeof sData === 'object') {
      const defaultTaxRate = parseBoundedNumber(sData.defaultTaxRate, 'defaultTaxRate', {
        min: 0,
        max: 100,
        defaultValue: 15,
      });
      const defaultProfitMargin = parseBoundedNumber(sData.defaultProfitMargin, 'defaultProfitMargin', {
        min: 0,
        max: 500,
        defaultValue: 25,
      });
      const defaultWastagePct = parseBoundedNumber(sData.defaultWastagePct, 'defaultWastagePct', {
        min: 0,
        max: 100,
        defaultValue: 5,
      });
      const billingRoundingIncrement = parseBoundedNumber(
        sData.billingRoundingIncrement,
        'billingRoundingIncrement',
        { min: 0, max: 1000, defaultValue: 0 }
      );

      ops.push(
        CompanySettingsModel.updateOne(
          { companyId: u.companyId },
          {
            $set: {
              ...(sData.currency !== undefined
                ? { currency: optionalString(sData.currency, 'currency', 12, 'BDT') }
                : {}),
              defaultTaxRate: String(defaultTaxRate),
              taxInclusive: Boolean(sData.taxInclusive),
              defaultProfitMargin: String(defaultProfitMargin),
              defaultWastagePct: String(defaultWastagePct),
              measurementMode: assertEnum(
                sData.measurementMode,
                [
                  'shorthand',
                  'architectural',
                  'separate',
                  'decimal_feet',
                  'total_inches',
                  'mm',
                  'cm',
                  'm',
                  'fractional_inches',
                  'standard',
                  'decimal',
                ] as const,
                'measurementMode',
                'shorthand'
              ),
              billingRoundingIncrement: String(billingRoundingIncrement),
              quotationPrefix: optionalString(sData.quotationPrefix, 'quotationPrefix', 16, 'QTN'),
              invoicePrefix: optionalString(sData.invoicePrefix, 'invoicePrefix', 16, 'INV'),
              projectPrefix: optionalString(sData.projectPrefix, 'projectPrefix', 16, 'PRJ'),
              voucherPrefix: optionalString(sData.voucherPrefix, 'voucherPrefix', 16, 'VCH'),
              termsAndConditions: optionalString(sData.termsAndConditions, 'termsAndConditions', 8000, ''),
              ...(sData.defaultIntro !== undefined
                ? { defaultIntro: optionalString(sData.defaultIntro, 'defaultIntro', 4000, '') }
                : {}),
              ...(sData.defaultPayment !== undefined
                ? { defaultPayment: optionalString(sData.defaultPayment, 'defaultPayment', 4000, '') }
                : {}),
              warrantyText: optionalString(sData.warrantyText, 'warrantyText', 2000, ''),
              exclusionsText: optionalString(sData.exclusionsText, 'exclusionsText', 2000, ''),
              signatureTitle: optionalString(sData.signatureTitle, 'signatureTitle', 120, 'Authorized Signatory'),
              themePreference: assertEnum(
                sData.themePreference,
                ['light', 'dark', 'system'] as const,
                'themePreference',
                'light'
              ),
              languagePreference: assertEnum(
                sData.languagePreference,
                ['en', 'bn'] as const,
                'languagePreference',
                'en'
              ),
              updatedAt: new Date(),
            },
          }
        )
      );
    }

    await Promise.all(ops);
    warmCache.invalidate(CacheKeys.settings(u.companyId));
    warmCache.invalidatePrefix('authctx:');
    res.json({ ok: true });
  })
);

// History, Audit Logs & Notifications (audit logs restricted to privileged roles)
adminRouter.get(
  '/history',
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const canViewAudits =
      hasPermission(u.permissions, 'ledger.view', u.roleCode) ||
      hasPermission(u.permissions, 'users.manage', u.roleCode);

    const [activitiesRaw, auditsRaw, notifsRaw] = await Promise.all([
      ActivityHistoryModel.find({ companyId: u.companyId }).sort({ createdAt: -1 }).limit(60).lean(),
      canViewAudits
        ? AuditLogModel.find({ companyId: u.companyId }).sort({ createdAt: -1 }).limit(60).lean()
        : Promise.resolve([]),
      NotificationModel.find({
        companyId: u.companyId,
        $or: [{ userId: null }, { userId: u.userId }],
      })
        .sort({ createdAt: -1 })
        .limit(25)
        .lean(),
    ]);
    res.json({
      activities: normalizeDocs(activitiesRaw),
      audits: normalizeDocs(auditsRaw),
      notifications: normalizeDocs(notifsRaw),
    });
  })
);

adminRouter.post(
  '/notifications/:id/read',
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const notif = normalizeDoc<any>(
      await NotificationModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!notif) throw new HttpError(404, 'Notification not found');
    const isPersonal = notif.userId === u.userId;
    const isCompanyWide = !notif.userId;
    if (!isPersonal && !(isCompanyWide && (isAdminRole(u.roleCode) || hasPermission(u.permissions, 'settings.manage', u.roleCode)))) {
      throw new HttpError(403, 'Insufficient permission to modify this notification');
    }
    await NotificationModel.updateOne(
      { _id: notif.id, companyId: u.companyId },
      { $set: { isRead: true } }
    );
    res.json({ ok: true });
  })
);

adminRouter.post(
  '/reports/log',
  requirePermission('reports.client'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const reportCode = `RPT-${Date.now().toString().slice(-6)}`;
    const created = await createDoc(ReportModel, {
      companyId: u.companyId,
      reportCode,
      reportType: optionalString(req.body?.reportType, 'reportType', 80, 'General'),
      title: optionalString(req.body?.title, 'title', 200, 'Financial Report'),
      parametersJson: req.body?.parameters && typeof req.body.parameters === 'object' ? req.body.parameters : {},
      generatedBy: u.userId,
    });
    res.status(201).json(created);
  })
);

adminRouter.delete(
  '/users/:membershipId',
  requirePermission('users.manage'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const target = normalizeDoc<any>(
      await CompanyMembershipModel.findOne({ _id: req.params.membershipId, companyId: u.companyId }).lean()
    );
    if (!target) throw new HttpError(404, 'Team member not found');
    if (target.userId === u.userId) {
      throw new HttpError(400, 'You cannot delete your own active account membership.');
    }
    if (getRoleRank(target.roleCode) > getRoleRank(u.roleCode)) {
      throw new HttpError(403, 'You cannot remove a member with a higher privilege role.');
    }
    if (target.roleCode === 'owner' && target.status === 'active') {
      const otherOwners = await CompanyMembershipModel.countDocuments({
        companyId: u.companyId,
        roleCode: 'owner',
        status: 'active',
        _id: mongoose.trusted({ $ne: target.id }),
      });
      if (otherOwners === 0) {
        throw new HttpError(400, 'Cannot remove the last active company owner.');
      }
    }

    await Promise.all([
      CompanyMembershipModel.deleteOne({ _id: target.id, companyId: u.companyId }),
      SessionModel.updateMany(
        { userId: target.userId, companyId: u.companyId, revokedAt: null },
        { $set: { revokedAt: new Date() } }
      ),
    ]);
    warmCache.invalidatePrefix(`authctx:${target.userId}:`);
    warmCache.invalidate(CacheKeys.demoMeta());

    await createDoc(AuditLogModel, {
      companyId: u.companyId,
      userId: u.userId,
      userEmail: u.email,
      action: 'USER_MEMBERSHIP_DELETED',
      entityType: 'company_membership',
      entityId: target.id,
      newValueJson: { removedUserId: target.userId, roleCode: target.roleCode },
    });

    res.json({ ok: true, id: target.id });
  })
);

adminRouter.delete(
  '/expense-categories/:id',
  requirePermission('settings.manage'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const del = await ExpenseCategoryModel.deleteOne({ _id: req.params.id, companyId: u.companyId });
    if (!del.deletedCount) throw new HttpError(404, 'Expense category not found');
    warmCache.invalidate(CacheKeys.expenseCategories(u.companyId));
    res.json({ ok: true, id: req.params.id });
  })
);

adminRouter.delete(
  '/notifications/:id',
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const notif = normalizeDoc<any>(
      await NotificationModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!notif) throw new HttpError(404, 'Notification not found');
    const isPersonal = notif.userId === u.userId;
    const canDeleteCompanyWide =
      !notif.userId && (isAdminRole(u.roleCode) || hasPermission(u.permissions, 'settings.manage', u.roleCode));
    if (!isPersonal && !canDeleteCompanyWide) {
      throw new HttpError(403, 'Insufficient permission to delete company-wide notifications');
    }
    await NotificationModel.deleteOne({ _id: notif.id, companyId: u.companyId });
    res.json({ ok: true, id: notif.id });
  })
);

adminRouter.delete(
  '/reports/:id',
  requirePermission('reports.client'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const del = await ReportModel.deleteOne({ _id: req.params.id, companyId: u.companyId });
    if (!del.deletedCount) throw new HttpError(404, 'Report not found');
    res.json({ ok: true, id: req.params.id });
  })
);

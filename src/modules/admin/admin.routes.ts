import crypto from 'crypto';
import { Router } from 'express';
import {
  RoleModel,
  ExpenseCategoryModel,
  SystemDefaultModel,
  CompanyMembershipModel,
  UserModel,
  CompanyModel,
  CompanySettingsModel,
  ActivityHistoryModel,
  AuditLogModel,
  NotificationModel,
  ReportModel,
  createDoc,
  normalizeDoc,
  normalizeDocs,
} from '../../db/models.ts';
import { CacheKeys, warmCache } from '../../lib/cache.ts';
import { AuthRequest, requireAuth, requirePermission, hashPassword } from '../../middleware/auth.ts';
import { asyncHandler, HttpError } from '../../middleware/errorHandler.ts';
import { parseRolePermissions } from '../../utils/rbac.ts';

export const adminRouter = Router();
adminRouter.use(requireAuth);

// System Lookups & RBAC Metadata (cached in warm serverless isolates)
adminRouter.get(
  '/roles',
  asyncHandler(async (_req, res) => {
    const roles = await warmCache.getOrSet(CacheKeys.allRoles(), 120_000, async () => {
      const roleDocs = normalizeDocs<any>(await RoleModel.find({}).lean());
      return roleDocs.map((r) => ({
        code: r.code,
        name: r.name,
        description: r.description || '',
        permissions: parseRolePermissions(r.permissionsJson),
      }));
    });
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.json(roles);
  })
);

adminRouter.get(
  '/expense-categories',
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const rows = await warmCache.getOrSet(CacheKeys.expenseCategories(u.companyId), 60_000, async () =>
      normalizeDocs<any>(
        await ExpenseCategoryModel.find({ companyId: u.companyId, isActive: { $ne: false } })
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
    const memRows = normalizeDocs<any>(await CompanyMembershipModel.find({ companyId: u.companyId }).lean());
    const userDocs = normalizeDocs<any>(
      await UserModel.find({ _id: { $in: memRows.map((m) => m.userId) } })
        .select('email fullName phone lastLoginAt')
        .lean()
    );
    const userMap = new Map(userDocs.map((usr) => [usr.id, usr]));

    const rows = memRows
      .map((m) => {
        const usr = userMap.get(m.userId);
        if (!usr) return null;
        return {
          membershipId: m.id,
          userId: usr.id,
          email: usr.email,
          fullName: usr.fullName,
          phone: usr.phone,
          roleCode: m.roleCode,
          department: m.department,
          status: m.status,
          lastLoginAt: usr.lastLoginAt,
        };
      })
      .filter(Boolean);

    res.json(rows);
  })
);

adminRouter.post(
  '/users/invite',
  requirePermission('users.manage'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const { email, fullName, roleCode = 'estimator', department = '', password } = req.body;
    if (!email || !fullName) throw new HttpError(400, 'Email and full name are required');
    const emailLower = String(email).trim().toLowerCase();

    let existingUser = normalizeDoc<any>(await UserModel.findOne({ email: emailLower }).lean());
    if (!existingUser) {
      const initialPassword =
        typeof password === 'string' && password.length >= 6
          ? password
          : crypto.randomBytes(12).toString('base64url');
      existingUser = await createDoc<any>(UserModel, {
        uid: `invited-${crypto.randomUUID()}`,
        email: emailLower,
        username: emailLower.split('@')[0],
        fullName: String(fullName).trim(),
        passwordHash: hashPassword(initialPassword),
        emailVerified: true,
        isActive: true,
      });
    }

    await CompanyMembershipModel.updateOne(
      { companyId: u.companyId, userId: existingUser.id },
      {
        $set: { roleCode, department, status: 'active' },
        $setOnInsert: {
          _id: crypto.randomUUID(),
          companyId: u.companyId,
          userId: existingUser.id,
          invitedBy: u.userId,
        },
      },
      { upsert: true }
    );

    warmCache.invalidate(CacheKeys.authContext(existingUser.id, u.companyId));
    warmCache.invalidate(CacheKeys.demoMeta());
    res.status(201).json({ ok: true, email: emailLower, roleCode });
  })
);

adminRouter.patch(
  '/users/:membershipId/role',
  requirePermission('users.manage'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    await CompanyMembershipModel.updateOne(
      { _id: req.params.membershipId, companyId: u.companyId },
      { $set: { roleCode: String(req.body.roleCode), status: String(req.body.status || 'active') } }
    );
    warmCache.invalidatePrefix('authctx:');
    warmCache.invalidate(CacheKeys.demoMeta());
    res.json({ ok: true });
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

    if (cData) {
      ops.push(
        CompanyModel.updateOne(
          { _id: u.companyId },
          {
            $set: {
              name: cData.name,
              tagline: cData.tagline,
              address: cData.address,
              phone: cData.phone,
              email: cData.email,
              website: cData.website,
              binNumber: cData.binNumber,
              tinNumber: cData.tinNumber,
              ...(cData.logoUrl !== undefined ? { logoUrl: String(cData.logoUrl || '') } : {}),
              updatedAt: new Date(),
            },
          }
        )
      );
    }
    if (sData) {
      ops.push(
        CompanySettingsModel.updateOne(
          { companyId: u.companyId },
          {
            $set: {
              ...(sData.currency !== undefined ? { currency: String(sData.currency || 'BDT') } : {}),
              defaultTaxRate: String(sData.defaultTaxRate ?? 15),
              taxInclusive: Boolean(sData.taxInclusive),
              defaultProfitMargin: String(sData.defaultProfitMargin ?? 25),
              defaultWastagePct: String(sData.defaultWastagePct ?? 5),
              measurementMode: String(sData.measurementMode ?? 'shorthand'),
              billingRoundingIncrement: String(sData.billingRoundingIncrement ?? 0),
              quotationPrefix: String(sData.quotationPrefix ?? 'QTN'),
              invoicePrefix: String(sData.invoicePrefix ?? 'INV'),
              projectPrefix: String(sData.projectPrefix ?? 'PRJ'),
              voucherPrefix: String(sData.voucherPrefix ?? 'VCH'),
              termsAndConditions: String(sData.termsAndConditions ?? ''),
              ...(sData.defaultIntro !== undefined ? { defaultIntro: String(sData.defaultIntro || '') } : {}),
              ...(sData.defaultPayment !== undefined ? { defaultPayment: String(sData.defaultPayment || '') } : {}),
              warrantyText: String(sData.warrantyText ?? ''),
              exclusionsText: String(sData.exclusionsText ?? ''),
              signatureTitle: String(sData.signatureTitle ?? 'Authorized Signatory'),
              themePreference: String(sData.themePreference ?? 'light'),
              languagePreference: String(sData.languagePreference ?? 'en'),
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

// History, Audit Logs & Notifications
adminRouter.get(
  '/history',
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const [activitiesRaw, auditsRaw, notifsRaw] = await Promise.all([
      ActivityHistoryModel.find({ companyId: u.companyId }).sort({ createdAt: -1 }).limit(60).lean(),
      AuditLogModel.find({ companyId: u.companyId }).sort({ createdAt: -1 }).limit(60).lean(),
      NotificationModel.find({ companyId: u.companyId }).sort({ createdAt: -1 }).limit(25).lean(),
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
    await NotificationModel.updateOne(
      { _id: req.params.id, companyId: req.authUser!.companyId },
      { $set: { isRead: true } }
    );
    res.json({ ok: true });
  })
);

adminRouter.post(
  '/reports/log',
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const reportCode = `RPT-${Date.now().toString().slice(-6)}`;
    const created = await createDoc(ReportModel, {
      companyId: u.companyId,
      reportCode,
      reportType: String(req.body.reportType || 'General'),
      title: String(req.body.title || 'Financial Report'),
      parametersJson: req.body.parameters || {},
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

    await CompanyMembershipModel.deleteOne({ _id: target.id, companyId: u.companyId });
    warmCache.invalidatePrefix('authctx:');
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
    await NotificationModel.deleteOne({ _id: req.params.id, companyId: u.companyId });
    res.json({ ok: true, id: req.params.id });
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

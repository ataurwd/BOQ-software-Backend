import crypto from 'crypto';
import { Router } from 'express';
import { CacheKeys, warmCache } from '../../lib/cache.ts';
import { UserModel } from '../../db/models.ts';
import {
  AuthRequest,
  requireAuth,
  setSessionCookie,
  clearSessionCookie,
} from '../../middleware/auth.ts';
import { asyncHandler, HttpError } from '../../middleware/errorHandler.ts';
import {
  loginSchema,
  registerSchema,
  getDemoMeta,
  createDemoSession,
  loginWithCredentials,
  registerCompanyWorkspace,
  generateResetCode,
  confirmResetPassword,
  resolveSessionFromRequest,
  loadUserProfileWorkspace,
} from './auth.service.ts';

export const authRouter = Router();

authRouter.get(
  '/demo-meta',
  asyncHandler(async (_req, res) => {
    const meta = await getDemoMeta();
    res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
    res.json(meta);
  })
);

authRouter.post(
  '/demo-session',
  asyncHandler(async (req, res) => {
    const data = await createDemoSession(req.body?.roleCode);
    setSessionCookie(res, data.token, true, req);
    res.json(data);
  })
);

authRouter.post(
  '/login',
  asyncHandler(async (req, res) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, 'Invalid login credentials format');
    }
    const result = await loginWithCredentials(parsed.data, req.ip || '');
    if (result.requires2FA) {
      return res.status(200).json({ requires2FA: true, message: result.message });
    }
    setSessionCookie(res, result.token, parsed.data.rememberMe ?? true, req);
    res.json({
      token: result.token,
      user: result.user,
      companyId: result.companyId,
      company: result.company,
    });
  })
);

authRouter.post(
  '/register',
  asyncHandler(async (req, res) => {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, 'Please provide valid company name, full name, email, and password (min 6 chars).');
    }
    const data = await registerCompanyWorkspace(parsed.data);
    setSessionCookie(res, data.token, true, req);
    res.status(201).json(data);
  })
);

authRouter.post(
  '/forgot-password',
  asyncHandler(async (req, res) => {
    const data = await generateResetCode(String(req.body?.email || ''));
    res.json(data);
  })
);

authRouter.post(
  '/reset-password',
  asyncHandler(async (req, res) => {
    const data = await confirmResetPassword(
      String(req.body?.email || ''),
      String(req.body?.code || ''),
      String(req.body?.newPassword || '')
    );
    res.json(data);
  })
);

authRouter.post('/logout', (req, res) => {
  clearSessionCookie(res, req);
  res.json({ ok: true });
});

authRouter.get(
  '/session',
  asyncHandler(async (req, res) => {
    const result = await resolveSessionFromRequest(req);
    res.json(result);
  })
);

authRouter.get(
  '/me',
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const data = await loadUserProfileWorkspace(u.userId, u.companyId, u.roleCode);
    res.json(data);
  })
);

authRouter.patch(
  '/profile',
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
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

    warmCache.invalidatePrefix(`authctx:${u.userId}:`);
    res.json({ ok: true, ...(nextTwoFactorCode ? { twoFactorCode: nextTwoFactorCode } : {}) });
  })
);

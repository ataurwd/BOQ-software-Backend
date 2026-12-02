import { Router } from 'express';
import { env } from '../../config/env.ts';
import { CacheKeys, warmCache } from '../../lib/cache.ts';
import { isFirebaseAdminConfigured } from '../../lib/firebase-admin.ts';
import { UserModel } from '../../db/models.ts';
import {
  AuthRequest,
  requireAuth,
  setAuthCookies,
  clearSessionCookie,
  isAllowedRequestOrigin,
} from '../../middleware/auth.ts';
import { authRefreshRateLimit, authSensitiveRateLimit, authStrictRateLimit } from '../../middleware/rateLimit.ts';
import { asyncHandler, HttpError } from '../../middleware/errorHandler.ts';
import { optionalString } from '../../utils/validation.ts';
import {
  acceptInviteSchema,
  acceptWorkspaceInvite,
  changeOwnPassword,
  confirmResetPassword,
  confirmTotpEnrollment,
  createDemoSession,
  disableTotp,
  forgotPasswordSchema,
  generateResetCode,
  getDemoMeta,
  initiateTotpEnrollment,
  loadUserProfileWorkspace,
  loginSchema,
  loginWithCredentials,
  loginWithFirebaseIdToken,
  refreshSessionFromCookie,
  registerCompanyWorkspace,
  registerSchema,
  resetPasswordSchema,
  resolveSessionFromRequest,
  revokeSessionOnLogout,
} from './auth.service.ts';

export const authRouter = Router();

authRouter.get('/config', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=30');
  res.json({
    demoModeEnabled: env.enableDemoMode,
    firebaseEnabled: isFirebaseAdminConfigured,
  });
});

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
  authStrictRateLimit,
  asyncHandler(async (req, res) => {
    const data = await createDemoSession(
      req.body?.roleCode,
      req.ip || '',
      String(req.headers['user-agent'] || '')
    );
    setAuthCookies(res, data.issued, req);
    res.json({
      accessToken: data.issued.accessToken,
      csrfToken: data.csrfToken,
      user: data.user,
      company: data.company,
    });
  })
);

authRouter.post(
  '/login',
  authStrictRateLimit,
  asyncHandler(async (req, res) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, 'Invalid login credentials format');
    }
    const result = await loginWithCredentials(
      parsed.data,
      req.ip || '',
      String(req.headers['user-agent'] || '')
    );
    if (result.requires2FA) {
      return res.status(200).json({
        requires2FA: true,
        challengeToken: result.challengeToken,
        message: result.message,
      });
    }
    setAuthCookies(res, result.issued, req);
    res.json({
      accessToken: result.issued.accessToken,
      csrfToken: result.csrfToken,
      user: result.user,
      companyId: result.companyId,
      company: result.company,
    });
  })
);

authRouter.post(
  '/firebase',
  authStrictRateLimit,
  asyncHandler(async (req, res) => {
    const idToken = typeof req.body?.idToken === 'string' ? req.body.idToken : '';
    const data = await loginWithFirebaseIdToken(
      idToken,
      req.ip || '',
      String(req.headers['user-agent'] || '')
    );
    setAuthCookies(res, data.issued, req);
    res.json({
      accessToken: data.issued.accessToken,
      csrfToken: data.csrfToken,
      user: data.user,
      companyId: data.companyId,
      company: data.company,
    });
  })
);

authRouter.post(
  '/register',
  authSensitiveRateLimit,
  asyncHandler(async (req, res) => {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(
        400,
        'Please provide a valid company name, full name, email, and password (10–128 chars).'
      );
    }
    const data = await registerCompanyWorkspace(
      parsed.data,
      req.ip || '',
      String(req.headers['user-agent'] || '')
    );
    setAuthCookies(res, data.issued, req);
    res.status(201).json({
      accessToken: data.issued.accessToken,
      csrfToken: data.csrfToken,
      user: data.user,
      company: data.company,
    });
  })
);

authRouter.post(
  '/invites/accept',
  authSensitiveRateLimit,
  asyncHandler(async (req, res) => {
    const parsed = acceptInviteSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, 'Invalid invitation acceptance request.');
    }
    const data = await acceptWorkspaceInvite(
      parsed.data,
      req.ip || '',
      String(req.headers['user-agent'] || '')
    );
    setAuthCookies(res, data.issued, req);
    res.json({
      accessToken: data.issued.accessToken,
      csrfToken: data.csrfToken,
      user: data.user,
      company: data.company,
    });
  })
);

authRouter.post(
  '/forgot-password',
  authSensitiveRateLimit,
  asyncHandler(async (req, res) => {
    const parsed = forgotPasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, 'Please enter a valid email address.');
    }
    const data = await generateResetCode(parsed.data.email);
    res.json(data);
  })
);

authRouter.post(
  '/reset-password',
  authSensitiveRateLimit,
  asyncHandler(async (req, res) => {
    const parsed = resetPasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(
        400,
        'Email, valid reset token, and new password (10–128 characters) are required.'
      );
    }
    const data = await confirmResetPassword(
      parsed.data.email,
      parsed.data.code,
      parsed.data.newPassword
    );
    res.json(data);
  })
);

authRouter.post(
  '/refresh',
  authRefreshRateLimit,
  asyncHandler(async (req, res) => {
    if (!isAllowedRequestOrigin(req) || req.headers['x-requested-with'] !== 'BOQWIZ') {
      throw new HttpError(403, 'Cross-site refresh rejected');
    }
    const refreshed = await refreshSessionFromCookie(req, res);
    if (!refreshed) {
      clearSessionCookie(res, req);
      throw new HttpError(401, 'Session expired. Please sign in again.');
    }
    res.json({ authenticated: true, accessToken: refreshed.accessToken, csrfToken: refreshed.csrfToken });
  })
);

authRouter.post(
  '/logout',
  asyncHandler(async (req, res) => {
    if (!isAllowedRequestOrigin(req)) {
      throw new HttpError(403, 'Cross-site logout rejected');
    }
    await revokeSessionOnLogout(req, Boolean(req.body?.allSessions));
    clearSessionCookie(res, req, { clearSiteData: true });
    res.json({ ok: true });
  })
);

authRouter.get(
  '/session',
  asyncHandler(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const result = await resolveSessionFromRequest(req, res);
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
    const fullName =
      req.body?.fullName !== undefined ? optionalString(req.body.fullName, 'fullName', 100) : undefined;
    const phone =
      req.body?.phone !== undefined ? optionalString(req.body.phone, 'phone', 40) : undefined;

    await UserModel.updateOne(
      { _id: u.userId },
      {
        $set: {
          ...(fullName ? { fullName } : {}),
          ...(phone !== undefined ? { phone } : {}),
          updatedAt: new Date(),
        },
      }
    );

    warmCache.invalidatePrefix(`authctx:${u.userId}:`);
    res.json({ ok: true });
  })
);

authRouter.post(
  '/change-password',
  requireAuth,
  authStrictRateLimit,
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
    const result = await changeOwnPassword(req, res, u, currentPassword, newPassword);
    res.json(result);
  })
);

authRouter.post(
  '/2fa/setup',
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const setup = await initiateTotpEnrollment(u.userId, u.email);
    res.json(setup);
  })
);

authRouter.post(
  '/2fa/verify',
  requireAuth,
  authStrictRateLimit,
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const code = optionalString(req.body?.code, 'code', 16);
    if (!code) throw new HttpError(400, 'Authenticator 6-digit code is required');
    const result = await confirmTotpEnrollment(u.userId, code);
    res.json(result);
  })
);

authRouter.post(
  '/2fa/disable',
  requireAuth,
  authStrictRateLimit,
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const password = optionalString(req.body?.password, 'password', 128);
    const code = optionalString(req.body?.code, 'code', 32);
    const result = await disableTotp(u.userId, password, code);
    res.json(result);
  })
);

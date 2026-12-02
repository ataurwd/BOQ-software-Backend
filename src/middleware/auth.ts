import crypto from 'crypto';
import { promisify } from 'util';
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { env, normalizeOrigin } from '../config/env.ts';
import { CacheKeys, warmCache } from '../lib/cache.ts';
import {
  UserModel,
  CompanyMembershipModel,
  CompanyModel,
  RoleModel,
  SessionModel,
  normalizeDoc,
} from '../db/models.ts';
import { hasPermission, parseRolePermissions } from '../utils/rbac.ts';

const scryptAsync = promisify(crypto.scrypt);

const ROLE_CACHE_TTL_MS = 120_000;
// Short 5-second read cache to minimize stale cross-isolate auth while preserving <80ms latency;
// all mutating requests (POST/PUT/PATCH/DELETE) bypass cache and verify tokenVersion + session directly.
const AUTH_CTX_CACHE_TTL_MS = 5_000;

export const SESSION_COOKIE_NAME = 'boqwiz_session';
export const REFRESH_COOKIE_NAME = 'boqwiz_refresh';
export const CSRF_COOKIE_NAME = 'boqwiz_csrf';

export interface JwtClaims {
  sub: string;
  userId: string;
  uid: string;
  email: string;
  fullName?: string;
  companyId: string;
  companyName?: string;
  roleCode: string;
  isDemo: boolean;
  sid?: string;
  tv?: number;
  mtv?: number;
  purpose?: 'access' | '2fa_challenge';
  iat?: number;
  exp?: number;
}

export interface AuthUserContext {
  userId: string;
  uid: string;
  email: string;
  fullName: string;
  companyId: string;
  companyName: string;
  roleCode: string;
  permissions: string[];
  isDemo: boolean;
  sessionId?: string;
  userTokenVersion: number;
  membershipTokenVersion: number;
}

export interface AuthRequest extends Request {
  authUser?: AuthUserContext;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export async function hashPasswordAsync(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  return `${salt}:${derived.toString('hex')}`;
}

function safeTimingEqualHex(candidateHex: string, originalHex: string): boolean {
  if (!candidateHex || !originalHex) return false;
  if (!/^[a-f0-9]+$/i.test(originalHex) || originalHex.length % 2 !== 0) return false;
  const candBuf = Buffer.from(candidateHex, 'hex');
  const origBuf = Buffer.from(originalHex, 'hex');
  if (candBuf.length === 0 || candBuf.length !== origBuf.length) return false;
  return crypto.timingSafeEqual(candBuf, origBuf);
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, original] = storedHash.split(':');
  if (!salt || !original) return false;
  const candidate = crypto.scryptSync(password, salt, 64).toString('hex');
  return safeTimingEqualHex(candidate, original);
}

export async function verifyPasswordAsync(password: string, storedHash: string): Promise<boolean> {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, original] = storedHash.split(':');
  if (!salt || !original) return false;
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  return safeTimingEqualHex(derived.toString('hex'), original);
}

/** Issues a standard short-lived HS256 JWT carrying identity, workspace, session, and revocation claims. */
export function signJwtToken(
  payload: Omit<JwtClaims, 'sub' | 'iat' | 'exp'>,
  ttlSeconds = env.jwtAccessExpiresInSeconds
): string {
  return jwt.sign(
    {
      ...payload,
      purpose: payload.purpose || 'access',
      sub: payload.userId,
    },
    env.jwtSecret,
    {
      algorithm: 'HS256',
      expiresIn: ttlSeconds,
      issuer: env.jwtIssuer,
      audience: env.jwtAudience,
    }
  );
}

/** Issues a short-lived 5-minute pre-authentication token bound to a specific user for TOTP verification. */
export function sign2FaChallengeToken(userId: string, rememberMe: boolean): string {
  return jwt.sign(
    {
      sub: userId,
      userId,
      purpose: '2fa_challenge',
      rememberMe,
    },
    env.jwtSecret,
    {
      algorithm: 'HS256',
      expiresIn: 300,
      issuer: env.jwtIssuer,
      audience: env.jwtAudience,
    }
  );
}

export function verify2FaChallengeToken(token: string): { userId: string; rememberMe: boolean } | null {
  try {
    const decoded = jwt.verify(token, env.jwtSecret, {
      algorithms: ['HS256'],
      issuer: env.jwtIssuer,
      audience: env.jwtAudience,
    }) as jwt.JwtPayload & { userId?: string; purpose?: string; rememberMe?: boolean };
    if (decoded.purpose !== '2fa_challenge') return null;
    const userId = decoded.userId || decoded.sub;
    if (!userId) return null;
    return { userId, rememberMe: decoded.rememberMe !== false };
  } catch {
    return null;
  }
}

/** Verifies and decodes an HS256 access JWT token, returning a diagnostic reason on failure. */
function verifyJwtTokenDetailed(token: string): { claims: JwtClaims | null; reason?: string } {
  try {
    const decoded = jwt.verify(token, env.jwtSecret, {
      algorithms: ['HS256'],
      issuer: env.jwtIssuer,
      audience: env.jwtAudience,
    }) as jwt.JwtPayload & JwtClaims;
    if (decoded.purpose && decoded.purpose !== 'access') {
      return { claims: null, reason: `unexpected purpose (${decoded.purpose})` };
    }
    const userId = decoded.userId || decoded.sub;
    if (!userId || !decoded.companyId) {
      return { claims: null, reason: 'missing userId or companyId claim' };
    }
    return {
      claims: {
        ...decoded,
        userId,
        sub: userId,
      },
    };
  } catch (err: any) {
    return { claims: null, reason: err?.name ? `${err.name}: ${err.message}` : 'invalid token' };
  }
}

/** Verifies and decodes an HS256 access JWT token cleanly without network calls. */
export function verifyJwtToken(token: string): JwtClaims | null {
  return verifyJwtTokenDetailed(token).claims;
}

export async function getCachedRoleInfo(
  code: string
): Promise<{ code: string; name: string; description: string; permissions: string[] }> {
  return warmCache.getOrSet(CacheKeys.role(code), ROLE_CACHE_TTL_MS, async () => {
    const roleDoc = normalizeDoc<any>(await RoleModel.findOne({ code }).lean());
    if (!roleDoc) {
      return { code, name: code, description: '', permissions: [] };
    }
    return {
      code: roleDoc.code,
      name: roleDoc.name,
      description: roleDoc.description || '',
      permissions: parseRolePermissions(roleDoc.permissionsJson),
    };
  });
}

async function fetchAuthContextFromDb(userId: string, companyId: string): Promise<AuthUserContext | null> {
  const [userRaw, memRaw, companyRaw] = await Promise.all([
    UserModel.findById(userId).select('uid email fullName isActive tokenVersion').lean(),
    CompanyMembershipModel.findOne({ userId, companyId }).select('roleCode status tokenVersion').lean(),
    CompanyModel.findById(companyId).select('name isDemo').lean(),
  ]);

  const userRow = normalizeDoc<any>(userRaw);
  const membership = normalizeDoc<any>(memRaw);
  const company = normalizeDoc<any>(companyRaw);

  if (!userRow || !userRow.isActive || !membership || membership.status !== 'active' || !company) {
    return null;
  }

  const roleInfo = await getCachedRoleInfo(membership.roleCode);
  return {
    userId: userRow.id,
    uid: userRow.uid,
    email: userRow.email,
    fullName: userRow.fullName,
    companyId: company.id,
    companyName: company.name,
    roleCode: membership.roleCode,
    permissions: roleInfo.permissions,
    isDemo: Boolean(company.isDemo),
    userTokenVersion: Number(userRow.tokenVersion || 1),
    membershipTokenVersion: Number(membership.tokenVersion || 1),
  };
}

export async function loadAuthContext(
  userId: string,
  companyId: string,
  options?: { bypassCache?: boolean }
): Promise<AuthUserContext | null> {
  if (options?.bypassCache) {
    return fetchAuthContextFromDb(userId, companyId);
  }
  return warmCache.getOrSet(CacheKeys.authContext(userId, companyId), AUTH_CTX_CACHE_TTL_MS, () =>
    fetchAuthContextFromDb(userId, companyId)
  );
}

export function parseCookieValues(req: Request, name: string): string[] {
  const header = req.headers.cookie;
  if (!header) return [];
  const values: string[] = [];
  const cookies = header.split(';');
  for (const c of cookies) {
    const idx = c.indexOf('=');
    if (idx === -1) continue;
    const k = c.slice(0, idx).trim();
    if (k === name) {
      const raw = c.slice(idx + 1).trim();
      if (!raw) continue;
      try {
        values.push(decodeURIComponent(raw));
      } catch {
        values.push(raw);
      }
    }
  }
  return values;
}

export function parseCookie(req: Request, name: string): string | null {
  const values = parseCookieValues(req, name);
  return values.length > 0 ? values[0] : null;
}

function isSecureContext(req?: Request): boolean {
  if (!req) return env.isProduction;
  return Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https' || env.isProduction);
}

function cookieSameSiteAttributes(secure: boolean): string[] {
  if (env.cookieSameSite === 'none' && secure) {
    return ['Secure', 'SameSite=None', 'Partitioned'];
  }
  const sameSite = env.cookieSameSite === 'strict' ? 'SameSite=Strict' : 'SameSite=Lax';
  return secure ? ['Secure', sameSite] : [sameSite];
}

function formatCookie(
  name: string,
  value: string,
  options: { path: string; maxAge: number; httpOnly: boolean; secure: boolean }
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${options.path}`,
    ...(env.cookieDomain ? [`Domain=${env.cookieDomain}`] : []),
    ...(options.httpOnly ? ['HttpOnly'] : []),
    ...cookieSameSiteAttributes(options.secure),
    `Max-Age=${options.maxAge}`,
  ];
  return parts.join('; ');
}

export function generateCsrfToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function setAuthCookies(
  res: Response,
  tokens: {
    accessToken: string;
    refreshToken?: string;
    csrfToken: string;
    rememberMe?: boolean;
  },
  req?: Request
) {
  const secure = isSecureContext(req);
  const rememberMe = tokens.rememberMe !== false;
  const refreshMaxAge = rememberMe ? env.jwtRefreshExpiresInSeconds : 60 * 60 * 8;

  const cookies = [
    formatCookie(SESSION_COOKIE_NAME, tokens.accessToken, {
      path: '/',
      maxAge: env.jwtAccessExpiresInSeconds,
      httpOnly: true,
      secure,
    }),
    formatCookie(CSRF_COOKIE_NAME, tokens.csrfToken, {
      path: '/',
      maxAge: refreshMaxAge,
      httpOnly: true,
      secure,
    }),
  ];

  if (tokens.refreshToken) {
    cookies.push(
      formatCookie(REFRESH_COOKIE_NAME, tokens.refreshToken, {
        path: '/api',
        maxAge: refreshMaxAge,
        httpOnly: true,
        secure,
      })
    );
  }

  // Expire any stale /api-scoped session cookie that could take path precedence over Path=/
  cookies.push(formatCookie(SESSION_COOKIE_NAME, '', { path: '/api', maxAge: 0, httpOnly: true, secure }));

  res.setHeader('Set-Cookie', cookies);
}

export function setSessionCookie(res: Response, token: string, rememberMe = true, req?: Request) {
  setAuthCookies(res, { accessToken: token, csrfToken: generateCsrfToken(), rememberMe }, req);
}

export function clearSessionCookie(res: Response, req?: Request, opts?: { clearSiteData?: boolean }) {
  const secure = isSecureContext(req);
  res.setHeader('Set-Cookie', [
    formatCookie(SESSION_COOKIE_NAME, '', { path: '/', maxAge: 0, httpOnly: true, secure }),
    formatCookie(SESSION_COOKIE_NAME, '', { path: '/api', maxAge: 0, httpOnly: true, secure }),
    formatCookie(REFRESH_COOKIE_NAME, '', { path: '/api', maxAge: 0, httpOnly: true, secure }),
    formatCookie(CSRF_COOKIE_NAME, '', { path: '/', maxAge: 0, httpOnly: true, secure }),
    // Also clear any legacy Partitioned cookies from earlier versions so they cannot shadow new sessions
    `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=0`,
    `${CSRF_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=0`,
    `${REFRESH_COOKIE_NAME}=; Path=/api; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=0`,
  ]);
  if (secure && opts?.clearSiteData) {
    res.setHeader('Clear-Site-Data', '"cookies"');
  }
}

function getStrictAllowedOrigins(): Set<string> {
  const list = [...env.corsOrigins];
  if (!env.isProduction) {
    list.push(
      'http://localhost:5173',
      'http://localhost:3000',
      'http://127.0.0.1:5173',
      'http://127.0.0.1:3000'
    );
  }
  return new Set(list.map((o) => normalizeOrigin(o)).filter((o): o is string => Boolean(o)));
}

export function isAllowedRequestOrigin(req: Request): boolean {
  const originHeader = req.headers.origin;
  const host = (req.headers['x-forwarded-host'] as string) || req.headers.host || '';
  const allowedOrigins = getStrictAllowedOrigins();

  if (originHeader) {
    const normalized = normalizeOrigin(originHeader);
    if (!normalized) return false;
    if (allowedOrigins.has(normalized)) return true;
    try {
      const parsed = new URL(normalized);
      if (host && parsed.host === host) return true;
    } catch {
      return false;
    }
    return false;
  }

  // Fallback check on Referer if Origin was omitted
  const referer = req.headers.referer;
  if (referer) {
    const normalized = normalizeOrigin(referer);
    if (!normalized) return false;
    if (allowedOrigins.has(normalized)) return true;
    try {
      const parsed = new URL(normalized);
      if (host && parsed.host === host) return true;
    } catch {
      return false;
    }
    return false;
  }

  // Reject cross-site Fetch Metadata requests lacking an allowlisted Origin
  const fetchSite = req.headers['sec-fetch-site'];
  if (fetchSite === 'cross-site') return false;

  return true;
}

export function verifyCsrfForCookieAuth(req: Request): boolean {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;

  // 1. Custom header requirement prevents simple form/CORS CSRF
  if (req.headers['x-requested-with'] !== 'BOQWIZ') return false;

  // 2. Strict Origin / Referer verification
  if (!isAllowedRequestOrigin(req)) return false;

  // 3. Cryptographic double-submit CSRF token verification (HttpOnly cookie vs header)
  // Check all matching cookies in case an older Partitioned or differently-scoped cookie shadows the active one.
  const csrfCookies = parseCookieValues(req, CSRF_COOKIE_NAME);
  const csrfHeader = typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'].trim() : '';
  if (csrfCookies.length === 0 || !csrfHeader) return false;

  const headerBuf = Buffer.from(csrfHeader, 'utf8');
  return csrfCookies.some((csrfCookie) => {
    const cookieBuf = Buffer.from(csrfCookie, 'utf8');
    if (cookieBuf.length !== headerBuf.length) return false;
    return crypto.timingSafeEqual(cookieBuf, headerBuf);
  });
}

export const requireAuth = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const authHeader = req.headers.authorization;
    let candidateTokens: string[] = [];
    let usedCookie = false;

    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (token) candidateTokens = [token];
    } else {
      const cookieTokens = parseCookieValues(req, SESSION_COOKIE_NAME);
      if (cookieTokens.length > 0) {
        candidateTokens = cookieTokens;
        usedCookie = true;
      }
    }

    if (candidateTokens.length === 0) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    if (usedCookie && !verifyCsrfForCookieAuth(req)) {
      return res.status(403).json({ error: 'Cross-site request rejected (CSRF validation failed)' });
    }

    let jwtClaims: JwtClaims | null = null;
    const failureReasons: string[] = [];
    for (const candidate of candidateTokens) {
      const result = verifyJwtTokenDetailed(candidate);
      if (result.claims) {
        jwtClaims = result.claims;
        break;
      }
      if (result.reason) failureReasons.push(result.reason);
    }

    if (!jwtClaims) {
      if (!env.isProduction && !env.isTest) {
        console.warn(
          `[BOQ WIZ] Auth rejected on ${req.method} ${req.originalUrl?.split('?')[0] || req.path} ` +
            `(source=${usedCookie ? 'cookie' : 'bearer'}, candidates=${candidateTokens.length}, reasons=${failureReasons.join('; ')})`
        );
      }
      return res.status(401).json({ error: 'Session expired or invalid credentials' });
    }

    const rawCompanyHeader = req.headers['x-company-id'];
    const requestedCompanyId =
      typeof rawCompanyHeader === 'string' && rawCompanyHeader.trim() && !rawCompanyHeader.trim().startsWith('$')
        ? rawCompanyHeader.trim()
        : jwtClaims.companyId;

    const isMutation = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    const authCtx = await loadAuthContext(jwtClaims.userId, requestedCompanyId, {
      bypassCache: isMutation,
    });
    if (!authCtx) {
      return res.status(403).json({ error: 'Access denied for this company workspace' });
    }

    // Reject revoked tokens immediately when user or membership tokenVersion was incremented
    if (typeof jwtClaims.tv === 'number' && jwtClaims.tv !== authCtx.userTokenVersion) {
      return res.status(401).json({ error: 'Session has been revoked. Please sign in again.' });
    }
    if (typeof jwtClaims.mtv === 'number' && jwtClaims.mtv !== authCtx.membershipTokenVersion) {
      return res.status(401).json({ error: 'Workspace access updated. Please sign in again.' });
    }

    // On mutations, verify the backing revocable session has not been logged out / revoked
    if (isMutation && jwtClaims.sid) {
      const sess = (await SessionModel.findById(jwtClaims.sid).select('revokedAt expiresAt').lean()) as {
        revokedAt?: Date | null;
        expiresAt?: Date | null;
      } | null;
      if (!sess || sess.revokedAt || (sess.expiresAt && new Date(sess.expiresAt) < new Date())) {
        return res.status(401).json({ error: 'Session has been revoked. Please sign in again.' });
      }
    }

    req.authUser = {
      ...authCtx,
      sessionId: jwtClaims.sid,
    };
    return next();
  } catch (err: any) {
    console.error('[BOQ WIZ] Auth middleware error:', err?.message || 'unknown');
    return res.status(401).json({ error: 'Unauthorized: Invalid or expired credentials' });
  }
};

export const requirePermission = (permission: string) => {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.authUser) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (!hasPermission(req.authUser.permissions, permission, req.authUser.roleCode)) {
      return res.status(403).json({
        error: `Access denied: role "${req.authUser.roleCode}" lacks permission "${permission}"`,
      });
    }
    return next();
  };
};

import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.ts';
import { CacheKeys, warmCache } from '../lib/cache.ts';
import { adminAuth } from '../lib/firebase-admin.ts';
import {
  UserModel,
  CompanyMembershipModel,
  CompanyModel,
  RoleModel,
  normalizeDoc,
} from '../db/models.ts';
import { hasPermission, parseRolePermissions } from '../utils/rbac.ts';

const ROLE_CACHE_TTL_MS = 120_000;
const AUTH_CTX_CACHE_TTL_MS = 60_000;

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
}

export interface AuthRequest extends Request {
  authUser?: AuthUserContext;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, original] = storedHash.split(':');
  const candidate = crypto.scryptSync(password, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(candidate, 'hex'), Buffer.from(original, 'hex'));
}

/** Issues a standard HS256 JWT token carrying identity and workspace claims. */
export function signJwtToken(
  payload: Omit<JwtClaims, 'sub' | 'iat' | 'exp'>,
  ttlSeconds = env.jwtExpiresInSeconds
): string {
  return jwt.sign(
    {
      ...payload,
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

/** Verifies and decodes an HS256 JWT token cleanly without network calls. */
export function verifyJwtToken(token: string): JwtClaims | null {
  try {
    const decoded = jwt.verify(token, env.jwtSecret, {
      algorithms: ['HS256'],
      issuer: env.jwtIssuer,
      audience: env.jwtAudience,
    }) as jwt.JwtPayload & JwtClaims;
    const userId = decoded.userId || decoded.sub;
    if (!userId || !decoded.companyId) return null;
    return {
      ...decoded,
      userId,
      sub: userId,
    };
  } catch {
    return null;
  }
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

export async function loadAuthContext(userId: string, companyId: string): Promise<AuthUserContext | null> {
  return warmCache.getOrSet(CacheKeys.authContext(userId, companyId), AUTH_CTX_CACHE_TTL_MS, async () => {
    const [userRaw, memRaw, companyRaw] = await Promise.all([
      UserModel.findById(userId).select('uid email fullName isActive').lean(),
      CompanyMembershipModel.findOne({ userId, companyId }).select('roleCode status').lean(),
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
    };
  });
}

export function parseCookie(req: Request, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  const cookies = header.split(';');
  for (const c of cookies) {
    const idx = c.indexOf('=');
    if (idx === -1) continue;
    const k = c.slice(0, idx).trim();
    if (k === name) {
      return decodeURIComponent(c.slice(idx + 1).trim());
    }
  }
  return null;
}

function isSecureContext(req?: Request): boolean {
  if (!req) return env.isProduction;
  return Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https' || env.isProduction);
}

export function setSessionCookie(res: Response, token: string, rememberMe = true, req?: Request) {
  const maxAge = rememberMe ? env.jwtExpiresInSeconds : 60 * 60 * 8;
  const secure = isSecureContext(req);
  const parts = [
    `boqwiz_session=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    ...(secure ? ['Secure', 'SameSite=None', 'Partitioned'] : ['SameSite=Lax']),
    `Max-Age=${maxAge}`,
  ];
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(res: Response, req?: Request) {
  const secure = isSecureContext(req);
  const parts = [
    'boqwiz_session=',
    'Path=/',
    'HttpOnly',
    ...(secure ? ['Secure', 'SameSite=None', 'Partitioned'] : ['SameSite=Lax']),
    'Max-Age=0',
  ];
  res.setHeader('Set-Cookie', parts.join('; '));
}

function verifyCsrfForCookieAuth(req: Request): boolean {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;
  if (req.headers['x-requested-with'] === 'BOQWIZ') return true;
  const origin = req.headers.origin;
  const host = (req.headers['x-forwarded-host'] as string) || req.headers.host;
  if (origin && host) {
    try {
      const parsed = new URL(origin);
      return parsed.host === host;
    } catch {
      return false;
    }
  }
  return false;
}

export const requireAuth = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const authHeader = req.headers.authorization;
    let bearerToken = '';
    let usedCookie = false;

    if (authHeader && authHeader.startsWith('Bearer ')) {
      bearerToken = authHeader.slice(7).trim();
    } else {
      const cookieToken = parseCookie(req, 'boqwiz_session');
      if (cookieToken) {
        bearerToken = cookieToken;
        usedCookie = true;
      }
    }

    if (!bearerToken) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    if (usedCookie && !verifyCsrfForCookieAuth(req)) {
      return res.status(403).json({ error: 'Cross-site request rejected' });
    }

    // 1. Standard HS256 JWT verification + warm-cached workspace context
    const jwtClaims = verifyJwtToken(bearerToken);
    if (jwtClaims) {
      const requestedCompanyId = (req.headers['x-company-id'] as string) || jwtClaims.companyId;
      const authCtx = await loadAuthContext(jwtClaims.userId, requestedCompanyId);
      if (!authCtx) {
        return res.status(403).json({ error: 'Access denied for this company workspace' });
      }
      req.authUser = authCtx;
      return next();
    }

    // Reject expired/invalid self-signed JWTs quickly before hitting Firebase
    if (bearerToken.split('.').length === 3 && bearerToken.startsWith('eyJ')) {
      try {
        const unverified = jwt.decode(bearerToken) as jwt.JwtPayload | null;
        if (unverified?.iss === env.jwtIssuer) {
          return res.status(401).json({ error: 'JWT token expired or invalid' });
        }
      } catch {
        // Fall through to Firebase verifier if not a BOQ WIZ JWT
      }
    }

    // 2. Fallback: Verify Firebase ID token
    const decoded = await adminAuth.verifyIdToken(bearerToken);
    const email = decoded.email || `${decoded.uid}@firebase.user`;
    const fullName = decoded.name || email.split('@')[0];

    const upsertedDoc = await UserModel.findOneAndUpdate(
      { uid: decoded.uid },
      {
        $set: {
          email,
          lastLoginAt: new Date(),
          updatedAt: new Date(),
        },
        $setOnInsert: {
          _id: crypto.randomUUID(),
          uid: decoded.uid,
          username: email.split('@')[0],
          fullName,
          emailVerified: Boolean(decoded.email_verified),
          isActive: true,
        },
      },
      { upsert: true, new: true }
    ).lean();

    const upsertedUser = normalizeDoc<any>(upsertedDoc)!;

    const memDocs = normalizeDoc<any>(
      await CompanyMembershipModel.findOne({ userId: upsertedUser.id, status: 'active' }).lean()
    );

    let companyId = memDocs?.companyId;
    if (!companyId) {
      const demoCompany = normalizeDoc<any>(await CompanyModel.findOne({ isDemo: true }).lean());
      if (!demoCompany) {
        return res.status(403).json({ error: 'No active company workspace found for user' });
      }
      await CompanyMembershipModel.updateOne(
        { companyId: demoCompany.id, userId: upsertedUser.id },
        {
          $setOnInsert: {
            _id: crypto.randomUUID(),
            companyId: demoCompany.id,
            userId: upsertedUser.id,
            roleCode: 'owner',
            department: 'Executive',
            status: 'active',
          },
        },
        { upsert: true }
      );
      companyId = demoCompany.id;
      warmCache.invalidate(CacheKeys.authContext(upsertedUser.id, companyId));
    }

    const authCtx = await loadAuthContext(upsertedUser.id, companyId);
    if (!authCtx) {
      return res.status(403).json({ error: 'Access denied for this company workspace' });
    }
    req.authUser = authCtx;
    return next();
  } catch (err) {
    console.error('Authentication check failed:', err);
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

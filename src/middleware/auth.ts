import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { adminAuth } from '../lib/firebase-admin.ts';
import {
  UserModel,
  CompanyMembershipModel,
  CompanyModel,
  RoleModel,
  normalizeDoc,
  normalizeDocs,
} from '../db/models.ts';
import { hasPermission, parseRolePermissions } from '../utils/rbac.ts';

const EPHEMERAL_SECRET = crypto.randomBytes(32).toString('hex');

function getSessionSecret(): string {
  return process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length >= 16
    ? process.env.SESSION_SECRET.trim()
    : EPHEMERAL_SECRET;
}

export interface SessionPayload {
  userId: string;
  uid: string;
  email: string;
  companyId: string;
  roleCode: string;
  isDemo: boolean;
  exp: number;
}

export interface AuthRequest extends Request {
  authUser?: {
    userId: string;
    uid: string;
    email: string;
    fullName: string;
    companyId: string;
    companyName: string;
    roleCode: string;
    permissions: string[];
    isDemo: boolean;
  };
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

export function signSessionToken(payload: Omit<SessionPayload, 'exp'>, ttlSeconds = 60 * 60 * 24 * 7): string {
  const fullPayload: SessionPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload)).toString('base64url');
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(encoded).digest('base64url');
  return `bwz.${encoded}.${sig}`;
}

export function verifySessionToken(token: string): SessionPayload | null {
  try {
    if (!token.startsWith('bwz.')) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [, encoded, sig] = parts;
    const expectedSig = crypto.createHmac('sha256', getSessionSecret()).update(encoded).digest('base64url');
    if (sig.length !== expectedSig.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) return null;
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionPayload;
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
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
  if (!req) return process.env.NODE_ENV === 'production';
  return Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https' || process.env.NODE_ENV === 'production');
}

export function setSessionCookie(res: Response, token: string, rememberMe = true, req?: Request) {
  const maxAge = rememberMe ? 60 * 60 * 24 * 7 : 60 * 60 * 8;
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

    // 1. Check signed BOQ WIZ session token
    if (bearerToken.startsWith('bwz.')) {
      const session = verifySessionToken(bearerToken);
      if (!session) {
        return res.status(401).json({ error: 'Session expired or invalid' });
      }
      const userDoc = await UserModel.findById(session.userId).lean();
      const userRow = normalizeDoc<any>(userDoc);
      if (!userRow || !userRow.isActive) {
        return res.status(401).json({ error: 'User account is inactive or missing' });
      }
      const requestedCompanyId = (req.headers['x-company-id'] as string) || session.companyId;
      const membership = normalizeDoc<any>(
        await CompanyMembershipModel.findOne({
          userId: userRow.id,
          companyId: requestedCompanyId,
        }).lean()
      );
      const company = membership
        ? normalizeDoc<any>(await CompanyModel.findById(membership.companyId).lean())
        : null;

      if (!membership || membership.status !== 'active' || !company) {
        return res.status(403).json({ error: 'Access denied for this company workspace' });
      }

      const roleDoc = normalizeDoc<any>(await RoleModel.findOne({ code: membership.roleCode }).lean());
      req.authUser = {
        userId: userRow.id,
        uid: userRow.uid,
        email: userRow.email,
        fullName: userRow.fullName,
        companyId: company.id,
        companyName: company.name,
        roleCode: membership.roleCode,
        permissions: parseRolePermissions(roleDoc?.permissionsJson),
        isDemo: Boolean(company.isDemo),
      };
      return next();
    }

    // 2. Verify Firebase ID token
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

    const memRows = normalizeDocs<any>(await CompanyMembershipModel.find({ userId: upsertedUser.id }).lean());
    const compIds = memRows.map((m) => m.companyId);
    const comps = normalizeDocs<any>(await CompanyModel.find({ _id: { $in: compIds } }).lean());
    const compMap = new Map(comps.map((c) => [c.id, c]));

    const memberships = memRows
      .map((m) => {
        const comp = compMap.get(m.companyId);
        if (!comp) return null;
        return {
          companyId: m.companyId,
          roleCode: m.roleCode,
          status: m.status,
          companyName: comp.name,
          isDemo: Boolean(comp.isDemo),
        };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));

    let activeMembership = memberships[0];
    const requestedCompanyId = req.headers['x-company-id'] as string;
    if (requestedCompanyId) {
      const matched = memberships.find((m) => m.companyId === requestedCompanyId);
      if (matched) activeMembership = matched;
    }

    if (!activeMembership) {
      const demoCompany = normalizeDoc<any>(await CompanyModel.findOne({ isDemo: true }).lean());
      if (!demoCompany) {
        return res.status(403).json({ error: 'No active company membership found' });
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
      activeMembership = {
        companyId: demoCompany.id,
        roleCode: 'owner',
        status: 'active',
        companyName: demoCompany.name,
        isDemo: Boolean(demoCompany.isDemo),
      };
    }

    const roleDoc = normalizeDoc<any>(await RoleModel.findOne({ code: activeMembership.roleCode }).lean());
    req.authUser = {
      userId: upsertedUser.id,
      uid: upsertedUser.uid,
      email: upsertedUser.email,
      fullName: upsertedUser.fullName,
      companyId: activeMembership.companyId,
      companyName: activeMembership.companyName,
      roleCode: activeMembership.roleCode,
      permissions: parseRolePermissions(roleDoc?.permissionsJson),
      isDemo: activeMembership.isDemo,
    };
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
    if (!hasPermission(req.authUser.permissions, permission)) {
      return res.status(403).json({ error: `Insufficient permissions (${permission} required)` });
    }
    return next();
  };
};

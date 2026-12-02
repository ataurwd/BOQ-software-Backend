import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import {
  CSRF_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  signJwtToken,
  verifyJwtToken,
  verifyCsrfForCookieAuth,
  parseCookieValues,
  hashPassword,
  verifyPassword,
} from './auth.ts';
import { warmCache } from '../lib/cache.ts';
import { hasPermission, isAdminRole } from '../utils/rbac.ts';

test('signJwtToken issues standard verifiable HS256 JWT with expected claims', () => {
  const token = signJwtToken({
    userId: 'user-1',
    uid: 'uid-1',
    email: 'test@company.com',
    fullName: 'Test User',
    companyId: 'comp-1',
    companyName: 'Test Co',
    roleCode: 'owner',
    isDemo: false,
  });

  // Standard 3-segment RFC 7519 JWT
  assert.equal(token.split('.').length, 3);
  const decodedHeader = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'));
  assert.equal(decodedHeader.alg, 'HS256');
  assert.equal(decodedHeader.typ, 'JWT');

  const claims = verifyJwtToken(token);
  assert.ok(claims);
  assert.equal(claims.sub, 'user-1');
  assert.equal(claims.userId, 'user-1');
  assert.equal(claims.companyId, 'comp-1');
  assert.equal(claims.roleCode, 'owner');
});

test('verifyJwtToken rejects tampered, malformed, and expired JWT tokens', () => {
  const token = signJwtToken(
    {
      userId: 'user-2',
      uid: 'uid-2',
      email: 'u2@company.com',
      companyId: 'comp-2',
      roleCode: 'estimator',
      isDemo: true,
    },
    -10
  );
  assert.equal(verifyJwtToken(token), null);
  assert.equal(verifyJwtToken('not.a.jwt'), null);

  const wrongSecretToken = jwt.sign({ sub: 'user-2', companyId: 'comp-2' }, 'wrong-secret', {
    issuer: 'boq-wiz',
    audience: 'boq-wiz-api',
  });
  assert.equal(verifyJwtToken(wrongSecretToken), null);
});

test('hashPassword and verifyPassword use salted scrypt verification', () => {
  const hash = hashPassword('StrongPass#123');
  assert.equal(verifyPassword('StrongPass#123', hash), true);
  assert.equal(verifyPassword('WrongPass', hash), false);
});

test('warmCache deduplicates concurrent loads and invalidates prefixes cleanly', async () => {
  warmCache.clear();
  let calls = 0;
  const loader = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 10));
    return { ok: true };
  };
  const [a, b] = await Promise.all([
    warmCache.getOrSet('authctx:u1:c1', 10000, loader),
    warmCache.getOrSet('authctx:u1:c1', 10000, loader),
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(a, { ok: true });
  assert.deepEqual(b, { ok: true });

  warmCache.invalidatePrefix('authctx:u1:');
  assert.equal(warmCache.get('authctx:u1:c1'), undefined);
});

test('isAdminRole and hasPermission grant full delete/admin override to admin roles', () => {
  assert.equal(isAdminRole('super_admin'), true);
  assert.equal(isAdminRole('owner'), true);
  assert.equal(isAdminRole('md'), true);
  assert.equal(isAdminRole('estimator'), false);
  assert.equal(isAdminRole(undefined), false);

  assert.equal(hasPermission([], 'settings.manage', 'md'), true);
  assert.equal(hasPermission([], 'projects.edit', 'owner'), true);
  assert.equal(hasPermission([], 'users.manage', 'super_admin'), true);
  assert.equal(hasPermission(['boq.view'], 'projects.edit', 'estimator'), false);
  assert.equal(hasPermission(['boq.view'], 'boq.view', 'estimator'), true);
});

test('parseCookieValues and verifyCsrfForCookieAuth handle duplicate shadowed cookies safely', () => {
  const expiredToken = signJwtToken(
    {
      userId: 'user-old',
      uid: 'uid-old',
      email: 'old@company.com',
      companyId: 'comp-1',
      roleCode: 'owner',
      isDemo: true,
    },
    -60
  );
  const validToken = signJwtToken({
    userId: 'user-new',
    uid: 'uid-new',
    email: 'new@company.com',
    companyId: 'comp-1',
    roleCode: 'owner',
    isDemo: true,
  });

  const req: any = {
    method: 'POST',
    headers: {
      origin: 'http://localhost:5173',
      host: 'localhost:5000',
      'x-requested-with': 'BOQWIZ',
      'x-csrf-token': 'fresh-csrf-token',
      cookie: `${SESSION_COOKIE_NAME}=${expiredToken}; ${SESSION_COOKIE_NAME}=${validToken}; ${CSRF_COOKIE_NAME}=stale-csrf-token; ${CSRF_COOKIE_NAME}=fresh-csrf-token`,
    },
  };

  const sessionValues = parseCookieValues(req, SESSION_COOKIE_NAME);
  assert.equal(sessionValues.length, 2);
  assert.equal(verifyJwtToken(sessionValues[0]), null);
  assert.equal(verifyJwtToken(sessionValues[1])?.userId, 'user-new');
  assert.equal(verifyCsrfForCookieAuth(req), true);
});

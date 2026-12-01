import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { isWeakSecret, normalizeOrigin, resolveJwtSecret } from './config/env.ts';
import { buildAllowedOrigins, createApp } from './app.ts';
import {
  CSRF_COOKIE_NAME,
  hashPasswordAsync,
  verifyCsrfForCookieAuth,
  verifyPassword,
  verifyPasswordAsync,
} from './middleware/auth.ts';
import { clearMemoryRateLimits, createRateLimiter } from './middleware/rateLimit.ts';
import {
  decryptSecretAtRest,
  encryptSecretAtRest,
  generateTotpCode,
  generateTotpSecret,
  hashOpaqueToken,
  timingSafeHashEquals,
  verifyTotpCode,
} from './lib/totp.ts';
import { canAssignRole } from './utils/rbac.ts';
import {
  assertIsoDate,
  optionalStringId,
  parseBoundedNumber,
  requireStringId,
  sanitizeHttpUrl,
  sanitizeLogoUrl,
} from './utils/validation.ts';
import {
  isDateInClosedFiscalPeriod,
  validateBalancedJournal,
  validatePaymentAllocation,
} from './utils/accounting.ts';
import {
  evaluateBoqFormula,
  MeasurementValidationError,
  parseFeetInches,
} from './utils/measurement.ts';
import { assertStrongPassword } from './modules/auth/auth.service.ts';

test('CRIT-04: resolveJwtSecret fails closed in production for missing or weak secrets', () => {
  assert.throws(() => resolveJwtSecret('', 'production'), /FATAL/);
  assert.throws(() => resolveJwtSecret('short-secret', 'production'), /FATAL/);
  assert.throws(() => resolveJwtSecret('change-this-to-a-long-random-secret-placeholder', 'production'), /FATAL/);
  assert.equal(isWeakSecret('boq-wiz-dev-secret-12345678901234567890'), true);

  const strongSecret = crypto.randomBytes(48).toString('hex');
  assert.equal(isWeakSecret(strongSecret), false);
  const resolved = resolveJwtSecret(strongSecret, 'production');
  assert.equal(resolved.secret, strongSecret);
  assert.equal(resolved.isEphemeral, false);

  // Dev fallback must be random per process, never deterministic
  const dev1 = resolveJwtSecret('', 'test');
  const dev2 = resolveJwtSecret('', 'test');
  assert.notEqual(dev1.secret, dev2.secret);
});

test('HIGH-01: CORS origin allowlist never accepts arbitrary *.vercel.app origins', () => {
  assert.equal(normalizeOrigin('https://app.example.com/some/path'), 'https://app.example.com');
  assert.equal(normalizeOrigin('javascript:alert(1)'), null);
  assert.equal(normalizeOrigin('null'), null);

  const allowed = buildAllowedOrigins();
  assert.equal(allowed.has('https://evil-attacker.vercel.app'), false);
});

test('HIGH-01: verifyCsrfForCookieAuth enforces custom header, origin, and double-submit CSRF token', () => {
  const token = crypto.randomBytes(32).toString('hex');
  const makeReq = (overrides: Record<string, any> = {}) =>
    ({
      method: 'POST',
      headers: {
        origin: 'http://localhost:5173',
        host: 'localhost:5000',
        'x-requested-with': 'BOQWIZ',
        'x-csrf-token': token,
        cookie: `${CSRF_COOKIE_NAME}=${token}`,
        ...overrides,
      },
    }) as any;

  assert.equal(verifyCsrfForCookieAuth(makeReq()), true);
  // Missing custom header
  assert.equal(verifyCsrfForCookieAuth(makeReq({ 'x-requested-with': '' })), false);
  // Attacker vercel.app origin
  assert.equal(verifyCsrfForCookieAuth(makeReq({ origin: 'https://evil.vercel.app' })), false);
  // Missing or mismatched CSRF token
  assert.equal(verifyCsrfForCookieAuth(makeReq({ 'x-csrf-token': '' })), false);
  assert.equal(verifyCsrfForCookieAuth(makeReq({ 'x-csrf-token': '0'.repeat(64) })), false);
});

test('HIGH-02: ID validators reject NoSQL operator objects and $-prefixed keys', () => {
  assert.throws(() => requireStringId({ $ne: null }, 'sourceVersionId'), /must be a string/);
  assert.throws(() => optionalStringId({ $gt: '' }, 'templateId'), /must be a string/);
  assert.throws(() => requireStringId('$where', 'projectId'), /Invalid projectId/);
  assert.equal(requireStringId('valid-uuid-123', 'projectId'), 'valid-uuid-123');
  assert.equal(optionalStringId(null, 'projectId'), null);
});

test('HIGH-03 & MED-01: URL and Logo validators block XSS schemes and SVG uploads', () => {
  assert.throws(() => sanitizeHttpUrl('javascript:alert(document.cookie)', 'fileUrl'), /http:\/\/ or https:\/\//);
  assert.throws(() => sanitizeHttpUrl('data:text/html,<script>alert(1)</script>', 'fileUrl'), /http:\/\/ or https:\/\//);
  assert.throws(() => sanitizeHttpUrl('vbscript:msgbox(1)', 'fileUrl'), /http:\/\/ or https:\/\//);
  assert.equal(sanitizeHttpUrl('https://drive.google.com/file/d/123/view', 'fileUrl'), 'https://drive.google.com/file/d/123/view');

  // Block SVG data URIs and oversized raster data URIs
  assert.throws(() => sanitizeLogoUrl('data:image/svg+xml;base64,PHN2Zz48c2NyaXB0Lz48L3N2Zz4='), /SVG is not allowed/);
  assert.throws(() => sanitizeLogoUrl(`data:image/png;base64,${'A'.repeat(400_000)}`), /256 KB/);
  assert.equal(
    sanitizeLogoUrl('data:image/png;base64,iVBORw0KGgo='),
    'data:image/png;base64,iVBORw0KGgo='
  );
});

test('HIGH-05: RFC 6238 TOTP verifies codes, prevents replay, and encrypts secrets at rest', () => {
  const secret = generateTotpSecret();
  const nowMs = 1_700_000_000_000;
  const step = Math.floor(nowMs / 1000 / 30);
  const code = generateTotpCode(secret, step);
  assert.match(code, /^\d{6}$/);

  const matchedStep = verifyTotpCode(secret, code, { nowMs, lastUsedStep: 0 });
  assert.equal(matchedStep, step);
  // Replay of same code at same step must be rejected
  assert.equal(verifyTotpCode(secret, code, { nowMs, lastUsedStep: step }), null);
  assert.equal(verifyTotpCode(secret, '000000', { nowMs, lastUsedStep: 0 }), null);

  const enc = encryptSecretAtRest(secret);
  assert.notEqual(enc, secret);
  assert.equal(decryptSecretAtRest(enc), secret);
  assert.equal(decryptSecretAtRest(`${enc}tampered`), null);
  // Flip one hex character inside ciphertext to verify AES-GCM auth tag rejection
  const flipped = enc.slice(0, -1) + (enc.endsWith('0') ? '1' : '0');
  assert.equal(decryptSecretAtRest(flipped), null);
});

test('HIGH-06: RBAC role hierarchy blocks privilege escalation and invalid roles', () => {
  assert.equal(canAssignRole('accounts_manager', 'owner'), false);
  assert.equal(canAssignRole('md', 'owner'), false);
  assert.equal(canAssignRole('owner', 'super_admin'), false);
  assert.equal(canAssignRole('owner', 'unknown_role'), false);
  assert.equal(canAssignRole('owner', 'estimator'), true);
  assert.equal(canAssignRole('owner', 'owner'), true);
  assert.equal(canAssignRole('super_admin', 'super_admin'), true);
});

test('HIGH-08: Financial validators block negative amounts, Infinity, malformed dates, and duplicate allocation bypass', () => {
  assert.throws(() => parseBoundedNumber('Infinity', 'amount', { min: 0.01 }), /finite number/);
  assert.throws(() => parseBoundedNumber(-50, 'vatAmount', { min: 0 }), /between/);
  assert.throws(() => assertIsoDate('not-a-date', 'entryDate'), /YYYY-MM-DD/);
  assert.throws(() => assertIsoDate('2026-02-31', 'entryDate'), /real calendar date/);

  assert.throws(() =>
    isDateInClosedFiscalPeriod('99-invalid', [
      { name: 'FY26', startDate: '2026-01-01', endDate: '2026-12-31', isClosed: true },
    ])
  );

  // Duplicate targetId splitting cannot bypass invoice remaining balance
  const allocCheck = validatePaymentAllocation(2000, 0, [
    { targetId: 'inv:1', remainingBalance: 1000, requestedAmount: 600 },
    { targetId: 'inv:1', remainingBalance: 1000, requestedAmount: 600 },
  ]);
  assert.equal(allocCheck.valid, false);
  assert.match(allocCheck.error || '', /exceeds target remaining balance/i);

  // Malformed numeric strings in journal lines fail cleanly without throwing DecimalError
  const jCheck = validateBalancedJournal([
    { accountId: 'acc-1', debit: 'not-a-number', credit: 0 },
    { accountId: 'acc-2', debit: 0, credit: 100 },
  ]);
  assert.equal(jCheck.valid, false);
});

test('MED-03: Formula and BigInt parsers bound length, nesting depth, and digit counts', () => {
  const deepParens = `${'('.repeat(40)}1${')'.repeat(40)}`;
  assert.throws(() => evaluateBoqFormula(deepParens, {}), MeasurementValidationError);

  const hugeExpr = '1+'.repeat(200) + '1';
  assert.throws(() => evaluateBoqFormula(hugeExpr, {}), MeasurementValidationError);

  assert.throws(() => evaluateBoqFormula('1.2.3 + 4', {}), MeasurementValidationError);
  assert.throws(() => parseFeetInches(`${'9'.repeat(15)}.4`), MeasurementValidationError);
});

test('MED-08 & LOW-03 & CRIT-01: Async scrypt, malformed hash guard, strong password policy, and hashed reset tokens', async () => {
  assert.equal(verifyPassword('any', 'salt:shorthex'), false);
  assert.equal(verifyPassword('any', 'salt:zzzzzz'), false);

  const hash = await hashPasswordAsync('StudioMatra#2026!');
  assert.equal(await verifyPasswordAsync('StudioMatra#2026!', hash), true);
  assert.equal(await verifyPasswordAsync('WrongPassword#123', hash), false);

  assert.throws(() => assertStrongPassword('123456'), /10 and 128/);
  assert.throws(() => assertStrongPassword('password123'), /too common/);
  assert.doesNotThrow(() => assertStrongPassword('StudioMatra#2026!'));

  const resetToken = crypto.randomBytes(32).toString('hex');
  const storedHash = hashOpaqueToken(resetToken);
  assert.equal(timingSafeHashEquals(resetToken, storedHash), true);
  assert.equal(timingSafeHashEquals('wrong-token', storedHash), false);
});

test('HIGH-04: Rate limiter enforces max requests and emits standard RateLimit/Retry-After headers', async () => {
  clearMemoryRateLimits();
  const limiter = createRateLimiter({ bucket: 'unit-test', windowMs: 60_000, max: 2 });

  const runOnce = async () => {
    let statusCode = 200;
    const headers: Record<string, string> = {};
    let nextCalled = false;
    const req: any = { ip: '203.0.113.10', headers: {} };
    const res: any = {
      setHeader: (k: string, v: string) => {
        headers[k.toLowerCase()] = String(v);
      },
      status: (code: number) => {
        statusCode = code;
        return res;
      },
      json: () => res,
    };
    await limiter(req, res, () => {
      nextCalled = true;
    });
    return { statusCode, headers, nextCalled };
  };

  const r1 = await runOnce();
  const r2 = await runOnce();
  const r3 = await runOnce();

  assert.equal(r1.nextCalled, true);
  assert.equal(r2.nextCalled, true);
  assert.equal(r3.nextCalled, false);
  assert.equal(r3.statusCode, 429);
  assert.ok(r3.headers['retry-after']);
  assert.equal(r3.headers['ratelimit-remaining'], '0');
});

test('HIGH-01 & HIGH-11: Express app sets helmet security headers and rejects unauthorized vercel.app CORS', async () => {
  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  try {
    const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(healthRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(healthRes.headers.get('x-powered-by'), null);

    const corsRes = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Origin: 'https://malicious-tenant.vercel.app' },
    });
    assert.equal(corsRes.status, 403);
    assert.equal(corsRes.headers.get('access-control-allow-origin'), null);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

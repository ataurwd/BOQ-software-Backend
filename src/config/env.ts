import 'dotenv/config';
import crypto from 'crypto';

const WEAK_SECRET_PATTERNS = [
  /change[-_ ]?this/i,
  /replace[-_ ]?with/i,
  /your[-_ ]?secret/i,
  /example/i,
  /default/i,
  /dev[-_ ]?only/i,
  /super[-_ ]?secret/i,
  /boq[-_ ]?wiz/i,
  /^(.)\1+$/,
];

export function isWeakSecret(secret: string): boolean {
  const trimmed = secret.trim();
  if (trimmed.length < 32) return true;
  return WEAK_SECRET_PATTERNS.some((re) => re.test(trimmed));
}

export function resolveJwtSecret(
  rawSecret: string,
  nodeEnv: string
): { secret: string; isEphemeral: boolean } {
  const isProd = nodeEnv === 'production';
  const trimmed = rawSecret.trim();

  if (isProd) {
    if (!trimmed) {
      throw new Error(
        '[BOQ WIZ] FATAL: JWT_SECRET (or SESSION_SECRET) must be set in production (minimum 32 random characters).'
      );
    }
    if (isWeakSecret(trimmed)) {
      throw new Error(
        '[BOQ WIZ] FATAL: JWT_SECRET is too short or matches a weak placeholder. Generate at least 32 random bytes (e.g. `openssl rand -hex 64`).'
      );
    }
    return { secret: trimmed, isEphemeral: false };
  }

  if (!trimmed) {
    // Non-deterministic per-process secret for local development / tests
    const ephemeral = crypto.randomBytes(48).toString('hex');
    if (nodeEnv !== 'test') {
      console.warn(
        '[BOQ WIZ] WARNING: JWT_SECRET is not set. Using a random per-process development secret (sessions reset on restart).'
      );
    }
    return { secret: ephemeral, isEphemeral: true };
  }

  if (isWeakSecret(trimmed) && nodeEnv !== 'test') {
    console.warn(
      '[BOQ WIZ] WARNING: Local JWT_SECRET / SESSION_SECRET is weak or matches a placeholder. Rotate it to 64+ random hex chars before deploying.'
    );
  }

  return { secret: trimmed, isEphemeral: false };
}

export function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.origin === 'null') return null;
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

const nodeEnv = process.env.NODE_ENV || 'development';
const isProduction = nodeEnv === 'production';
const rawJwtSecret = process.env.JWT_SECRET?.trim() || process.env.SESSION_SECRET?.trim() || '';
const resolvedSecret = resolveJwtSecret(rawJwtSecret, nodeEnv);

const rawDemoMode = process.env.ENABLE_DEMO_MODE?.trim().toLowerCase();
const enableDemoMode =
  rawDemoMode === 'true' ? true : rawDemoMode === 'false' ? false : !isProduction;

const rawCookieSameSite = (process.env.COOKIE_SAME_SITE?.trim().toLowerCase() || 'lax') as
  | 'lax'
  | 'strict'
  | 'none';
const cookieSameSite: 'lax' | 'strict' | 'none' =
  rawCookieSameSite === 'none' || rawCookieSameSite === 'strict' ? rawCookieSameSite : 'lax';

const rawFrontendUrl = (process.env.FRONTEND_URL || (isProduction ? '' : 'http://localhost:5173')).replace(
  /\/+$/,
  ''
);

const parsedOrigins = [
  rawFrontendUrl,
  ...(process.env.CORS_ORIGINS || '').split(','),
]
  .map((o) => normalizeOrigin(o))
  .filter((o): o is string => Boolean(o));

const accessTtl = Number(process.env.JWT_ACCESS_EXPIRES_IN_SECONDS || 60 * 15);
const refreshTtl = Number(
  process.env.JWT_REFRESH_EXPIRES_IN_SECONDS || process.env.JWT_EXPIRES_IN_SECONDS || 60 * 60 * 24 * 7
);

export const env = {
  port: Number(process.env.PORT || 5000),
  nodeEnv,
  isProduction,
  isTest: nodeEnv === 'test',
  mongodbUri: process.env.MONGODB_URI?.trim() || '',
  jwtSecret: resolvedSecret.secret,
  jwtIssuer: process.env.JWT_ISSUER?.trim() || 'boq-wiz',
  jwtAudience: process.env.JWT_AUDIENCE?.trim() || 'boq-wiz-api',
  jwtAccessExpiresInSeconds: Number.isFinite(accessTtl) && accessTtl >= 60 ? accessTtl : 900,
  jwtRefreshExpiresInSeconds:
    Number.isFinite(refreshTtl) && refreshTtl >= 300 ? refreshTtl : 60 * 60 * 24 * 7,
  // Kept for backward compatibility in helpers/tests (short-lived access TTL)
  jwtExpiresInSeconds: Number.isFinite(accessTtl) && accessTtl >= 60 ? accessTtl : 900,
  frontendUrl: rawFrontendUrl,
  appBaseUrl: (process.env.APP_BASE_URL || rawFrontendUrl || 'http://localhost:5173').replace(/\/+$/, ''),
  corsOrigins: Array.from(new Set(parsedOrigins)),
  cookieSameSite,
  cookieDomain: process.env.COOKIE_DOMAIN?.trim() || '',
  enableDemoMode,
  allowStandaloneMongo: process.env.ALLOW_STANDALONE_MONGO?.trim().toLowerCase() === 'true',
  geminiApiKey: process.env.GEMINI_API_KEY?.trim() || '',
  firebaseProjectId: process.env.FIREBASE_PROJECT_ID?.trim() || '',
  resendApiKey: process.env.RESEND_API_KEY?.trim() || '',
  emailWebhookUrl: process.env.EMAIL_WEBHOOK_URL?.trim() || '',
  emailFrom: process.env.EMAIL_FROM?.trim() || 'BOQ WIZ <no-reply@boqwiz.app>',
  upstashRedisRestUrl: process.env.UPSTASH_REDIS_REST_URL?.trim() || '',
  upstashRedisRestToken: process.env.UPSTASH_REDIS_REST_TOKEN?.trim() || '',
} as const;

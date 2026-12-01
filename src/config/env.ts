import 'dotenv/config';
import crypto from 'crypto';

const rawJwtSecret = process.env.JWT_SECRET?.trim() || process.env.SESSION_SECRET?.trim() || '';

if (!rawJwtSecret && process.env.NODE_ENV === 'production') {
  console.warn(
    '[BOQ WIZ] WARNING: JWT_SECRET / SESSION_SECRET is not set. Set JWT_SECRET in your deployment environment variables.'
  );
}

const DEV_EPHEMERAL_FALLBACK = crypto
  .createHmac('sha256', 'boq-wiz-local-dev-only')
  .update(process.cwd())
  .digest('hex');

export const env = {
  port: Number(process.env.PORT || 5000),
  nodeEnv: process.env.NODE_ENV || 'development',
  isProduction: process.env.NODE_ENV === 'production',
  mongodbUri: process.env.MONGODB_URI?.trim() || '',
  jwtSecret: rawJwtSecret || DEV_EPHEMERAL_FALLBACK,
  jwtIssuer: process.env.JWT_ISSUER?.trim() || 'boq-wiz',
  jwtAudience: process.env.JWT_AUDIENCE?.trim() || 'boq-wiz-api',
  jwtExpiresInSeconds: Number(process.env.JWT_EXPIRES_IN_SECONDS || 60 * 60 * 24 * 7),
  frontendUrl: (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/+$/, ''),
  corsOrigins: (process.env.CORS_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean),
  geminiApiKey: process.env.GEMINI_API_KEY?.trim() || '',
  firebaseProjectId: process.env.FIREBASE_PROJECT_ID?.trim() || '',
} as const;

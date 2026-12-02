import crypto from 'crypto';
import { Request, Response, NextFunction, RequestHandler } from 'express';
import { env } from '../config/env.ts';
import { isMongoConnected } from '../db/connection.ts';
import { RateLimitModel } from '../db/models.ts';

export interface RateLimitOptions {
  bucket: string;
  windowMs: number;
  max: number;
  keyGenerator?: (req: Request) => string;
  message?: string;
}

interface MemoryEntry {
  count: number;
  resetAt: number;
}

const memoryStore = new Map<string, MemoryEntry>();
const MAX_MEMORY_ENTRIES = 5000;

function extractClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim().slice(0, 64);
  }
  return (req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 64);
}

function hashKey(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32);
}

async function incrementUpstash(key: string, windowMs: number): Promise<{ count: number; resetAt: number } | null> {
  if (!env.upstashRedisRestUrl || !env.upstashRedisRestToken) return null;
  try {
    const windowSec = Math.max(1, Math.ceil(windowMs / 1000));
    const base = env.upstashRedisRestUrl.replace(/\/+$/, '');
    const res = await fetch(`${base}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.upstashRedisRestToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([
        ['INCR', key],
        ['EXPIRE', key, windowSec, 'NX'],
        ['PTTL', key],
      ]),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Array<{ result?: number }>;
    const count = Number(data?.[0]?.result || 1);
    const pttl = Number(data?.[2]?.result || windowMs);
    return { count, resetAt: Date.now() + (pttl > 0 ? pttl : windowMs) };
  } catch {
    return null;
  }
}

async function incrementMongo(key: string, windowMs: number): Promise<{ count: number; resetAt: number } | null> {
  if (!isMongoConnected()) return null;
  try {
    const now = Date.now();
    const windowSlot = Math.floor(now / windowMs);
    const resetAt = (windowSlot + 1) * windowMs;
    const docId = `${key}:${windowSlot}`;
    const doc = (await RateLimitModel.findOneAndUpdate(
      { _id: docId },
      {
        $inc: { count: 1 },
        $setOnInsert: { expiresAt: new Date(resetAt + 60_000) },
      },
      { upsert: true, new: true }
    ).lean()) as { count?: number } | null;
    return { count: Number(doc?.count || 1), resetAt };
  } catch {
    return null;
  }
}

function incrementMemory(key: string, windowMs: number): { count: number; resetAt: number } {
  const now = Date.now();
  const existing = memoryStore.get(key);
  if (existing && existing.resetAt > now) {
    existing.count += 1;
    return { count: existing.count, resetAt: existing.resetAt };
  }
  if (memoryStore.size >= MAX_MEMORY_ENTRIES) {
    for (const [k, v] of memoryStore.entries()) {
      if (v.resetAt <= now) memoryStore.delete(k);
    }
    if (memoryStore.size >= MAX_MEMORY_ENTRIES) {
      const oldest = memoryStore.keys().next().value;
      if (oldest) memoryStore.delete(oldest);
    }
  }
  const entry: MemoryEntry = { count: 1, resetAt: now + windowMs };
  memoryStore.set(key, entry);
  return entry;
}

export function clearMemoryRateLimits() {
  memoryStore.clear();
}

export function createRateLimiter(options: RateLimitOptions): RequestHandler {
  const {
    bucket,
    windowMs,
    max,
    keyGenerator = (req) => extractClientIp(req),
    message = 'Too many requests. Please try again later.',
  } = options;

  return async (req: Request, res: Response, next: NextFunction) => {
    const rawIdentifier = keyGenerator(req) || 'anonymous';
    const key = `rl:${bucket}:${hashKey(rawIdentifier)}`;

    let state = await incrementUpstash(key, windowMs);
    if (!state) state = await incrementMongo(key, windowMs);
    if (!state) state = incrementMemory(key, windowMs);

    const remaining = Math.max(0, max - state.count);
    const resetSec = Math.max(1, Math.ceil((state.resetAt - Date.now()) / 1000));

    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(remaining));
    res.setHeader('RateLimit-Reset', String(resetSec));

    if (state.count > max) {
      res.setHeader('Retry-After', String(resetSec));
      return res.status(429).json({ error: message });
    }

    return next();
  };
}

/** Strict limiter for authentication & password recovery endpoints (15 requests / 15 min per IP). */
export const authStrictRateLimit = createRateLimiter({
  bucket: 'auth-strict',
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: 'Too many authentication attempts. Please wait 15 minutes and try again.',
});

/** Dedicated token refresh limiter (60 requests / 15 min per IP) so silent refreshes do not exhaust login attempts. */
export const authRefreshRateLimit = createRateLimiter({
  bucket: 'auth-refresh',
  windowMs: 15 * 60 * 1000,
  max: 60,
  message: 'Too many session refresh attempts. Please wait a moment and try again.',
});

/** Registration & password reset limiter (5 requests / 15 min per IP). */
export const authSensitiveRateLimit = createRateLimiter({
  bucket: 'auth-sensitive',
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: 'Too many account recovery or registration requests. Please wait before retrying.',
});

/** General API mutating rate limiter (120 writes / 1 min per user or IP). */
export const apiWriteRateLimit = createRateLimiter({
  bucket: 'api-write',
  windowMs: 60 * 1000,
  max: 120,
  keyGenerator: (req: any) => (req.authUser?.userId ? `u:${req.authUser.userId}` : extractClientIp(req)),
  message: 'Write rate limit exceeded. Please slow down and try again.',
});

/** General API read rate limiter (300 reads / 1 min per IP). */
export const apiReadRateLimit = createRateLimiter({
  bucket: 'api-read',
  windowMs: 60 * 1000,
  max: 300,
  message: 'API rate limit exceeded. Please slow down and try again.',
});

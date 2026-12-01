import crypto from 'crypto';
import { env } from '../config/env.ts';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < buf.length; i++) {
    value = (value << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) throw new Error('Invalid Base32 character');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** Generates a 160-bit Base32 TOTP secret suitable for Google Authenticator / Authy / 1Password. */
export function generateTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

export function buildOtpAuthUri(email: string, secret: string, issuer = 'BOQ WIZ'): string {
  const label = encodeURIComponent(`${issuer}:${email}`);
  const encIssuer = encodeURIComponent(issuer);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encIssuer}&algorithm=SHA1&digits=6&period=30`;
}

/** Computes a 6-digit RFC 6238 TOTP code for a given 30-second time step. */
export function generateTotpCode(secret: string, timeStep: number): string {
  const key = base32Decode(secret);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(timeStep));
  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

/**
 * Constant-time TOTP verification across [-window, +window] steps with replay prevention (step > lastUsedStep).
 * Returns the matched time step on success, or null on failure.
 */
export function verifyTotpCode(
  secret: string,
  rawCode: string,
  options?: { nowMs?: number; window?: number; lastUsedStep?: number }
): number | null {
  const code = rawCode.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(code)) return null;
  const nowMs = options?.nowMs ?? Date.now();
  const window = options?.window ?? 1;
  const lastUsedStep = options?.lastUsedStep ?? 0;
  const currentStep = Math.floor(nowMs / 1000 / 30);
  const codeBuf = Buffer.from(code, 'utf8');

  for (let delta = -window; delta <= window; delta++) {
    const step = currentStep + delta;
    if (step <= 0 || step <= lastUsedStep) continue;
    const expected = generateTotpCode(secret, step);
    const expBuf = Buffer.from(expected, 'utf8');
    if (codeBuf.length === expBuf.length && crypto.timingSafeEqual(codeBuf, expBuf)) {
      return step;
    }
  }
  return null;
}

function deriveEncryptionKey(): Buffer {
  return crypto.createHash('sha256').update(`boq-wiz:totp-v1:${env.jwtSecret}`).digest();
}

export function encryptSecretAtRest(plaintext: string): string {
  const key = deriveEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

export function decryptSecretAtRest(encoded: string): string | null {
  try {
    const parts = encoded.split(':');
    if (parts.length !== 3) return null;
    const [ivHex, tagHex, dataHex] = parts;
    if (
      !/^[a-f0-9]{24}$/i.test(ivHex) ||
      !/^[a-f0-9]{32}$/i.test(tagHex) ||
      !/^[a-f0-9]+$/i.test(dataHex) ||
      dataHex.length % 2 !== 0
    ) {
      return null;
    }
    const key = deriveEncryptionKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const dec = Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]);
    return dec.toString('utf8');
  } catch {
    return null;
  }
}

export function generateRecoveryCodes(count = 8): { plain: string[]; hashes: string[] } {
  const plain: string[] = [];
  const hashes: string[] = [];
  for (let i = 0; i < count; i++) {
    const raw = crypto.randomBytes(5).toString('hex').toUpperCase();
    const formatted = `${raw.slice(0, 5)}-${raw.slice(5)}`;
    plain.push(formatted);
    hashes.push(hashOpaqueToken(formatted));
  }
  return { plain, hashes };
}

export function hashOpaqueToken(token: string): string {
  return crypto.createHash('sha256').update(token.trim()).digest('hex');
}

export function timingSafeHashEquals(candidatePlain: string, storedHashHex: string): boolean {
  if (!storedHashHex || !/^[a-f0-9]{64}$/i.test(storedHashHex)) return false;
  const candBuf = Buffer.from(hashOpaqueToken(candidatePlain), 'hex');
  const storedBuf = Buffer.from(storedHashHex, 'hex');
  if (candBuf.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(candBuf, storedBuf);
}

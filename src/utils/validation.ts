import { HttpError } from '../middleware/errorHandler.ts';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_LOGO_DATA_URI_RE = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i;
const MAX_LOGO_DATA_URI_CHARS = 360_000; // ~256 KB binary image encoded as base64

/**
 * Ensures an identifier passed from req.body/req.query is strictly a plain non-empty string
 * (rejecting MongoDB operator objects like `{ "$ne": null }`).
 */
export function requireStringId(value: unknown, fieldName: string, maxLen = 128): string {
  if (typeof value !== 'string') {
    throw new HttpError(400, `${fieldName} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || trimmed.startsWith('$')) {
    throw new HttpError(400, `Invalid ${fieldName}`);
  }
  return trimmed;
}

/** Ensures an optional identifier is either null/empty or a plain string (never an object/operator). */
export function optionalStringId(value: unknown, fieldName: string, maxLen = 128): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new HttpError(400, `${fieldName} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLen || trimmed.startsWith('$')) {
    throw new HttpError(400, `Invalid ${fieldName}`);
  }
  return trimmed;
}

/** Coerces a plain text field safely, rejecting objects/arrays to prevent operator injection. */
export function optionalString(value: unknown, fieldName: string, maxLen = 2000, defaultValue = ''): string {
  if (value === undefined || value === null) return defaultValue;
  if (typeof value !== 'string') {
    throw new HttpError(400, `${fieldName} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen) {
    throw new HttpError(400, `${fieldName} exceeds maximum length (${maxLen})`);
  }
  return trimmed;
}

export function requireNonEmptyString(value: unknown, fieldName: string, maxLen = 500): string {
  const s = optionalString(value, fieldName, maxLen, '');
  if (!s) throw new HttpError(400, `${fieldName} is required`);
  return s;
}

/** Validates a strict ISO calendar date string (`YYYY-MM-DD`) and verifies real calendar date. */
export function assertIsoDate(value: unknown, fieldName: string, fallbackToday = false): string {
  if ((value === undefined || value === null || value === '') && fallbackToday) {
    return new Date().toISOString().slice(0, 10);
  }
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value.trim())) {
    throw new HttpError(400, `${fieldName} must be a valid YYYY-MM-DD date`);
  }
  const clean = value.trim();
  const [y, m, d] = clean.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new HttpError(400, `${fieldName} is not a real calendar date`);
  }
  return clean;
}

/** Validates optional ISO calendar date (allows empty string). */
export function optionalIsoDate(value: unknown, fieldName: string): string {
  if (value === undefined || value === null || value === '') return '';
  return assertIsoDate(value, fieldName, false);
}

/** Validates a finite numeric value within bounds (rejects NaN, Infinity, objects, negative when min=0). */
export function parseBoundedNumber(
  value: unknown,
  fieldName: string,
  options: { min?: number; max?: number; defaultValue?: number; allowEmpty?: boolean } = {}
): number {
  const { min = 0, max = 1e12, defaultValue, allowEmpty = false } = options;
  if (value === undefined || value === null || value === '') {
    if (defaultValue !== undefined) return defaultValue;
    if (allowEmpty) return 0;
    throw new HttpError(400, `${fieldName} is required`);
  }
  if (typeof value === 'object' || typeof value === 'boolean') {
    throw new HttpError(400, `${fieldName} must be a valid number`);
  }
  const num = Number(value);
  if (!Number.isFinite(num)) {
    throw new HttpError(400, `${fieldName} must be a finite number`);
  }
  if (num < min || num > max) {
    throw new HttpError(400, `${fieldName} must be between ${min} and ${max}`);
  }
  return num;
}

/** Validates an external document/website URL strictly allowing only http: and https: schemes (blocks javascript:, data:, vbscript:). */
export function sanitizeHttpUrl(value: unknown, fieldName = 'URL', allowEmpty = true): string {
  if (value === undefined || value === null || value === '') {
    if (allowEmpty) return '';
    throw new HttpError(400, `${fieldName} is required`);
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, `${fieldName} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    if (allowEmpty) return '';
    throw new HttpError(400, `${fieldName} is required`);
  }
  if (trimmed.length > 2048) {
    throw new HttpError(400, `${fieldName} is too long`);
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new HttpError(400, `${fieldName} must use http:// or https:// protocol`);
    }
    return parsed.toString();
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, `${fieldName} must be a valid http(s) URL`);
  }
}

/**
 * Validates company logoUrl: allows empty, safe https(s) URL, or base64 raster image Data URI (PNG/JPEG/WebP <= ~256 KB).
 * Explicitly blocks image/svg+xml and executable schemes.
 */
export function sanitizeLogoUrl(value: unknown): string {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') {
    throw new HttpError(400, 'logoUrl must be a string');
  }
  const trimmed = value.trim();
  if (!trimmed) return '';

  if (trimmed.toLowerCase().startsWith('data:')) {
    if (trimmed.length > MAX_LOGO_DATA_URI_CHARS) {
      throw new HttpError(400, 'Logo image exceeds the 256 KB size limit');
    }
    if (!SAFE_LOGO_DATA_URI_RE.test(trimmed)) {
      throw new HttpError(400, 'Logo data URI must be a base64 PNG, JPEG, or WebP image (SVG is not allowed)');
    }
    return trimmed;
  }

  return sanitizeHttpUrl(trimmed, 'logoUrl', true);
}

/** Extracts safe bounded pagination params (`limit`, `skip`) from Express req.query. */
export function parsePagination(
  query: Record<string, unknown>,
  defaults: { defaultLimit?: number; maxLimit?: number } = {}
): { limit: number; skip: number; page: number } {
  const maxLimit = defaults.maxLimit ?? 500;
  const defaultLimit = defaults.defaultLimit ?? 250;
  const rawLimit = Number(query.limit);
  const rawPage = Number(query.page);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), maxLimit) : defaultLimit;
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.min(Math.floor(rawPage), 10000) : 1;
  return { limit, page, skip: (page - 1) * limit };
}

/** Ensures a plain string enum value is in an allowlist. */
export function assertEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fieldName: string,
  defaultValue?: T
): T {
  if ((value === undefined || value === null || value === '') && defaultValue !== undefined) {
    return defaultValue;
  }
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new HttpError(400, `Invalid ${fieldName}. Allowed values: ${allowed.join(', ')}`);
  }
  return value as T;
}

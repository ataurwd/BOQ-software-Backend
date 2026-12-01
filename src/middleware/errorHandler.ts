import { Request, Response, NextFunction, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { env } from '../config/env.ts';

/** Operational HTTP error with explicit status code. */
export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Wraps async route handlers so rejections propagate cleanly to Express error middleware. */
export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function logStructuredError(req: Request, status: number, err: any) {
  const payload: Record<string, unknown> = {
    level: status >= 500 ? 'error' : 'warn',
    timestamp: new Date().toISOString(),
    method: req.method,
    path: req.originalUrl?.split('?')[0] || req.path,
    status,
    errorName: err?.name || 'Error',
    errorCode: err?.code,
    message: typeof err?.message === 'string' ? err.message.slice(0, 300) : 'Unhandled error',
  };
  if (!env.isProduction && typeof err?.stack === 'string') {
    payload.stack = err.stack.split('\n').slice(0, 8).join('\n');
  }
  console.error('[BOQ WIZ]', JSON.stringify(payload));
}

/** Express terminal error handler producing consistent, non-leaking JSON payloads. */
export function errorHandler(err: any, req: Request, res: Response, _next: NextFunction) {
  if (res.headersSent) return;

  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.message });
  }

  if (err instanceof ZodError) {
    const firstIssue = err.issues[0];
    const detail = firstIssue ? `${firstIssue.path.join('.') || 'input'}: ${firstIssue.message}` : 'Invalid request payload';
    return res.status(400).json({ error: detail });
  }

  if (err?.message === 'Not allowed by CORS') {
    return res.status(403).json({ error: 'Origin not allowed by CORS' });
  }

  // Body parser payload size / malformed JSON
  if (err?.type === 'entity.too.large' || err?.status === 413) {
    return res.status(413).json({ error: 'Request payload too large' });
  }
  if (err instanceof SyntaxError && (err as any)?.status === 400) {
    return res.status(400).json({ error: 'Malformed JSON request body' });
  }

  // Decimal.js numeric parsing errors
  if (err?.name === 'DecimalError' || String(err?.message || '').includes('[DecimalError]')) {
    return res.status(400).json({ error: 'Invalid numeric value provided' });
  }

  // Mongoose validation / cast / duplicate key errors
  if (err?.name === 'ValidationError' || err?.name === 'CastError') {
    return res.status(400).json({ error: 'Invalid field format or value' });
  }
  if (err?.code === 11000) {
    return res.status(409).json({ error: 'A duplicate record already exists' });
  }

  const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status >= 500) {
    logStructuredError(req, status, err);
    return res.status(500).json({ error: 'Internal server error' });
  }

  return res.status(status).json({ error: 'Request rejected' });
}

import { Request, Response, NextFunction, RequestHandler } from 'express';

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

/** Express terminal error handler producing consistent JSON payloads. */
export function errorHandler(err: any, _req: Request, res: Response, _next: NextFunction) {
  if (res.headersSent) return;

  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.message });
  }

  if (err?.message === 'Not allowed by CORS') {
    return res.status(403).json({ error: 'Origin not allowed by CORS' });
  }

  const status = typeof err?.status === 'number' ? err.status : 500;
  const message = status < 500 ? err?.message || 'Request rejected' : 'Internal server error';
  if (status >= 500) {
    console.error('[BOQ WIZ] Unhandled error:', err);
  }
  return res.status(status).json({ error: message });
}

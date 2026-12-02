import express, { Request, Response } from 'express';
import cors from 'cors';
import compression from 'compression';
import helmet from 'helmet';
import { env, normalizeOrigin } from './config/env.ts';
import { connectMongoDB, isMongoConnected } from './db/connection.ts';
import { buildApiRouter } from './modules/index.ts';
import { errorHandler } from './middleware/errorHandler.ts';
import { apiReadRateLimit, apiWriteRateLimit } from './middleware/rateLimit.ts';

export function buildAllowedOrigins(): Set<string> {
  const origins = [...env.corsOrigins];
  if (!env.isProduction) {
    origins.push(
      'http://localhost:5173',
      'http://localhost:3000',
      'http://127.0.0.1:5173',
      'http://127.0.0.1:3000'
    );
  }
  const normalized = origins
    .map((o) => normalizeOrigin(o))
    .filter((o): o is string => Boolean(o));
  return new Set(normalized);
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  const allowedOrigins = buildAllowedOrigins();

  app.use(
    helmet({
      contentSecurityPolicy: false, // JSON API; SPA enforces CSP at frontend host
      crossOriginEmbedderPolicy: false,
      crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      frameguard: { action: 'deny' },
      noSniff: true,
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      hsts: env.isProduction
        ? { maxAge: 31536000, includeSubDomains: true, preload: false }
        : false,
    })
  );

  app.use(compression({ threshold: 512 }));

  app.use((_req, res, next) => {
    res.setHeader('Vary', 'Origin, Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site');
    next();
  });

  app.use(
    cors({
      origin: (origin, callback) => {
        // Non-browser / same-origin requests without Origin header are handled by auth/CSRF layers
        if (!origin) return callback(null, true);
        const normalized = normalizeOrigin(origin);
        if (normalized && allowedOrigins.has(normalized)) {
          return callback(null, true);
        }
        return callback(new Error('Not allowed by CORS'));
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'X-Company-Id',
        'X-Requested-With',
        'X-CSRF-Token',
        'Idempotency-Key',
      ],
      maxAge: 600,
    })
  );

  app.use(express.json({ limit: '512kb' }));

  // Attach execution latency via Server-Timing header (omitted on /auth endpoints in production to prevent timing side-channels)
  app.use((req, res, next) => {
    const isAuthPath = req.path.startsWith('/api/auth') || req.path.startsWith('/api/v1/auth');
    if (env.isProduction && isAuthPath) {
      return next();
    }
    const startNs = process.hrtime.bigint();
    const originalWriteHead = res.writeHead.bind(res);
    (res as any).writeHead = (...args: any[]) => {
      if (!res.headersSent) {
        const durMs = Number(process.hrtime.bigint() - startNs) / 1e6;
        res.setHeader('Server-Timing', `app;dur=${durMs.toFixed(2)}`);
      }
      return originalWriteHead.apply(res, args as any);
    };
    next();
  });

  const healthHandler = async (_req: Request, res: Response) => {
    if (process.env.VERCEL && !isMongoConnected() && env.mongodbUri) {
      await connectMongoDB().catch(() => {});
    }
    res.json({
      status: 'ok',
      database: isMongoConnected() ? 'connected' : 'disconnected',
      timezone: 'Asia/Dhaka',
      version: '2.0.0',
    });
  };

  app.get('/', healthHandler);
  app.get('/api/health', healthHandler);
  app.get('/api/v1/health', healthHandler);
  app.get('/robots.txt', (_req: Request, res: Response) => {
    res.type('text/plain').send('User-agent: *\nDisallow: /\n');
  });

  const ensureDbMiddleware: express.RequestHandler = async (_req, res, next) => {
    if (!isMongoConnected()) {
      const ok = await connectMongoDB();
      if (!ok) {
        return res.status(503).json({
          error: 'Database service unavailable.',
        });
      }
    }
    return next();
  };

  // Global baseline API rate limiting (auth routes add stricter dedicated limiters)
  app.use(['/api', '/api/v1'], (req, res, next) => {
    if (req.method === 'OPTIONS' || req.path === '/health') return next();
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      return apiWriteRateLimit(req, res, next);
    }
    return apiReadRateLimit(req, res, next);
  });

  const apiRouter = buildApiRouter(ensureDbMiddleware);
  app.use('/api', apiRouter);
  app.use('/api/v1', apiRouter);

  app.use(errorHandler);
  return app;
}

const app = createApp();

export default app;

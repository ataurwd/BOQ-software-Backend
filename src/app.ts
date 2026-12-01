import express, { Request, Response } from 'express';
import cors from 'cors';
import compression from 'compression';
import { env } from './config/env.ts';
import { connectMongoDB, isMongoConnected } from './db/connection.ts';
import { buildApiRouter } from './modules/index.ts';
import { errorHandler } from './middleware/errorHandler.ts';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  const allowedOrigins = new Set(
    [
      env.frontendUrl,
      ...env.corsOrigins,
      'http://localhost:5173',
      'http://localhost:3000',
      'http://127.0.0.1:5173',
    ].map((o) => o.replace(/\/+$/, ''))
  );

  app.use(compression({ threshold: 512 }));

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        const normalized = origin.replace(/\/+$/, '');
        if (
          allowedOrigins.has(normalized) ||
          normalized.endsWith('.vercel.app') ||
          !env.isProduction
        ) {
          callback(null, true);
        } else {
          callback(new Error('Not allowed by CORS'));
        }
      },
      credentials: true,
    })
  );

  app.use(express.json({ limit: '4mb' }));

  // Attach real execution latency via standard Server-Timing header before writeHead
  app.use((_req, res, next) => {
    const startNs = process.hrtime.bigint();
    const originalWriteHead = res.writeHead.bind(res);
    (res as any).writeHead = (...args: any[]) => {
      if (!res.headersSent) {
        const durMs = Number(process.hrtime.bigint() - startNs) / 1e6;
        res.setHeader('Server-Timing', `app;dur=${durMs.toFixed(2)}`);
      }
      return originalWriteHead(...args);
    };
    next();
  });

  const healthHandler = (_req: Request, res: Response) => {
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

  const ensureDbMiddleware: express.RequestHandler = async (_req, res, next) => {
    if (!isMongoConnected()) {
      const ok = await connectMongoDB();
      if (!ok) {
        return res.status(503).json({
          error: 'MongoDB is not connected. Set MONGODB_URI in environment variables.',
        });
      }
    }
    return next();
  };

  const apiRouter = buildApiRouter(ensureDbMiddleware);
  app.use('/api', apiRouter);
  app.use('/api/v1', apiRouter);

  app.use(errorHandler);
  return app;
}

const app = createApp();
export default app;

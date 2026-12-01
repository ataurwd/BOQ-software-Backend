import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { connectMongoDB, isMongoConnected } from './db/connection.ts';
import { authRouter } from './routes/authRoutes.ts';
import { boqRouter } from './routes/boqRoutes.ts';
import { financeRouter } from './routes/financeRoutes.ts';

const app = express();
const PORT = Number(process.env.PORT || 5000);

const allowedOrigins = new Set(
  [
    process.env.FRONTEND_URL || 'http://localhost:5173',
    'http://localhost:5173',
    'http://localhost:3000',
    'http://127.0.0.1:5173',
  ].map((o) => o.replace(/\/+$/, ''))
);

app.set('trust proxy', 1);
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.has(origin.replace(/\/+$/, '')) || process.env.NODE_ENV !== 'production') {
        callback(null, true);
      } else {
        callback(new Error('Not allowed by CORS'));
      }
    },
    credentials: true,
  })
);
app.use(express.json({ limit: '4mb' }));

// Health check
app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    database: isMongoConnected() ? 'connected' : 'disconnected',
    timezone: 'Asia/Dhaka',
    version: '2.0.0',
  });
});
app.get('/api/v1/health', (_req, res) => {
  res.json({
    status: 'ok',
    database: isMongoConnected() ? 'connected' : 'disconnected',
    timezone: 'Asia/Dhaka',
    version: '2.0.0',
  });
});

// Ensure MongoDB connection before handling API requests
const ensureDbMiddleware: express.RequestHandler = async (_req, res, next) => {
  if (!isMongoConnected()) {
    const ok = await connectMongoDB();
    if (!ok) {
      return res.status(503).json({
        error: 'MongoDB is not connected. Set MONGODB_URI in backend/.env and restart the backend.',
      });
    }
  }
  return next();
};

app.use('/api/auth', ensureDbMiddleware, authRouter);
app.use('/api/v1/auth', ensureDbMiddleware, authRouter);
app.use('/api', ensureDbMiddleware, boqRouter);
app.use('/api/v1', ensureDbMiddleware, boqRouter);
app.use('/api', ensureDbMiddleware, financeRouter);
app.use('/api/v1', ensureDbMiddleware, financeRouter);

async function startServer() {
  await connectMongoDB();
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`BOQ WIZ backend API listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();

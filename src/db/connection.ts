import mongoose, { ClientSession } from 'mongoose';
import { env } from '../config/env.ts';
import { HttpError } from '../middleware/errorHandler.ts';

// Defense-in-depth against NoSQL query operator injection ($ne, $gt, $where, etc.)
mongoose.set('sanitizeFilter', true);
mongoose.set('strictQuery', true);

interface GlobalMongoCache {
  connectedPromise: Promise<boolean> | null;
  listenersAttached: boolean;
  standaloneWarned: boolean;
}

const globalForMongo = globalThis as typeof globalThis & {
  __boqWizMongoCache?: GlobalMongoCache;
};

const mongoCache: GlobalMongoCache =
  globalForMongo.__boqWizMongoCache ||
  (globalForMongo.__boqWizMongoCache = {
    connectedPromise: null,
    listenersAttached: false,
    standaloneWarned: false,
  });

export function isMongoConnected(): boolean {
  return mongoose.connection.readyState === 1;
}

/**
 * Connects Mongoose using a global cached promise and tuned pool limits
 * so warm serverless invocations reuse existing connections with zero handshake overhead.
 */
export async function connectMongoDB(): Promise<boolean> {
  if (isMongoConnected()) return true;
  if (mongoCache.connectedPromise) return mongoCache.connectedPromise;

  if (!env.mongodbUri) {
    console.warn(
      '[BOQ WIZ] MONGODB_URI is not set. Set MONGODB_URI in backend/.env or Vercel environment variables.'
    );
    return false;
  }

  if (!mongoCache.listenersAttached) {
    mongoCache.listenersAttached = true;
    mongoose.connection.on('disconnected', () => {
      mongoCache.connectedPromise = null;
    });
    mongoose.connection.on('error', () => {
      mongoCache.connectedPromise = null;
    });
  }

  mongoCache.connectedPromise = (async () => {
    try {
      await mongoose.connect(env.mongodbUri, {
        maxPoolSize: 10,
        minPoolSize: 1,
        maxIdleTimeMS: 60000,
        serverSelectionTimeoutMS: 5000,
        connectTimeoutMS: 5000,
        socketTimeoutMS: 30000,
        family: 4,
        autoIndex: !env.isProduction,
      });
      console.log(`[BOQ WIZ] MongoDB connected (${mongoose.connection.name || 'default'})`);
      return true;
    } catch (error: any) {
      console.error('[BOQ WIZ] MongoDB connection failed:', error?.message || 'unknown error');
      mongoCache.connectedPromise = null;
      return false;
    }
  })();

  return mongoCache.connectedPromise;
}

export async function disconnectMongoDB(): Promise<void> {
  mongoCache.connectedPromise = null;
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
}

export function sessionOpt(session?: ClientSession): { session?: ClientSession } {
  return session ? { session } : {};
}

function supportsTransactions(): boolean {
  try {
    const client = mongoose.connection.getClient() as any;
    const topoType = client?.topology?.description?.type;
    return topoType === 'ReplicaSetWithPrimary' || topoType === 'Sharded' || topoType === 'LoadBalanced';
  } catch {
    return false;
  }
}

/**
 * Runs a unit of work inside a MongoDB transaction when connected to a Replica Set / Atlas / Sharded cluster.
 * In production, fails closed if the database does not support ACID transactions (unless ALLOW_STANDALONE_MONGO=true).
 */
export async function runInTransaction<T>(fn: (session?: ClientSession) => Promise<T>): Promise<T> {
  if (!supportsTransactions()) {
    if (env.isProduction && !env.allowStandaloneMongo) {
      throw new HttpError(
        503,
        'ACID database transactions require a MongoDB Replica Set (e.g. MongoDB Atlas) in production.'
      );
    }
    if (!mongoCache.standaloneWarned && !env.isTest) {
      mongoCache.standaloneWarned = true;
      console.warn('[BOQ WIZ] Running without MongoDB transactions (standalone dev topology).');
    }
    return fn(undefined);
  }

  const session = await mongoose.startSession();
  try {
    let result!: T;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result;
  } catch (err: any) {
    const msg = String(err?.message || '');
    if (msg.includes('Transaction numbers are only allowed on a replica set member') || err?.code === 20) {
      if (env.isProduction && !env.allowStandaloneMongo) {
        throw new HttpError(
          503,
          'ACID database transactions require a MongoDB Replica Set in production.'
        );
      }
      return fn(undefined);
    }
    throw err;
  } finally {
    await session.endSession();
  }
}

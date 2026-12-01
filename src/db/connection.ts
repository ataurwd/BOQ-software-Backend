import 'dotenv/config';
import mongoose, { ClientSession } from 'mongoose';

let connectionPromise: Promise<boolean> | null = null;

export function isMongoConnected(): boolean {
  return mongoose.connection.readyState === 1;
}

export async function connectMongoDB(): Promise<boolean> {
  if (isMongoConnected()) return true;
  if (connectionPromise) return connectionPromise;

  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) {
    console.warn(
      '[BOQ WIZ] MONGODB_URI is not set in backend/.env. Server started without a database connection — set MONGODB_URI to connect MongoDB.'
    );
    return false;
  }

  connectionPromise = (async () => {
    try {
      await mongoose.connect(uri, {
        serverSelectionTimeoutMS: 10000,
      });
      console.log(`[BOQ WIZ] MongoDB connected (${mongoose.connection.name || 'default'})`);
      return true;
    } catch (error) {
      console.error('[BOQ WIZ] MongoDB connection failed:', error);
      connectionPromise = null;
      return false;
    }
  })();

  return connectionPromise;
}

export async function disconnectMongoDB(): Promise<void> {
  connectionPromise = null;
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
 * Runs a unit of work inside a MongoDB transaction when connected to a Replica Set / Atlas / Sharded cluster,
 * and falls back gracefully to direct execution on standalone single-node MongoDB instances.
 */
export async function runInTransaction<T>(fn: (session?: ClientSession) => Promise<T>): Promise<T> {
  if (!supportsTransactions()) {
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
      return fn(undefined);
    }
    throw err;
  } finally {
    await session.endSession();
  }
}

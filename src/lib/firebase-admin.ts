import fs from 'fs';
import path from 'path';
import type { Auth } from 'firebase-admin/auth';
import { env } from '../config/env.ts';

function resolveFirebaseProjectId(): string | undefined {
  if (env.firebaseProjectId) {
    return env.firebaseProjectId;
  }
  // Only fall back to local firebase-applet-config.json in non-production environments
  if (!env.isProduction) {
    const candidates = [
      path.resolve(import.meta.dirname, '../../firebase-applet-config.json'),
      path.resolve(import.meta.dirname, '../../../firebase-applet-config.json'),
      path.resolve(process.cwd(), 'firebase-applet-config.json'),
    ];
    for (const filePath of candidates) {
      if (fs.existsSync(filePath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { projectId?: string };
          if (parsed.projectId) return parsed.projectId;
        } catch {
          // Ignore malformed optional config
        }
      }
    }
  }
  return undefined;
}

const resolvedProjectId = resolveFirebaseProjectId();
export const isFirebaseAdminConfigured = Boolean(resolvedProjectId);

let cachedAdminAuthPromise: Promise<Auth> | null = null;

/**
 * Lazily initializes Firebase Admin Auth only when Firebase sign-in is actually invoked,
 * keeping serverless cold starts fast and avoiding eager loading of firebase-admin.
 */
export function getFirebaseAdminAuth(): Promise<Auth> {
  if (!cachedAdminAuthPromise) {
    cachedAdminAuthPromise = (async () => {
      const [{ initializeApp, getApps }, { getAuth }] = await Promise.all([
        import('firebase-admin/app'),
        import('firebase-admin/auth'),
      ]);
      if (!getApps().length) {
        initializeApp(resolvedProjectId ? { projectId: resolvedProjectId } : undefined);
      }
      return getAuth();
    })().catch((err) => {
      cachedAdminAuthPromise = null;
      throw err;
    });
  }
  return cachedAdminAuthPromise;
}

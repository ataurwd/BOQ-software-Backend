interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

/**
 * Bounded in-memory TTL cache for warm Node/Serverless isolates.
 * Supports request-coalescing on cache misses to avoid thundering-herd DB hits.
 */
class WarmTtlCache {
  private readonly store = new Map<string, CacheEntry<unknown>>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly maxEntries = 1000;

  get<T>(key: string): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  set<T>(key: string, value: T, ttlMs: number): T {
    if (this.store.size >= this.maxEntries && !this.store.has(key)) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey) this.store.delete(oldestKey);
    }
    this.store.set(key, { value, expiresAt: Date.now() + ttlMs });
    return value;
  }

  async getOrSet<T>(key: string, ttlMs: number, loader: () => Promise<T>): Promise<T> {
    const cached = this.get<T>(key);
    if (cached !== undefined) return cached;

    const pending = this.inflight.get(key) as Promise<T> | undefined;
    if (pending) return pending;

    const task = loader()
      .then((val) => {
        this.set(key, val, ttlMs);
        return val;
      })
      .finally(() => {
        this.inflight.delete(key);
      });

    this.inflight.set(key, task);
    return task;
  }

  invalidate(key: string): void {
    this.store.delete(key);
  }

  invalidatePrefix(prefix: string): void {
    for (const k of this.store.keys()) {
      if (k.startsWith(prefix)) {
        this.store.delete(k);
      }
    }
  }

  clear(): void {
    this.store.clear();
  }
}

export const warmCache = new WarmTtlCache();

export const CacheKeys = {
  role: (code: string) => `role:${code}`,
  allRoles: () => 'roles:all',
  lookups: () => 'lookups:project_catalog',
  demoMeta: () => 'auth:demo_meta',
  authContext: (userId: string, companyId: string) => `authctx:${userId}:${companyId}`,
  companyDataPrefix: (companyId: string) => `comp:${companyId}:`,
  settings: (companyId: string) => `comp:${companyId}:settings`,
  categories: (companyId: string) => `comp:${companyId}:categories`,
  expenseCategories: (companyId: string) => `comp:${companyId}:exp_categories`,
};

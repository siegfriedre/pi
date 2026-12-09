import type { Principal } from './types.ts';
import type { AuthCache } from './storage/types.ts';

/**
 * Lightweight per-instance in-memory auth cache (short TTL 30-60s) and per-minute rate limiter.
 * Zero disk state, zero Redis dependency; each Pod independently validates and caches `id_token`.
 */
export class LocalAuthCache implements AuthCache {
  private authEntries = new Map<string, { value: Omit<Principal, 'idToken' | 'spaceId'>; expiresAt: number }>();
  private rateCounters = new Map<string, { windowStart: number; count: number }>();

  async getAuth(tokenHash: string): Promise<Omit<Principal, 'idToken' | 'spaceId'> | undefined> {
    const hit = this.authEntries.get(tokenHash);
    if (!hit) return undefined;
    if (hit.expiresAt <= Date.now()) {
      this.authEntries.delete(tokenHash);
      return undefined;
    }
    return structuredClone(hit.value);
  }

  async setAuth(tokenHash: string, principal: Omit<Principal, 'idToken' | 'spaceId'>, ttlMs: number): Promise<void> {
    if (this.authEntries.size > 5000) {
      const nowMs = Date.now();
      for (const [k, v] of this.authEntries) if (v.expiresAt <= nowMs) this.authEntries.delete(k);
    }
    this.authEntries.set(tokenHash, { value: structuredClone(principal), expiresAt: Date.now() + ttlMs });
  }

  async deleteAuth(tokenHash: string): Promise<void> {
    this.authEntries.delete(tokenHash);
  }

  async checkRateLimit(key: string, maxPerMinute: number): Promise<boolean> {
    const nowMs = Date.now();
    const entry = this.rateCounters.get(key);
    if (!entry || nowMs - entry.windowStart > 60000) {
      this.rateCounters.set(key, { windowStart: nowMs, count: 1 });
      if (this.rateCounters.size > 10000) {
        for (const [k, q] of this.rateCounters) if (nowMs - q.windowStart > 60000) this.rateCounters.delete(k);
      }
      return true;
    }
    return ++entry.count <= maxPerMinute;
  }
}

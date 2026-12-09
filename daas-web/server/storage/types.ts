import type { Principal } from '../types.ts';

export interface AuthCache {
  getAuth(tokenHash: string): Promise<Omit<Principal, 'idToken' | 'spaceId'> | undefined>;
  setAuth(tokenHash: string, principal: Omit<Principal, 'idToken' | 'spaceId'>, ttlMs: number): Promise<void>;
  deleteAuth(tokenHash: string): Promise<void>;
  checkRateLimit(key: string, maxPerMinute: number): Promise<boolean>;
}

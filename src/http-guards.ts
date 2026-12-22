// Per-caller safeguards for stateless multi-tenant HTTP mode.
//
// Security invariants:
// 1. Raw Bearer tokens are NEVER stored in maps or logs; all per-caller state
//    is keyed by an instance-salted HMAC-SHA256 digest of the token.
// 2. Distinct callers never share a GameyeClient, API token, rate-limit bucket,
//    or SessionLimiter instance.
// 3. All in-memory maps have strict upper bounds and TTL eviction so random
//    token or IP floods cannot exhaust server memory.

import { createHmac, randomBytes } from "node:crypto";
import type { SessionLimits } from "./env.js";
import { SessionLimiter } from "./limits.js";

const WINDOW_MS = 60_000;
const LIMITER_IDLE_TTL_MS = 24 * 3_600_000;
const DEFAULT_MAX_CALLERS = 2_048;
const DEFAULT_MAX_RATE_BUCKETS = 10_000;

interface RateBucket {
  count: number;
  resetAt: number;
}

interface LimiterEntry {
  limiter: SessionLimiter;
  lastUsedAt: number;
}

export interface HttpSafeguardsOptions {
  limits: SessionLimits;
  /** Maximum HTTP requests per minute per caller key; 0 disables rate limiting. */
  rateLimitRpm: number;
  /** Maximum distinct per-token SessionLimiter entries kept in memory. */
  maxCallers?: number;
  /** Maximum distinct rate-limit buckets kept in memory. */
  maxRateBuckets?: number;
  now?: () => number;
}

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSec?: number;
}

export class HttpSafeguards {
  private readonly secret: Buffer;
  private readonly limits: SessionLimits;
  private readonly rateLimitRpm: number;
  private readonly maxCallers: number;
  private readonly maxRateBuckets: number;
  private readonly now: () => number;
  private readonly rateBuckets = new Map<string, RateBucket>();
  private readonly sessionLimiters = new Map<string, LimiterEntry>();

  constructor(options: HttpSafeguardsOptions) {
    this.secret = randomBytes(32);
    this.limits = options.limits;
    this.rateLimitRpm = options.rateLimitRpm;
    this.maxCallers = options.maxCallers ?? DEFAULT_MAX_CALLERS;
    this.maxRateBuckets = options.maxRateBuckets ?? DEFAULT_MAX_RATE_BUCKETS;
    this.now = options.now ?? Date.now;
  }

  /** Salted, irreversible per-instance key for a Bearer token. */
  tokenKey(token: string): string {
    return createHmac("sha256", this.secret).update(token).digest("hex");
  }

  /** Fixed-window per-caller HTTP rate limit check. */
  checkRateLimit(bucketKey: string): RateLimitDecision {
    if (this.rateLimitRpm <= 0) return { allowed: true };
    const now = this.now();
    const existing = this.rateBuckets.get(bucketKey);

    if (existing && existing.resetAt > now) {
      if (existing.count >= this.rateLimitRpm) {
        return {
          allowed: false,
          retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
        };
      }
      existing.count++;
      // Refresh insertion order for LRU eviction.
      this.rateBuckets.delete(bucketKey);
      this.rateBuckets.set(bucketKey, existing);
      return { allowed: true };
    }

    if (existing) this.rateBuckets.delete(bucketKey);
    this.pruneRateBuckets(now);
    this.rateBuckets.set(bucketKey, { count: 1, resetAt: now + WINDOW_MS });
    return { allowed: true };
  }

  /**
   * Return the isolated SessionLimiter for this Bearer token.
   * The limiter holds NO GameyeClient and NO token; callers pass the per-request
   * client to `limiter.reserve(ttlMs, client)` on each launch.
   */
  limiterForToken(token: string): SessionLimiter {
    const key = this.tokenKey(token);
    const now = this.now();
    const existing = this.sessionLimiters.get(key);
    if (existing && now - existing.lastUsedAt < LIMITER_IDLE_TTL_MS) {
      existing.lastUsedAt = now;
      this.sessionLimiters.delete(key);
      this.sessionLimiters.set(key, existing);
      return existing.limiter;
    }

    if (existing) this.sessionLimiters.delete(key);
    this.pruneLimiters(now);
    const limiter = new SessionLimiter(this.limits, undefined, this.now);
    this.sessionLimiters.set(key, { limiter, lastUsedAt: now });
    return limiter;
  }

  private pruneRateBuckets(now: number): void {
    if (this.rateBuckets.size < this.maxRateBuckets) return;
    for (const [k, b] of this.rateBuckets) {
      if (b.resetAt <= now) this.rateBuckets.delete(k);
    }
    while (this.rateBuckets.size >= this.maxRateBuckets) {
      const oldest = this.rateBuckets.keys().next().value;
      if (oldest === undefined) break;
      this.rateBuckets.delete(oldest);
    }
  }

  private pruneLimiters(now: number): void {
    if (this.sessionLimiters.size < this.maxCallers) return;
    for (const [k, entry] of this.sessionLimiters) {
      if (now - entry.lastUsedAt >= LIMITER_IDLE_TTL_MS) {
        this.sessionLimiters.delete(k);
      }
    }
    while (this.sessionLimiters.size >= this.maxCallers) {
      const oldest = this.sessionLimiters.keys().next().value;
      if (oldest === undefined) break;
      this.sessionLimiters.delete(oldest);
    }
  }
}

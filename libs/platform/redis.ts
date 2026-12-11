// Redis-backed entry point (`@lib/platform/redis`): the client, the revocation store and the rate limiter. Kept off the main
// barrel so apps that never touch Redis (search, pricing, outbox-relay) do not bundle ioredis.
export { RedisModule, REDIS_CLIENT } from './src/redis/redis.module';
export { RedisTokenRevocationStore } from './src/auth/redis-token-revocation.store';
export { TokenRevocationModule } from './src/auth/token-revocation.module';
export { clientKey } from './src/rate-limit/client-key';
export { RateLimiter } from './src/rate-limit/rate-limiter';
export type { RateLimitDecision } from './src/rate-limit/rate-limiter';
export { RateLimit, RateLimitGuard, RATE_LIMIT_KEY } from './src/rate-limit/rate-limit.guard';
export type { RateLimitPolicy } from './src/rate-limit/rate-limit.guard';
export { RateLimitModule } from './src/rate-limit/rate-limit.module';

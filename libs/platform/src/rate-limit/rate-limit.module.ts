import { Module } from '@nestjs/common';

import { RateLimitGuard } from './rate-limit.guard';
import { RateLimiter } from './rate-limiter';
import { RedisModule } from '../redis/redis.module';

@Module({ imports: [RedisModule], providers: [RateLimiter, RateLimitGuard], exports: [RateLimiter, RateLimitGuard] })
export class RateLimitModule {}

import { Global, Module } from '@nestjs/common';

import { TOKEN_REVOCATION_STORE, TOKEN_REVOKER } from '@lib/shared';

import { RedisTokenRevocationStore } from './redis-token-revocation.store';
import { RedisModule } from '../redis/redis.module';

/** Global: the JwtAuthGuard in the composition root reads TOKEN_REVOCATION_STORE, domains write through TOKEN_REVOKER. */
@Global()
@Module({
  imports: [RedisModule],
  providers: [
    RedisTokenRevocationStore,
    { provide: TOKEN_REVOCATION_STORE, useExisting: RedisTokenRevocationStore },
    { provide: TOKEN_REVOKER, useExisting: RedisTokenRevocationStore },
  ],
  exports: [TOKEN_REVOCATION_STORE, TOKEN_REVOKER],
})
export class TokenRevocationModule {}

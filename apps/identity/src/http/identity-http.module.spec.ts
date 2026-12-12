import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';

import { OBJECT_STORAGE, SELLER_CLAIMS_READER } from '@lib/contracts';
import { REDIS_CLIENT } from '@lib/platform/redis';
import { TOKEN_REVOCATION_STORE, TOKEN_REVOKER } from '@lib/shared';

import { AuthService } from './auth/auth.service';
import { IdentityHttpModule } from './identity-http.module';
import { IDENTITY_OPTIONS, type IdentityOptions } from '../config/identity.options';

@Global()
@Module({
  providers: [
    { provide: DataSource, useValue: { query: jest.fn() } },
    { provide: TOKEN_REVOKER, useValue: { revokeBefore: jest.fn() } },
    { provide: REDIS_CLIENT, useValue: { defineCommand: jest.fn(), disconnect: jest.fn() } },
    { provide: TOKEN_REVOCATION_STORE, useValue: { getRevokeBefore: jest.fn() } },
  ],
  exports: [DataSource, TOKEN_REVOKER, REDIS_CLIENT, TOKEN_REVOCATION_STORE],
})
class FakeInfraModule {}

@Module({ providers: [{ provide: SELLER_CLAIMS_READER, useValue: {} }, { provide: OBJECT_STORAGE, useValue: {} }], exports: [SELLER_CLAIMS_READER, OBJECT_STORAGE] })
class FakeSellerModule {}

const compile = (env: Record<string, unknown>): Promise<ReturnType<typeof Test.createTestingModule> extends { compile(): Promise<infer M> } ? M : never> =>
  Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => env] }), FakeInfraModule, IdentityHttpModule.register({ providers: [FakeSellerModule] })],
  }).compile();

describe('IdentityHttpModule', () => {
  it('should compile with the seller port supplied by the composition root, TTLs defaulting to 15 min and 7 days', async () => {
    const moduleRef = await compile({ JWT_SECRET: 'module-spec-secret-'.padEnd(40, '0') });

    expect(moduleRef.get(AuthService)).toBeInstanceOf(AuthService);
    expect(moduleRef.get<IdentityOptions>(IDENTITY_OPTIONS)).toMatchObject({ accessTtlSeconds: 900, refreshTtlSeconds: 604800, hashConcurrency: 2, hashQueueLimit: 32, loginGlobalPerMinute: 600 });
    await moduleRef.close();
  });

  it('should take the TTLs from the environment', async () => {
    const moduleRef = await compile({ JWT_SECRET: 'module-spec-secret-'.padEnd(40, '0'), JWT_ACCESS_TTL_SECONDS: 60, JWT_REFRESH_TTL_SECONDS: 120, AUTH_HASH_CONCURRENCY: 4, ALLOWED_ORIGINS: 'http://a.test, http://b.test' });

    expect(moduleRef.get<IdentityOptions>(IDENTITY_OPTIONS)).toMatchObject({ accessTtlSeconds: 60, refreshTtlSeconds: 120, hashConcurrency: 4, allowedOrigins: ['http://a.test', 'http://b.test'] });
    await moduleRef.close();
  });

  it('should refuse to boot with a JWT_SECRET under 32 bytes', async () => {
    await expect(compile({ JWT_SECRET: 'too-short' })).rejects.toThrow('JWT_SECRET must be at least 32 bytes');
  });
});

import { Module, type DynamicModule, type MiddlewareConsumer, type NestModule, type Type } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { MetricsModule, PlatformModule } from '@lib/platform';
import { RateLimitModule } from '@lib/platform/redis';
import { parseAllowedOrigins } from '@lib/shared';

import { AddressController } from './address/address.controller';
import { AddressService } from './address/address.service';
import { AuthController } from './auth/auth.controller';
import { AuthService } from './auth/auth.service';
import { CookieOriginGuard } from './auth/cookie-origin.guard';
import { LoginThrottle } from './auth/login-throttle';
import { noStore } from './auth/no-store.middleware';
import { OAuthStore } from './auth/oauth-store';
import { createPassportStrategy } from './auth/oauth-strategies';
import { OAuthService, type OAuthStrategyFactory } from './auth/oauth.service';
import { PasswordRecoveryService } from './auth/password-recovery.service';
import { PasswordService } from './auth/password.service';
import { RegistrationService } from './auth/registration.service';
import { RevocationBumper } from './auth/revocation-bumper';
import { TokenService } from './auth/token.service';
import { LogoUploadInterceptor } from './profile/logo-upload.interceptor';
import { ProfileController } from './profile/profile.controller';
import { ProfileService } from './profile/profile.service';
import { IDENTITY_CLOCK, IDENTITY_OPTIONS, OAUTH_CONFIG, OAUTH_STRATEGY_FACTORY, type IdentityOptions } from '../config/identity.options';
import { buildOAuthConfig } from '../config/oauth-config';
import { IDENTITY_REPOSITORY } from '../domain/repositories/identity.repository.interface';
import { PROFILE_REPOSITORY } from '../domain/repositories/profile.repository.interface';
import { IdentityTypeOrmRepository } from '../persistence/identity.typeorm-repository';
import { ProfileTypeOrmRepository } from '../persistence/profile.typeorm-repository';

/**
 * The only thing `apps/api` imports from identity. Needs a global `DataSource`, and the global TOKEN_REVOKER of
 * libs/shared (TokenRevocationModule). It owns the `identity` schema and reads nothing else: the seller standing that
 * goes into the access token arrives through SELLER_CLAIMS_READER, and the business logo goes through OBJECT_STORAGE, both supplied by
 * the composition root (OBJECT_STORAGE from MinioModule):
 * `IdentityHttpModule.register({ providers: [...] })`.
 */
@Module({})
export class IdentityHttpModule implements NestModule {
  /** Tokens and Set-Cookie travel on /auth, and /profile carries PII and presigned URLs: none of it may be cached (auth-jwt-design 6). */
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(noStore).forRoutes(AuthController, ProfileController, AddressController);
  }

  /**
   * `oauthStrategyFactory` exists so an integration test can drive the real Passport strategies with their two network calls
   * replaced; production never passes it.
   */
  static register(options: { providers: Array<Type<unknown> | DynamicModule>; oauthStrategyFactory?: OAuthStrategyFactory }): DynamicModule {
    return {
      module: IdentityHttpModule,
      imports: [RateLimitModule, MetricsModule, PlatformModule, ...options.providers],
      controllers: [AuthController, ProfileController, AddressController],
      providers: [
        { provide: IDENTITY_REPOSITORY, useClass: IdentityTypeOrmRepository },
        { provide: PROFILE_REPOSITORY, useClass: ProfileTypeOrmRepository },
        {
          provide: IDENTITY_OPTIONS,
          inject: [ConfigService],
          useFactory: (config: ConfigService): IdentityOptions => ({
            accessTtlSeconds: config.get<number>('JWT_ACCESS_TTL_SECONDS') ?? 900,
            refreshTtlSeconds: config.get<number>('JWT_REFRESH_TTL_SECONDS') ?? 604800,
            hashConcurrency: config.get<number>('AUTH_HASH_CONCURRENCY') ?? 2,
            hashQueueLimit: config.get<number>('AUTH_HASH_QUEUE_LIMIT') ?? 32,
            loginGlobalPerMinute: config.get<number>('AUTH_LOGIN_GLOBAL_PER_MINUTE') ?? 600,
            revocationRetryDelayMs: 50,
            allowedOrigins: parseAllowedOrigins(config.get<string>('ALLOWED_ORIGINS') ?? ''),
            registerHashConcurrency: config.get<number>('AUTH_REGISTER_HASH_CONCURRENCY') ?? 1,
            registerHashQueueLimit: config.get<number>('AUTH_REGISTER_HASH_QUEUE_LIMIT') ?? 8,
            registerGlobalPerMinute: config.get<number>('AUTH_REGISTER_GLOBAL_PER_MINUTE') ?? 120,
            oauthMaxInflight: config.get<number>('OAUTH_MAX_INFLIGHT') ?? 50,
            recoveryHashConcurrency: config.get<number>('AUTH_RECOVERY_HASH_CONCURRENCY') ?? 1,
            recoveryHashQueueLimit: config.get<number>('AUTH_RECOVERY_HASH_QUEUE_LIMIT') ?? 8,
            forgotGlobalPerMinute: config.get<number>('AUTH_FORGOT_GLOBAL_PER_MINUTE') ?? 300,
            forgotMinResponseMs: config.get<number>('AUTH_FORGOT_MIN_RESPONSE_MS') ?? 250,
            secureCookies: config.get<string>('NODE_ENV') === 'production' || (config.get<string>('NODE_ENV') !== 'development' && config.get<string>('NODE_ENV') !== 'test'),
          }),
        },
        { provide: IDENTITY_CLOCK, useValue: (): Date => new Date() },
        { provide: OAUTH_CONFIG, inject: [ConfigService], useFactory: buildOAuthConfig },
        { provide: OAUTH_STRATEGY_FACTORY, useValue: options.oauthStrategyFactory ?? createPassportStrategy },
        OAuthStore,
        OAuthService,
        RegistrationService,
        PasswordRecoveryService,
        CookieOriginGuard,
        LoginThrottle,
        RevocationBumper,
        PasswordService,
        TokenService,
        AuthService,
        ProfileService,
        AddressService,
        LogoUploadInterceptor,
      ],
    };
  }
}

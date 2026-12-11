import { Body, Controller, HttpCode, Inject, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiForbiddenResponse, ApiNoContentResponse, ApiOkResponse, ApiOperation, ApiTooManyRequestsResponse, ApiUnauthorizedResponse } from '@nestjs/swagger';
import type { Request, Response } from 'express';

import { RateLimit } from '@lib/platform/redis';
import { ApiModuleTag, CurrentUser, ErrorEnvelopeDto, SkipJwtAuth, UnauthorizedError } from '@lib/shared';

import { AuthService, type DeviceMetadata, type IssuedSession } from './auth.service';
import { CookieOriginGuard } from './cookie-origin.guard';
import { clearRefreshCookieOptions, readCookie, REFRESH_COOKIE_NAME, refreshCookieOptions } from './cookies';
import { AuthSessionDto, LoginDto, LogoutAllResponseDto } from './dto/auth.dto';
import { DEFAULT_RATE_LIMIT, IDENTITY_OPTIONS, LOGIN_RATE_LIMIT, type IdentityOptions } from '../../config/identity.options';

const deviceOf = (req: Request): DeviceMetadata => ({ userAgent: req.get('user-agent') ?? '', ip: req.ip ?? '' });

/** api-design/auth.md: login, refresh, logout, logout-all. The first two are PUBLIC; the last two need a JWT (the global guard). */
@ApiModuleTag('Auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    @Inject(IDENTITY_OPTIONS) private readonly options: IdentityOptions,
  ) {}

  private setSession(res: Response, session: IssuedSession): AuthSessionDto {
    res.cookie(REFRESH_COOKIE_NAME, session.refreshToken, refreshCookieOptions(this.options.refreshTtlSeconds));
    return session.body;
  }

  @Post('login')
  @HttpCode(200)
  @SkipJwtAuth()
  @RateLimit(LOGIN_RATE_LIMIT)
  @ApiOperation({
    summary: 'Log in with email and password',
    description:
      'PUBLIC. 10 attempts per IP per 15 minutes. Returns { accessToken, user } at the top level (ADR-0001) and sets the refreshToken HttpOnly cookie; the refresh token is never in the body. ' +
      '401 for an unknown email and for a wrong password alike. 403 ACCOUNT_SUSPENDED for a suspended or banned account, 403 PORTAL_MISMATCH when the account does not hold the portal role.',
  })
  @ApiBody({ type: LoginDto })
  @ApiOkResponse({ type: AuthSessionDto, description: 'Sets Set-Cookie: refreshToken=...; HttpOnly; Secure; SameSite=Strict; Path=/api/v1/auth; Max-Age=604800' })
  @ApiUnauthorizedResponse({ type: ErrorEnvelopeDto, description: 'Invalid credentials' })
  @ApiForbiddenResponse({ type: ErrorEnvelopeDto, description: 'Account suspended, or the account cannot sign in from this portal' })
  @ApiTooManyRequestsResponse({ type: ErrorEnvelopeDto })
  async login(@Body() dto: LoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<AuthSessionDto> {
    return this.setSession(res, await this.auth.login(dto, deviceOf(req)));
  }

  @Post('refresh')
  @HttpCode(200)
  @SkipJwtAuth()
  @UseGuards(CookieOriginGuard)
  @RateLimit(DEFAULT_RATE_LIMIT)
  @ApiOperation({
    summary: 'Rotate the refresh token',
    description:
      'PUBLIC; the refresh token is read from the refreshToken HttpOnly cookie, never from a body. A request that carries an Origin header outside ALLOWED_ORIGINS is 403. The presented token is revoked and replaced. ' +
      'Presenting an already-rotated token is treated as theft: every session of the user is revoked and in-flight access tokens stop passing the guard.',
  })
  @ApiOkResponse({ type: AuthSessionDto, description: 'Sets a new refreshToken cookie that replaces the old one' })
  @ApiUnauthorizedResponse({ type: ErrorEnvelopeDto, description: 'Token missing, unknown, expired or revoked' })
  @ApiForbiddenResponse({ type: ErrorEnvelopeDto, description: 'Origin not allowed' })
  @ApiTooManyRequestsResponse({ type: ErrorEnvelopeDto })
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<AuthSessionDto> {
    try {
      return this.setSession(res, await this.auth.refresh(readCookie(req.headers.cookie, REFRESH_COOKIE_NAME), deviceOf(req)));
    } catch (error) {
      // A cookie the server has judged dead is dead weight: drop it so the client stops sending it. A 503/5xx says nothing
      // about the token, so the cookie stays and the client can retry.
      if (error instanceof UnauthorizedError) {
        res.clearCookie(REFRESH_COOKIE_NAME, clearRefreshCookieOptions);
      }
      throw error;
    }
  }

  @Post('logout')
  @HttpCode(204)
  @SkipJwtAuth()
  @UseGuards(CookieOriginGuard)
  @RateLimit(DEFAULT_RATE_LIMIT)
  @ApiOperation({
    summary: 'Log out this session',
    description:
      'PUBLIC: authenticated by the refreshToken cookie, not by the access token, so it still works when the access token has expired. ' +
      'Revokes the session that cookie names and clears it. Idempotent: no cookie, or an unknown or already-revoked one, is still 204. An Origin header outside ALLOWED_ORIGINS is 403.',
  })
  @ApiNoContentResponse({ description: 'Clears the refreshToken cookie' })
  @ApiForbiddenResponse({ type: ErrorEnvelopeDto, description: 'Origin not allowed' })
  @ApiTooManyRequestsResponse({ type: ErrorEnvelopeDto })
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    await this.auth.logout(readCookie(req.headers.cookie, REFRESH_COOKIE_NAME));
    res.clearCookie(REFRESH_COOKIE_NAME, clearRefreshCookieOptions);
  }

  @Post('logout-all')
  @HttpCode(200)
  @RateLimit(DEFAULT_RATE_LIMIT)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Log out every session',
    description: 'JWT. Revokes every refresh session of the caller, the current one included, and revokes the access tokens already issued (auth:revoke_before).',
  })
  @ApiOkResponse({ type: LogoutAllResponseDto })
  @ApiUnauthorizedResponse({ type: ErrorEnvelopeDto })
  async logoutAll(@CurrentUser('sub') userId: string, @Res({ passthrough: true }) res: Response): Promise<LogoutAllResponseDto> {
    const result = await this.auth.logoutAll(userId);
    res.clearCookie(REFRESH_COOKIE_NAME, clearRefreshCookieOptions);
    return { data: result };
  }
}

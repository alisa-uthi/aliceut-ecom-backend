import { Body, Controller, Get, HttpCode, Inject, Patch, Post, Req, Res, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiFoundResponse,
  ApiNoContentResponse,
  ApiAcceptedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';

import { RateLimit } from '@lib/platform/redis';
import { ApiModuleTag, CurrentUser, ErrorEnvelopeDto, SkipJwtAuth, UnauthorizedError } from '@lib/shared';

import { AuthService, type DeviceMetadata, type IssuedSession } from './auth.service';
import { CookieOriginGuard } from './cookie-origin.guard';
import { clearOauthStateCookieOptions, clearRefreshCookieOptions, oauthStateCookieOptions, readCookie, REFRESH_COOKIE_NAME, refreshCookieOptions } from './cookies';
import { AuthSessionDto, ChangePasswordDto, ForgotPasswordDto, LoginDto, LogoutAllResponseDto, MessageResponseDto, OAuthExchangeDto, RegisterDto, ResetPasswordDto, VerifyEmailDto } from './dto/auth.dto';
import { OAuthService, type OAuthRedirect } from './oauth.service';
import { CHANGE_PASSWORD_MESSAGE, FORGOT_PASSWORD_MESSAGE, PasswordRecoveryService, RESET_PASSWORD_MESSAGE } from './password-recovery.service';
import { RegistrationService } from './registration.service';
import {
  CHANGE_PASSWORD_IP_RATE_LIMIT,
  DEFAULT_RATE_LIMIT,
  FORGOT_IP_RATE_LIMIT,
  IDENTITY_OPTIONS,
  LOGIN_RATE_LIMIT,
  OAUTH_CALLBACK_RATE_LIMIT,
  OAUTH_EXCHANGE_RATE_LIMIT,
  OAUTH_INITIATE_RATE_LIMIT,
  REGISTER_RATE_LIMIT,
  RESEND_IP_RATE_LIMIT,
  RESET_IP_RATE_LIMIT,
  VERIFY_EMAIL_RATE_LIMIT,
  type IdentityOptions,
} from '../../config/identity.options';
import { oauthStateCookieName, type OAuthProvider } from '../../domain/oauth';

const deviceOf = (req: Request): DeviceMetadata => ({ userAgent: req.get('user-agent') ?? '', ip: req.ip ?? '' });

/** api-design/auth.md: login, refresh, logout, logout-all. The first two are PUBLIC; the last two need a JWT (the global guard). */
@ApiModuleTag('Auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly registration: RegistrationService,
    private readonly oauth: OAuthService,
    private readonly recovery: PasswordRecoveryService,
    @Inject(IDENTITY_OPTIONS) private readonly options: IdentityOptions,
  ) {}

  private setSession(res: Response, session: IssuedSession): AuthSessionDto {
    res.cookie(REFRESH_COOKIE_NAME, session.refreshToken, refreshCookieOptions(this.options.refreshTtlSeconds));
    return session.body;
  }

  @Post('register')
  @HttpCode(201)
  @SkipJwtAuth()
  @RateLimit(REGISTER_RATE_LIMIT)
  @ApiOperation({
    summary: 'Register a buyer account and open a session',
    description:
      'PUBLIC. 5 attempts per IP per 15 minutes. Password: 8-128 characters with at least one letter and one number. Creates the BUYER account (email unverified), a single-use verification token and a session in one transaction, ' +
      'and queues the verification email through the outbox (never sent inline). Returns { accessToken, user } at the top level (ADR-0001) and sets the refreshToken HttpOnly cookie. 409 when the email is already registered.',
  })
  @ApiBody({ type: RegisterDto })
  @ApiCreatedResponse({ type: AuthSessionDto, description: 'Sets Set-Cookie: refreshToken=...; HttpOnly; Secure; SameSite=Strict; Path=/api/v1/auth; Max-Age=604800' })
  @ApiBadRequestResponse({ type: ErrorEnvelopeDto, description: 'Validation failed' })
  @ApiConflictResponse({ type: ErrorEnvelopeDto, description: 'Email already registered' })
  @ApiTooManyRequestsResponse({ type: ErrorEnvelopeDto })
  async register(@Body() dto: RegisterDto, @Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<AuthSessionDto> {
    return this.setSession(res, await this.registration.register(dto, deviceOf(req)));
  }

  @Post('verify-email')
  @HttpCode(200)
  @SkipJwtAuth()
  @RateLimit(VERIFY_EMAIL_RATE_LIMIT)
  @ApiOperation({ summary: 'Verify an email address', description: 'PUBLIC. Consumes the single-use, 24 hour token. 400 for an unknown, expired or already-used token (one answer), 409 when the account is already verified.' })
  @ApiBody({ type: VerifyEmailDto })
  @ApiOkResponse({ type: MessageResponseDto })
  @ApiBadRequestResponse({ type: ErrorEnvelopeDto, description: 'Invalid or expired token' })
  @ApiConflictResponse({ type: ErrorEnvelopeDto, description: 'Email already verified' })
  @ApiTooManyRequestsResponse({ type: ErrorEnvelopeDto })
  async verifyEmail(@Body() dto: VerifyEmailDto): Promise<MessageResponseDto> {
    await this.registration.verifyEmail(dto.token);
    return { data: { message: 'Email verified' } };
  }

  @Post('resend-verification')
  @HttpCode(202)
  @RateLimit(RESEND_IP_RATE_LIMIT)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Re-send the verification email',
    description:
      'JWT. 3 per hour per authenticated user. Takes no body. The previous token stops working. The email is queued through the outbox; the variant follows the account (BUYER when it holds BUYER, otherwise SELLER, ADR-0015).',
  })
  @ApiAcceptedResponse({ type: MessageResponseDto })
  @ApiUnauthorizedResponse({ type: ErrorEnvelopeDto })
  @ApiConflictResponse({ type: ErrorEnvelopeDto, description: 'Email already verified' })
  @ApiTooManyRequestsResponse({ type: ErrorEnvelopeDto })
  async resendVerification(@CurrentUser('sub') userId: string): Promise<MessageResponseDto> {
    await this.registration.resendVerification(userId);
    return { data: { message: 'Verification email queued' } };
  }

  @Post('forgot-password')
  @HttpCode(202)
  @SkipJwtAuth()
  @RateLimit(FORGOT_IP_RATE_LIMIT)
  @ApiOperation({
    summary: 'Request a password reset link',
    description:
      'PUBLIC. 10 per IP per hour, 3 per hour per address and a global ceiling, all spent for known and unknown addresses alike. portal is BUYER or SELLER (ADMIN is refused). ' +
      'The response is identical, in body and in time, whether the address is unregistered, lacks the portal role, has no usable account or is eligible; only an eligible ACTIVE account gets a token and an outbox row (the email is sent by the notification consumer, never here). ' +
      'The previous token for the same user and portal stops working.',
  })
  @ApiBody({ type: ForgotPasswordDto })
  @ApiAcceptedResponse({ type: MessageResponseDto })
  @ApiBadRequestResponse({ type: ErrorEnvelopeDto, description: 'Validation failed' })
  @ApiTooManyRequestsResponse({ type: ErrorEnvelopeDto })
  async forgotPassword(@Body() dto: ForgotPasswordDto): Promise<MessageResponseDto> {
    await this.recovery.forgotPassword(dto);
    return { data: { message: FORGOT_PASSWORD_MESSAGE } };
  }

  @Post('reset-password')
  @HttpCode(200)
  @SkipJwtAuth()
  @RateLimit(RESET_IP_RATE_LIMIT)
  @ApiOperation({
    summary: 'Reset the password with an emailed token',
    description:
      'PUBLIC. 5 attempts per token per hour (and 20 per IP per hour). Consumes the single-use, 60 minute token minted for the same portal; an unknown, expired, already-used or wrong-portal token is one 400 "Invalid or expired token". ' +
      'Password: 8-128 characters with at least one letter and one number. Also serves the OAuth-only "set password" case. Revokes every session and every access token already issued; issues no session. Queues auth.password_changed through the outbox.',
  })
  @ApiBody({ type: ResetPasswordDto })
  @ApiOkResponse({ type: MessageResponseDto })
  @ApiBadRequestResponse({ type: ErrorEnvelopeDto, description: 'Invalid or expired token, or the password fails the policy' })
  @ApiTooManyRequestsResponse({ type: ErrorEnvelopeDto })
  async resetPassword(@Body() dto: ResetPasswordDto): Promise<MessageResponseDto> {
    await this.recovery.resetPassword(dto);
    return { data: { message: RESET_PASSWORD_MESSAGE } };
  }

  @Patch('change-password')
  @HttpCode(200)
  @UseGuards(CookieOriginGuard)
  @RateLimit(CHANGE_PASSWORD_IP_RATE_LIMIT)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Change the password while signed in',
    description:
      'JWT plus the refreshToken cookie (it names the session to keep). 10 attempts per user per 15 minutes, the current password included. Revokes every other session and every access token issued before now (the caller refreshes to get a new one). An Origin header outside ALLOWED_ORIGINS is 403. Queues auth.password_changed through the outbox.',
  })
  @ApiBody({ type: ChangePasswordDto })
  @ApiOkResponse({ type: MessageResponseDto })
  @ApiBadRequestResponse({ type: ErrorEnvelopeDto, description: 'Validation failed' })
  @ApiUnauthorizedResponse({ type: ErrorEnvelopeDto, description: 'Current password wrong, or the refresh cookie is missing or no longer active' })
  @ApiForbiddenResponse({ type: ErrorEnvelopeDto, description: 'Origin not allowed' })
  @ApiTooManyRequestsResponse({ type: ErrorEnvelopeDto })
  async changePassword(@CurrentUser('sub') userId: string, @Body() dto: ChangePasswordDto, @Req() req: Request): Promise<MessageResponseDto> {
    await this.recovery.changePassword(userId, dto, readCookie(req.headers.cookie, REFRESH_COOKIE_NAME));
    return { data: { message: CHANGE_PASSWORD_MESSAGE } };
  }

  /**
   * The OAuth 302s carry a one-time code or a state in their URL, so the response must not be cached, and the next navigation
   * (the buyer app, or the provider) must not receive this URL as a Referer.
   */
  private redirect(res: Response, provider: OAuthProvider, path: string, result: OAuthRedirect, clearState: boolean): void {
    const secure = this.options.secureCookies;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (result.setStateCookie !== undefined) {
      res.cookie(result.setStateCookie.name, result.setStateCookie.value, oauthStateCookieOptions(result.setStateCookie.path, result.setStateCookie.maxAgeSeconds, secure));
    }
    if (clearState) {
      res.clearCookie(oauthStateCookieName(provider, secure), clearOauthStateCookieOptions(path, secure));
    }
    res.redirect(302, result.location);
  }

  @Get('google')
  @SkipJwtAuth()
  @RateLimit(OAUTH_INITIATE_RATE_LIMIT)
  @ApiOperation({ summary: 'Start Google sign-in (buyer only)', description: 'PUBLIC. 20 per IP per minute. Requires ?code_challenge=<base64url SHA-256 of a verifier the SPA keeps> (43 characters); without it, or when Google is not configured, 302 to the buyer app with ?error=oauth_error. 302 to the Google consent screen with a signed, single-use state bound to this browser by a cookie.' })
  @ApiFoundResponse({ description: 'Redirect to Google, or to the buyer app with ?error=oauth_error when Google is not configured' })
  @ApiTooManyRequestsResponse({ type: ErrorEnvelopeDto })
  async google(@Req() req: Request, @Res() res: Response): Promise<void> {
    this.redirect(res, 'GOOGLE', this.oauth.callbackPath('GOOGLE'), await this.oauth.begin('GOOGLE', req), false);
  }

  @Get('google/callback')
  @SkipJwtAuth()
  @RateLimit(OAUTH_CALLBACK_RATE_LIMIT)
  @ApiOperation({
    summary: 'Google sign-in callback',
    description:
      'PUBLIC. Validates the state, links or creates the buyer account and 302s to ${BUYER_APP_URL}/auth/callback?code=<one-time code> (60 seconds, single use), or ?error=oauth_state_invalid | oauth_error | oauth_email_missing | oauth_account_exists. No token is ever in the URL.',
  })
  @ApiFoundResponse({ description: 'Redirect to the buyer app' })
  async googleCallback(@Req() req: Request, @Res() res: Response): Promise<void> {
    this.redirect(res, 'GOOGLE', this.oauth.callbackPath('GOOGLE'), await this.oauth.complete('GOOGLE', req, readCookie(req.headers.cookie, oauthStateCookieName('GOOGLE', this.options.secureCookies))), true);
  }

  @Get('facebook')
  @SkipJwtAuth()
  @RateLimit(OAUTH_INITIATE_RATE_LIMIT)
  @ApiOperation({ summary: 'Start Facebook sign-in (buyer only)', description: 'PUBLIC. 20 per IP per minute. Same flow and the same required ?code_challenge as Google.' })
  @ApiFoundResponse({ description: 'Redirect to Facebook, or to the buyer app with ?error=oauth_error when Facebook is not configured' })
  @ApiTooManyRequestsResponse({ type: ErrorEnvelopeDto })
  async facebook(@Req() req: Request, @Res() res: Response): Promise<void> {
    this.redirect(res, 'FACEBOOK', this.oauth.callbackPath('FACEBOOK'), await this.oauth.begin('FACEBOOK', req), false);
  }

  @Get('facebook/callback')
  @SkipJwtAuth()
  @RateLimit(OAUTH_CALLBACK_RATE_LIMIT)
  @ApiOperation({
    summary: 'Facebook sign-in callback',
    description: 'PUBLIC. Same one-time-code flow as Google. A Facebook profile without an email redirects with ?error=oauth_email_missing and creates nothing.',
  })
  @ApiFoundResponse({ description: 'Redirect to the buyer app' })
  async facebookCallback(@Req() req: Request, @Res() res: Response): Promise<void> {
    this.redirect(res, 'FACEBOOK', this.oauth.callbackPath('FACEBOOK'), await this.oauth.complete('FACEBOOK', req, readCookie(req.headers.cookie, oauthStateCookieName('FACEBOOK', this.options.secureCookies))), true);
  }

  @Post('oauth/exchange')
  @HttpCode(200)
  @SkipJwtAuth()
  @UseGuards(CookieOriginGuard)
  @RateLimit(OAUTH_EXCHANGE_RATE_LIMIT)
  @ApiOperation({
    summary: 'Exchange the one-time OAuth code for a session',
    description:
      'PUBLIC, from an allowed origin (an Origin header outside ALLOWED_ORIGINS is 403). Requires the code_verifier whose SHA-256 the SPA sent as code_challenge when it started the flow. The code is single use and lives 60 seconds; it is spent (GETDEL) before the verifier is checked, so a wrong verifier burns the code. 401 for an unknown, expired, already-used or wrongly-bound code (one answer). ' +
      'Returns { accessToken, user } at the top level and sets the refreshToken HttpOnly cookie.',
  })
  @ApiBody({ type: OAuthExchangeDto })
  @ApiOkResponse({ type: AuthSessionDto, description: 'Sets Set-Cookie: refreshToken=...; HttpOnly; Secure; SameSite=Strict; Path=/api/v1/auth; Max-Age=604800' })
  @ApiBadRequestResponse({ type: ErrorEnvelopeDto })
  @ApiUnauthorizedResponse({ type: ErrorEnvelopeDto, description: 'Invalid or expired authorization code' })
  @ApiForbiddenResponse({ type: ErrorEnvelopeDto, description: 'Origin not allowed' })
  @ApiTooManyRequestsResponse({ type: ErrorEnvelopeDto })
  async exchange(@Body() dto: OAuthExchangeDto, @Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<AuthSessionDto> {
    res.setHeader('Referrer-Policy', 'no-referrer');
    return this.setSession(res, await this.auth.exchangeOauthCode(dto.code, dto.codeVerifier, deviceOf(req)));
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

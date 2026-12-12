import { Body, Controller, Get, HttpCode, Patch, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';

import { RateLimit } from '@lib/platform/redis';
import { ApiModuleTag, CurrentUser, ErrorEnvelopeDto } from '@lib/shared';

import { LogoResponseDto, LogoUploadDto, ProfileResponseDto, UpdateProfileDto } from './dto/profile.dto';
import { LogoUploadInterceptor } from './logo-upload.interceptor';
import { ProfileService } from './profile.service';
import { LOGO_IP_RATE_LIMIT, PROFILE_RATE_LIMIT } from '../../config/identity.options';

/**
 * api-design/profile.md own profile. Any valid access token (JWT, no role): the profile owner is the token `sub`, no route takes a
 * user id, and `email`, roles, accountType, emailVerified, status and the password hash are not writable here.
 */
@ApiModuleTag('Profile')
@Controller('profile/me')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ type: ErrorEnvelopeDto, description: 'Missing, invalid or expired access token' })
@ApiTooManyRequestsResponse({ type: ErrorEnvelopeDto })
export class ProfileController {
  constructor(private readonly profile: ProfileService) {}

  @Get()
  @RateLimit(PROFILE_RATE_LIMIT)
  @ApiOperation({
    summary: 'Get the own profile',
    description:
      'JWT. `businessName` and `businessLogoUrl` are non-null only for accountType B2B; the logo URL is presigned (1 hour) for MINIO_PUBLIC_ENDPOINT on every read, from the stored object key. ' +
      'accountType is branding only: no pricing, cart or invoicing behaviour differs between B2C and B2B (FR-P-06d).',
  })
  @ApiOkResponse({ type: ProfileResponseDto })
  async getProfile(@CurrentUser('sub') userId: string): Promise<ProfileResponseDto> {
    return { data: await this.profile.getProfile(userId) };
  }

  @Patch()
  @RateLimit(PROFILE_RATE_LIMIT)
  @ApiOperation({
    summary: 'Update the own profile',
    description:
      'JWT. fullName (2-80), preferredCurrency (USD, THB, JPY, SGD or null for Auto) and businessName (max 120, B2B only). Any other property, email included, is a 400. Email change is out of V1 scope.',
  })
  @ApiOkResponse({ type: ProfileResponseDto })
  @ApiBadRequestResponse({ type: ErrorEnvelopeDto, description: 'Validation failed, or an unknown property' })
  @ApiUnprocessableEntityResponse({ type: ErrorEnvelopeDto, description: 'Business field on a non-B2B account' })
  async updateProfile(@CurrentUser('sub') userId: string, @Body() dto: UpdateProfileDto): Promise<ProfileResponseDto> {
    return { data: await this.profile.updateProfile(userId, dto) };
  }

  @Post('logo')
  @HttpCode(200)
  @RateLimit(LOGO_IP_RATE_LIMIT)
  @UseInterceptors(LogoUploadInterceptor)
  @ApiConsumes('multipart/form-data')
  @ApiBody({ type: LogoUploadDto })
  @ApiOperation({
    summary: 'Upload the business logo',
    description:
      'JWT, B2B accounts only (422 otherwise). multipart/form-data with one file field `logo`: JPEG, PNG or WebP, at most 2 MB. The type is read from the file bytes (the declared Content-Type must agree), ' +
      'an image over 800 x 800 px is resized down, and the stored file is a re-encoded copy. The server names the object (`logos/{userId}/{uuid}.{ext}`); only that key is saved. The previous logo is deleted afterwards. ' +
      '10 uploads per user per hour.',
  })
  @ApiOkResponse({ description: 'The new presigned logo URL (1 hour)', type: LogoResponseDto })
  @ApiBadRequestResponse({ type: ErrorEnvelopeDto, description: 'Missing file, wrong type, spoofed type, unreadable image, or over 2 MB' })
  @ApiUnprocessableEntityResponse({ type: ErrorEnvelopeDto, description: 'Not a B2B account' })
  @ApiServiceUnavailableResponse({ type: ErrorEnvelopeDto, description: 'Object storage unavailable, or too many images being processed (Retry-After)' })
  async uploadLogo(@CurrentUser('sub') userId: string, @UploadedFile() file: { buffer: Buffer; mimetype: string } | undefined): Promise<LogoResponseDto> {
    return { data: await this.profile.uploadLogo(userId, file === undefined ? undefined : { buffer: file.buffer, mimetype: file.mimetype }) };
  }
}

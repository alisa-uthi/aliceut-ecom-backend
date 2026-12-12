import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, Matches, MaxLength, MinLength, ValidateIf } from 'class-validator';

import { SUPPORTED_DISPLAY_CURRENCIES } from '@lib/shared';

const trimmed = ({ value }: { value: unknown }): unknown => (typeof value === 'string' ? value.trim() : value);
const NO_CONTROL = /^[^\p{C}]+$/u;

/** PATCH /profile/me. Email, roles, accountType, emailVerified, status and passwordHash are not properties: the global pipe rejects them (400). */
export class UpdateProfileDto {
  @ApiPropertyOptional({ minLength: 2, maxLength: 80 })
  @ValidateIf((_o, v) => v !== undefined)
  @Transform(trimmed)
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  @Matches(NO_CONTROL, { message: 'fullName must not contain control characters' })
  fullName?: string;

  @ApiPropertyOptional({ enum: [...SUPPORTED_DISPLAY_CURRENCIES, null], nullable: true, description: 'null is the "Auto" setting: the display currency then follows Accept-Language (ADR-0011, ADR-0019).' })
  @IsOptional()
  @IsIn(SUPPORTED_DISPLAY_CURRENCIES, { message: `preferredCurrency must be one of ${SUPPORTED_DISPLAY_CURRENCIES.join(', ')} or null` })
  preferredCurrency?: string | null;

  @ApiPropertyOptional({ maxLength: 120, nullable: true, description: 'B2B accounts only (422 otherwise). null clears it.' })
  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  @Matches(NO_CONTROL, { message: 'businessName must not contain control characters' })
  businessName?: string | null;
}

export class ProfileDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  email!: string;

  @ApiProperty()
  fullName!: string;

  @ApiProperty({ type: [String], enum: ['BUYER', 'SELLER', 'ADMIN'], example: ['BUYER'] })
  roles!: string[];

  @ApiProperty()
  emailVerified!: boolean;

  @ApiProperty({ enum: ['B2C', 'B2B'], description: 'Branding only (BRD 12 #2, FR-P-06d): no pricing, cart or invoicing behaviour differs.' })
  accountType!: string;

  @ApiProperty({ enum: ['PENDING_KYC', 'APPROVED', 'REJECTED'], nullable: true, description: 'null when the account holds no SELLER role.' })
  sellerKycStatus!: string | null;

  @ApiProperty({ enum: ['ACTIVE', 'SUSPENDED'], nullable: true, description: 'null when the account holds no SELLER role.' })
  sellerSuspensionStatus!: string | null;

  @ApiProperty({ enum: [...SUPPORTED_DISPLAY_CURRENCIES, null], nullable: true, description: 'null is "Auto".' })
  preferredCurrency!: string | null;

  @ApiProperty({ nullable: true, description: 'Non-null only for accountType B2B.' })
  businessName!: string | null;

  @ApiProperty({ nullable: true, description: 'Presigned GET URL (1 hour) for MINIO_PUBLIC_ENDPOINT, minted on every read from the stored object key. Non-null only for accountType B2B with a logo.' })
  businessLogoUrl!: string | null;
}

export class ProfileResponseDto {
  @ApiProperty({ type: ProfileDto })
  data!: ProfileDto;
}

export class LogoUploadDto {
  @ApiProperty({ type: 'string', format: 'binary', description: 'JPEG, PNG or WebP, at most 2 MB. The type is read from the file bytes; larger than 800 x 800 px is resized down.' })
  logo!: unknown;
}

export class LogoUrlDto {
  @ApiProperty({ description: 'Presigned GET URL (1 hour) for MINIO_PUBLIC_ENDPOINT.' })
  businessLogoUrl!: string;
}

export class LogoResponseDto {
  @ApiProperty({ type: LogoUrlDto })
  data!: LogoUrlDto;
}

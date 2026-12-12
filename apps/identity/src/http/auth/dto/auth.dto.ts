import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsDefined, IsEmail, IsIn, IsString, Matches, MaxLength, MinLength, registerDecorator, type ValidationOptions } from 'class-validator';

import { RESET_PORTALS, type ResetPortal } from '../../../domain/password-event';
import { isAcceptablePassword, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../../../domain/password-policy';
import { PORTALS, type Portal } from '../../../domain/portal';

export class LoginDto {
  @ApiProperty({ example: 'consumer@aliceut.dev', maxLength: 254 })
  @IsEmail()
  @MaxLength(254)
  email!: string;

  /** No complexity rule here: the policy applies when a password is set, and a login must not reveal it. The cap bounds the argon2 input. */
  @ApiProperty({ minLength: 1, maxLength: 1024, format: 'password' })
  @IsString()
  @MinLength(1)
  @MaxLength(1024)
  password!: string;

  @ApiProperty({ enum: PORTALS, description: 'The portal the credentials were entered at. A correct password at a portal whose role the account does not hold is 403.' })
  @IsIn(PORTALS)
  portal!: Portal;
}

export class AuthUserDto {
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

  @ApiProperty({ enum: ['B2C', 'B2B'] })
  accountType!: string;
}

/** Not data-wrapped: the documented exception of ADR-0001. The refresh token is never in the body, only in the cookie. */
export class AuthSessionDto {
  @ApiProperty({ description: 'JWT (HS256), 15 minutes. Keep it in memory only.' })
  accessToken!: string;

  @ApiProperty({ type: AuthUserDto })
  user!: AuthUserDto;
}

export class SessionsRevokedDto {
  @ApiProperty({ example: 3 })
  sessionsRevoked!: number;
}

export class LogoutAllResponseDto {
  @ApiProperty({ type: SessionsRevokedDto })
  data!: SessionsRevokedDto;
}

/** US-B-01: 8 to 128 characters, at least one letter and one number. The message never echoes the value. */
function IsAcceptablePassword(options?: ValidationOptions): PropertyDecorator {
  return (target, propertyName) =>
    registerDecorator({
      name: 'isAcceptablePassword',
      target: target.constructor,
      propertyName: propertyName as string,
      options: { message: `password must be ${String(PASSWORD_MIN_LENGTH)} to ${String(PASSWORD_MAX_LENGTH)} characters with at least one letter and one number`, ...options },
      validator: { validate: (value: unknown): boolean => typeof value === 'string' && isAcceptablePassword(value) },
    });
}

const trimmed = ({ value }: { value: unknown }): unknown => (typeof value === 'string' ? value.trim() : value);

export const ACCOUNT_TYPES = ['B2C', 'B2B'] as const;

export class RegisterDto {
  @ApiProperty({ example: 'buyer@example.com', maxLength: 254 })
  @Transform(trimmed)
  @IsEmail()
  @MaxLength(254)
  email!: string;

  @ApiProperty({ minLength: PASSWORD_MIN_LENGTH, maxLength: PASSWORD_MAX_LENGTH, format: 'password', description: 'At least one letter and one number.' })
  @IsString()
  @IsAcceptablePassword()
  password!: string;

  @ApiProperty({ minLength: 1, maxLength: 100 })
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  @Matches(/^[^\p{C}]+$/u, { message: 'fullName must not contain control characters' })
  fullName!: string;

  @ApiProperty({ enum: ACCOUNT_TYPES })
  @IsIn(ACCOUNT_TYPES)
  accountType!: 'B2C' | 'B2B';
}

export class VerifyEmailDto {
  @ApiProperty({ description: 'The single-use token from the verification email (64 hex characters, 24 hour TTL).', maxLength: 256 })
  @IsDefined()
  @IsString()
  @MinLength(1)
  @MaxLength(256)
  token!: string;
}

export class OAuthExchangeDto {
  @ApiProperty({ description: 'The one-time authorization code from the callback redirect (single use, 60 second TTL).', maxLength: 256 })
  @IsDefined()
  @IsString()
  @MinLength(1)
  @MaxLength(256)
  code!: string;

  @ApiProperty({ description: 'The PKCE-style verifier (43 to 128 characters of A-Z a-z 0-9 - . _ ~) whose base64url SHA-256 the SPA sent as code_challenge when it started the flow.', minLength: 43, maxLength: 128 })
  @IsDefined()
  @IsString()
  @Matches(/^[A-Za-z0-9._~-]{43,128}$/, { message: 'codeVerifier must be 43 to 128 characters of A-Z a-z 0-9 - . _ ~' })
  codeVerifier!: string;
}

export class MessageDataDto {
  @ApiProperty()
  message!: string;
}

export class MessageResponseDto {
  @ApiProperty({ type: MessageDataDto })
  data!: MessageDataDto;
}

export class ForgotPasswordDto {
  @ApiProperty({ example: 'buyer@example.com', maxLength: 254 })
  @Transform(trimmed)
  @IsEmail()
  @MaxLength(254)
  email!: string;

  @ApiProperty({ enum: RESET_PORTALS, description: 'The forgot-password form the request came from. ADMIN is not accepted: V1 has no admin reset.' })
  @IsIn(RESET_PORTALS)
  portal!: ResetPortal;
}

export class ResetPasswordDto {
  @ApiProperty({ description: 'The single-use token from the reset email (64 hex characters, 60 minute TTL).', maxLength: 256 })
  @IsDefined()
  @IsString()
  @MinLength(1)
  @MaxLength(256)
  token!: string;

  @ApiProperty({ minLength: PASSWORD_MIN_LENGTH, maxLength: PASSWORD_MAX_LENGTH, format: 'password', description: 'At least one letter and one number.' })
  @IsString()
  @IsAcceptablePassword()
  newPassword!: string;

  @ApiProperty({ enum: RESET_PORTALS, description: 'The portal the reset form was served from; it must equal the portal the token was minted for.' })
  @IsIn(RESET_PORTALS)
  portal!: ResetPortal;
}

export class ChangePasswordDto {
  /** No complexity rule: the stored password may predate the policy, and a change must not reveal it. The cap bounds the argon2 input. */
  @ApiProperty({ minLength: 1, maxLength: 1024, format: 'password' })
  @IsString()
  @MinLength(1)
  @MaxLength(1024)
  currentPassword!: string;

  @ApiProperty({ minLength: PASSWORD_MIN_LENGTH, maxLength: PASSWORD_MAX_LENGTH, format: 'password', description: 'At least one letter and one number.' })
  @IsString()
  @IsAcceptablePassword()
  newPassword!: string;
}

import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsIn, IsString, MaxLength, MinLength } from 'class-validator';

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

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, Matches, MaxLength, MinLength, ValidateIf } from 'class-validator';

const trimmed = ({ value }: { value: unknown }): unknown => (typeof value === 'string' ? value.trim() : value);
const NO_CONTROL = /^[^\p{C}]+$/u;
const noControl = (name: string): { message: string } => ({ message: `${name} must not contain control characters` });

/** Letters, digits, space and hyphen: no country-specific format is specced (profile.md), so this only bounds the shape. */
const POSTAL_CODE = /^[A-Za-z0-9][A-Za-z0-9 -]*$/;

/** The same fields as the list item minus `id` and `isDefault` (profile.md "Create address"). Optional ones may be omitted or null. */
export class CreateAddressDto {
  @ApiPropertyOptional({ maxLength: 50, nullable: true, example: 'Home' })
  @ValidateIf((_o, v) => v !== undefined && v !== null)
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(50)
  @Matches(NO_CONTROL, noControl('label'))
  label?: string | null;

  @ApiProperty({ minLength: 1, maxLength: 100, description: 'Snapshotted into the order at checkout.' })
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  @Matches(NO_CONTROL, noControl('recipientName'))
  recipientName!: string;

  @ApiProperty({ minLength: 1, maxLength: 200 })
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  @Matches(NO_CONTROL, noControl('addressLine1'))
  addressLine1!: string;

  @ApiPropertyOptional({ maxLength: 200, nullable: true })
  @ValidateIf((_o, v) => v !== undefined && v !== null)
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  @Matches(NO_CONTROL, noControl('addressLine2'))
  addressLine2?: string | null;

  @ApiProperty({ minLength: 1, maxLength: 100 })
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  @Matches(NO_CONTROL, noControl('city'))
  city!: string;

  @ApiPropertyOptional({ maxLength: 100, nullable: true })
  @ValidateIf((_o, v) => v !== undefined && v !== null)
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  @Matches(NO_CONTROL, noControl('stateRegion'))
  stateRegion?: string | null;

  @ApiProperty({ minLength: 1, maxLength: 20, pattern: POSTAL_CODE.source })
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(20)
  @Matches(POSTAL_CODE, { message: 'postalCode may contain only letters, digits, spaces and hyphens' })
  postalCode!: string;

  @ApiProperty({ example: 'TH', pattern: '^[A-Z]{2}$', description: 'ISO 3166-1 alpha-2, upper case.' })
  @Transform(trimmed)
  @IsString()
  @Matches(/^[A-Z]{2}$/, { message: 'countryCode must be an ISO 3166-1 alpha-2 code in upper case' })
  countryCode!: string;
}

/** PATCH: every field optional, at least one required (the service answers 400 for an empty body). Required fields may not be null. */
export class UpdateAddressDto {
  @ApiPropertyOptional({ maxLength: 50, nullable: true })
  @ValidateIf((_o, v) => v !== undefined && v !== null)
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(50)
  @Matches(NO_CONTROL, noControl('label'))
  label?: string | null;

  @ApiPropertyOptional({ minLength: 1, maxLength: 100 })
  @ValidateIf((_o, v) => v !== undefined)
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  @Matches(NO_CONTROL, noControl('recipientName'))
  recipientName?: string;

  @ApiPropertyOptional({ minLength: 1, maxLength: 200 })
  @ValidateIf((_o, v) => v !== undefined)
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  @Matches(NO_CONTROL, noControl('addressLine1'))
  addressLine1?: string;

  @ApiPropertyOptional({ maxLength: 200, nullable: true })
  @ValidateIf((_o, v) => v !== undefined && v !== null)
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  @Matches(NO_CONTROL, noControl('addressLine2'))
  addressLine2?: string | null;

  @ApiPropertyOptional({ minLength: 1, maxLength: 100 })
  @ValidateIf((_o, v) => v !== undefined)
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  @Matches(NO_CONTROL, noControl('city'))
  city?: string;

  @ApiPropertyOptional({ maxLength: 100, nullable: true })
  @ValidateIf((_o, v) => v !== undefined && v !== null)
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  @Matches(NO_CONTROL, noControl('stateRegion'))
  stateRegion?: string | null;

  @ApiPropertyOptional({ minLength: 1, maxLength: 20, pattern: POSTAL_CODE.source })
  @ValidateIf((_o, v) => v !== undefined)
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(20)
  @Matches(POSTAL_CODE, { message: 'postalCode may contain only letters, digits, spaces and hyphens' })
  postalCode?: string;

  @ApiPropertyOptional({ example: 'TH', pattern: '^[A-Z]{2}$' })
  @ValidateIf((_o, v) => v !== undefined)
  @Transform(trimmed)
  @IsString()
  @Matches(/^[A-Z]{2}$/, { message: 'countryCode must be an ISO 3166-1 alpha-2 code in upper case' })
  countryCode?: string;
}

export class AddressDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ nullable: true, example: 'Home' })
  label!: string | null;

  @ApiProperty()
  recipientName!: string;

  @ApiProperty()
  addressLine1!: string;

  @ApiProperty({ nullable: true })
  addressLine2!: string | null;

  @ApiProperty()
  city!: string;

  @ApiProperty({ nullable: true })
  stateRegion!: string | null;

  @ApiProperty()
  postalCode!: string;

  @ApiProperty({ example: 'TH' })
  countryCode!: string;

  @ApiProperty({ description: 'Exactly one saved address per account is the default. The first one saved is created as the default.' })
  isDefault!: boolean;
}

export class AddressResponseDto {
  @ApiProperty({ type: AddressDto })
  data!: AddressDto;
}

export class AddressListResponseDto {
  @ApiProperty({ type: [AddressDto], description: 'Not paginated (at most 10). Default first, then oldest first.' })
  data!: AddressDto[];
}

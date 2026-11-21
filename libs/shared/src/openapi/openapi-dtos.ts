import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/** One validation failure inside `errors[]` (api-conventions "Standard Error Shape"). */
export class FieldErrorDto {
  @ApiProperty({ example: 'email' })
  field!: string;

  @ApiProperty({ example: 'must be an email' })
  message!: string;
}

/** The standard error body (api-conventions, ADR-0030). `error` is an upper-snake code. */
export class ErrorEnvelopeDto {
  @ApiProperty({ example: 400 })
  statusCode!: number;

  @ApiProperty({ example: 'BAD_REQUEST', description: 'Upper-snake status name or AppError code' })
  error!: string;

  @ApiProperty({ example: 'Validation failed' })
  message!: string;

  @ApiPropertyOptional({ type: [FieldErrorDto], description: 'Present only on 400 validation failures' })
  errors?: FieldErrorDto[];
}

/** `meta` of every list response (api-conventions "Pagination"): cursor only, never a total. */
export class CursorPageMetaDto {
  @ApiProperty({ type: String, nullable: true, description: 'Opaque token for the next page; null when hasMore is false' })
  nextCursor!: string | null;

  @ApiProperty({ example: true })
  hasMore!: boolean;
}

/** Models registered on every document so $ref targets exist even before a route uses them. */
export const SHARED_OPENAPI_MODELS = [ErrorEnvelopeDto, FieldErrorDto, CursorPageMetaDto] as const;

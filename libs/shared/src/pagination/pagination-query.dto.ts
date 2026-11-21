import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

import { DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT } from './cursor-page';

/** Shared `limit` / `cursor` query params. A limit above the max is a 400, not a clamp. */
export class PaginationQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE_LIMIT)
  limit?: number | undefined;

  @IsOptional()
  @IsString()
  @MaxLength(1024)
  cursor?: string | undefined;

  get effectiveLimit(): number {
    return this.limit ?? DEFAULT_PAGE_LIMIT;
  }
}

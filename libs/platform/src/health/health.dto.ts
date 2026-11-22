import { ApiExtraModels, ApiProperty, ApiPropertyOptional, getSchemaPath } from '@nestjs/swagger';

import { ErrorEnvelopeDto } from '@lib/shared';

import type { CheckState, HealthStatus } from './health.types';

/**
 * One entry of `checks`. The workers-only checks add `registeredJobs`, `lastTickAt`, `groups`,
 * `lockHeld`, `pendingCount` and `oldestPendingAgeMs`; they are documented on the workers
 * endpoint in api-design/health.md and are not part of the `api` contract.
 */
export class CheckReportDto {
  @ApiProperty({ enum: ['up', 'down'], example: 'up' })
  state!: CheckState;

  @ApiProperty({ description: 'A fatal check being down makes the process not ready (503)', example: true })
  fatal!: boolean;

  @ApiPropertyOptional({ example: 'timeout', maxLength: 200, description: 'Probe error text; never a connection string or credential' })
  reason?: string;
}

@ApiExtraModels(CheckReportDto)
export class HealthDataDto {
  @ApiProperty({ enum: ['ok', 'degraded', 'down'], example: 'ok' })
  status!: HealthStatus;

  @ApiProperty({
    type: 'object',
    additionalProperties: { $ref: getSchemaPath(CheckReportDto) },
    description: 'Keyed by dependency: postgres, redis, mongodb, elasticsearch, kafka, schemaRegistry, minio',
  })
  checks!: Record<string, CheckReportDto>;
}

export class HealthResponseDto {
  @ApiProperty({ type: HealthDataDto })
  data!: HealthDataDto;
}

/** The 503 body: the standard error envelope plus the same report under `data`. */
export class HealthUnavailableDto extends ErrorEnvelopeDto {
  @ApiProperty({ type: HealthDataDto })
  data!: HealthDataDto;
}

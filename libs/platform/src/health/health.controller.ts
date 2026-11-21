import { Controller, Get } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiServiceUnavailableResponse } from '@nestjs/swagger';

import { ApiModuleTag, SkipJwtAuth } from '@lib/shared';

import { toHealthResponse } from './health-response';
import { HealthUnavailableDto, HealthResponseDto } from './health.dto';
import { HealthService } from './health.service';
import type { HealthReport } from './health.types';

/**
 * `GET /api/v1/health` for the api process (api-design/health.md). PUBLIC: the orchestrator
 * probes it without credentials. One route answers liveness (it responded) and readiness (the
 * `fatal` flags).
 */
@ApiModuleTag('Platform')
@Controller('health')
export class HealthController {
  constructor(private readonly health: HealthService) {}

  @Get()
  @SkipJwtAuth()
  @ApiOperation({ summary: 'Liveness and readiness probe', description: 'PUBLIC. Probes every runtime dependency in parallel.' })
  @ApiOkResponse({ type: HealthResponseDto, description: 'Every fatal check is up; status is ok or degraded' })
  @ApiServiceUnavailableResponse({ type: HealthUnavailableDto, description: 'A fatal dependency is down' })
  async getHealth(): Promise<{ data: HealthReport }> {
    return toHealthResponse(await this.health.checkAll());
  }
}

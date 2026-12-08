import { Controller, Get } from '@nestjs/common';

import { HealthService, toHealthResponse, type HealthReport } from '@lib/platform';
import { SkipJwtAuth } from '@lib/shared';

/** `GET /api/v1/health` of the fx-refresh process: Postgres only (see HealthModule.forScheduler). */
@Controller('health')
export class FxRefreshHealthController {
  constructor(private readonly health: HealthService) {}

  @Get()
  @SkipJwtAuth()
  async check(): Promise<{ data: HealthReport }> {
    return toHealthResponse(await this.health.checkAll());
  }
}

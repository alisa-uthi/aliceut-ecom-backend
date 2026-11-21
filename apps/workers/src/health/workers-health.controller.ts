import { Controller, Get } from '@nestjs/common';

import { HealthService, toHealthResponse, type HealthReport } from '@lib/platform';
import { SkipJwtAuth } from '@lib/shared';

/**
 * `GET /api/v1/health` for the workers process (api-design/health.md "Workers health check").
 * A deliberately distinct class from platform's `HealthController`: it reports the scheduler,
 * consumer and outbox-relay state besides the dependencies, and has no Swagger surface. Served
 * under the same prefix and version as `api`, with no unversioned alias.
 */
@Controller('health')
export class WorkersHealthController {
  constructor(private readonly health: HealthService) {}

  @Get()
  @SkipJwtAuth()
  async check(): Promise<{ data: HealthReport }> {
    return toHealthResponse(await this.health.checkAll());
  }
}

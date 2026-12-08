import { Controller, Get } from '@nestjs/common';

import { HealthService, toHealthResponse, type HealthReport } from '@lib/platform';
import { SkipJwtAuth } from '@lib/shared';

/**
 * `GET /api/v1/health` of a search consumer process: Postgres, Kafka, Schema Registry and Elasticsearch plus the consumer
 * group's state (see HealthModule.forConsumer). A deliberately distinct class from platform's `HealthController`: no Swagger
 * surface. Served under the same prefix and version as `api`, with no unversioned alias.
 */
@Controller('health')
export class SearchConsumerHealthController {
  constructor(private readonly health: HealthService) {}

  @Get()
  @SkipJwtAuth()
  async check(): Promise<{ data: HealthReport }> {
    return toHealthResponse(await this.health.checkAll());
  }
}

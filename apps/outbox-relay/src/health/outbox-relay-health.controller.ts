import { Controller, Get } from '@nestjs/common';

import { HealthService, toHealthResponse, type HealthReport } from '@lib/platform';
import { SkipJwtAuth } from '@lib/shared';

/** `GET /api/v1/health` of the outbox-relay process: Postgres, Kafka, Schema Registry and the relay state (see HealthModule.forRelay). */
@Controller('health')
export class OutboxRelayHealthController {
  constructor(private readonly health: HealthService) {}

  @Get()
  @SkipJwtAuth()
  async check(): Promise<{ data: HealthReport }> {
    return toHealthResponse(await this.health.checkAll());
  }
}

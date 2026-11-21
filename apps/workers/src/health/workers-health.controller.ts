import { Controller, Get } from '@nestjs/common';

export interface WorkersHealthResponse {
  data: { status: 'ok' };
}

/**
 * Minimal liveness route for the compose healthcheck (phase-1 module architecture, "Processes").
 * It reports process liveness only; the scheduler, consumer and outbox-relay checks of
 * api-design/health.md arrive with those components. Served at /api/v1/health because the
 * workers bootstrap applies the same prefix and versioning as `api`, with no unversioned alias.
 */
@Controller('health')
export class WorkersHealthController {
  @Get()
  check(): WorkersHealthResponse {
    return { data: { status: 'ok' } };
  }
}

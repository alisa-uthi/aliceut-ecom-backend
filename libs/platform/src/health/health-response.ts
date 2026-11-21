import { ServiceUnavailableError } from '@lib/shared';

import type { HealthReport } from './health.types';

export const HEALTH_UNAVAILABLE_MESSAGE = 'One or more required dependencies are unavailable';

/**
 * Maps a report to the HTTP contract of api-design/health.md: `ok` and `degraded` are a 200
 * `{ data }`; `down` (a fatal check is down) is the 503 error envelope carrying the same report.
 */
export function toHealthResponse(report: HealthReport): { data: HealthReport } {
  if (report.status === 'down') {
    throw new ServiceUnavailableError(HEALTH_UNAVAILABLE_MESSAGE, report);
  }
  return { data: report };
}

import type { HealthService } from '@lib/platform';

import { FxRefreshHealthController } from './fx-refresh-health.controller';

describe('FxRefreshHealthController', () => {
  it('should wrap the health report in { data }', async () => {
    const report = { status: 'ok', checks: { postgres: { state: 'up', fatal: true } } };
    const controller = new FxRefreshHealthController({ checkAll: jest.fn().mockResolvedValue(report) } as unknown as HealthService);

    await expect(controller.check()).resolves.toEqual({ data: report });
  });
});

import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';

import { HealthModule } from './health.module';
import { HealthService } from './health.service';
import { HEALTH_PROBES, type DependencyProbe } from './health.types';
import { WorkerStateRegistry } from './worker-state.registry';

describe('HealthModule.forRelay', () => {
  it('should resolve its providers from the relay env alone and expose the relay probes', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              DATABASE_URL: 'postgres://u:p@127.0.0.1:1/db',
              KAFKA_BROKERS: '127.0.0.1:1',
              SCHEMA_REGISTRY_URL: 'http://127.0.0.1:1',
            }),
          ],
        }),
        HealthModule.forRelay(),
      ],
    }).compile();

    const probes = moduleRef.get<DependencyProbe[]>(HEALTH_PROBES);

    expect(probes.map((p) => [p.name, p.fatal])).toEqual([
      ['postgres', true],
      ['kafka', true],
      ['schemaRegistry', true],
      ['outboxRelay', false],
    ]);
    expect(moduleRef.get(HealthService)).toBeInstanceOf(HealthService);
    expect(moduleRef.get(WorkerStateRegistry)).toBeInstanceOf(WorkerStateRegistry);
    await Promise.all(probes.map(async (p) => p.close?.()));
    await moduleRef.close();
  });
});

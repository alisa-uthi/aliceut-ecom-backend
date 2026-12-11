import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { SEARCH_CONSUMERS } from './registry';
import { runSearchConsumer, startJitterMs } from './run-search-consumer';
import { searchConsumerServiceName } from './search-consumer.module';

const CONSUMERS_DIR = __dirname;
const folders = readdirSync(CONSUMERS_DIR).filter((name) => statSync(join(CONSUMERS_DIR, name)).isDirectory());
const camel = (f: string): string => f.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());
const read = (folder: string, file: string): string => readFileSync(join(CONSUMERS_DIR, folder, file), 'utf8');

// A copied folder whose group still points at the original compiles, registers and silently runs the wrong group.
// These checks read the source text of every folder and the registry, and fail on a mismatch.
describe.each(folders)('consumer folder %s wiring', (folder) => {
  it('should define the group search.<folder> in its own <folder>.consumer.ts', () => {
    const source = read(folder, `${folder}.consumer.ts`);
    expect(source).toContain(`'search.${folder}'`);
    expect(source).toContain(`export const ${camel(folder)}Consumer`);
  });

  it('should be registered in registry.ts under its own export', () => {
    const registry = readFileSync(join(CONSUMERS_DIR, 'registry.ts'), 'utf8');
    expect(registry).toContain(`from './${folder}/${folder}.consumer'`);
    expect(registry).toContain(`  ${camel(folder)}Consumer,`);
  });

  it('should have no per-topic main.ts or module: one entry boots every group', () => {
    expect(existsSync(join(CONSUMERS_DIR, folder, 'main.ts'))).toBe(false);
    expect(existsSync(join(CONSUMERS_DIR, folder, `${folder}.module.ts`))).toBe(false);
  });

  it('should default SERVICE_NAME to aliceut-search-<folder>, derived from its group', () => {
    const group = SEARCH_CONSUMERS.find((g) => g.group === `search.${folder}`);
    expect(group).toBeDefined();
    expect(searchConsumerServiceName(group?.group ?? '')).toBe(`aliceut-search-${folder}`);
  });
});

describe('searchConsumerServiceName', () => {
  it('should turn the group id into the service name', () => {
    expect(searchConsumerServiceName('search.offer-changed')).toBe('aliceut-search-offer-changed');
  });
});

describe('consumer start jitter', () => {
  it('should be random in [0, max) and zero when disabled', () => {
    expect(startJitterMs({ random: () => 0.5, jitterMaxMs: 3000 })).toBe(1500);
    expect(startJitterMs({ random: () => 0.999999, jitterMaxMs: 3000 })).toBeLessThan(3000);
    expect(startJitterMs({ random: () => 0.5, jitterMaxMs: 0 })).toBe(0);
  });

  it('should sleep the jitter first and only then build the root module (the environment loads at start)', async () => {
    const order: string[] = [];
    const build = jest.fn(() => {
      order.push('build');
      throw new Error('stop before Nest boots');
    });

    await expect(
      runSearchConsumer(build as never, {
        random: () => 0.5,
        jitterMaxMs: 2000,
        sleep: (ms) => {
          order.push(`sleep ${ms}`);
          return Promise.resolve();
        },
      }),
    ).rejects.toThrow('stop before Nest boots');

    expect(order).toEqual(['sleep 1000', 'build']);
  });
});

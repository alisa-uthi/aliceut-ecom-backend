import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { SEARCH_CONSUMER_GROUPS } from '../testing/search-consumer-groups.testing';
import { runSearchConsumer, startJitterMs } from './shared/run-search-consumer';
import { searchConsumerServiceName } from './shared/search-consumer.module';

const CONSUMERS_DIR = __dirname;
const folders = readdirSync(CONSUMERS_DIR).filter((name) => statSync(join(CONSUMERS_DIR, name)).isDirectory() && name !== 'shared');
const camel = (f: string): string => f.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());
const pascal = (f: string): string => camel(f).charAt(0).toUpperCase() + camel(f).slice(1);
const read = (folder: string, file: string): string => readFileSync(join(CONSUMERS_DIR, folder, file), 'utf8');

// A copied folder whose group, module or main still points at the original compiles, boots and silently runs the
// wrong group. These checks read the source text of every folder and fail on any reference to another folder's names.
describe.each(folders)('consumer folder %s wiring', (folder) => {
  const others = folders.filter((f) => f !== folder);

  it('should define the group search.<folder> and its group file should be the only definition it uses', () => {
    const group = read(folder, `${folder}.group.ts`);
    expect(group).toContain(`'search.${folder}'`);
    expect(group).toContain(`export const ${camel(folder)}Group`);
  });

  it('should build its module from its own group, and from no other', () => {
    const module = read(folder, `${folder}.module.ts`);
    expect(module).toContain(`from './${folder}.group'`);
    expect(module).toContain(`SearchConsumerModule.register(${camel(folder)}Group)`);
    expect(module).toContain(`build${pascal(folder)}ConsumerModule`);
    for (const other of others) {
      expect(module).not.toContain(`${camel(other)}Group`);
    }
  });

  it('should run its own module from its main.ts, and name its own image and group in the comment', () => {
    const main = read(folder, 'main.ts');
    expect(main).toContain(`from './${folder}.module'`);
    expect(main).toContain(`runSearchConsumer(build${pascal(folder)}ConsumerModule)`);
    expect(main).toContain(`search-${folder}-consumer`);
    for (const other of others) {
      expect(main).not.toContain(`build${pascal(other)}ConsumerModule`);
    }
  });

  it('should default SERVICE_NAME to aliceut-search-<folder>, derived from its group', () => {
    const group = SEARCH_CONSUMER_GROUPS.find((g) => g.group === `search.${folder}`);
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

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const SCRIPT = join(__dirname, 'list-entries.mjs');

interface Entry {
  app: string;
  entry: string;
  mainPath: string;
  image: string;
  port: number;
}

describe('tools/ci/list-entries.mjs', () => {
  let root: string;

  const touch = (rel: string): void => {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '');
  };
  const run = (...args: string[]): string =>
    execFileSync(process.execPath, [SCRIPT, `--root=${root}`, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const failure = (...args: string[]): string => {
    try {
      run(...args);
    } catch (err) {
      return String((err as { stderr?: Buffer | string }).stderr);
    }
    throw new Error('expected the script to fail');
  };
  const ports = (...images: string[]): string =>
    `--ports=${JSON.stringify(Object.fromEntries(images.map((image, i) => [image, { port: 3100 + i }])))}`;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'entries-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('discovers every entry shape and names images by the rule', () => {
    touch('apps/api/src/main.ts');
    touch('apps/pricing/src/schedulers/fx-refresh/main.ts');
    touch('apps/pricing/src/schedulers/other-job/main.ts');
    touch('apps/orders/src/consumers/main.ts');

    const entries = JSON.parse(run(ports('pricing-other-job', 'orders-consumer'))) as Entry[];

    expect(entries.map((e) => [e.image, e.mainPath])).toEqual([
      ['api', 'apps/api/src/main.ts'],
      ['orders-consumer', 'apps/orders/src/consumers/main.ts'],
      ['pricing-fx-refresh', 'apps/pricing/src/schedulers/fx-refresh/main.ts'],
      ['pricing-other-job', 'apps/pricing/src/schedulers/other-job/main.ts'],
    ]);
  });

  it('ignores folders without a main.ts and files that are not entries, then fails on an empty list', () => {
    touch('apps/pricing/src/schedulers/no-main/job.ts');
    touch('apps/pricing/src/http/feature/main.ts');
    touch('apps/pricing/src/app.module.ts');

    expect(failure()).toContain('no entry points found');
  });

  it('keeps the stable names, ports of the existing entries', () => {
    touch('apps/api/src/main.ts');
    touch('apps/pricing/src/schedulers/fx-refresh/main.ts');

    const byImage = Object.fromEntries((JSON.parse(run()) as Entry[]).map((e) => [e.image, e]));

    expect(byImage['api']).toMatchObject({ port: 3000 });
    expect(byImage['pricing-fx-refresh']).toMatchObject({
      app: 'pricing',
      entry: 'schedulers/fx-refresh',
      port: 3002,
    });
  });

  it('gives the outbox-relay app its own image, port 3003', () => {
    touch('apps/outbox-relay/src/main.ts');

    const [entry] = JSON.parse(run()) as Entry[];

    expect(entry).toMatchObject({ app: 'outbox-relay', entry: 'main', image: 'outbox-relay', port: 3003 });
  });

  it('prints a GitHub Actions matrix with --format=matrix', () => {
    touch('apps/api/src/main.ts');

    const matrix = JSON.parse(run('--format=matrix')) as { include: Entry[] };

    expect(matrix.include).toHaveLength(1);
    expect(matrix.include[0]).toMatchObject({ image: 'api', port: 3000 });
    expect(matrix.include[0]).not.toHaveProperty('portVar');
  });

  it('throws when a discovered entry has no port config', () => {
    touch('apps/pricing/src/schedulers/new-job/main.ts');

    expect(failure()).toContain('no port config');
  });

  it('discovers the one consumer entry of an app as <app>-consumer, on the shared consumer port', () => {
    touch('apps/search/src/consumers/main.ts');
    touch('apps/search/src/consumers/offer-changed/offer-changed.consumer.ts');

    const entries = JSON.parse(run()) as Entry[];

    expect(entries.map((e) => [e.image, e.mainPath, e.port])).toEqual([['search-consumer', 'apps/search/src/consumers/main.ts', 3010]]);
  });

  it('ignores per-topic main.ts files under consumers/: the single entry replaced them', () => {
    touch('apps/orders/src/consumers/payment-captured/main.ts');

    expect(failure()).toContain('no entry points found');
  });

  it('throws for an app that has a consumer entry but no port config', () => {
    touch('apps/orders/src/consumers/main.ts');

    expect(failure()).toContain('entry apps/orders/src/consumers/main.ts (image "orders-consumer") has no port config: add it to PORTS');
  });

  it('throws when two entries map to the same image name', () => {
    touch('apps/orders-consumer/src/main.ts');
    touch('apps/orders/src/consumers/main.ts');

    expect(failure(ports('orders-consumer', 'orders-consumer'))).toContain('two entries map to image');
  });
});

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
  portVar: string;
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
    `--ports=${JSON.stringify(Object.fromEntries(images.map((image, i) => [image, { port: 3100 + i, portVar: `PORT_${i}` }])))}`;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'entries-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('discovers every entry shape and names images by the rule', () => {
    touch('apps/api/src/main.ts');
    touch('apps/workers/src/main.ts');
    touch('apps/pricing/src/schedulers/fx-refresh/main.ts');
    touch('apps/pricing/src/schedulers/other-job/main.ts');
    touch('apps/orders/src/consumers/payment-captured/main.ts');

    const entries = JSON.parse(
      run(ports('pricing-other-job', 'orders-payment-captured-consumer')),
    ) as Entry[];

    expect(entries.map((e) => [e.image, e.mainPath])).toEqual([
      ['api', 'apps/api/src/main.ts'],
      ['orders-payment-captured-consumer', 'apps/orders/src/consumers/payment-captured/main.ts'],
      ['pricing-fx-refresh', 'apps/pricing/src/schedulers/fx-refresh/main.ts'],
      ['pricing-other-job', 'apps/pricing/src/schedulers/other-job/main.ts'],
      ['workers', 'apps/workers/src/main.ts'],
    ]);
  });

  it('ignores folders without a main.ts and files that are not entries, then fails on an empty list', () => {
    touch('apps/pricing/src/schedulers/no-main/job.ts');
    touch('apps/pricing/src/http/feature/main.ts');
    touch('apps/pricing/src/app.module.ts');

    expect(failure()).toContain('no entry points found');
  });

  it('keeps the stable names, ports and port variables of the three existing entries', () => {
    touch('apps/api/src/main.ts');
    touch('apps/workers/src/main.ts');
    touch('apps/pricing/src/schedulers/fx-refresh/main.ts');

    const byImage = Object.fromEntries((JSON.parse(run()) as Entry[]).map((e) => [e.image, e]));

    expect(byImage['api']).toMatchObject({ port: 3000, portVar: 'PORT' });
    expect(byImage['workers']).toMatchObject({ port: 3001, portVar: 'PORT_WORKERS' });
    expect(byImage['pricing-fx-refresh']).toMatchObject({
      app: 'pricing',
      entry: 'schedulers/fx-refresh',
      port: 3002,
      portVar: 'PORT_PRICING_FX_REFRESH',
    });
  });

  it('gives the outbox-relay app its own image, port 3003 and PORT_OUTBOX_RELAY', () => {
    touch('apps/outbox-relay/src/main.ts');

    const [entry] = JSON.parse(run()) as Entry[];

    expect(entry).toMatchObject({ app: 'outbox-relay', entry: 'main', image: 'outbox-relay', port: 3003, portVar: 'PORT_OUTBOX_RELAY' });
  });

  it('prints a GitHub Actions matrix with --format=matrix', () => {
    touch('apps/api/src/main.ts');

    const matrix = JSON.parse(run('--format=matrix')) as { include: Entry[] };

    expect(matrix.include).toHaveLength(1);
    expect(matrix.include[0]).toMatchObject({ image: 'api', port: 3000, portVar: 'PORT' });
  });

  it('throws when a discovered entry has no port config', () => {
    touch('apps/pricing/src/schedulers/new-job/main.ts');

    expect(failure()).toContain('no port config');
  });

  it('normalizes dotted consumer topics into valid image names', () => {
    touch('apps/orders/src/consumers/order.created/main.ts');

    const [entry] = JSON.parse(run(ports('orders-order-created-consumer'))) as Entry[];

    expect(entry?.image).toBe('orders-order-created-consumer');
  });

  it('throws when two entries map to the same image name', () => {
    touch('apps/orders/src/consumers/a.b/main.ts');
    touch('apps/orders/src/consumers/a-b/main.ts');

    expect(failure(ports('orders-a-b-consumer'))).toContain('two entries map to image');
  });
});

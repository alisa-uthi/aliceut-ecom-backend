import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const SCRIPT = join(__dirname, 'serve-search-consumer.mjs');

/** The script is ESM, which Jest's CommonJS runtime cannot import: a child process evaluates it. */
function evaluate(expression: string): unknown {
  const driver = `import('file:///${SCRIPT.replace(/\\/g, '/')}').then((m) => console.log(JSON.stringify(${expression})));`;
  return JSON.parse(execFileSync(process.execPath, ['-e', driver], { encoding: 'utf8' }).trim());
}

describe('tools/dev/serve-search-consumer.mjs', () => {
  it('should list the consumer folders that have a <topic>.consumer.ts', () => {
    const folders = evaluate('m.consumerFolders()') as string[];

    expect(folders).toHaveLength(12);
    expect(folders).toContain('seller-suspended');
  });

  it.each([
    [[], 'product-changed'],
    [['offer-changed'], 'offer-changed'],
    [['--consumer=offer-changed'], 'offer-changed'],
    [['--consumer', 'fx-rate-updated'], 'fx-rate-updated'],
    [['search.offer-changed'], 'offer-changed'],
    [['--consumer=search.seller-suspended'], 'seller-suspended'],
  ])('should pick the consumer from %j', (argv, expected) => {
    expect(evaluate(`m.pickConsumer(${JSON.stringify(argv)}, m.consumerFolders())`)).toBe(expected);
  });

  it('should fail with the list of valid consumers for an unknown or unresolved name', () => {
    const run = (arg: string): string => {
      try {
        execFileSync(process.execPath, [SCRIPT, arg], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (error) {
        return String((error as { stderr?: Buffer | string }).stderr);
      }
      throw new Error('expected the script to fail');
    };

    expect(run('nope')).toContain('unknown search consumer "nope". Choose one of: fx-rate-updated');
    expect(run('--consumer={args.consumer}')).toContain('Choose one of');
  });
});

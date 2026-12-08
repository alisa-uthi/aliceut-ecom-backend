import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

describe('tools/ci/build-entry.mjs bundling', () => {
  let out: string;
  beforeEach(() => {
    out = mkdtempSync(join(tmpdir(), 'bundle-'));
  });
  afterEach(() => rmSync(out, { recursive: true, force: true }));

  it.each([
    ['search-offer-changed-consumer', false],
    ['outbox-relay', false],
    ['pricing-fx-refresh', false],
    ['api', true],
  ])('should list mongodb and ioredis as externals of %s only when it is the api (%s)', (image, isApi) => {
    const script = join(__dirname, 'build-entry.mjs');
    execFileSync(process.execPath, [script, `--image=${image}`], { encoding: 'utf8', cwd: join(__dirname, '..', '..') });
    const externals = JSON.parse(readFileSync(join(__dirname, '..', '..', 'dist', 'entries', image, 'externals.json'), 'utf8')) as string[];

    expect(externals.includes('mongodb')).toBe(isApi);
    expect(externals.includes('ioredis')).toBe(isApi);
  }, 120_000);

  it('emits design:paramtypes (Object for an interface) and reports external packages', () => {
    const outfile = join(out, 'main.js');
    // A child process loads the ESM script: Jest's CommonJS runtime cannot import .mjs.
    const driver = `import('${pathToFileURL(join(__dirname, 'build-entry.mjs')).href}').then(async (m) => {
      const ext = await m.bundle({ entryFile: process.argv[1], outfile: process.argv[2], logLevel: 'silent' });
      console.log(JSON.stringify(ext));
    });`;
    const externals = execFileSync(process.execPath, ['-e', driver, join(__dirname, 'fixtures', 'decorated.ts'), outfile], {
      encoding: 'utf8',
    });

    expect(JSON.parse(externals.trim())).toEqual([]);
    expect(readFileSync(outfile, 'utf8')).toContain('design:paramtypes');
    const printed = execFileSync(process.execPath, ['-r', 'reflect-metadata', outfile], {
      encoding: 'utf8',
      cwd: join(__dirname, '..', '..'),
    });
    expect(JSON.parse(printed.trim())).toEqual(['Object', 'Dep']);
  });
});

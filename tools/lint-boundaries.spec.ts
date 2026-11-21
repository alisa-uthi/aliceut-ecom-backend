import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Proves the module-boundary lint rules fire. The flat config is ESM, which Jest's CommonJS VM
 * cannot load, so each case writes a throwaway fixture inside the tree (the TypeScript project
 * service only lints files on disk), lints it through the real ESLint CLI in a child process and
 * deletes it again.
 */
const ROOT = join(__dirname, '..');
const ESLINT = join(ROOT, 'node_modules', 'eslint', 'bin', 'eslint.js');
const FIXTURE_NAME = 'zz-boundary-fixture.ts';

interface Message {
  ruleId: string | null;
  message: string;
}

function lint(dir: string, code: string): string[] {
  const target = join(ROOT, dir, FIXTURE_NAME);
  const created = !existsSync(dirname(target));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, code);
  try {
    const run = spawnSync(process.execPath, [ESLINT, join(dir, FIXTURE_NAME), '--format', 'json'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    const results = JSON.parse(run.stdout) as Array<{ messages: Message[] }>;
    return (results[0]?.messages ?? []).filter((m) => m.ruleId === 'no-restricted-imports').map((m) => m.message);
  } finally {
    rmSync(target, { force: true });
    if (created) {
      // Only remove a directory this call made; never one that already held source.
      rmSync(dirname(target), { recursive: true, force: true });
    }
  }
}

const body = (specifier: string): string => `import { Y } from '${specifier}';\nexport const z: unknown = Y;\n`;

describe('module boundary lint', () => {
  it('should reject a deep import into another lib from a lib', () => {
    expect(lint('libs/orders/src', body('@lib/catalog/src/domain/y')).join(' ')).toContain('barrel');
  });

  it('should reject a deep import from an app', () => {
    expect(lint('apps/api/src', body('@lib/catalog/src/y')).join(' ')).toContain('barrel');
  });

  it('should reject a relative escape into a sibling lib', () => {
    expect(lint('libs/orders/src/app', body('../../../catalog/src/y')).join(' ')).toContain('sibling');
  });

  it('should reject a lib importing from an app', () => {
    expect(lint('libs/orders/src', body('@app/main')).join(' ')).toContain('apps');
  });

  it('should accept the public barrel and in-lib relative imports', () => {
    expect(lint('libs/orders/src', body('@lib/shared'))).toEqual([]);
    expect(lint('libs/orders/src', body('./y'))).toEqual([]);
    expect(lint('apps/api/src', body('@lib/shared'))).toEqual([]);
  });

  it('should still keep shared from importing a domain module', () => {
    expect(lint('libs/shared/src', body('@lib/catalog')).join(' ')).toContain('domain module');
  });
});

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { generateOpenApiJson } from '../../apps/api/src/openapi/generate-openapi';

export const OPENAPI_FILE = join(__dirname, '..', '..', 'libs', 'contracts', 'openapi', 'aliceut-v1.json');

/** `generate`: rewrite the committed file. `check`: regenerate to a temp file and fail on any difference. */
export async function run(mode: 'generate' | 'check', target: string = OPENAPI_FILE): Promise<number> {
  const json = await generateOpenApiJson();
  if (mode === 'generate') {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, json);
    process.stdout.write(`wrote ${target}\n`);
    return 0;
  }
  const dir = mkdtempSync(join(tmpdir(), 'aliceut-openapi-'));
  try {
    const fresh = join(dir, 'aliceut-v1.json');
    writeFileSync(fresh, json);
    let committed: string;
    try {
      committed = readFileSync(target, 'utf8');
    } catch {
      process.stderr.write(`missing ${target}; run: npm run openapi:generate\n`);
      return 1;
    }
    if (committed !== readFileSync(fresh, 'utf8')) {
      process.stderr.write(`OpenAPI drift: ${target} is stale. Run: npm run openapi:generate and commit the result.\n`);
      return 1;
    }
    process.stdout.write('OpenAPI document is up to date\n');
    return 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const mode = process.argv[2] === 'check' ? 'check' : 'generate';
  run(mode).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`openapi ${mode} failed: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    },
  );
}

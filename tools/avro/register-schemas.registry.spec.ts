import { resolve } from 'node:path';

import { registerAll } from './register-schemas';

/**
 * Runs the real script logic against the compose Schema Registry under a throwaway subject
 * prefix, then deletes every subject it created. Skipped (loudly) when no registry answers.
 */
const REGISTRY = process.env['SCHEMA_REGISTRY_URL'] ?? 'http://localhost:8081';
const DIR = resolve(__dirname, '..', '..', 'libs', 'contracts', 'avro');

async function reachable(): Promise<boolean> {
  try {
    const res = await fetch(`${REGISTRY}/subjects`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

describe('register-schemas against a real Schema Registry', () => {
  const prefix = `zz-in11-${Date.now()}-`;
  let up = false;

  beforeAll(async () => {
    up = await reachable();
    if (!up) process.stderr.write(`SKIPPED: no Schema Registry at ${REGISTRY}\n`);
  });

  afterAll(async () => {
    if (!up) return;
    const all = (await (await fetch(`${REGISTRY}/subjects`)).json()) as string[];
    for (const subject of all.filter((s) => s.startsWith(prefix))) {
      const enc = encodeURIComponent(subject);
      await fetch(`${REGISTRY}/subjects/${enc}`, { method: 'DELETE' });
      await fetch(`${REGISTRY}/subjects/${enc}?permanent=true`, { method: 'DELETE' });
      await fetch(`${REGISTRY}/config/${enc}`, { method: 'DELETE' });
    }
  });

  it('should register all subjects as BACKWARD and be idempotent on a second run', async () => {
    if (!up) return;

    const first = await registerAll({ registryUrl: REGISTRY, schemaDir: DIR, subjectPrefix: prefix });
    const second = await registerAll({ registryUrl: REGISTRY, schemaDir: DIR, subjectPrefix: prefix });

    expect(first.ok).toBe(true);
    expect(first.results.every((r) => r.outcome === 'registered')).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.results.every((r) => r.outcome === 'unchanged')).toBe(true);
    const cfg = await fetch(`${REGISTRY}/config/${prefix}seller.kyc.submitted-value`);
    expect(((await cfg.json()) as { compatibilityLevel: string }).compatibilityLevel).toBe('BACKWARD');
  }, 120_000);
});

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Differences between the mapping this code expects and the one Elasticsearch holds.
 * Every expected setting must be present with the same value; the live mapping may add nothing the
 * expected one lacks under `properties` (a field Elasticsearch typed by itself is drift).
 * Elasticsearch fills in defaults it did not receive, so other extra keys are not differences.
 */
export function diffMapping(expected: unknown, actual: unknown, path = 'mappings'): string[] {
  if (!isObject(expected) || !isObject(actual)) {
    return JSON.stringify(expected) === JSON.stringify(actual) ? [] : [`${path}: expected ${JSON.stringify(expected)}, found ${JSON.stringify(actual)}`];
  }
  const differences: string[] = [];
  for (const [key, want] of Object.entries(expected)) {
    if (!(key in actual)) {
      differences.push(`${path}.${key}: missing`);
    } else {
      differences.push(...diffMapping(want, actual[key], `${path}.${key}`));
    }
  }
  const expectedProps = expected['properties'];
  const actualProps = actual['properties'];
  if (isObject(expectedProps) && isObject(actualProps)) {
    for (const key of Object.keys(actualProps)) {
      if (!(key in expectedProps)) {
        differences.push(`${path}.properties.${key}: unexpected field`);
      }
    }
  }
  return differences;
}

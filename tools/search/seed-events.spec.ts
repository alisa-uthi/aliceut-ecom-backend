import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Type } from 'avsc';

import { parseSeedArgs, SCENARIOS, SeedUsageError } from './seed-events';

const AVRO_DIR = join(__dirname, '..', '..', 'libs', 'contracts', 'avro');

function payloadType(topic: string): Type {
  const schema = JSON.parse(readFileSync(join(AVRO_DIR, `${topic}.avsc`), 'utf8')) as Record<string, unknown>;
  const envelope = Type.forSchema(schema as never) as Type & { fields: Array<{ name: string; type: Type }> };
  const payload = envelope.fields.find((field) => field.name === 'payload');
  if (payload === undefined) {
    throw new Error(`${topic}.avsc has no payload field`);
  }
  return payload.type;
}

describe('seed scenarios', () => {
  const cases = Object.entries(SCENARIOS).flatMap(([name, build]) => build().map((event, index) => ({ name, index, event })));

  it('should cover the scenarios the walkthrough names', () => {
    expect(Object.keys(SCENARIOS).sort()).toEqual(['basic', 'deactivate', 'fx', 'poison', 'reactivate', 'reinstate', 'remove-offer', 'remove-product', 'rename', 'suspend']);
  });

  it.each(cases.map((c) => [`${c.name}#${c.index} ${c.event.topic}`, c.event] as const))('%s should satisfy its Avro schema', (_label, event) => {
    const errors: string[] = [];
    payloadType(event.topic).isValid(event.payload, { errorHook: (path, value) => errors.push(`${path.join('.')} = ${JSON.stringify(value)}`) });
    expect(errors).toEqual([]);
  });

  it('should key events of one product on that product so the relay keeps them in order', () => {
    const keys = new Set(SCENARIOS['basic']?.().filter((e) => e.topic !== 'seller.suspended').map((e) => e.aggregateId));
    expect(keys.size).toBe(1);
  });
});

describe('parseSeedArgs', () => {
  it('should read a scenario', () => {
    expect(parseSeedArgs(['--scenario', 'basic'])).toEqual({ scenario: 'basic', replay: false });
  });
  it('should read the replay flag', () => {
    expect(parseSeedArgs(['--replay'])).toEqual({ replay: true });
  });
  it.each([[[]], [['--scenario']], [['--scenario', 'nope']], [['--bogus']]])('should reject %j', (argv) => {
    expect(() => parseSeedArgs(argv)).toThrow(SeedUsageError);
  });
});

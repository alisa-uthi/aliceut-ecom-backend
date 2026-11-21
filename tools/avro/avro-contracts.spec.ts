import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { Type } from 'avsc';

import { ENVELOPE_FIELDS } from '../../libs/contracts/src/events/event-envelope';

const ROOT = resolve(__dirname, '..', '..');
const AVRO_DIR = join(ROOT, 'libs', 'contracts', 'avro');
const TOPICS_SCRIPT = join(ROOT, 'docker', 'kafka', 'create-topics.sh');

interface AvroField {
  name: string;
  type: unknown;
  default?: unknown;
}
interface AvroRecord {
  namespace: string;
  name: string;
  fields: AvroField[];
}

const files = readdirSync(AVRO_DIR)
  .filter((f) => f.endsWith('.avsc'))
  .sort();
const load = (file: string): AvroRecord => JSON.parse(readFileSync(join(AVRO_DIR, file), 'utf8')) as AvroRecord;

/** The topic lists in create-topics.sh: the in-repo statement of the catalogue's topic set. */
function provisionedTopics(): string[] {
  const sh = readFileSync(TOPICS_SCRIPT, 'utf8');
  const list = (name: string): string[] => {
    const m = new RegExp(`${name}='([^']*)'`).exec(sh);
    return (m?.[1] ?? '').split(/\s+/).filter(Boolean);
  };
  return [...list('STANDARD'), ...list('AUTH')].sort();
}

/** Walks up from the repo looking for the sibling documentation repo (absent in plain CI). */
function findSpec(): string | undefined {
  const override = process.env['KAFKA_EVENTS_SPEC'];
  if (override && existsSync(override)) return override;
  let dir = ROOT;
  for (let i = 0; i < 5; i++) {
    const candidate = join(dir, 'aliceut-ecom-document', 'phase-1', 'technical-design', 'kafka-events.md');
    if (existsSync(candidate)) return candidate;
    dir = dirname(dir);
  }
  return undefined;
}

function collectTypes(node: unknown, out: string[]): void {
  if (typeof node === 'string') out.push(node);
  else if (Array.isArray(node)) node.forEach((n) => collectTypes(n, out));
  else if (node && typeof node === 'object') Object.values(node).forEach((n) => collectTypes(n, out));
}

describe('libs/contracts/avro', () => {
  it('should have exactly one .avsc per provisioned topic and no extras', () => {
    expect(files.map((f) => f.replace(/\.avsc$/, ''))).toEqual(provisionedTopics());
  });

  describe.each(files)('%s', (file) => {
    const topic = file.replace(/\.avsc$/, '');

    it('should parse as a valid Avro schema', () => {
      expect(() => Type.forSchema(load(file) as never)).not.toThrow();
    });

    it('should carry exactly the six envelope fields in order', () => {
      expect(load(file).fields.map((f) => f.name)).toEqual([...ENVELOPE_FIELDS]);
    });

    it('should declare the shared namespace and a payload record named <Event>Payload', () => {
      const schema = load(file);
      const payload = schema.fields.find((f) => f.name === 'payload')?.type as AvroRecord;
      expect(schema.namespace).toBe('com.aliceut.events');
      expect(payload.name).toBe(`${schema.name}Payload`);
    });

    it('should give no envelope field an Avro default (ADR-0034)', () => {
      const withDefault = load(file)
        .fields.filter((f) => 'default' in f)
        .map((f) => f.name);
      expect(withDefault).toEqual([]);
    });

    it('should name its own topic in the file name', () => {
      expect(topic).toMatch(/^[a-z_]+(.[a-z_]+)+$/);
    });

    it('should not use a floating-point type anywhere (money travels as string)', () => {
      const types: string[] = [];
      collectTypes(load(file), types);
      expect(types.filter((t) => t === 'float' || t === 'double')).toEqual([]);
    });
  });

  const spec = findSpec();
  (spec ? it : it.skip)('should match the Avro schemas in the catalogue verbatim', () => {
    const md = readFileSync(spec as string, 'utf8');
    const blocks = [...md.matchAll(/\*\*Avro schema\*\*\r?\n```json\r?\n([\s\S]*?)```/g)].map(
      (m) => JSON.parse(m[1] as string) as AvroRecord,
    );
    const topics = [...md.matchAll(/^### \d+\.\d+ `([^`]+)`/gm)].map((m) => m[1] as string);
    expect(topics).toHaveLength(blocks.length);
    const byTopic = new Map(blocks.map((b, i) => [topics[i] as string, b]));
    expect([...byTopic.keys()].sort()).toEqual(files.map((f) => f.replace(/\.avsc$/, '')));
    for (const file of files) {
      expect(load(file)).toEqual(byTopic.get(file.replace(/\.avsc$/, '')));
    }
  });

  it('should define a nested record identically in every schema that declares it', () => {
    const defs = new Map<string, Map<string, string[]>>();
    const walk = (node: unknown, file: string): void => {
      if (Array.isArray(node)) return node.forEach((n) => walk(n, file));
      if (!node || typeof node !== 'object') return;
      const o = node as Record<string, unknown>;
      if (o['type'] === 'record' && typeof o['name'] === 'string') {
        const seen = defs.get(o['name']) ?? new Map<string, string[]>();
        const key = JSON.stringify(o);
        seen.set(key, [...(seen.get(key) ?? []), file]);
        defs.set(o['name'], seen);
      }
      Object.values(o).forEach((v) => walk(v, file));
    };
    for (const file of files) for (const f of load(file).fields) walk(f.type, file);
    const shared = [...defs.entries()].filter(([, v]) => [...v.values()].flat().length > 1).map(([n]) => n);
    const conflicting = [...defs.entries()].filter(([, v]) => v.size > 1).map(([n]) => n);
    expect({ conflicting, shared: conflicting.length ? shared : [] }).toEqual({ conflicting: [], shared: [] });
  });
});

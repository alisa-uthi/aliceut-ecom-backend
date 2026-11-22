import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { check, generate } from './generate-types';

function schemaDir(files: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avro-types-'));
  for (const [name, schema] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, `${name}.avsc`), JSON.stringify(schema));
  }
  return dir;
}

function envelope(name: string, payload: unknown): unknown {
  return {
    type: 'record',
    name,
    fields: [
      { name: 'event_id', type: 'string' },
      { name: 'payload', type: payload },
    ],
  };
}

describe('tools/avro/generate-types', () => {
  describe('generate', () => {
    it('should turn a payload record into an interface and map the topic to it', () => {
      const dir = schemaDir({
        'thing.changed': envelope('ThingChanged', {
          type: 'record',
          name: 'ThingChangedPayload',
          fields: [
            { name: 'thing_id', type: 'string' },
            { name: 'quantity', type: 'int' },
            { name: 'active', type: 'boolean' },
          ],
        }),
      });

      const out = generate(dir);

      expect(out).toContain('export interface ThingChangedPayload {\n  thing_id: string;\n  quantity: number;\n  active: boolean;\n}');
      expect(out).toContain("'thing.changed': ThingChangedPayload;");
      expect(out).toContain("export const EVENT_TOPICS = [\n  'thing.changed',\n] as const;");
    });

    it('should map ["null", string] to a nullable type and an array of strings to string[]', () => {
      const dir = schemaDir({
        'a.b': envelope('AB', {
          type: 'record',
          name: 'ABPayload',
          fields: [
            { name: 'note', type: ['null', 'string'], default: null },
            { name: 'tags', type: { type: 'array', items: 'string' } },
          ],
        }),
      });

      const out = generate(dir);

      expect(out).toContain('note: string | null;');
      expect(out).toContain('tags: string[];');
    });

    it('should turn an enum into a string-literal union and reference it by name', () => {
      const dir = schemaDir({
        'a.b': envelope('AB', {
          type: 'record',
          name: 'ABPayload',
          fields: [{ name: 'status', type: { type: 'enum', name: 'Status', symbols: ['OPEN', 'CLOSED', 'UNKNOWN'] } }],
        }),
      });

      const out = generate(dir);

      expect(out).toContain("export type Status = 'OPEN' | 'CLOSED' | 'UNKNOWN';");
      expect(out).toContain('status: Status;');
    });

    it('should declare a nested record shared by two schemas once', () => {
      const item = { type: 'record', name: 'Item', fields: [{ name: 'id', type: 'string' }] };
      const dir = schemaDir({
        'a.one': envelope('AOne', { type: 'record', name: 'AOnePayload', fields: [{ name: 'items', type: { type: 'array', items: item } }] }),
        'a.two': envelope('ATwo', { type: 'record', name: 'ATwoPayload', fields: [{ name: 'items', type: { type: 'array', items: item } }] }),
      });

      const out = generate(dir);

      expect(out.match(/export interface Item \{/g)).toHaveLength(1);
    });

    it('should quote a field name that is not a valid identifier', () => {
      const dir = schemaDir({
        'a.b': envelope('AB', { type: 'record', name: 'ABPayload', fields: [{ name: 'x-y', type: 'string' }] }),
      });

      expect(generate(dir)).toContain("'x-y': string;");
    });

    it('should produce identical output on every run', () => {
      const dir = schemaDir({
        'a.b': envelope('AB', { type: 'record', name: 'ABPayload', fields: [{ name: 'id', type: 'string' }] }),
      });

      expect(generate(dir)).toBe(generate(dir));
    });

    it.each([
      ['long', 'long'],
      ['double', 'double'],
      ['bytes', 'bytes'],
      ['a logicalType', { type: 'string', logicalType: 'uuid' }],
      ['a union of two non-null types', ['string', 'int']],
    ])('should refuse %s instead of emitting any', (_label, type) => {
      const dir = schemaDir({
        'a.b': envelope('AB', { type: 'record', name: 'ABPayload', fields: [{ name: 'f', type }] }),
      });

      expect(() => generate(dir)).toThrow(/unsupported|only \["null", X\]|logicalType/);
    });

    it('should refuse two different definitions that share a name', () => {
      const dir = schemaDir({
        'a.one': envelope('AOne', { type: 'record', name: 'AOnePayload', fields: [{ name: 'x', type: { type: 'record', name: 'Item', fields: [{ name: 'id', type: 'string' }] } }] }),
        'a.two': envelope('ATwo', { type: 'record', name: 'ATwoPayload', fields: [{ name: 'x', type: { type: 'record', name: 'Item', fields: [{ name: 'id', type: 'int' }] } }] }),
      });

      expect(() => generate(dir)).toThrow(/already declared with a different definition/);
    });

    it('should refuse a schema whose payload is not a record', () => {
      const dir = schemaDir({ 'a.b': envelope('AB', 'string') });

      expect(() => generate(dir)).toThrow(/payload/);
    });
  });

  describe('check', () => {
    it('should report the committed types file as current for the committed schemas', () => {
      expect(check()).toEqual({ ok: true });
    });

    it('should report a stale file, and a missing one', () => {
      const dir = schemaDir({
        'a.b': envelope('AB', { type: 'record', name: 'ABPayload', fields: [{ name: 'id', type: 'string' }] }),
      });
      const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'avro-out-')), 'types.ts');

      expect(check(dir, out).ok).toBe(false);
      fs.writeFileSync(out, generate(dir));
      expect(check(dir, out)).toEqual({ ok: true });
      fs.writeFileSync(out, `${generate(dir)}// edited by hand\n`);
      expect(check(dir, out).ok).toBe(false);
    });
  });
});

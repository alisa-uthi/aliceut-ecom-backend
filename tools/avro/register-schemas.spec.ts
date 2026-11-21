import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Type } from 'avsc';

import { registerAll, registerOne } from './register-schemas';

/**
 * A local stand-in for Confluent Schema Registry: the routes the script uses, with a real
 * BACKWARD check (avsc resolver: reader = new schema, writer = latest registered).
 */
class FakeRegistry {
  readonly subjects = new Map<string, string[]>();
  readonly compatibility = new Map<string, string>();
  readonly requests: string[] = [];
  private server: Server | undefined;
  url = '';

  async start(): Promise<void> {
    const server = createServer((req, res) => void this.handle(req, res));
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = (raw ? JSON.parse(raw) : {}) as { schema?: string; compatibility?: string };
    const method = req.method ?? '';
    const url = decodeURIComponent(req.url ?? '');
    this.requests.push(`${method} ${url}`);
    const send = (status: number, json: unknown): void => {
      res.writeHead(status, { 'Content-Type': 'application/vnd.schemaregistry.v1+json' });
      res.end(JSON.stringify(json));
    };
    const match = (re: RegExp): string | undefined => re.exec(url)?.[1];
    let subject: string | undefined;
    if (method === 'PUT' && (subject = match(/^\/config\/(.+)$/))) {
      this.compatibility.set(subject, body.compatibility ?? '');
      return send(200, { compatibility: body.compatibility });
    }
    if (method === 'POST' && (subject = match(/^\/subjects\/([^/]+)$/))) {
      const idx = (this.subjects.get(subject) ?? []).indexOf(body.schema ?? '');
      return idx === -1
        ? send(404, { error_code: 40401, message: 'Subject or schema not found' })
        : send(200, { subject, id: idx + 1, version: idx + 1 });
    }
    if (method === 'GET' && (subject = match(/^\/subjects\/([^/]+)\/versions\/latest$/))) {
      const versions = this.subjects.get(subject);
      return versions
        ? send(200, { version: versions.length, schema: versions[versions.length - 1] })
        : send(404, { error_code: 40401, message: 'Subject not found' });
    }
    if (method === 'POST' && (subject = match(/^\/compatibility\/subjects\/([^/]+)\/versions\/latest$/))) {
      const versions = this.subjects.get(subject) ?? [];
      const latest = versions[versions.length - 1];
      let ok = true;
      if (latest !== undefined) {
        try {
          Type.forSchema(JSON.parse(body.schema ?? '{}') as never).createResolver(
            Type.forSchema(JSON.parse(latest) as never),
          );
        } catch {
          ok = false;
        }
      }
      return send(200, { is_compatible: ok });
    }
    if (method === 'POST' && (subject = match(/^\/subjects\/([^/]+)\/versions$/))) {
      const versions = this.subjects.get(subject) ?? [];
      versions.push(body.schema ?? '');
      this.subjects.set(subject, versions);
      return send(200, { id: versions.length });
    }
    return send(500, { error_code: 50001, message: `unhandled ${method} ${url}` });
  }
}

const V1 = {
  type: 'record',
  name: 'Thing',
  namespace: 'com.aliceut.events',
  fields: [{ name: 'a', type: 'string' }],
};
const V2_COMPATIBLE = { ...V1, fields: [...V1.fields, { name: 'b', type: ['null', 'string'], default: null }] };
const V2_INCOMPATIBLE = { ...V1, fields: [...V1.fields, { name: 'b', type: 'string' }] };

describe('register-schemas', () => {
  const fake = new FakeRegistry();
  let dir: string;

  const write = (topic: string, schema: unknown): void =>
    writeFileSync(join(dir, `${topic}.avsc`), JSON.stringify(schema, null, 2));
  const run = (): ReturnType<typeof registerAll> => registerAll({ registryUrl: fake.url, schemaDir: dir });

  beforeAll(() => fake.start());
  afterAll(() => fake.stop());
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'avsc-'));
    fake.subjects.clear();
    fake.compatibility.clear();
    fake.requests.length = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  describe('registerAll', () => {
    it('should set BACKWARD and register a <topic>-value subject when the schema is new', async () => {
      write('thing.created', V1);

      const { ok, results } = await run();

      expect(ok).toBe(true);
      expect(results).toEqual([expect.objectContaining({ subject: 'thing.created-value', outcome: 'registered' })]);
      expect(fake.compatibility.get('thing.created-value')).toBe('BACKWARD');
      expect(fake.subjects.get('thing.created-value')).toHaveLength(1);
    });

    it('should register nothing the second time when the schema is unchanged', async () => {
      write('thing.created', V1);
      await run();

      const second = await run();

      expect(second.ok).toBe(true);
      expect(second.results[0]?.outcome).toBe('unchanged');
      expect(fake.subjects.get('thing.created-value')).toHaveLength(1);
      expect(fake.compatibility.get('thing.created-value')).toBe('BACKWARD');
    });

    it('should register a new version when the change is BACKWARD compatible', async () => {
      write('thing.created', V1);
      await run();
      write('thing.created', V2_COMPATIBLE);

      const { ok, results } = await run();

      expect(ok).toBe(true);
      expect(results[0]?.outcome).toBe('registered');
      expect(fake.subjects.get('thing.created-value')).toHaveLength(2);
    });

    it('should refuse an incompatible change and register nothing', async () => {
      write('thing.created', V1);
      await run();
      write('thing.created', V2_INCOMPATIBLE);

      const { ok, results } = await run();

      expect(ok).toBe(false);
      expect(results[0]?.outcome).toBe('incompatible');
      expect(fake.subjects.get('thing.created-value')).toHaveLength(1);
    });

    it('should keep going and report every subject when one is incompatible', async () => {
      write('a.one', V1);
      write('b.two', V1);
      await run();
      write('a.one', V2_INCOMPATIBLE);
      write('b.two', V2_COMPATIBLE);

      const { ok, results } = await run();

      expect(ok).toBe(false);
      expect(results.map((r) => r.outcome)).toEqual(['incompatible', 'registered']);
    });

    it('should apply the subject prefix when one is given', async () => {
      write('thing.created', V1);

      await registerAll({ registryUrl: fake.url, schemaDir: dir, subjectPrefix: 'zz-' });

      expect([...fake.subjects.keys()]).toEqual(['zz-thing.created-value']);
    });

    it('should report an error outcome when the registry is unreachable', async () => {
      write('thing.created', V1);

      const { ok, results } = await registerAll({ registryUrl: 'http://127.0.0.1:1', schemaDir: dir });

      expect(ok).toBe(false);
      expect(results[0]?.outcome).toBe('error');
    });

    it('should reject an empty schema directory', async () => {
      await expect(run()).rejects.toThrow('no .avsc files');
    });
  });

  describe('registerOne', () => {
    it('should skip the compatibility check for a subject that does not exist yet', async () => {
      await registerOne(fake.url, { subject: 's-value', schema: JSON.stringify(V1) });

      expect(fake.requests.some((r) => r.includes('/compatibility/'))).toBe(false);
    });
  });
});

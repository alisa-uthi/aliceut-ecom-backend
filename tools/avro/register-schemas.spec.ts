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
  /** Fault injection: the next N requests answer this status (or hang, for 0) before normal handling. */
  faults: Array<number> = [];
  /**
   * Confluent's real behaviour for a schema it has already seen under the subject: POST /versions
   * answers 200 with the id of THAT earlier version and registers nothing, so the latest does not
   * change. Off by default, which keeps the older tests on the simple append behaviour.
   */
  dedupeKnownSchemas = false;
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
    const fault = this.faults.shift();
    if (fault === 0) {
      return; // never answer: the client's own timeout must fire
    }
    if (fault !== undefined) {
      return send(fault, { error_code: fault * 100, message: 'injected fault' });
    }
    let subject: string | undefined;
    if (method === 'GET' && (subject = match(/^\/config\/([^?]+)/))) {
      const level = this.compatibility.get(subject);
      return level ? send(200, { compatibilityLevel: level }) : send(404, { error_code: 40408, message: 'no config' });
    }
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
        ? send(200, { version: versions.length, id: versions.length, schema: versions[versions.length - 1] })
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
      const seen = versions.indexOf(body.schema ?? '');
      if (this.dedupeKnownSchemas && seen !== -1) {
        return send(200, { id: seen + 1 });
      }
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
    fake.faults = [];
    fake.dedupeKnownSchemas = false;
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

  describe('"unchanged" compares against the LATEST version only (C10)', () => {
    it('should not call a revert to an earlier version unchanged: it is checked against the latest', async () => {
      write('thing.created', V1);
      await run();
      write('thing.created', V2_COMPATIBLE);
      await run();
      // The file goes back to V1. POST /subjects/{subject} would answer 200 (V1 was registered once),
      // but the live latest is V2, so this is not a no-op.
      write('thing.created', V1);
      fake.requests.length = 0;

      const { results } = await run();

      expect(results[0]?.outcome).not.toBe('unchanged');
      expect(fake.requests.some((r) => r.startsWith('POST /compatibility/subjects/'))).toBe(true);
    });

    it('should report unchanged when the file equals the latest, even if its keys are spelled in another order', async () => {
      write('thing.created', V1);
      await run();
      write('thing.created', { fields: V1.fields, namespace: V1.namespace, name: V1.name, type: V1.type });

      const { results } = await run();

      expect(results[0]?.outcome).toBe('unchanged');
      expect(fake.subjects.get('thing.created-value')).toHaveLength(1);
    });

    it('should never POST /subjects/{subject} to look a schema up: that answers for any prior version', async () => {
      write('thing.created', V1);

      await run();
      await run();

      expect(fake.requests.filter((r) => /^POST \/subjects\/[^/]+$/.test(r))).toEqual([]);
    });
  });

  describe('the registered schema is read back (item 6)', () => {
    const V3_COMPATIBLE = { ...V2_COMPATIBLE, fields: [...V2_COMPATIBLE.fields, { name: 'c', type: ['null', 'string'], default: null }] };

    it('should report an error, not "registered", when the registry answers with an earlier version and the latest is not the file', async () => {
      // V1 -> V2 are registered. The file goes back to V1 (still BACKWARD compatible with V2 as a reader
      // of V2's data? the fake resolver accepts it), and the registry, which has seen V1, returns its
      // OLD id and registers nothing: the latest stays V2.
      write('thing.created', V1);
      await run();
      write('thing.created', V2_COMPATIBLE);
      await run();
      write('thing.created', V1);
      fake.dedupeKnownSchemas = true;

      const { ok, results } = await run();

      expect(ok).toBe(false);
      expect(results[0]?.outcome).toBe('error');
      expect(results[0]?.error).toContain('latest version is not the file');
      expect(fake.subjects.get('thing.created-value')).toHaveLength(2); // nothing was appended
    });

    it('should still report registered when the registry really made the file the latest', async () => {
      write('thing.created', V1);
      await run();
      write('thing.created', V2_COMPATIBLE);
      fake.dedupeKnownSchemas = true;

      const { ok, results } = await run();

      expect(ok).toBe(true);
      expect(results[0]?.outcome).toBe('registered');
    });

    it('should read the latest back exactly once per registration, and not at all for an unchanged subject', async () => {
      write('thing.created', V1);
      await run();
      fake.requests.length = 0;

      await run(); // unchanged: GET latest once (the comparison), no POST /versions

      expect(fake.requests.filter((r) => r.startsWith('POST /subjects/') && r.endsWith('/versions'))).toEqual([]);
      write('thing.created', V3_COMPATIBLE);
      fake.requests.length = 0;
      await run();
      expect(fake.requests.filter((r) => r.endsWith('/versions/latest') && r.startsWith('GET'))).toHaveLength(2); // before and after
    });
  });

  describe('a registry outage is global, and the run has a total deadline (item 6)', () => {
    const quick = { timeoutMs: 100, retries: 1, retryBaseMs: 1 };

    it('should stop at the first subject whose transient fault outlasts its retries, not repeat it for every subject', async () => {
      write('a.one', V1);
      write('b.two', V1);
      write('c.three', V1);
      fake.faults = Array(50).fill(503);

      const { ok, results } = await registerAll({ registryUrl: fake.url, schemaDir: dir, http: quick });

      expect(ok).toBe(false);
      expect(results.map((r) => r.outcome)).toEqual(['error', 'error', 'error']);
      expect(results[0]?.error).toContain('HTTP 503');
      expect(results[1]?.error).toContain('not attempted: the registry is unavailable');
      expect(results[2]?.error).toContain('not attempted: the registry is unavailable');
      // 1 try + 1 retry for the first subject only
      expect(fake.requests.filter((r) => r.startsWith('GET /config/'))).toHaveLength(2);
    });

    it('should NOT stop the run for a subject-specific failure such as an incompatible schema', async () => {
      write('a.one', V1);
      write('b.two', V1);
      await run();
      write('a.one', V2_INCOMPATIBLE);
      write('b.two', V2_COMPATIBLE);

      const { results } = await run();

      expect(results.map((r) => r.outcome)).toEqual(['incompatible', 'registered']);
    });

    it('should stop when the total deadline passes, reporting the remaining subjects as not attempted', async () => {
      write('a.one', V1);
      write('b.two', V1);
      fake.faults = [0, 0, 0, 0, 0, 0]; // every request hangs

      const started = Date.now();
      const { ok, results } = await registerAll({
        registryUrl: fake.url,
        schemaDir: dir,
        http: { timeoutMs: 5000, retries: 3, retryBaseMs: 1 },
        deadlineMs: 250,
      });

      expect(Date.now() - started).toBeLessThan(3000); // not 5 s per call x retries
      expect(ok).toBe(false);
      expect(results[1]?.error).toContain('not attempted');
    });

    it('should clamp a call to what is left of the deadline, so one slow call cannot outlive the run', async () => {
      write('a.one', V1);
      fake.faults = [0];

      const started = Date.now();
      await registerAll({ registryUrl: fake.url, schemaDir: dir, http: { timeoutMs: 10_000, retries: 0, retryBaseMs: 1 }, deadlineMs: 200 });

      expect(Date.now() - started).toBeLessThan(2000);
    });

    it('should default the total deadline to 60 s', () => {
      expect(jest.requireActual<{ DEFAULT_DEADLINE_MS: number }>('./register-schemas').DEFAULT_DEADLINE_MS).toBe(60_000);
    });
  });

  describe('subject config is read before it is written (C10)', () => {
    it('should PUT /config only when the level differs, and not on a second run', async () => {
      write('thing.created', V1);

      await run();
      const firstPuts = fake.requests.filter((r) => r.startsWith('PUT /config/')).length;
      fake.requests.length = 0;
      await run();

      expect(firstPuts).toBe(1);
      expect(fake.requests.filter((r) => r.startsWith('PUT '))).toEqual([]);
      expect(fake.requests.some((r) => r.startsWith('GET /config/thing.created-value'))).toBe(true);
    });

    it('should correct a subject whose level is not BACKWARD', async () => {
      write('thing.created', V1);
      await run();
      fake.compatibility.set('thing.created-value', 'NONE');

      await run();

      expect(fake.compatibility.get('thing.created-value')).toBe('BACKWARD');
    });
  });

  describe('timeouts and retries (C10)', () => {
    const quick = { timeoutMs: 150, retries: 3, retryBaseMs: 1 };

    it('should retry a 5xx and then succeed', async () => {
      write('thing.created', V1);
      fake.faults = [503, 502];

      const { ok, results } = await registerAll({ registryUrl: fake.url, schemaDir: dir, http: quick });

      expect(ok).toBe(true);
      expect(results[0]?.outcome).toBe('registered');
    });

    it('should retry a request that times out, then succeed', async () => {
      write('thing.created', V1);
      fake.faults = [0];

      const { ok } = await registerAll({ registryUrl: fake.url, schemaDir: dir, http: quick });

      expect(ok).toBe(true);
    });

    it('should give up after three retries on a persistent 5xx and report an error', async () => {
      write('thing.created', V1);
      fake.faults = [500, 500, 500, 500, 500, 500];

      const { ok, results } = await registerAll({ registryUrl: fake.url, schemaDir: dir, http: quick });

      expect(ok).toBe(false);
      expect(results[0]).toMatchObject({ outcome: 'error', error: expect.stringContaining('HTTP 500') as string });
      expect(fake.requests.filter((r) => r.startsWith('GET /config/'))).toHaveLength(4); // 1 try + 3 retries
    });

    it('should NOT retry a 4xx', async () => {
      write('thing.created', V1);
      fake.faults = [422];

      const { results } = await registerAll({ registryUrl: fake.url, schemaDir: dir, http: quick });

      expect(results[0]?.outcome).toBe('error');
      expect(fake.requests.filter((r) => r.startsWith('GET /config/'))).toHaveLength(1);
    });

    it('should time out a hung registry rather than wait forever', async () => {
      write('thing.created', V1);
      fake.faults = [0, 0, 0, 0];
      const started = Date.now();

      const { ok } = await registerAll({ registryUrl: fake.url, schemaDir: dir, http: { timeoutMs: 100, retries: 3, retryBaseMs: 1 } });

      expect(ok).toBe(false);
      expect(Date.now() - started).toBeLessThan(5000);
    });

    it('should default to a 10 s timeout and 3 retries', () => {
       
      expect(jest.requireActual<{ DEFAULTS: unknown }>('./register-schemas').DEFAULTS).toEqual({
        timeoutMs: 10_000,
        retries: 3,
        retryBaseMs: 500,
      });
    });
  });

  describe('registerOne', () => {
    it('should skip the compatibility check for a subject that does not exist yet', async () => {
      await registerOne(fake.url, { subject: 's-value', schema: JSON.stringify(V1) });

      expect(fake.requests.some((r) => r.includes('/compatibility/'))).toBe(false);
    });
  });
});

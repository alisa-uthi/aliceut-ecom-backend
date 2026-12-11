import { joinUrl } from '../../health/adapters/http-ping';
import { fetchText, type OutboundFetch } from '../outbound-http';

export interface EsResponse {
  status: number;
  /** The raw response text, for callers that parse or quote it themselves. */
  text: string;
  /** `text` parsed as JSON (lazily, once); the text itself when it is not JSON; `undefined` when empty. */
  body: unknown;
}

export function isSuccess(response: { status: number; body?: unknown }): boolean {
  return response.status >= 200 && response.status < 300;
}

/** `error.type` of an Elasticsearch error body, when the body has that shape. */
export function esErrorType(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) {
    return undefined;
  }
  const error = (body as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const type = (error as { type?: unknown }).type;
  return typeof type === 'string' ? type : undefined;
}

function parseJson(text: string): unknown {
  if (text.length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/**
 * `ELASTICSEARCH_NODE` over plain HTTP. Returns whatever status the node answered; a call that got no complete
 * answer throws `OutboundHttpError`. Each app maps that to its own error.
 */
export class ElasticsearchClient {
  constructor(
    private readonly node: string,
    private readonly timeoutMs = 10_000,
    private readonly fetchFn: OutboundFetch = (url, init) => fetch(url, init),
  ) {}

  /** `timeoutMs` overrides the constructor default for this one call (a by-query update outlives a by-id one). */
  async request(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<EsResponse> {
    return this.requestRaw(method, path, body === undefined ? undefined : JSON.stringify(body), timeoutMs);
  }

  /** Same call with a body that is already serialized. */
  async requestRaw(method: string, path: string, body?: string, timeoutMs?: number): Promise<EsResponse> {
    const response = await fetchText(this.fetchFn, joinUrl(this.node, path), {
      method,
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body }),
      timeoutMs: timeoutMs ?? this.timeoutMs,
    });
    const text = response.bodyText;
    let parsed: { value: unknown } | undefined;
    // Lazy: the product search reads `text` and parses it once itself; only callers that read `body` pay for the parse.
    return {
      status: response.status,
      text,
      get body(): unknown {
        parsed ??= { value: parseJson(text) };
        return parsed.value;
      },
    };
  }
}

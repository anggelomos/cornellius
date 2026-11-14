import http from 'node:http';

/** What artifact-hub's agent port returns for an artifact (its "agent view") */
export type Artifact = {
  id: string;
  url: string;
  status: 'awaiting' | 'responded' | 'working' | 'view' | 'done';
  expired: boolean;
  data: unknown;
  response: { value: unknown; via: string; submittedAt: string } | null;
};

export class HubError extends Error {
  readonly status: number | undefined;
  constructor(status: number | undefined, message: string) {
    super(`artifact-hub${status ? ` ${status}` : ''}: ${message}`);
    this.name = 'HubError';
    this.status = status;
  }
}

/**
 * Client for artifact-hub's agent port (127.0.0.1:7173, no auth, loopback only). It uses node:http, not fetch:
 * Node's fetch sends Sec-Fetch-Mode, and the agent port refuses anything that looks like a browser (decision 52).
 */
export function createHubClient(baseUrl = 'http://127.0.0.1:7173', { timeoutMs = 15_000 } = {}) {
  const base = new URL(baseUrl);

  function request<T>(method: string, path: string, body?: unknown, ms = timeoutMs): Promise<T> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const req = http.request(
        {
          host: base.hostname,
          port: base.port,
          method,
          path,
          headers: { Accept: 'application/json', ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}) },
          timeout: ms,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json: Record<string, unknown> = {};
            try {
              json = text ? JSON.parse(text) : {};
            } catch {
              return reject(new HubError(res.statusCode, `not JSON: ${text.slice(0, 200)}`));
            }
            if (res.statusCode !== 200) return reject(new HubError(res.statusCode, String(json.error ?? text.slice(0, 200))));
            resolve(json as T);
          });
        },
      );
      req.on('timeout', () => req.destroy(new HubError(undefined, `no answer in ${ms} ms`)));
      req.on('error', (err) => reject(err instanceof HubError ? err : new HubError(undefined, err.message)));
      if (payload) req.write(payload);
      req.end();
    });
  }

  return {
    ping: () => request<{ hub: string; publicUrl: string; devices: number }>('GET', '/api/ping'),
    create: (a: { title: string; project: string; type: string; html: string; data?: unknown }) => request<Artifact>('POST', '/api/artifacts', a),
    update: (id: string, patch: { html?: string; data?: unknown; status?: Artifact['status'] }) => request<Artifact>('PATCH', `/api/artifacts/${encodeURIComponent(id)}`, patch),
    get: (id: string) => request<Artifact>('GET', `/api/artifacts/${encodeURIComponent(id)}`),
    /** Deletes an artifact (the end-to-end check removes its test page) */
    remove: (id: string) => request<unknown>('DELETE', `/api/artifacts/${encodeURIComponent(id)}`),
    /** A one-time code that pairs a browser with the hub (the end-to-end check pairs its throwaway browser) */
    pairCode: () => request<{ code: string; pairUrl: string }>('POST', '/api/pair-codes', {}),
    /** Long poll (the hub caps it at 60 s): returns once I've responded, the artifact is done, expired or gone, or time's up */
    wait: (id: string, seconds = 55) => request<Artifact>('GET', `/api/artifacts/${encodeURIComponent(id)}/wait?timeout=${seconds}`, undefined, (seconds + 15) * 1000),
  };
}

export type HubClient = ReturnType<typeof createHubClient>;

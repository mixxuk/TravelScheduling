// Builds the replacement `fetch` that a preload (`node --import`) installs in the server process. Nothing in src/ imports
// it: without the preload the server's fetch is untouched. Plain Node loads this file with type stripping, so it uses
// erasable TypeScript only and has no runtime imports.
import type { FaultInjector } from './faults';

/** Answers one simulated host; `body` is the request body text (the adapters send JSON strings). */
export type HostAnswer = (url: URL, body: string | undefined) => Response | Promise<Response>;

export interface FakeGoogleOptions {
  /** Where every request to a host outside `hosts` goes (unless blocked below). */
  realFetch: typeof fetch;
  hosts: Readonly<Record<string, HostAnswer>>;
  /** Delay and failures applied to every simulated answer; omitted, answers are immediate. */
  faults?: Pick<FaultInjector, 'run'>;
  /** Answer any other `googleapis.com` host with 404 so no request can reach Google with whatever key is configured. */
  blockOtherGoogleHosts?: boolean;
}

const isGoogleApi = (hostname: string) => hostname === 'googleapis.com' || hostname.endsWith('.googleapis.com');
const notSimulated = (hostname: string) => new Response(JSON.stringify({ error: `fake Google: ${hostname} is not simulated` }),
  { status: 404, headers: { 'content-type': 'application/json' } });

export function createFakeGoogleFetch(options: FakeGoogleOptions): typeof fetch {
  const { realFetch, hosts, faults, blockOtherGoogleHosts = false } = options;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request?.url ?? String(input));
    const answer = Object.hasOwn(hosts, url.hostname) ? hosts[url.hostname] : undefined;
    if (!answer) return blockOtherGoogleHosts && isGoogleApi(url.hostname) ? notSimulated(url.hostname) : realFetch(input, init);
    const body = typeof init?.body === 'string' ? init.body : request ? await request.clone().text() : undefined;
    const respond = () => answer(url, body);
    return faults ? faults.run(init?.signal ?? request?.signal ?? undefined, respond) : respond();
  }) as typeof fetch;
}

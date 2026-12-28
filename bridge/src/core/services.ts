import type { FundingServices } from './types.ts';

/** Keep a host method's receiver without rebinding the browser's native fetch. */
export function captureFetch(host: { fetch?: typeof fetch }) {
  const request = host.fetch;
  return request === globalThis.fetch ? request : request?.bind(host);
}

/** A host can reuse its options as soon as provider construction starts. */
export function captureServices(host: FundingServices): FundingServices {
  return {
    discoverArcDeposits: host.discoverArcDeposits,
    transport: host.transport?.bind(host),
    midenRpcUrl: host.midenRpcUrl,
    getNoteBlock: host.getNoteBlock?.bind(host),
    fetch: captureFetch(host),
  };
}

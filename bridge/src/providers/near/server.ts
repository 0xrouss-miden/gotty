import { captureFetch } from '../../core/services.ts';
import { boundedJson, requestOptions } from './http.ts';
import { intent, parseNearTransfer, quoteRequest, requireLive, review } from './quote.ts';
import { readStatus } from './status.ts';

const api = 'https://1click.chaindefuser.com/v0/';
const headers = { 'Cache-Control': 'no-store' };

function keys(value: object, accepted: string[]) {
  if (Object.keys(value).some(key => !accepted.includes(key))) throw new Error('Unexpected field.');
}

/** Mount on a same-origin POST route behind host authentication and rate limits. */
export function createNearHandler(services: { apiKey: string; fetch?: typeof fetch }) {
  const { apiKey } = services;
  const request = captureFetch(services) ?? fetch;
  if (typeof window !== 'undefined' || typeof apiKey !== 'string' || !/^[!-~]+$/.test(apiKey)) {
    throw new Error('Configure a server-only 1Click credential.');
  }

  return async function handleNear(input: Request): Promise<Response> {
    let code = 400;
    const { signal } = input;
    async function upstream(path: string, data?: object) {
      code = 502;
      const options = requestOptions(signal, data, path === 'quote' ? 30_000 : 15_000);
      const response = await request(api + path, { ...options, headers: {
        ...options.headers, Authorization: 'Bearer ' + apiKey,
      } });
      if (!response.ok) throw new Error('1Click unavailable.');
      const result = await boundedJson(response, 131_072);
      signal.throwIfAborted();
      return result;
    }

    try {
      signal.throwIfAborted();
      const origin = input.headers.get('origin');
      if (input.method !== 'POST' || input.headers.get('content-type')?.split(';')[0] !== 'application/json' ||
          (origin && origin !== new URL(input.url).origin)) throw new Error('Invalid request.');
      const body = await boundedJson(input) as { action: string; transfer?: unknown };
      let result: unknown;
      if (body.action === 'quote') {
        keys(body, ['action', 'route', 'sender', 'recipient', 'amount']);
        const params = intent(body);
        const terms = quoteRequest(params);
        const transfer = review(await upstream('quote', terms), params, terms.deadline);
        requireLive(transfer);
        result = transfer.quote;
      } else {
        keys(body, ['action', 'transfer']);
        const transfer = parseNearTransfer(body.transfer, intent(body.transfer));
        const { sourceHash, phase } = transfer;
        if (phase !== 'attempted') throw new Error('Missing deposit checkpoint.');
        const depositAddress = transfer.quote.quote.depositAddress!;
        if (body.action === 'status') {
          result = readStatus(await upstream('status?depositAddress=' + encodeURIComponent(depositAddress)), transfer);
        } else if (body.action === 'notify' && sourceHash) {
          readStatus(await upstream('deposit/submit', { depositAddress, txHash: sourceHash }), transfer);
          result = { acknowledged: true };
        } else throw new Error('Invalid action.');
      }
      // Never pass through provider errors, headers or a reflected credential.
      if (JSON.stringify(result).includes(apiKey)) throw new Error('Unexpected response.');
      return Response.json(result, { headers });
    } catch {
      return Response.json({ error: code === 400 ? 'Invalid NEAR request.' : 'NEAR service unavailable.' }, { status: code, headers });
    }
  };
}

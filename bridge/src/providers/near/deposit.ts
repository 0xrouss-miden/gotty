import { base64 } from '@scure/base';
import { encodeFunctionData, erc20Abi, getAddress } from 'viem';
import type { FundingCall } from '../../core/types.ts';
import { boundedJson, requestOptions } from './http.ts';
import { freeze, units, type NearTransfer } from './quote.ts';
import { nearRoute } from './routes.ts';

const solanaMainnet = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const gas = 30_000_000_000_000n;

type TokenCall = Readonly<{ gas: bigint; deposit: bigint } & (
  | { methodName: 'storage_deposit'; args: { account_id: string; registration_only: true } }
  | { methodName: 'ft_transfer'; args: { receiver_id: string; amount: string } }
)>;

export type NearDeposit = Readonly<
  | ({ family: 'evm' } & FundingCall)
  | { family: 'bitcoin'; network: 'mainnet'; from: string; to: string; satoshis: bigint }
  | ({ family: 'solana'; genesisHash: typeof solanaMainnet; from: string; to: string } & (
      | { instruction: 'transfer'; lamports: bigint }
      | { instruction: 'transferChecked'; mint: string; decimals: number; amount: bigint; createAssociatedTokenAccountIdempotent: true }
    ))
  | { family: 'near'; network: 'mainnet'; signerId: string; receiverId: string; actions: readonly TokenCall[] }
>;

// Read only NEP-141 storage views. Signing and broadcasting stay with the host.
async function storage(contract: string, receiver: string, request: typeof fetch, signal: AbortSignal) {
  async function view(method: string, args: object) {
    const response = await request('https://rpc.mainnet.fastnear.com', requestOptions(signal, {
      jsonrpc: '2.0', id: 'gotty', method: 'query',
      params: { request_type: 'call_function', finality: 'final', account_id: contract, method_name: method,
        args_base64: base64.encode(new TextEncoder().encode(JSON.stringify(args))) },
    }));
    if (!response.ok) throw new Error('NEAR token storage is unavailable.');
    const data = await boundedJson(response) as { id: string; result?: { result: number[] } };
    const bytes = data.result?.result;
    if (data.id !== 'gotty' || !Array.isArray(bytes) || !bytes.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) {
      throw new Error('Invalid NEAR storage response.');
    }
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(bytes))) as null | { total?: string; min?: string };
  }
  const balance = await view('storage_balance_of', { account_id: receiver });
  if (units(balance?.total)) return;
  if (balance === null) {
    const minimum = (await view('storage_balance_bounds', {}))?.min;
    if (units(minimum) && BigInt(minimum) < (1n << 128n)) return BigInt(minimum);
  }
  throw new Error('Invalid NEAR storage balance.');
}

/** Always derive instructions from a verified quote and the pinned route. */
export async function depositPlan(transfer: NearTransfer, request: typeof fetch, signal: AbortSignal): Promise<NearDeposit> {
  const route = nearRoute(transfer.route);
  const from = transfer.sender;
  const to = transfer.quote.quote.depositAddress!;
  const amount = BigInt(transfer.amount);
  switch (route.network) {
    case 'bitcoin':
      return freeze({ family: 'bitcoin', network: 'mainnet', from, to, satoshis: amount } as const);
    case 'solana': {
      const payment = { family: 'solana', genesisHash: solanaMainnet, from, to } as const;
      return route.mint
        ? freeze({ ...payment, instruction: 'transferChecked', mint: route.mint, decimals: route.decimals,
          amount, createAssociatedTokenAccountIdempotent: true } as const)
        : freeze({ ...payment, instruction: 'transfer', lamports: amount } as const);
    }
    case 'near': {
      const deposit = await storage(route.contractId, to, request, signal);
      const actions: TokenCall[] = [];
      // An unregistered account may need registration even if the minimum is zero.
      if (deposit !== undefined) actions.push({ methodName: 'storage_deposit', gas, deposit, args: { account_id: to, registration_only: true } });
      actions.push({ methodName: 'ft_transfer', gas, deposit: 1n, args: { receiver_id: to, amount: transfer.amount } });
      return freeze({ family: 'near', network: 'mainnet', signerId: from, receiverId: route.contractId, actions } as const);
    }
    default: {
      const recipient = getAddress(to);
      const payment = { family: 'evm', from: getAddress(from), chainId: route.chainId } as const;
      if (!route.token) return Object.freeze({ ...payment, to: recipient, data: '0x', value: amount });
      const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [recipient, amount] });
      return Object.freeze({ ...payment, to: getAddress(route.token), data, value: 0n });
    }
  }
}

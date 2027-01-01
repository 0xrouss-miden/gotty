import { hexBytes } from '../hex.ts';
import { bech32m } from '@scure/base';
import type { MidenNetworkName } from './deployment.ts';

// Address.fromAccountId(id, 'BasicWallet').toBech32(network) appends this encoded interface.
const basicWallet = '_qr7qqq9wr6w';

/** Decode the SDK's raw or routable account ID without loading the native runtime in a frame. */
export function addressHex(address: unknown, network: MidenNetworkName, requireBasic = false): string | undefined {
  const prefix = network === 'mainnet' ? 'mm' : network === 'testnet' ? 'mtst' : undefined;
  if (!prefix || typeof address !== 'string' || address.length > 49) return;
  const basic = address.endsWith(basicWallet);
  if (requireBasic && (!basic || address !== address.toLowerCase())) return;
  if (!basic && /^0x[0-9a-f]{30}$/i.test(address)) return address.toLowerCase();
  const bare = basic ? address.slice(0, -basicWallet.length) : address;
  const decoded = bare.length === prefix.length + 33 && bech32m.decodeUnsafe(bare);
  const bytes = decoded && decoded.prefix === prefix && bech32m.fromWordsUnsafe(decoded.words);
  if (!bytes || bytes.length !== 16 || bytes[0] !== 0xe8) return;
  const id = '0x' + hexBytes(bytes.subarray(1));
  // Miden AccountId V1 consists of two big-endian felts with a zero final suffix byte omitted.
  if (!requireBasic || (id[17] === '1' && id.slice(2, 18) < 'ffffffff00000001' && id[18] < '8')) return id;
}

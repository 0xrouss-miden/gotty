import { bech32m, hex } from '@scure/base';

// Address.fromAccountId(id, 'BasicWallet').toBech32(NetworkId.testnet()) appends this encoded interface.
const basicWallet = '_qr7qqq9wr6w';

export function testnetAccountHex(address: string): string | undefined {
  const bare = address.endsWith(basicWallet) ? address.slice(0, -basicWallet.length) : address;
  const decoded = bare.length === 37 && bech32m.decodeUnsafe(bare);
  const bytes = decoded && decoded.prefix === 'mtst' && bech32m.fromWordsUnsafe(decoded.words);
  if (bytes && bytes.length === 16 && bytes[0] === 0xe8) return '0x' + hex.encode(bytes.subarray(1));
}

export function isBasicWalletAddress(address: unknown): address is string {
  if (typeof address !== 'string' || address.length !== 37 + basicWallet.length ||
      !address.endsWith(basicWallet) || address !== address.toLowerCase()) return false;
  const id = testnetAccountHex(address);
  // Miden AccountId V1: two big-endian felts, last suffix byte omitted (always zero).
  // The issuer's asset class comes from the vault. The account ID encodes no fungible-only type.
  return id !== undefined && id[17] === '1' && id.slice(2, 18) < 'ffffffff00000001' && id[18] < '8';
}

export const midenTestnet = Object.freeze({
  guardianUrl: 'https://guardian-testnet.openzeppelin.com',
  rpcUrl: 'https://rpc.testnet.miden.io',
  proverUrl: 'https://tx-prover.testnet.miden.io',
  tokenId: 'mtst1apxtmjhlua0s5vt5sg3ymtnyxclasaf0',
  noteTransportUrl: 'https://transport.testnet.miden.io',
});

export interface MidenNetwork {
  guardianUrl: string;
  rpcUrl: string;
  proverUrl: string;
  tokenId: string;
  noteTransportUrl?: string;
}

/** Capture the host's network before a wallet prompt can change its settings. */
export function snapshotNetwork({ guardianUrl, rpcUrl, proverUrl, tokenId, noteTransportUrl }: MidenNetwork): MidenNetwork {
  return { guardianUrl, rpcUrl, proverUrl, tokenId, noteTransportUrl };
}

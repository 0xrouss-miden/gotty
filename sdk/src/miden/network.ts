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

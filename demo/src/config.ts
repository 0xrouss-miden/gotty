import { midenTestnet, type MidenNetwork } from '@gotty/miden';

export const environmentId = import.meta.env.VITE_DYNAMIC_ENVIRONMENT_ID?.trim() ?? '';

export const midenConfig: Required<MidenNetwork> = {
  ...midenTestnet,
  guardianCommitment: import.meta.env.VITE_GUARDIAN_COMMITMENT || midenTestnet.guardianCommitment,
  guardianUrl: import.meta.env.VITE_GUARDIAN_URL || midenTestnet.guardianUrl,
  rpcUrl: import.meta.env.VITE_MIDEN_RPC_URL || midenTestnet.rpcUrl,
  proverUrl: import.meta.env.VITE_MIDEN_PROVER_URL || midenTestnet.proverUrl,
  tokenId: import.meta.env.VITE_MIDEN_TOKEN_ID || midenTestnet.tokenId,
  noteTransportUrl: import.meta.env.VITE_MIDEN_NOTE_TRANSPORT_URL || midenTestnet.noteTransportUrl,
};

export const faucetUrl = import.meta.env.VITE_MIDEN_FAUCET_URL || 'https://faucet.testnet.miden.io';
export const explorerUrl = 'https://testnet.midenscan.com';

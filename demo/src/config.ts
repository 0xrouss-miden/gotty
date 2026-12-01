import type { MidenPilotConfig } from '@gotty/miden-dynamic/miden';

export const environmentId = import.meta.env.VITE_DYNAMIC_ENVIRONMENT_ID?.trim() ?? '';

export const midenConfig: MidenPilotConfig = {
  guardianUrl: import.meta.env.VITE_GUARDIAN_URL || 'https://guardian-testnet.openzeppelin.com',
  rpcUrl: import.meta.env.VITE_MIDEN_RPC_URL || 'https://rpc.testnet.miden.io',
  proverUrl: import.meta.env.VITE_MIDEN_PROVER_URL || 'https://tx-prover.testnet.miden.io',
  tokenId: import.meta.env.VITE_MIDEN_TOKEN_ID || 'mtst1apxtmjhlua0s5vt5sg3ymtnyxclasaf0',
  noteTransportUrl: import.meta.env.VITE_MIDEN_NOTE_TRANSPORT_URL || undefined,
};

export const faucetUrl = import.meta.env.VITE_MIDEN_FAUCET_URL || 'https://faucet.testnet.miden.io';
export const explorerUrl = 'https://testnet.midenscan.com';
export const tokenSymbol = 'USDCx';

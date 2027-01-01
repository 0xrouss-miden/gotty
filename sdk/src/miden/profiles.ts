import { mainnetGenesis, testnetGenesis } from './deployment.ts';

export const midenTestnet = /* @__PURE__ */ Object.freeze({
  network: 'testnet',
  genesisCommitment: testnetGenesis,
  guardianUrl: 'https://guardian-testnet.openzeppelin.com',
  guardianCommitment: '0x6b3e7eda3e144c8f58980385492da4cc1e474a691771704b8f99da441609990f',
  rpcUrl: 'https://rpc.testnet.miden.io',
  proverUrl: 'https://tx-prover.testnet.miden.io',
  tokenId: 'mtst1apxtmjhlua0s5vt5sg3ymtnyxclasaf0',
  tokenDecimals: 6,
  noteTransportUrl: 'https://transport.testnet.miden.io',
} as const);

/** The current Mainnet deployment (Cedar). A future genesis needs a separate profile and migration. */
export const midenMainnet = /* @__PURE__ */ Object.freeze({
  network: 'mainnet',
  genesisCommitment: mainnetGenesis,
  guardianUrl: 'https://guardian.cedar.internal.lambdaclass.com',
  guardianCommitment: '0xa12b878677dbe26ebdecc9cb1bede899f4694d886ae7e13a1b1c82f1241e886f',
  rpcUrl: 'https://rpc.mainnet.miden.io',
  proverUrl: 'https://tx-prover.mainnet.miden.io',
  tokenId: 'mm1arnfum9xuwwlrvgvrefejwvlavn3vk24',
  tokenDecimals: 6,
  noteTransportUrl: 'https://transport.mainnet.miden.io',
} as const);

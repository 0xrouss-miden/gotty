import type { TestContext } from 'node:test';
import { AccountId, type MidenClient, RpcClient } from '@miden-sdk/miden-sdk';
import { midenTestnet } from '../../src/miden/network.ts';

/** Model the empty proof the node returns until the account's first transaction. */
export function mockUndeployed(t: TestContext, commitment = () => '0x' + '0'.repeat(64)) {
  return t.mock.method(RpcClient.prototype, 'getAccountProof', async (id: AccountId) => ({
    accountId: () => AccountId.fromHex(id.toString()), blockNum: () => 1,
    accountCommitment: () => ({ toHex: commitment }),
  }));
}

/** MockChain has no RPC. Model only its network reads, keeping the native account, note and proving paths. */
export function mockDeployment(t: TestContext, client: MidenClient, genesisCommitment: string = midenTestnet.genesisCommitment) {
  t.mock.method(client, 'checkHealth', async () => ({ reachable: true, genesisCommitment }));
  t.mock.method(client.chain, 'getBlockHeader', async (block: number) => ({ blockNum: () => block, commitment: () => ({ toHex: () => genesisCommitment }) }));
  // Payment fixtures substitute a minted issuer for MockChain's zero-fee placeholder.
  t.mock.method(client, 'protocolConfig', async () => {
    const issuer = await client.feeFaucetId();
    return { feeFaucetId: () => issuer };
  });
}

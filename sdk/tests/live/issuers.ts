import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountId, BasicFungibleFaucetComponent, Endpoint, RpcClient } from '@miden-sdk/miden-sdk';
import { getMidenAsset, knownIssuers } from '../../src/miden/asset-metadata.ts';
import { midenMainnet, midenTestnet } from '../../src/miden/profiles.ts';

// Public, pinned issuer accounts only. No account discovery, wallet, registration, Guardian or submission.
for (const { network, genesisCommitment, rpcUrl } of [midenTestnet, midenMainnet]) {
  test(network + ' issuer identities, commitments, on-chain symbols and decimals', { timeout: 120_000 }, async t => {
    const rpc = new RpcClient(new Endpoint(rpcUrl));
    const genesis = await rpc.getBlockHeaderByNumber(0);
    assert.equal(genesis.blockNum(), 0);
    assert.equal(genesis.commitment().toHex(), genesisCommitment);
    for (const id of knownIssuers(network)) {
      const expected = getMidenAsset(network, id)!;
      const details = await rpc.getAccountDetails(AccountId.fromHex(id));
      const account = details.account();
      assert.ok(account);
      assert.equal(account.id().toString(), expected.faucetId);
      assert.equal(account.to_commitment().toHex(), details.commitment().toHex());
      const metadata = BasicFungibleFaucetComponent.fromAccount(account);
      assert.equal(metadata.symbol().toString(), expected.symbol.toUpperCase());
      assert.equal(metadata.decimals(), expected.decimals);
      t.diagnostic(expected.symbol + ' • ' + expected.decimals + ' decimals');
    }
  });
}

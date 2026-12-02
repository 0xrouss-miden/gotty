import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectEvmSigner } from '@gotty/miden';
import { verifyTypedData, Wallet } from 'ethers';
import { fromEthersSigner } from '../shared/ethersWallet.ts';

test('an ethers signer authorizes the original Guardian transaction for the selected address', async t => {
  const selected = Wallet.createRandom();
  const binding = await connectEvmSigner({
    wallet: fromEthersSigner(selected.address, selected),
    signal: new AbortController().signal,
  });
  t.after(() => binding.close());

  const message = { txSummaryHash: '0x01' + '00'.repeat(31) };
  const signature = await binding.signer.signCommitment(message.txSummaryHash);
  const signer = verifyTypedData(
    { name: 'Miden Transaction', version: '1' },
    { MidenTransaction: [{ name: 'txSummaryHash', type: 'bytes32' }] },
    message,
    signature,
  );
  assert.equal(signer, selected.address);
});

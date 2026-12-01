import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { recoverTypedDataAddress, type TypedDataDefinition } from 'viem';
import { connectGuardianSigner, type SignTypedData } from '../src/dynamic/signer.ts';

const commitment = `0x01${'00'.repeat(31)}`;

test('Guardian sends the unchanged transaction typed data to the selected wallet', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  let signed: TypedDataDefinition | undefined;
  const signer = await connectGuardianSigner(account.address, async data => {
    signed = data;
    return account.signTypedData(data);
  }, () => {});
  const signature = await signer.signCommitment(commitment);
  assert.equal(signed?.primaryType, 'MidenTransaction');
  assert.equal(signed?.domain?.name, 'Miden Transaction');
  assert.equal((signed?.message as { txSummaryHash: string }).txSummaryHash, commitment);
  assert.equal(await recoverTypedDataAddress({ ...signed!, signature: signature as `0x${string}` }), account.address);
});

test('Guardian rejects a replacement wallet and a modified transaction signature', async () => {
  const selected = privateKeyToAccount(generatePrivateKey());
  const other = privateKeyToAccount(generatePrivateKey());
  let sign: SignTypedData = selected.signTypedData;
  const signer = await connectGuardianSigner(selected.address, data => sign(data), () => {});
  sign = other.signTypedData;
  await assert.rejects(signer.signCommitment(commitment), /different key/);
  sign = data => selected.signTypedData({ ...data, message: { ...data.message, txSummaryHash: `0x02${'00'.repeat(31)}` } } as TypedDataDefinition);
  await assert.rejects(signer.signCommitment(commitment), /different key/);
});

test('the bridge discards a signature if the identity changes while the wallet is signing', async () => {
  const selected = privateKeyToAccount(generatePrivateKey());
  const lifetime = new AbortController();
  let revokeAfterSignature = false;
  const signer = await connectGuardianSigner(selected.address, async data => {
    const signature = await selected.signTypedData(data);
    if (revokeAfterSignature) lifetime.abort();
    return signature;
  }, () => lifetime.signal.throwIfAborted());
  revokeAfterSignature = true;
  await assert.rejects(signer.signCommitment(commitment), { name: 'AbortError' });
});

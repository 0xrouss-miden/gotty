import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GuardianHttpClient } from '@openzeppelin/guardian-client';
import { GuardianSession, WebCryptoSessionKey } from '@openzeppelin/miden-multisig-client';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { connectEvmSigner, fromTypedDataSigner, GuardianSessionEndedError } from '../src/index.ts';
import { createAccountAuthority } from '../src/miden/authority.ts';

test('a Guardian read at the grant expiry margin ends only Miden without prompting the EVM wallet', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const host = new AbortController();
  let signatures = 0;
  const wallet = fromTypedDataSigner({ address: account.address, signTypedData: data => {
    signatures++;
    return account.signTypedData(data);
  } });
  const binding = await connectEvmSigner({ wallet, signal: host.signal });
  const authority = createAccountAuthority(binding.signer, binding.assertActive, binding.signal);
  const guardian = new GuardianHttpClient('https://guardian.invalid');
  guardian.setSigner(authority.signer);
  guardian.setSession(new GuardianSession(await WebCryptoSessionKey.generate(), binding.signer.commitment,
    Math.floor(Date.now() / 1000) + 10, 'device', { onEnded: authority.onGrantEnded }));
  const beforeRead = signatures;
  await assert.rejects(guardian.getCanonicalNonce('0xb9ed5b35ce20a1016f70b64e54aad7'), GuardianSessionEndedError);
  assert.equal(authority.signal.reason.reason, 'expired');
  assert.equal(signatures, beforeRead);
  assert.equal(host.signal.aborted, false);
  binding.close();
});

test('canceling an open transaction prompt drops the late signature and leaves the next review usable', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const host = new AbortController();
  let opened!: (signal: AbortSignal) => void;
  let release!: () => void;
  const inWallet = new Promise<AbortSignal>(resolve => { opened = resolve; });
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const wallet = fromTypedDataSigner({ address: account.address, async signTypedData(data, signal) {
    if (data.primaryType === 'MidenTransaction') {
      opened(signal);
      await waiting;
    }
    return account.signTypedData(data);
  } });
  const binding = await connectEvmSigner({ wallet, signal: host.signal });
  const authority = createAccountAuthority(binding.signer, binding.assertActive, binding.signal);
  const id = `0x01${'00'.repeat(31)}`;
  const operation = new AbortController();
  let received = 0;
  const approve = async () => { await authority.signer.signCommitment(id); received++; };
  const attempt = authority.approve(id, operation.signal, approve);
  const prompt = await inWallet;
  operation.abort();
  await assert.rejects(attempt, { name: 'AbortError' });
  assert.equal(prompt.aborted, true);
  release();
  await authority.approve(id, host.signal, approve);
  assert.equal(received, 1);
  assert.equal(binding.signal.aborted, false);
  binding.close();
});

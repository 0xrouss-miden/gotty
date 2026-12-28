import {
  authenticatePasskeyMFA, authenticateTotpMfaDevice, checkStepUpAuth, sendEmailOTP, TokenScope, verifyOTP,
} from '@dynamic-labs-sdk/client';
import { createWalletClientForWalletAccount } from '@dynamic-labs-sdk/evm/viem';
import { createWalletClient, http, isAddressEqual, keccak256, type Chain, type Hex } from 'viem';
import { getBalance, getTransactionCount } from 'viem/actions';
import { arcTestnet, BridgeError, WalletRequestDeclinedError, type FundingCall, type FundingSubmission } from '@gotty/bridge';
import { withFundingLock } from './locks.ts';
import { waitForPreparation, type FundingWallet } from './wallet-preparation.ts';

async function verifyEmbedded({ client, verify }: FundingWallet, signal: AbortSignal, check: () => void) {
  const scope = TokenScope.Walletsign;
  const requestedScopes = [scope];
  const auth = await checkStepUpAuth({ scope }, client);
  check();
  if (!auth.isRequired) return;
  const options = auth.credentials.filter(c => ['passkey', 'email', 'totp'].includes(c.format));
  const method = (options.find(c => c.id === auth.defaultCredentialId) ?? options[0])?.format;
  if (method !== 'email' && method !== 'passkey' && method !== 'totp') throw new BridgeError('No supported signing verification method.');
  let otpVerification: Awaited<ReturnType<typeof sendEmailOTP>> | undefined;
  let verified = false;
  let latest = 0;
  const lifetime = new AbortController();
  const active = AbortSignal.any([signal, lifetime.signal]);
  function assertOpen() {
    active.throwIfAborted();
    try { check(); }
    catch (error) {
      // Another code cannot fix an expired quote or a changed wallet.
      // Close the challenge and return the reason to the funding review.
      lifetime.abort(error);
      throw error;
    }
  }
  await verify({
    method,
    ...(method === 'email' && { async send() {
      assertOpen();
      const request = ++latest;
      otpVerification = undefined;
      verified = false;
      const email = client.user?.email;
      if (!email) throw new BridgeError('A verified email is required for this wallet.');
      const result = await sendEmailOTP({ email, purpose: scope }, client);
      assertOpen();
      if (request === latest) otpVerification = result;
    } }),
    async verify(code) {
      assertOpen();
      const request = latest;
      if (method === 'passkey') await authenticatePasskeyMFA({ requestedScopes }, client);
      else if (method === 'totp') await authenticateTotpMfaDevice({ code, requestedScopes }, client);
      else if (otpVerification) await verifyOTP({ otpVerification, verificationToken: code, requestedScopes }, client);
      else throw new BridgeError('Request a code first.');
      assertOpen();
      if (request !== latest) throw new BridgeError('Use the latest code.');
      verified = true;
    },
  }, active).finally(() => lifetime.abort());
  check();
  if (!verified) throw new BridgeError('Complete wallet verification first.');
}

type EmbeddedOptions = {
  binding: FundingWallet;
  chain: Chain;
  amount: bigint;
  confirmGas: (fee: bigint) => Promise<void>;
  check: () => void;
  checkDeadline?: () => void;
};

export async function prepareEmbedded(call: FundingCall, signal: AbortSignal,
  { binding, chain, amount, confirmGas, check, checkDeadline: checkQuote }: EmbeddedOptions): Promise<FundingSubmission['send']> {
  function checkPreparation() {
    check();
    checkQuote?.();
  }
  const { from, to, data, value } = call;
  const evm = createWalletClient({ chain, transport: http(undefined, { retryCount: 0 }) });
  const { account } = await createWalletClientForWalletAccount({ walletAccount: binding.selected }, binding.client);
  checkPreparation();
  if (account.type !== 'local' || !isAddressEqual(account.address, from)) throw new BridgeError('Reconnect the selected embedded wallet.');
  const { nonce, gas, maxFeePerGas, maxPriorityFeePerGas } =
    await evm.prepareTransactionRequest({ account, data, to, value, type: 'eip1559' });
  checkPreparation();
  const fee = gas * maxFeePerGas;
  // Gas uses 18 decimals and the ERC-20 uses six. Both draw on the same Arc balance.
  const spend = chain.id === arcTestnet.id ? amount * 10n ** 12n : value;
  if (await getBalance(evm, { address: from }) < fee + spend) {
    throw new BridgeError('Leave more ' + chain.nativeCurrency.symbol + ' for gas on ' + chain.name + '.');
  }
  checkPreparation();
  await confirmGas(fee);
  checkPreparation();
  await verifyEmbedded(binding, signal, checkPreparation);

  // The pending nonce belongs to the source account on this network, even
  // when another tab is funding a different Miden account.
  const key = 'gotty:embedded/' + chain.id + '/' + from.toLowerCase();
  async function checkNonce() {
    check();
    const pending = await waitForPreparation(signal, getTransactionCount(evm, { address: from, blockTag: 'pending' }))
      .catch(() => { throw new WalletRequestDeclinedError('Could not check pending transactions. Review the transaction again.'); });
    if (pending !== nonce) throw new WalletRequestDeclinedError('Pending transactions changed. Review the transaction again.');
  }

  return async (_call, _signal, beforeBroadcast, checkDeadline) => {
    return await withFundingLock(key, async () => {
      let signed: Hex;
      try {
        await checkNonce();
        check();
        checkDeadline?.();
        signed = await waitForPreparation(signal, account.signTransaction({
          type: 'eip1559', chainId: chain.id, nonce, gas, maxFeePerGas, maxPriorityFeePerGas, to, data, value,
        }));
        await checkNonce();
        check();
        checkDeadline?.();
      } catch (error) {
        if (error instanceof WalletRequestDeclinedError) throw error;
        throw new WalletRequestDeclinedError('Could not sign the transaction. Check your embedded wallet and gas balance.');
      }
      await beforeBroadcast(keccak256(signed));
      // Saving the hash also rechecks the route. The nonce can change while
      // those reads are in flight. Preserve the checkpoint from here on.
      try { await checkNonce(); }
      catch { throw new BridgeError('Could not confirm pending transactions. Check the saved transaction before continuing.'); }
      check();
      checkDeadline?.();
      try { return await evm.sendRawTransaction({ serializedTransaction: signed }); }
      catch (cause) {
        throw new BridgeError('Broadcast unconfirmed. Check the saved transaction before continuing.', { cause });
      }
    }, () => new WalletRequestDeclinedError('Another transaction is open for this wallet. Finish it in the other tab first.'));
  };
}

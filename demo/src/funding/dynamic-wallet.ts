import { isWaasWalletAccount } from '@dynamic-labs-sdk/client/waas';
import { isAddressEqual } from 'viem';
import { BridgeError, WalletRequestDeclinedError, type FundingCall, type FundingRoute, type FundingSubmission } from '@gotty/bridge';
import { verifiedEvmWallets } from '@gotty/miden/dynamic';
import { requireWalletAccess } from '../sign-in.ts';
import { prepareEmbedded } from './embedded-wallet.ts';
import { externalWallet } from './external-wallet.ts';
import { waitForPreparation, type FundingWallet } from './wallet-preparation.ts';

export function fundingWallet(binding: FundingWallet, route: FundingRoute, amount: bigint, confirmGas: (fee: bigint) => Promise<void>):
  Pick<FundingSubmission, 'prepareWallet' | 'send'> {
  const { client, selected } = binding;
  const { chain } = route;
  let prepared: { call: FundingCall; signal: AbortSignal; send: FundingSubmission['send'] } | undefined;
  const userId = client.user?.id, sessionId = client.user?.sessionId;
  const { id, verifiedCredentialId, walletProviderKey, address } = selected;
  const embedded = isWaasWalletAccount({ walletAccount: selected });

  function check(sender: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!userId || client.user?.sessionId !== sessionId || address.toLowerCase() !== sender.toLowerCase() ||
        !verifiedEvmWallets(client).some(w => w.id === id && w.verifiedCredentialId === verifiedCredentialId &&
          w.walletProviderKey === walletProviderKey && w.address.toLowerCase() === sender.toLowerCase())) {
      throw new BridgeError('Reconnect the selected wallet.');
    }
    requireWalletAccess(client, userId);
  }

  return {
    async prepareWallet(sender, signal, call, checkDeadline) {
      check(sender, signal);
      if (call.chainId !== chain.id || !isAddressEqual(call.from, sender)) throw new BridgeError('The selected network or sender changed.');
      prepared = undefined;
      const reviewed = { ...call };
      const checkSelection = () => check(sender, signal);
      let send: FundingSubmission['send'];
      if (embedded) {
        send = await waitForPreparation(signal, prepareEmbedded(reviewed, signal, {
          binding, chain, amount, confirmGas, check: checkSelection, checkDeadline,
        }));
      } else {
        const external = externalWallet(client, selected, chain, check);
        await external.prepare(sender, signal, checkDeadline);
        send = (call, signal, _beforeBroadcast, checkDeadline) => external.send(call, signal, checkDeadline);
      }
      checkSelection();
      prepared = { call: reviewed, signal, send };
    },
    async send(call, signal, beforeBroadcast, checkDeadline) {
      const current = prepared;
      prepared = undefined;
      if (!current || signal !== current.signal || call.chainId !== chain.id || call.from !== current.call.from ||
          call.to !== current.call.to || call.data !== current.call.data || call.value !== current.call.value) {
        throw new WalletRequestDeclinedError('The reviewed call changed.');
      }
      return current.send(call, signal, beforeBroadcast, checkDeadline);
    },
  };
}

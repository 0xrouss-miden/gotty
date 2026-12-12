import { connectEvmSigner, fromEip1193, fromTypedDataSigner } from '@gotty/miden';
import { openPayments } from './first-payment.ts';

window.openPayments = openPayments;
// Exercise the actual SDK's network, fee asset and protocol checks. Stop before the first account lookup.
window.checkTestnet = async address => {
  const stop = new Error('Network checks complete');
  const wallet = fromTypedDataSigner({
    address,
    signTypedData(data) {
      if (data.domain.name === 'Guardian Lookup') throw stop;
      return window.signForTest(data);
    },
  });
  try {
    const { session } = await openPayments(wallet, new AbortController().signal);
    await session.close();
    throw new Error('Unexpected account connection');
  } catch (error) {
    if (error !== stop) throw error;
  }
  return (await indexedDB.databases()).map(db => db.name);
};

window.discover = async address => {
  const provider = {
    async request({ method, params }) {
      if (method === 'eth_accounts') return [address];
      if (method === 'eth_signTypedData_v4' && params[0] === address) return window.signForTest(JSON.parse(params[1]));
      throw new Error('Unexpected wallet request');
    },
  };
  const wallets = [
    fromEip1193({ address, provider }),
    fromTypedDataSigner({ address, signTypedData: data => window.signForTest(data) }),
  ];
  const commitments = [];
  for (const wallet of wallets) {
    const binding = await connectEvmSigner({ wallet, signal: new AbortController().signal });
    commitments.push(binding.signer.commitment);
    binding.close();
  }
  return commitments;
};

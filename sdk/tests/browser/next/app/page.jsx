'use client';
import { useEffect, useState } from 'react';

const address = '0x1111111111111111111111111111111111111111';

export default function Page() {
  const [status, setStatus] = useState('Starting');
  useEffect(() => setStatus('Ready'), []);

  async function open(input) {
    setStatus('Loading');
    const lifetime = new AbortController();
    const prompts = [];
    const listeners = new Map();
    const decline = async data => {
      prompts.push(data.domain.name);
      throw Object.assign(new Error('Declined'), { code: 4001 });
    };
    function subscribe(name, fn) {
      if (listeners.has(name)) throw new Error('Duplicate subscription for ' + name);
      listeners.set(name, fn);
    }
    function unsubscribe(name, fn) {
      if (listeners.get(name) === fn) listeners.delete(name);
    }
    try {
      const { connectMiden, fromEip1193, fromTypedDataSigner } = await import('@gotty/miden');
      const provider = {
        async request({ method, params }) {
          if (method === 'eth_accounts') return [address];
          if (method !== 'eth_signTypedData_v4' || params[0] !== address) throw new Error(method);
          return decline(JSON.parse(params[1]));
        },
        on: subscribe, removeListener: unsubscribe,
      };
      const wallet = input === 'provider' ? fromEip1193({ address, provider })
        : fromTypedDataSigner({ address, signTypedData: decline, subscribeDisconnect(fn) {
          subscribe('disconnect', fn);
          return () => unsubscribe('disconnect', fn);
        } });
      const session = await connectMiden({ wallet, signal: lifetime.signal });
      await session.close();
      setStatus(JSON.stringify({ unexpected: 'connected' }));
    } catch (error) {
      const expected = error?.name === 'WalletRequestError' && error.code === 'wallet_request_rejected';
      setStatus(JSON.stringify({ input, code: error?.code, prompts, retained: listeners.size, name: error?.name,
        ...(!expected && { unexpected: String(error) }) }));
    } finally { lifetime.abort(); }
  }

  return <main>
    {['provider', 'signer'].map(input =>
      <button key={input} disabled={status !== 'Ready'} onClick={() => open(input)}>Open {input}</button>)}
    <output>{status}</output>
  </main>;
}

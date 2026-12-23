'use client';
import { useEffect, useState } from 'react';

export default function Page() {
  const [status, setStatus] = useState('Starting');
  useEffect(() => setStatus('Ready'), []);

  async function open(input, startClient) {
    setStatus('Loading');
    const lifetime = new AbortController();
    const prompts = [];
    const listeners = new Map();
    const signTypedData = async data => {
      prompts.push(data.domain.name);
      if (startClient) return window.signDiscovery(data);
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
      const { connectMiden, fromEip1193, fromTypedDataSigner, midenTestnet } = await import('@gotty/miden');
      const address = window.walletAddress;
      const provider = {
        async request({ method, params }) {
          if (method === 'eth_accounts') return [address];
          if (method !== 'eth_signTypedData_v4' || params[0] !== address) throw new Error(method);
          return signTypedData(JSON.parse(params[1]));
        },
        on: subscribe, removeListener: unsubscribe,
      };
      const wallet = input === 'provider' ? fromEip1193({ address, provider })
        : fromTypedDataSigner({ address, signTypedData, subscribeDisconnect(fn) {
          subscribe('disconnect', fn);
          return () => unsubscribe('disconnect', fn);
        } });
      const network = { ...midenTestnet, rpcUrl: location.origin };
      const session = await connectMiden({ wallet, signal: lifetime.signal, network });
      await session.close();
      setStatus(JSON.stringify({ unexpected: 'connected' }));
    } catch (error) {
      setStatus(JSON.stringify({ input, prompts, retained: listeners.size, name: error?.name, code: error?.code,
        ...(error instanceof AggregateError && { failures: error.errors.map(e => e.name), cause: String(error.cause) }),
        ...(error?.code !== 'wallet_request_rejected' && { message: String(error) }) }));
    } finally { lifetime.abort(); }
  }

  return <main>
    {['provider', 'signer'].map(input => <div key={input}>
      <button disabled={status !== 'Ready'} onClick={() => open(input, false)}>Decline {input}</button>
      <button disabled={status !== 'Ready'} onClick={() => open(input, true)}>Start {input}</button>
    </div>)}
    <output>{status}</output>
  </main>;
}

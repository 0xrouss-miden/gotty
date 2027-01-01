import { createReadDeadline, whileActive } from '../lifetime.ts';
import { HostDecisionBusy, withHostDecision } from './decision.ts';
import { PAYMENT_REQUEST_TIMEOUT, PaymentHostError, assetResult, readAssetResult, type AssetReadFrame, type AssetResultFrame, type FungibleBalance } from './protocol.ts';

export type RequestedAssetDisclosure = import('../miden/deployment.ts').NetworkScope & Readonly<{ origin: string; accountId: string; address: string }>;
export type FungibleAssetsPermission = { confirmDisclosure(request: RequestedAssetDisclosure, signal: AbortSignal): boolean | Promise<boolean> };
export type AssetReader = (options: { signal: AbortSignal }) => Promise<FungibleBalance[]>;

/** A fresh return channel belongs to this document even if the iframe's WindowProxy navigates. */
export async function readAssetsFromHost(frame: AssetReadFrame, host: Window, origin: string, lifetime: AbortSignal): Promise<FungibleBalance[]> {
  lifetime.throwIfAborted();
  if (typeof MessageChannel !== 'function') throw new PaymentHostError('unavailable');
  const deadline = createReadDeadline(PAYMENT_REQUEST_TIMEOUT, new PaymentHostError('unavailable'));
  const signal = AbortSignal.any([lifetime, deadline.signal]);
  const { port1, port2 } = new MessageChannel();
  try {
    const balances = await whileActive(signal, () => new Promise<FungibleBalance[]>((resolve, reject) => {
      port1.onmessage = event => {
        try { deadline.check(); resolve(readAssetResult(frame, event.data)); } catch (error) { reject(error); }
      };
      const unavailable = () => reject(new PaymentHostError('unavailable'));
      port1.onmessageerror = unavailable;
      port1.addEventListener('close', unavailable, { once: true });
      try { lifetime.throwIfAborted(); deadline.check(); host.postMessage(frame, origin, [port2]); } catch { reject(new PaymentHostError('unavailable')); }
    }));
    lifetime.throwIfAborted();
    deadline.check();
    return balances;
  } finally {
    if (signal.aborted) port1.postMessage('cancel');
    port1.onmessage = port1.onmessageerror = null;
    port1.close();
    port2.close();
    deadline.clear();
  }
}

const activeReaders = new WeakMap<AbortSignal, AbortSignal>();

/** One permission per observation, scoped to this frame's grant. Never keep the portfolio for replay. */
export function assetReads(disclosure: RequestedAssetDisclosure, permission: FungibleAssetsPermission | undefined,
  read: AssetReader | undefined, session: AbortSignal, lifetime: AbortSignal, checkGrant: () => void) {
  const confirm = permission?.confirmDisclosure;
  const enabled = typeof confirm === 'function' && typeof read === 'function';
  let lastSequence = 0;

  async function respond(frame: AssetReadFrame, port: MessagePort, granted: boolean) {
    function refuse(code: 'unsupported_feature' | 'busy' | 'unavailable') {
      try { port.postMessage({ ...frame, type: 'error', code }); } finally { port.close(); }
    }
    if (!granted || typeof confirm !== 'function' || typeof read !== 'function') return refuse('unsupported_feature');
    if (frame.sequence <= lastSequence) return refuse('unavailable');
    lastSequence = frame.sequence;
    if (activeReaders.get(session)?.aborted === false) return refuse('busy');
    const deadline = createReadDeadline(PAYMENT_REQUEST_TIMEOUT, new PaymentHostError('unavailable'));
    const canceled = new AbortController();
    const signal = AbortSignal.any([lifetime, deadline.signal, canceled.signal]);
    activeReaders.set(session, signal);
    port.onmessage = event => { if (event.data === 'cancel') canceled.abort(); };
    port.onmessageerror = () => canceled.abort();
    port.addEventListener('close', () => canceled.abort(), { once: true });
    function check() { checkGrant(); signal.throwIfAborted(); deadline.check(); }
    try {
      const reply = await whileActive(signal, async (): Promise<AssetResultFrame> => {
        check();
        const allowed = await withHostDecision(session, signal, () => confirm(disclosure, signal));
        check();
        if (allowed === false) return { ...frame, type: 'error', code: 'denied' };
        if (allowed !== true) throw new PaymentHostError('unavailable');
        const balances = await read({ signal });
        check();
        return assetResult(frame, balances);
      });
      check();
      port.postMessage(reply);
    } catch (reason) {
      if (lifetime.aborted || canceled.signal.aborted) return;
      try { checkGrant(); } catch { return; }
      port.postMessage({ ...frame, type: 'error', code: reason instanceof HostDecisionBusy ? 'busy' : 'unavailable' });
    } finally {
      if (activeReaders.get(session) === signal) activeReaders.delete(session);
      deadline.clear();
      port.close();
    }
  }
  return { enabled, respond };
}

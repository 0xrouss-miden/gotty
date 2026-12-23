import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { readPaymentRequest, type PaymentRequestFrame, type PaymentResponseFrame } from '../../src/dapp/protocol.ts';

// The demo loads source. A merchant or wallet may load the compiled entry in a different frame.
// Use the same wire fixtures to enforce the protocol on both sides of that build boundary.
export function frameContracts<T>(source: T, packaged: T) {
  return (name: string, run: (t: TestContext, api: T) => Promise<void>) => {
    for (const [label, api] of [['source', source], ['packaged', packaged]] as const) {
      test(label + ' · ' + name, { timeout: 5_000 }, t => run(t, api));
    }
  };
}

export const wallet = 'https://wallet.example';
const merchant = 'https://shop.example';

export function merchantFrame(t: TestContext) {
  const child = new EventTarget();
  const sent: PaymentRequestFrame[] = [];
  const posted: unknown[] = [];
  const ports = new Map<string, MessagePort>();
  const parent = { postMessage(data: unknown, targetOrigin: string, transfer: MessagePort[] = []) {
    assert.equal(targetOrigin, wallet);
    const received = structuredClone(data);
    posted.push(received);
    const request = readPaymentRequest(received);
    assert.ok(request);
    sent.push(request);
    if (transfer.length) {
      assert.equal(transfer.length, 1);
      const port = structuredClone(transfer[0], { transfer });
      ports.set(request.messageId, port);
      t.after(() => port.close());
    }
  } };
  const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(child, {
    parent, origin: merchant, location: new URL(merchant), setTimeout, clearTimeout, setInterval, clearInterval,
  }) });
  t.after(() => { if (old) Object.defineProperty(globalThis, 'window', old); else Reflect.deleteProperty(globalThis, 'window'); });
  return { sent, posted, ports, receive(data: unknown, origin = wallet, source: object = parent, trusted = true) {
    const event = Object.assign(new Event('message'), { origin, source, data: structuredClone(data) });
    child.dispatchEvent(Object.defineProperty(event, 'isTrusted', { value: trusted }));
  } };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

/** Deliver messages at the two-origin browser boundary, including the actual transferred ports. */
export function hostFrame(t: TestContext, origin: string, hostOrigin: string, sharedHost?: EventTarget) {
  const host = sharedHost ?? new EventTarget(), frame = new EventTarget();
  const replies: PaymentResponseFrame[] = [];
  const waiting = new Map<string, (reply: PaymentResponseFrame) => void>();
  const peer = { postMessage(reply: PaymentResponseFrame, target: string) {
    assert.equal(target, origin);
    replies.push(structuredClone(reply));
    waiting.get(reply.messageId)?.(reply);
  } };
  const page = Object.assign(host, { location: new URL(hostOrigin), top: host, setTimeout, clearTimeout });
  const element = Object.assign(frame, { contentWindow: peer, isConnected: true, ownerDocument: { defaultView: page, documentElement: {} } });
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const priorObserver = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver');
  if (!sharedHost) {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: page });
    Object.defineProperty(globalThis, 'MutationObserver', { configurable: true, value: class { observe() {} disconnect() {} } });
    t.after(() => {
      page.dispatchEvent(new Event('pagehide'));
      if (priorWindow) Object.defineProperty(globalThis, 'window', priorWindow); else Reflect.deleteProperty(globalThis, 'window');
      if (priorObserver) Object.defineProperty(globalThis, 'MutationObserver', priorObserver); else Reflect.deleteProperty(globalThis, 'MutationObserver');
    });
  }
  const nonce = crypto.randomUUID();
  const header = (message: object) => ({ protocol: 'gotty:payment', type: 'request', version: 2, nonce, messageId: crypto.randomUUID(), ...message });
  function send(message: object, eventOrigin = origin, source: object = peer, ports: MessagePort[] = []) {
    const event = Object.assign(new Event('message'), { origin: eventOrigin, source, data: structuredClone(message), ports });
    page.dispatchEvent(Object.defineProperty(event, 'isTrusted', { value: true }));
  }
  async function ask(fields: object) {
    const message = header(fields);
    const received = new Promise<PaymentResponseFrame>(resolve => waiting.set(message.messageId, resolve));
    send(message);
    try { return await received; } finally { waiting.delete(message.messageId); }
  }
  return { host, element: element as unknown as HTMLIFrameElement, header, ask, send, replies };
}

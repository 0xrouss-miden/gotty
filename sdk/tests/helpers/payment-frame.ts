import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { readPaymentRequest, type PaymentRequestFrame } from '../../src/dapp/protocol.ts';

export const wallet = 'https://wallet.example';
const merchant = 'https://shop.example';

export function merchantFrame(t: TestContext) {
  const child = new EventTarget();
  const sent: PaymentRequestFrame[] = [];
  const posted: unknown[] = [];
  const parent = { postMessage(data: unknown, targetOrigin: string) {
    assert.equal(targetOrigin, wallet);
    const received = structuredClone(data);
    posted.push(received);
    const request = readPaymentRequest(received);
    assert.ok(request);
    sent.push(request);
  } };
  const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(child, {
    parent, origin: merchant, location: new URL(merchant), setTimeout, clearTimeout, setInterval, clearInterval,
  }) });
  t.after(() => { if (old) Object.defineProperty(globalThis, 'window', old); else Reflect.deleteProperty(globalThis, 'window'); });
  return { sent, posted, receive(data: unknown, origin = wallet, source: object = parent, trusted = true) {
    const event = Object.assign(new Event('message'), { origin, source, data: structuredClone(data) });
    child.dispatchEvent(Object.defineProperty(event, 'isTrusted', { value: trusted }));
  } };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

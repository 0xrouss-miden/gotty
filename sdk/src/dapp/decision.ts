import { whileActive } from '../lifetime.ts';
import { PaymentHostError } from './protocol.ts';

const active = new WeakMap<AbortSignal, { signal: AbortSignal }>();

export class HostDecisionBusy extends PaymentHostError {
  constructor() { super('busy'); }
}

/** Frames sharing one wallet session also share its approval UI. Revoking a grant releases its turn. */
export async function withHostDecision<T>(session: AbortSignal, signal: AbortSignal, decide: () => T | Promise<T>): Promise<T> {
  signal.throwIfAborted();
  if (active.get(session)?.signal.aborted === false) throw new HostDecisionBusy();
  const turn = { signal };
  active.set(session, turn);
  try { return await whileActive(signal, decide); }
  finally { if (active.get(session) === turn) active.delete(session); }
}

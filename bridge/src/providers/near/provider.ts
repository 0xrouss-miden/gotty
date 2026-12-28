import { Deadline } from '../../core/deadline.ts';
import { captureFetch } from '../../core/services.ts';
import type { WalletSend } from '../../core/types.ts';
import { validateRecipient } from '../../miden/recipient.ts';
import { depositPlan, type NearDeposit } from './deposit.ts';
import { boundedJson, requestOptions } from './http.ts';
import { intent, isLive, parseNearTransfer, requireLive, review, type NearOwner, type NearTransfer } from './quote.ts';
import { nearRoute, nearRoutes, sourceHash } from './routes.ts';
import { settlement, type NearStatus } from './status.ts';

export { nearRoutes, type NearRoute } from './routes.ts';
export { parseNearTransfer, type NearOwner, type NearTransfer } from './quote.ts';
export type { NearStatus, NearDeposit };

export interface NearSubmission {
  signal: AbortSignal;
  /** Check both selected accounts, source network, fees and obtain explicit consent. No spending prompt here. */
  approve: (transfer: NearTransfer, deposit: NearDeposit, signal: AbortSignal) => Promise<boolean>;
  /** Atomically compare with the stored record and replace it. Throw on conflicts or missing records. */
  save: (next: NearTransfer, previous: NearTransfer) => Promise<void>;
  /** Recheck the selected wallet and quote deadline before requesting payment. */
  send: WalletSend<NearDeposit, string>;
}

/** One source wallet and Miden mainnet recipient per instance. Abort on a change to either. */
export function createNearBridge(owner: NearOwner, services: { fetch?: typeof fetch } = {}) {
  const request = captureFetch(services) ?? fetch;
  const account = Object.freeze({ sender: owner.sender, recipient: owner.recipient });
  const parse = (value: unknown) => parseNearTransfer(value, account);

  async function post(data: object, signal: AbortSignal) {
    try {
      const response = await request('/api/near', {
        ...requestOptions(signal, data, 40_000), mode: 'same-origin', credentials: 'same-origin', referrerPolicy: 'same-origin',
      });
      if (!response.ok) throw new Error();
      const result = await boundedJson(response, 131_072);
      signal.throwIfAborted();
      return result;
    } catch {
      signal.throwIfAborted();
      throw new Error('NEAR request failed. Keep any existing receipt and check its status.');
    }
  }

  async function quote({ route, amount }: { route: string; amount: bigint }, signal: AbortSignal): Promise<NearTransfer> {
    signal.throwIfAborted();
    if (typeof amount !== 'bigint') throw new Error('Use integer source base units.');
    const input = intent({ ...account, route, amount: String(amount) });
    await validateRecipient(input.recipient);
    signal.throwIfAborted();
    const transfer = review(await post({ action: 'quote', ...input }, signal), input);
    requireLive(transfer);
    return transfer;
  }

  /** Checking never requests a signature or notifies 1Click. Persist a recovered hash using the same CAS. */
  async function check(saved: NearTransfer, signal: AbortSignal): Promise<NearStatus> {
    signal.throwIfAborted();
    const transfer = parse(saved);
    if (transfer.phase === 'review') return { transfer, step: isLive(transfer) ? 'deposit' : 'expired' };
    return settlement(transfer, await post({ action: 'status', transfer }, signal));
  }

  /** Optional indexing hint. The acknowledgment never establishes settlement. */
  async function notify(saved: NearTransfer, signal: AbortSignal) {
    const transfer = parse(saved);
    if (!transfer.sourceHash) throw new Error('Missing source transaction hash.');
    await post({ action: 'notify', transfer }, signal);
  }

  async function submit(saved: NearTransfer, options: NearSubmission): Promise<NearTransfer> {
    const { signal } = options;
    const approve = options.approve.bind(options);
    const save = options.save.bind(options);
    const send = options.send.bind(options);
    signal.throwIfAborted();
    const transfer = parse(saved);
    if (transfer.phase !== 'review') throw new Error('A deposit was already attempted. Check the original receipt.');
    const deadline = new Deadline(transfer.expiresAt - Date.now());
    function assertLive() {
      signal.throwIfAborted();
      requireLive(transfer, deadline);
    }
    assertLive();
    await validateRecipient(transfer.recipient);
    assertLive();
    const deposit = await depositPlan(transfer, request, signal);
    assertLive();
    if (await approve(transfer, deposit, signal) !== true) throw new Error('Deposit not approved.');
    assertLive();

    const pending = Object.freeze({ ...transfer, phase: 'attempted' as const });
    await save(pending, transfer);
    try { assertLive(); }
    catch (error) {
      // Only a provably unsent attempt can return to review.
      await save(transfer, pending);
      throw error;
    }

    let saving: Promise<NearTransfer> | undefined;
    async function recordHash(hash: string) {
      const original = sourceHash(nearRoute(transfer.route), hash);
      saving ??= (async () => {
        const next = Object.freeze({ ...pending, sourceHash: original });
        await save(next, pending);
        return next;
      })();
      const submitted = await saving;
      if (submitted.sourceHash !== original) throw new Error('The source transaction hash changed.');
      return submitted;
    }
    const hash = await send(deposit, signal, async original => {
      assertLive();
      await recordHash(original);
      assertLive();
    }, assertLive);
    // Browser wallets may broadcast before they answer, including after logout.
    const receipt = await recordHash(hash);
    signal.throwIfAborted();
    await notify(receipt, signal).catch(() => signal.throwIfAborted());
    return receipt;
  }

  return { routes: nearRoutes, quote, parse, submit, check, notify };
}

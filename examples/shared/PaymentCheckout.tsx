import { useLayoutEffect, useRef, useState } from 'react';
import type { MidenSession, PrivateNoteDisclosure, PrivateClaimDisclosure, PrivateClaimReview, SwapFillDisclosure, SwapFillReview } from '@gotty/miden';
import { attachPaymentFrame, createPrivatePaymentOutbox, type RequestedPrivateDelivery, type PrivateSendApproval, type PaymentApproval, type PaymentJournal, type PrivateClaimApproval, type RequestedPayment } from '@gotty/miden/dapp';
import { formatAmount } from '@gotty/miden/miden/amount';
import { focusHeading, SwapAssetTerms, SwapProviders, SwapSettlement } from './SwapFill';

const isLoopback = (hostname: string) => ['localhost', '127.0.0.1', '[::1]'].includes(hostname);

function checkoutOrigin(): string | undefined {
  const configured = import.meta.env.VITE_CHECKOUT_ORIGIN?.trim() || (isLoopback(location.hostname) ? 'http://localhost:5174' : '');
  if (!configured) return;
  try {
    const url = new URL(configured);
    if (url.origin === location.origin || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return;
    if (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname))) return url.origin;
  } catch { /* The host must configure a separate checkout origin. */ }
}

type Props = {
  session: MidenSession;
  ethereumAddress: string;
  journal: PaymentJournal;
  onApprove(operation: PaymentApproval['review']['operation']): void;
  onClose(): void;
};

const prompts = {
  request: { title: 'Merchant payment request', accept: 'Review checkout request', decline: 'Decline request' },
  payment: { title: 'Review checkout payment', accept: 'Approve checkout payment', decline: 'Deny payment' },
  retry: { title: 'Signed checkout approval', accept: 'Resume signed approval', decline: 'Check status only' },
  sendDisclosure: { title: 'Share private payment details', accept: 'Continue to payment review', decline: 'Decline private payment' },
  send: { title: 'Review private merchant payment', accept: 'Approve private payment', decline: 'Deny private payment' },
  sendRetry: { title: 'Signed private payment approval', accept: 'Resume signed approval', decline: 'Check status only' },
  delivery: { title: 'Deliver the funded private note', accept: 'Share note with merchant', decline: 'Keep note in wallet host' },
  swapDisclosure: { title: 'Share private swap details', accept: 'Continue to swap review', decline: 'Decline swap' },
  swapFill: { title: 'Review checkout swap fill', accept: 'Approve swap fill', decline: 'Deny swap fill' },
  swapRetry: { title: 'Signed swap approval', accept: 'Resume signed approval', decline: 'Check status only' },
  claimDisclosure: { title: 'Share private payout details', accept: 'Continue to claim review', decline: 'Decline payout' },
  claim: { title: 'Review private payout claim', accept: 'Approve payout claim', decline: 'Deny payout claim' },
  claimRetry: { title: 'Signed payout approval', accept: 'Resume signed approval', decline: 'Check status only' },
} as const;
type PrivateContext = Pick<RequestedPayment, 'origin' | 'requestId' | 'sender'>;
type Prompt = { step: 'request'; terms: RequestedPayment; review?: undefined } |
  { step: 'payment' | 'retry'; terms: RequestedPayment; review: PaymentApproval['review'] } |
  { step: 'sendDisclosure'; terms: PrivateContext; disclosure: PrivateNoteDisclosure; review?: undefined } |
  { step: 'send' | 'sendRetry'; terms: PrivateContext; review: PrivateSendApproval['review'] } |
  { step: 'delivery'; terms: PrivateContext; delivery: RequestedPrivateDelivery; review?: undefined } |
  { step: 'swapDisclosure'; terms: PrivateContext; disclosure: SwapFillDisclosure; review?: undefined } |
  { step: 'swapFill' | 'swapRetry'; terms: PrivateContext; review: SwapFillReview } |
  { step: 'claimDisclosure'; terms: PrivateContext; disclosure: PrivateClaimDisclosure; review?: undefined } |
  { step: 'claim' | 'claimRetry'; terms: PrivateContext; review: PrivateClaimReview };
type Approval = Prompt & { decide(accept: boolean): void };
type FrameGrant = { dispose?: () => void };

function ApprovalTerms({ approval, tokenId }: { approval: Approval; tokenId: string }) {
  const amount = (value: bigint, faucet: string) => <>{value.toString()} base units{faucet === tokenId &&
    <> ({value < 0n ? '−' : ''}{formatAmount(value < 0n ? -value : value)} USDCx)</>}</>;
  switch (approval.step) {
    case 'sendDisclosure': {
      const d = approval.disclosure;
      return <>
        <dt>Merchant recipient</dt><dd><code>{d.recipientId}</code></dd>
        <dt>Private payment</dt><dd>{amount(d.amount, d.faucetId)}</dd>
        <dt>Asset issuer</dt><dd><code>{d.faucetId}</code></dd>
        <dt>Guardian</dt><dd><code>{d.guardian.url}</code> receives the payment details and salt when the signed proposal is published.</dd>
        <dt>Miden RPC</dt><dd><code>{d.rpc.url}</code> receives sync queries and the proven transaction.</dd>
        <dt>Remote prover</dt><dd><code>{d.prover.url}</code> receives the transaction witness when you authorize payment.</dd>
        <dt>Validators</dt><dd>The validator set can decrypt the submitted transaction inputs.</dd>
      </>;
    }
    case 'send':
    case 'sendRetry': {
      const r = approval.review;
      return <>
        <dt>Merchant recipient</dt><dd><code>{r.recipient}</code></dd>
        <dt>Private payment</dt><dd>{amount(r.amount, r.faucetId)}</dd>
        <dt>Asset issuer</dt><dd><code>{r.faucetId}</code></dd>
        <dt>Private note ID</dt><dd><code>{r.noteId}</code></dd>
        <dt>Network fee</dt><dd>{amount(r.fee, r.feeFaucetId)}</dd>
        <dt>Fee issuer</dt><dd><code>{r.feeFaucetId}</code></dd>
      </>;
    }
    case 'delivery': {
      const d = approval.delivery;
      return <>
        <dt>Merchant recipient</dt><dd><code>{d.recipientId}</code></dd>
        <dt>Funded amount</dt><dd>{amount(d.amount, d.faucetId)}</dd>
        <dt>Asset issuer</dt><dd><code>{d.faucetId}</code></dd>
        <dt>Private note ID</dt><dd><code>{d.noteId}</code></dd>
        <dt>Funding transaction</dt><dd><code>{d.txId}</code></dd>
        <dt>Included in block</dt><dd>{d.block}</dd>
      </>;
    }
    case 'claimDisclosure':
    case 'claim':
    case 'claimRetry': {
      const { review } = approval;
      const terms = approval.step === 'claimDisclosure' ? approval.disclosure : approval.review;
      return <>
        <dt>Payout note ID</dt><dd><code>{terms.noteId}</code></dd>
        <dt>Payout amount</dt><dd>{amount(terms.amount, terms.faucetId)}</dd>
        <dt>Asset issuer</dt><dd><code>{terms.faucetId}</code></dd>
        {approval.step === 'claimDisclosure' && <>
          <dt>Miden RPC</dt><dd><code>{approval.disclosure.rpc.url}</code> receives the note ID to check inclusion and a 16-bit nullifier prefix to check whether it was spent. Submission sends the proven transaction.</dd>
          <dt>Guardian</dt><dd><code>{approval.disclosure.guardian.url}</code> receives the full private input note when you approve a new claim.</dd>
          <dt>Remote prover</dt><dd><code>{approval.disclosure.prover.url}</code> receives the transaction witness if you authorize the claim.</dd>
          <dt>Validators</dt><dd>The validator set can decrypt the submitted transaction inputs.</dd>
        </>}
        {review && <>
          <dt>Authenticated note creator</dt><dd><code>{review.senderId}</code></dd>
          <dt>Network fee</dt><dd>{amount(review.fee, review.feeFaucetId)}</dd>
          <dt>Fee issuer</dt><dd><code>{review.feeFaucetId}</code></dd>
          {review.faucetId === tokenId && review.feeFaucetId === tokenId &&
            <><dt>Net balance change</dt><dd>{amount(review.amount - review.fee, tokenId)}</dd></>}
        </>}
      </>;
    }
    case 'swapDisclosure':
      return <>
        <SwapAssetTerms terms={approval.disclosure} tokenId={tokenId} />
        <SwapProviders disclosure={approval.disclosure} />
      </>;
    case 'swapFill':
    case 'swapRetry':
      return <>
        <SwapAssetTerms terms={approval.review} tokenId={tokenId} />
        <SwapSettlement review={approval.review} tokenId={tokenId} />
      </>;
    default: {
      const { terms, review } = approval;
      return <>
        <dt>Recipient</dt><dd><code>{terms.recipient}</code></dd>
        <dt>{review ? 'Public payment' : 'Requested amount'}</dt><dd>{amount(terms.amount, terms.faucetId)}</dd>
        <dt>Asset issuer</dt><dd><code>{terms.faucetId}</code></dd>
        {review && <>
          <dt>Network fee</dt><dd>{amount(review.fee, review.feeFaucetId)}</dd>
          <dt>Fee issuer</dt><dd><code>{review.feeFaucetId}</code></dd>
        </>}
      </>;
    }
  }
}

export function PaymentCheckout({ session, ethereumAddress, journal, onApprove, onClose }: Props) {
  const origin = checkoutOrigin();
  const merchantRecipient = import.meta.env.VITE_CHECKOUT_RECIPIENT?.trim();
  const frame = useRef<HTMLIFrameElement>(null);
  const grant = useRef<FrameGrant>(undefined);
  const [loadedFrame, setLoadedFrame] = useState<HTMLIFrameElement | null>(null);
  const [permission, setPermission] = useState<'payment' | 'adapter' | 'outputs' | 'adapterPayout' | 'adapterDelivery' | 'swap' | 'payout' | 'delivery'>('payment');
  const privateSend = permission === 'delivery' || permission === 'adapterDelivery';
  const [grantState, setGrantState] = useState<'ready' | 'shared' | 'closed'>('ready');
  const shared = grantState === 'shared';
  const [approval, setApproval] = useState<Approval>();
  const [error, setError] = useState<string>();

  function revoke() {
    const previous = grant.current;
    grant.current = undefined;
    previous?.dispose?.();
    setGrantState('ready');
    setApproval(undefined);
  }
  useLayoutEffect(() => () => {
    revoke();
    setPermission('payment');
  }, [session, ethereumAddress]);

  function share() {
    if (!origin || !frame.current || loadedFrame !== frame.current || grant.current || session.signal.aborted) return;
    const active: FrameGrant = {};
    grant.current = active;
    setError(undefined);
    function ask(prompt: Prompt, signal: AbortSignal) {
      return new Promise<boolean>(resolve => {
        if (signal.aborted || grant.current !== active) { resolve(false); return; }
        let settled = false;
        const cancel = () => decide(false);
        function decide(accept: boolean) {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', cancel);
          const accepted = accept && !signal.aborted && grant.current === active;
          if (accepted && (prompt.step === 'payment' || prompt.step === 'send' || prompt.step === 'swapFill' || prompt.step === 'claim')) onApprove(prompt.review.operation);
          if (grant.current === active) setApproval(undefined);
          resolve(accepted);
        }
        signal.addEventListener('abort', cancel, { once: true });
        setApproval({ ...prompt, decide });
      });
    }
    function askPayment(step: 'payment' | 'retry', { origin, requestId, review }: PaymentApproval, signal: AbortSignal) {
      const terms = { origin, requestId, sender: review.operation.accountId, recipient: review.recipient, faucetId: review.faucetId, amount: review.amount };
      return ask({ step, terms, review }, signal);
    }
    function askSwap(step: 'swapFill' | 'swapRetry', origin: string, requestId: string, review: SwapFillReview, signal: AbortSignal) {
      return ask({ step, terms: { origin, requestId, sender: review.operation.accountId }, review }, signal);
    }
    function askClaim(step: 'claim' | 'claimRetry', { origin, requestId, review }: PrivateClaimApproval, signal: AbortSignal) {
      return ask({ step, terms: { origin, requestId, sender: review.recipientId }, review }, signal);
    }
    try {
      active.dispose = attachPaymentFrame({
        frame: frame.current, expectedOrigin: origin, session, journal, signal: session.signal,
        publicPaymentOutput: permission === 'outputs' ? true : undefined,
        onClose() {
          if (grant.current !== active) return;
          grant.current = undefined;
          setGrantState('closed');
          setApproval(undefined);
        },
        reviewRequest: (terms, signal) => ask({ step: 'request', terms }, signal),
        confirmPayment: (payment, signal) => askPayment('payment', payment, signal),
        confirmApprovalRetry: (payment, signal) => askPayment('retry', payment, signal),
        privateP2idSend: privateSend && merchantRecipient ? {
          recipientId: merchantRecipient,
          outbox: createPrivatePaymentOutbox(),
          confirmDisclosure: ({ origin, requestId, disclosure }, signal) =>
            ask({ step: 'sendDisclosure', terms: { origin, requestId, sender: disclosure.accountId }, disclosure }, signal),
          confirmPayment: ({ origin, requestId, review }, signal) =>
            ask({ step: 'send', terms: { origin, requestId, sender: review.operation.accountId }, review }, signal),
          confirmDelivery: (delivery, signal) =>
            ask({ step: 'delivery', terms: { origin: delivery.origin, requestId: delivery.requestId, sender: delivery.senderId }, delivery }, signal),
          confirmApprovalRetry: ({ origin, requestId, review }, signal) =>
            ask({ step: 'sendRetry', terms: { origin, requestId, sender: review.operation.accountId }, review }, signal),
        } : undefined,
        privateSwapFill: permission === 'swap' ? {
          confirmDisclosure: ({ origin, requestId, disclosure }, signal) =>
            ask({ step: 'swapDisclosure', terms: { origin, requestId, sender: disclosure.accountId }, disclosure }, signal),
          confirmSwapFill: ({ origin, requestId, review }, signal) => askSwap('swapFill', origin, requestId, review, signal),
          confirmApprovalRetry: ({ origin, requestId, review }, signal) => askSwap('swapRetry', origin, requestId, review, signal),
        } : undefined,
        privateP2idClaim: permission === 'payout' || permission === 'adapterPayout' ? {
          confirmDisclosure: ({ origin, requestId, disclosure }, signal) =>
            ask({ step: 'claimDisclosure', terms: { origin, requestId, sender: disclosure.recipientId }, disclosure }, signal),
          confirmClaim: (claim, signal) => askClaim('claim', claim, signal),
          confirmApprovalRetry: (claim, signal) => askClaim('claimRetry', claim, signal),
        } : undefined,
      });
      if (grant.current === active) setGrantState('shared');
    } catch (failure) {
      revoke();
      setError(failure instanceof Error ? failure.message : 'Could not share the selected Miden address.');
    }
  }

  const checkoutPath = permission === 'adapterDelivery' ? '/adapter-checkout/?mode=delivery'
    : permission === 'adapterPayout' ? '/adapter-checkout/?mode=payout' : permission === 'outputs' ? '/adapter-checkout/?mode=outputs' : permission === 'adapter' ? '/adapter-checkout/'
    : permission === 'payment' ? '/checkout/' : `/checkout/?mode=${permission}`;
  return <section aria-labelledby="merchant-checkout-title">
    <h2 id="merchant-checkout-title">Merchant checkout</h2>
    {!origin ? <p role="alert">Set VITE_CHECKOUT_ORIGIN to a separate HTTPS origin or a local development origin.</p> : <>
      <p>Share <code>{session.address}</code> and the testnet network with <code>{origin}</code>.</p>
      {!shared && <label>Checkout permission
        <select value={permission} onChange={event => {
          revoke();
          setLoadedFrame(null);
          const value = event.target.value;
          setPermission(value === 'adapter' || value === 'adapterPayout' || value === 'adapterDelivery' || value === 'outputs' || value === 'swap' || value === 'payout' || value === 'delivery' ? value : 'payment');
        }}>
          <option value="payment">Public payments</option>
          <option value="adapter">Public payments with Miden WalletProvider</option>
          <option value="adapterDelivery">Pay a merchant privately with Miden WalletProvider</option>
          <option value="adapterPayout">Claim a private payout with Miden WalletProvider</option>
          <option value="outputs">Public payments and output notes with Miden WalletProvider</option>
          <option value="delivery">Pay a merchant privately</option>
          <option value="swap">Allow private SWAP offers</option>
          <option value="payout">Claim a private payout</option>
        </select>
      </label>}
      {!shared && permission === 'outputs' && <p>This merchant can read the public payment note from each of its included invoices.</p>}
      {!shared && privateSend && (merchantRecipient
        ? <p>Approved merchant recipient <code>{merchantRecipient}</code></p>
        : <p role="alert">Set VITE_CHECKOUT_RECIPIENT in the wallet host to enable private merchant payments.</p>)}
      {grantState === 'closed' && permission === 'adapterDelivery' && <p role="status">
        The private checkout disconnected. To reconnect, use Gotty 0.15 or later on the wallet host and set the same merchant recipient in both apps.
      </p>}
      <div className="actions">
        {!shared && <button disabled={!loadedFrame || loadedFrame !== frame.current || session.signal.aborted || (privateSend && !merchantRecipient)} onClick={share}>Share Miden address</button>}
        <button className="secondary" onClick={() => { revoke(); onClose(); }}>Close checkout</button>
      </div>
      {error && <p role="alert">{error}</p>}
      {approval && <div role="group" aria-labelledby="checkout-approval-title">
        <h3 key={approval.step} id="checkout-approval-title" tabIndex={-1} ref={focusHeading}>
          {prompts[approval.step].title}
        </h3>
        {approval.step === 'request' && <p>Continue to prepare the public payment and calculate its network fee.</p>}
        {(approval.step === 'retry' || approval.step === 'sendRetry' || approval.step === 'swapRetry' || approval.step === 'claimRetry') && <p>Guardian could not confirm receipt of your signature. Resume with the same signature.</p>}
        {approval.step === 'send' && <p>The wallet host saves the note before signing. After inclusion you can share it with this merchant.</p>}
        {approval.step === 'delivery' && <p>This gives the merchant the private note file and ID for its recipient account to claim.</p>}
        {approval.step === 'swapDisclosure' && <p>These terms come from the offer file. Continue to verify the offer and calculate its fee.</p>}
        {approval.step === 'claimDisclosure' && <p>These terms come from the payout file. Continue to check the note on Miden and calculate the claim fee.</p>}
        <dl>
          <dt>Requesting origin</dt><dd><code>{approval.terms.origin}</code></dd>
          <dt>Payment request ID</dt><dd><code>{approval.terms.requestId}</code></dd>
          {approval.review && <><dt>Proposal ID</dt><dd><code>{approval.review.id}</code></dd></>}
          <dt>Selected Ethereum wallet</dt><dd><code>{ethereumAddress}</code></dd>
          <dt>{approval.step === 'claimDisclosure' || approval.step === 'claim' || approval.step === 'claimRetry' ? 'Receiving Miden account' : 'Paying Miden account'}</dt>
          <dd><code>{session.address}</code>{approval.terms.sender !== session.address && <><br /><code>{approval.terms.sender}</code></>}</dd>
          <ApprovalTerms approval={approval} tokenId={session.tokenId} />
        </dl>
        <div className="actions">
          <button className="secondary" onClick={() => approval.decide(false)}>{prompts[approval.step].decline}</button>
          <button onClick={() => approval.decide(true)}>{prompts[approval.step].accept}</button>
        </div>
      </div>}
      <div hidden={!shared || Boolean(approval)}>
        <iframe key={permission} ref={frame} title="Merchant checkout" src={origin + checkoutPath} width="100%" height="640"
          sandbox={privateSend ? 'allow-scripts allow-same-origin allow-forms allow-downloads' : 'allow-scripts allow-same-origin allow-forms'} referrerPolicy="no-referrer" onLoad={event => {
            if (event.currentTarget !== frame.current) return;
            revoke();
            setLoadedFrame(event.currentTarget);
          }} />
      </div>
    </>}
    {!origin && <button className="secondary" onClick={onClose}>Close checkout</button>}
  </section>;
}

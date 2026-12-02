import { useLayoutEffect, useRef, useState } from 'react';
import type { MidenSession, SwapFillDisclosure, SwapFillReview } from '@gotty/miden';
import { attachPaymentFrame, type PaymentApproval, type PaymentJournal, type RequestedPayment } from '@gotty/miden/dapp';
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
  swapDisclosure: { title: 'Share private swap details', accept: 'Continue to swap review', decline: 'Decline swap' },
  swapFill: { title: 'Review checkout swap fill', accept: 'Approve swap fill', decline: 'Deny swap fill' },
  swapRetry: { title: 'Signed swap approval', accept: 'Resume signed approval', decline: 'Check status only' },
} as const;
type SwapContext = Pick<RequestedPayment, 'origin' | 'requestId' | 'sender'>;
type Prompt = { step: 'request'; terms: RequestedPayment; review?: undefined } |
  { step: 'payment' | 'retry'; terms: RequestedPayment; review: PaymentApproval['review'] } |
  { step: 'swapDisclosure'; terms: SwapContext; disclosure: SwapFillDisclosure; review?: undefined } |
  { step: 'swapFill' | 'swapRetry'; terms: SwapContext; review: SwapFillReview };
type Approval = Prompt & { decide(accept: boolean): void };
type FrameGrant = { dispose?: () => void };

function ApprovalTerms({ approval, tokenId }: { approval: Approval; tokenId: string }) {
  switch (approval.step) {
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
      const amount = (value: bigint, faucet: string) => <>{value.toString()} base units{faucet === tokenId && <> ({formatAmount(value)} USDCx)</>}</>;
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
  const frame = useRef<HTMLIFrameElement>(null);
  const grant = useRef<FrameGrant>(undefined);
  const [loadedFrame, setLoadedFrame] = useState<HTMLIFrameElement | null>(null);
  const [privateOffers, setPrivateOffers] = useState(false);
  const [shared, setShared] = useState(false);
  const [approval, setApproval] = useState<Approval>();
  const [error, setError] = useState<string>();

  function revoke() {
    const previous = grant.current;
    grant.current = undefined;
    previous?.dispose?.();
    setShared(false);
    setApproval(undefined);
  }
  useLayoutEffect(() => () => {
    revoke();
    setPrivateOffers(false);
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
          if (accepted && (prompt.step === 'payment' || prompt.step === 'swapFill')) onApprove(prompt.review.operation);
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
    try {
      active.dispose = attachPaymentFrame({
        frame: frame.current, expectedOrigin: origin, session, journal, signal: session.signal,
        onClose() {
          if (grant.current !== active) return;
          grant.current = undefined;
          setShared(false);
          setApproval(undefined);
        },
        reviewRequest: (terms, signal) => ask({ step: 'request', terms }, signal),
        confirmPayment: (payment, signal) => askPayment('payment', payment, signal),
        confirmApprovalRetry: (payment, signal) => askPayment('retry', payment, signal),
        privateSwapFill: privateOffers ? {
          confirmDisclosure: ({ origin, requestId, disclosure }, signal) =>
            ask({ step: 'swapDisclosure', terms: { origin, requestId, sender: disclosure.accountId }, disclosure }, signal),
          confirmSwapFill: ({ origin, requestId, review }, signal) => askSwap('swapFill', origin, requestId, review, signal),
          confirmApprovalRetry: ({ origin, requestId, review }, signal) => askSwap('swapRetry', origin, requestId, review, signal),
        } : undefined,
      });
      if (grant.current === active) setShared(true);
    } catch (failure) {
      revoke();
      setError(failure instanceof Error ? failure.message : 'Could not share the selected Miden address.');
    }
  }

  return <section aria-labelledby="merchant-checkout-title">
    <h2 id="merchant-checkout-title">Merchant checkout</h2>
    {!origin ? <p role="alert">Set VITE_CHECKOUT_ORIGIN to a separate HTTPS origin or a local development origin.</p> : <>
      <p>Share <code>{session.address}</code> and the testnet network with <code>{origin}</code>.</p>
      {!shared && <label>Checkout permission
        <select value={privateOffers ? 'swap' : 'payment'} onChange={event => {
          revoke();
          setLoadedFrame(null);
          setPrivateOffers(event.target.value === 'swap');
        }}>
          <option value="payment">Public payments</option>
          <option value="swap">Allow private SWAP offers</option>
        </select>
      </label>}
      <div className="actions">
        {!shared && <button disabled={!loadedFrame || loadedFrame !== frame.current || session.signal.aborted} onClick={share}>Share Miden address</button>}
        <button className="secondary" onClick={() => { revoke(); onClose(); }}>Close checkout</button>
      </div>
      {error && <p role="alert">{error}</p>}
      {approval && <div role="group" aria-labelledby="checkout-approval-title">
        <h3 key={approval.step} id="checkout-approval-title" tabIndex={-1} ref={focusHeading}>
          {prompts[approval.step].title}
        </h3>
        {approval.step === 'request' && <p>Continue to prepare the public payment and calculate its network fee.</p>}
        {(approval.step === 'retry' || approval.step === 'swapRetry') && <p>Guardian could not confirm receipt of your signature. Resume with the same signature.</p>}
        {approval.step === 'swapDisclosure' && <p>These terms come from the offer file. Continue to verify the offer and calculate its fee.</p>}
        <dl>
          <dt>Requesting origin</dt><dd><code>{approval.terms.origin}</code></dd>
          <dt>Payment request ID</dt><dd><code>{approval.terms.requestId}</code></dd>
          {approval.review && <><dt>Proposal ID</dt><dd><code>{approval.review.id}</code></dd></>}
          <dt>Selected Ethereum wallet</dt><dd><code>{ethereumAddress}</code></dd>
          <dt>Paying Miden account</dt><dd><code>{session.address}</code>{approval.terms.sender !== session.address && <><br /><code>{approval.terms.sender}</code></>}</dd>
          <ApprovalTerms approval={approval} tokenId={session.tokenId} />
        </dl>
        <div className="actions">
          <button className="secondary" onClick={() => approval.decide(false)}>{prompts[approval.step].decline}</button>
          <button onClick={() => approval.decide(true)}>{prompts[approval.step].accept}</button>
        </div>
      </div>}
      <div hidden={!shared || Boolean(approval)}>
        <iframe key={privateOffers ? 'swap' : 'payment'} ref={frame} title="Merchant checkout" src={origin + (privateOffers ? '/checkout/?mode=swap' : '/checkout/')} width="100%" height="640"
          sandbox="allow-scripts allow-same-origin allow-forms" referrerPolicy="no-referrer" onLoad={event => {
            if (event.currentTarget !== frame.current) return;
            revoke();
            setLoadedFrame(event.currentTarget);
          }} />
      </div>
    </>}
    {!origin && <button className="secondary" onClick={onClose}>Close checkout</button>}
  </section>;
}

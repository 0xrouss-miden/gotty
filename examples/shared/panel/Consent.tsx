import { PrivateAssetClaimConsent } from '../FungibleClaim';
import { PrivateSendConsent } from '../FungibleSend';
import { ProverDetails } from '../Proving';
import { SwapConsent } from '../SwapFill';
import { MakerConsent } from '../SwapMaker';
import { units, type View } from './state';

/** Show which services receive the private data before the SDK shares it. */
export function Consent({ consent: { disclosure, restoring, decide }, tokenId }: { consent: NonNullable<View['consent']>; tokenId: string }) {
  if (disclosure.action === 'swap-fill') return <SwapConsent disclosure={disclosure} tokenId={tokenId} decide={decide} />;
  if (disclosure.action === 'swap-offer' || disclosure.action === 'swap-return') {
    return <MakerConsent restoring={restoring} disclosure={disclosure} tokenId={tokenId} decide={decide} />;
  }
  if (('assets' in disclosure || 'asset' in disclosure) && disclosure.action === 'send') {
    return <PrivateSendConsent disclosure={disclosure} tokenId={tokenId} restoring={restoring} decide={decide} />;
  }
  if ('assets' in disclosure || 'asset' in disclosure) return <PrivateAssetClaimConsent disclosure={disclosure} tokenId={tokenId} decide={decide} />;
  return <section aria-labelledby="private-claim-title">
    <h2 id="private-claim-title">Prepare a private claim</h2>
    <p>Claim {disclosure.faucetId === tokenId ? units(disclosure.amount) : `${disclosure.amount} base units`} from note <code>{disclosure.noteId}</code>.</p>
    <dl>
      <dt>Asset issuer</dt><dd><code>{disclosure.faucetId}</code></dd>
      <dt>Guardian</dt><dd><code>{disclosure.guardian.url}</code> receives {disclosure.guardian.receives === 'full-input-note' ? 'the full input note' : 'payment details and note salt'} when you approve a new proposal.</dd>
      <ProverDetails prover={disclosure.prover} />
      <dt>Miden RPC</dt><dd><code>{disclosure.rpc.url}</code> receives sync queries containing tracked account IDs, note tags and nullifier prefixes. It can look up {disclosure.rpc.noteLookup === 'input-note-id-if-needed' ? 'the input note ID if needed' : 'the output note ID'} and receives the proven transaction on submission.</dd>
      <dt>Validators</dt><dd>The validator set can decrypt the transaction inputs submitted through Miden RPC.</dd>
    </dl>
    <div className="actions"><button className="secondary" onClick={() => decide(false)}>Cancel claim</button>
      <button onClick={() => decide(true)}>Continue to review</button></div>
  </section>;
}

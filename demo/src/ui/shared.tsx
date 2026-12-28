import { useEffect, useRef, type ReactNode } from 'react';
import {
  MfaInvalidOtpError, MfaRateLimitedError, UnauthorizedError, UserNotAuthenticatedError, UserRejectedError,
  WaasLoadFailedError, WaasOnboardingIncompleteError,
} from '@dynamic-labs-sdk/client';
import { Box, CircleAlert, Layers3, LogOut, Mail, ShieldCheck, X } from 'lucide-react';
import { PilotError } from '@gotty/miden';
import { checkWalletRequest, walletErrorCode } from '../wallet-errors.ts';

export function Header({ identity, onLogout }: { identity?: string; onLogout?: () => void }) {
  return <header className="masthead">
    <div className="masthead-inner">
      <div className="brand"><span className="brand-icon"><Layers3 size={20} /></span>gotty</div>
      <div className="header-actions">
        <span className="network"><i />Miden Testnet</span>
        {onLogout && <>
          {identity && <span className="user-identity" title={identity}>{identity}</span>}
          <button className="button minimal" onClick={onLogout}><LogOut size={16} /> Sign out</button>
        </>}
      </div>
    </div>
  </header>;
}

export function AccessLayout({ children }: { children: ReactNode }) {
  return <main className="access">
    <div className="access-form">{children}</div>
    <aside className="access-visual" aria-label="Account recovery">
      <div className="network-diagram" aria-hidden="true">
        <div className="orbit orbit-outer" />
        <div className="orbit orbit-inner" />
        <span className="diagram-node node-mail"><Mail size={23} strokeWidth={1.6} /></span>
        <span className="diagram-node node-main"><Layers3 size={58} strokeWidth={1.15} /></span>
        <span className="diagram-node node-chain"><Box size={24} strokeWidth={1.6} /></span>
      </div>
      <div className="visual-caption">
        <ShieldCheck size={23} strokeWidth={1.6} />
        <p>Sign in with the same email or wallet to recover your Miden account on another device.</p>
      </div>
    </aside>
  </main>;
}

export function ErrorMessage({ children }: { children: ReactNode }) {
  return <div className="notice error" role="alert"><CircleAlert size={17} /> <span>{children}</span></div>;
}

export function Modal({ title, onClose, children }: { title: string; onClose?: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return <dialog ref={ref} aria-label={title} onCancel={event => { event.preventDefault(); onClose?.(); }}>
    <div className="modal-header"><h2>{title}</h2>
      {onClose && <button className="button icon-button" aria-label="Close" onClick={onClose}><X size={20} /></button>}
    </div>
    {children}
  </dialog>;
}

export type TransactionStage = 'prepare' | 'signing' | 'submit';

function knownError(error: unknown, stage?: TransactionStage): string | undefined {
  if (error instanceof PilotError) return error.message;
  // A prover or Miden node can return the same codes as a wallet.
  if (stage === 'submit') return;
  if (error instanceof DOMException && error.name === 'AbortError') return 'Action canceled.';
  const code = walletErrorCode(error);
  if (error instanceof UserRejectedError || code === 4001) return 'Wallet request canceled.';
  // The paired adapter already handles a confirmed WalletConnect refusal.
  // A connection timeout here says nothing about the Miden review's expiry.
  if (code === 5000) return checkWalletRequest;
}

// A failed sign-in or account lookup is not an expired transaction.
// Show the app's last step and fixed guidance, never a provider's raw response.
export function describeConnectionError(error: unknown, step: string,
  guidance = 'Try connecting again. If it repeats, report this step without any wallet details.'): string {
  const known = knownError(error);
  if (known) return known;
  const where = `Connection stopped at “${step}”.`;
  if (error instanceof UserNotAuthenticatedError || error instanceof UnauthorizedError) {
    return `${where} Dynamic could not authorize the request. Sign in again with the same account.`;
  }
  if (error instanceof WaasOnboardingIncompleteError) return `${where} Finish the required verification in Dynamic before reconnecting.`;
  if (error instanceof MfaRateLimitedError) return `${where} Too many verification attempts. Wait before requesting another code.`;
  if (error instanceof WaasLoadFailedError) return `${where} Dynamic could not load the embedded wallet. Keep this tab in front and reconnect.`;
  if (error instanceof Error) {
    if (error.name === 'QuotaExceededError') return `${where} Browser storage is full. Keep your existing wallet data intact.`;
    if (error.name === 'TimeoutError') return `${where} A request timed out. Check your connection and retry.`;
    if (error.name === 'NetworkError' || (error instanceof TypeError && /failed to fetch|load failed|network/i.test(error.message))) {
      return `${where} A network request failed. Check your connection and retry.`;
    }
  }
  return `${where} ${guidance}`;
}

export function describeError(error: unknown, fallback: string, stage?: TransactionStage): string {
  const known = knownError(error, stage);
  if (known) return known;
  if (error instanceof MfaInvalidOtpError) return 'Dynamic could not verify the code. Check the current code and try again.';
  if (error instanceof MfaRateLimitedError) return 'Too many verification attempts. Wait before trying again.';
  if (stage && error instanceof Error) {
    // WalletConnect can expire a request after handoff. Only a typed SDK
    // error can establish that a submitted review expired.
    if (stage === 'signing' && /expir(ed|ation)|timed out|timeout/i.test(error.message)) return checkWalletRequest;
    if (/insufficient|not enough|fee insufficient/i.test(error.message)) return 'Insufficient balance to cover the amount and fee.';
    if (stage === 'prepare' && /authorization expired|bound block.*(pruned|not found)/i.test(error.message)) {
      return 'Authorization expired. Review the transaction again.';
    }
  }
  return fallback;
}

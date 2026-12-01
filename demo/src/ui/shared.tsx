import { useEffect, useRef, type ReactNode } from 'react';
import { UserRejectedError } from '@dynamic-labs-sdk/client';
import { Box, CircleAlert, Layers3, LogOut, Mail, ShieldCheck, X } from 'lucide-react';
import { PilotError } from '@gotty/miden-dynamic/miden/errors';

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

export function describeError(error: unknown, fallback: string): string {
  if (error instanceof PilotError) return error.message;
  if (error instanceof DOMException && error.name === 'AbortError') return 'Action canceled.';
  if (error instanceof UserRejectedError || (typeof error === 'object' && error !== null && 'code' in error && error.code === 4001)) {
    return 'Wallet request canceled.';
  }
  if (error instanceof Error) {
    if (/insufficient|not enough|fee insufficient/i.test(error.message)) return 'Insufficient balance to cover the amount and fee.';
    if (/expir(ed|ation)|bound block.*(pruned|not found)/i.test(error.message)) return 'Authorization expired. Review the transaction again.';
    if (import.meta.env.DEV) console.debug('Gotty:', error);
  }
  return fallback;
}

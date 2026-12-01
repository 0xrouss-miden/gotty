import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';

export function mountExample(name: string, setting: string, id: string | undefined, openHost: (id: string) => Promise<ReactNode>) {
  const root = createRoot(document.getElementById('root')!);
  const show = (content: ReactNode) => root.render(<>
    <header><span>{name}</span><span>Miden Testnet</span></header>
    <h1>Miden wallet</h1>
    {content}
  </>);
  if (!id?.trim()) {
    show(<p>Set <code>{setting}</code> in <code>examples/.env.local</code> and restart Vite.</p>);
    return;
  }
  show(<p role="status">Loading {name}…</p>);
  openHost(id.trim()).then(show).catch(error => show(<p role="alert">{error instanceof Error ? error.message : 'Wallet provider unavailable.'}</p>));
}

import { mountExample } from '../shared/page';

mountExample('Privy', 'VITE_PRIVY_APP_ID', import.meta.env.VITE_PRIVY_APP_ID, async id => {
  const { openHost } = await import('./host');
  return openHost(id);
});

import { mountExample } from '../shared/page';

mountExample('Reown AppKit', 'VITE_REOWN_PROJECT_ID', import.meta.env.VITE_REOWN_PROJECT_ID, async id => {
  const { openHost } = await import('./host');
  return openHost(id);
});

import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export function exampleConfig(target: 'wallet' | 'checkout') {
  const checkout = target === 'checkout';
  const entries = (checkout ? ['checkout', 'adapter-checkout'] : ['reown', 'privy']).map(name => `${name}/index.html`);
  return defineConfig({
    cacheDir: `node_modules/.vite-${target}`,
    build: {
      target: 'esnext',
      emptyOutDir: !checkout,
      rollupOptions: { input: entries.map(entry => fileURLToPath(new URL(entry, import.meta.url))) },
    },
    worker: { format: 'es' },
    resolve: {
      dedupe: ['@miden-sdk/miden-sdk'],
      alias: checkout ? [{ find: /^@miden-sdk\/miden-sdk$/, replacement: '@miden-sdk/miden-sdk/lazy' }] : [],
    },
    optimizeDeps: {
      entries,
      exclude: ['@gotty/miden', '@miden-sdk/miden-sdk', '@openzeppelin/miden-multisig-client'],
      // Vite must convert the adapter's CommonJS event emitter when serving native ESM in development.
      include: [checkout ? 'eventemitter3' : '@openzeppelin/guardian-client', 'react/jsx-dev-runtime'],
    },
  });
}

export default exampleConfig('wallet');

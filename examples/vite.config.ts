import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { reportClientWarnings } from '../scripts/client-build';

export function exampleConfig(target: 'wallet' | 'checkout') {
  const checkout = target === 'checkout';
  const entries = (checkout ? ['checkout', 'adapter-checkout'] : ['reown', 'privy']).map(name => `${name}/index.html`);
  return defineConfig({
    plugins: [reportClientWarnings()],
    cacheDir: `node_modules/.vite-${target}`,
    build: {
      target: 'esnext',
      emptyOutDir: !checkout,
      rollupOptions: {
        input: entries.map(entry => fileURLToPath(new URL(entry, import.meta.url))),
        // The 0.19 React barrel re-exports an unused signer provider. Its only
        // top-level work creates a private React context, but its transitive
        // imports otherwise put the Miden JS runtime in the merchant's entry.
        ...(checkout && { treeshake: {
          moduleSideEffects: (id: string) => !id.endsWith('/@miden-sdk/miden-wallet-adapter-react/dist/MidenFiSignerProvider.js'),
        } }),
      },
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

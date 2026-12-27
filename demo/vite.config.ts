import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { reportClientWarnings } from '../scripts/client-build';

export default defineConfig(({ command }) => ({
  plugins: [reportClientWarnings()],
  build: { target: 'esnext' },
  worker: { format: 'es' },
  optimizeDeps: {
    exclude: ['@gotty/miden', '@gotty/bridge', '@miden-sdk/miden-sdk', '@openzeppelin/miden-multisig-client'],
    // Discover the optional signing modules before the first wallet prompt to avoid a dev-server reload.
    include: ['@openzeppelin/guardian-client', '@dynamic-labs-sdk/client/core', '@dynamic-labs-sdk/evm/core',
      '@dynamic-labs-sdk/evm/viem', 'react/jsx-dev-runtime'],
  },
  resolve: {
    alias: command === 'serve'
      ? {
          '@gotty/miden': fileURLToPath(new URL('../sdk/src', import.meta.url)),
          '@gotty/bridge/near/server': fileURLToPath(new URL('../bridge/src/providers/near/server.ts', import.meta.url)),
          ...Object.fromEntries(['agglayer', 'cctp', 'epoch', 'near'].map(provider => [
            '@gotty/bridge/' + provider, fileURLToPath(new URL('../bridge/src/providers/' + provider + '/provider.ts', import.meta.url)),
          ])),
          '@gotty/bridge': fileURLToPath(new URL('../bridge/src/index.ts', import.meta.url)),
          // The packaged import map points at dist, which doesn't exist on a fresh checkout.
          '#session-store': fileURLToPath(new URL('../sdk/src/miden/account/store-browser.ts', import.meta.url)),
        }
      : undefined,
    dedupe: ['react', 'react-dom', '@gotty/miden', '@miden-sdk/miden-sdk'],
  },
}));

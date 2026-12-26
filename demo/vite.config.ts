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
          '@gotty/bridge': fileURLToPath(new URL('../bridge/src', import.meta.url)),
          // The packaged import map points at dist, which doesn't exist on a fresh checkout.
          '#session-store': fileURLToPath(new URL('../sdk/src/miden/account/store-browser.ts', import.meta.url)),
        }
      : undefined,
    dedupe: ['react', 'react-dom', '@gotty/miden', '@miden-sdk/miden-sdk'],
  },
}));

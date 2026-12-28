import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { reportClientWarnings } from '../scripts/client-build';
import project from '../tsconfig.json';

// Exact matches keep the root alias from swallowing private package subpaths.
const bridgeAliases = Object.entries(project.compilerOptions.paths)
  .filter(([name]) => name === '@gotty/bridge' || name.startsWith('@gotty/bridge/'))
  .map(([name, [source]]) => ({
    find: new RegExp('^' + name + '$'),
    replacement: fileURLToPath(new URL('../' + source, import.meta.url)),
  }));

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
      ? [
          { find: '@gotty/miden', replacement: fileURLToPath(new URL('../sdk/src', import.meta.url)) },
          ...bridgeAliases,
          // The packaged import map points at dist, which doesn't exist on a fresh checkout.
          { find: '#session-store', replacement: fileURLToPath(new URL('../sdk/src/miden/account/store-browser.ts', import.meta.url)) },
        ]
      : undefined,
    dedupe: ['react', 'react-dom', '@gotty/miden', '@miden-sdk/miden-sdk'],
  },
}));

import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig(({ command }) => ({
  build: { target: 'esnext' },
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['@gotty/miden-dynamic', '@miden-sdk/miden-sdk', '@openzeppelin/miden-multisig-client'] },
  resolve: {
    alias: command === 'serve'
      ? { '@gotty/miden-dynamic': fileURLToPath(new URL('../sdk/src', import.meta.url)) }
      : undefined,
    dedupe: ['@miden-sdk/miden-sdk'],
  },
}));

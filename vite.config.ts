import { defineConfig } from 'vite';

export default defineConfig({
  build: { target: 'esnext' },
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['@miden-sdk/miden-sdk', '@openzeppelin/miden-multisig-client'] },
  resolve: { dedupe: ['@miden-sdk/miden-sdk'] },
});

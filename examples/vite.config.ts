import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    target: 'esnext',
    rollupOptions: {
      input: ['reown', 'privy', 'checkout', 'adapter-checkout'].map(name => fileURLToPath(new URL(`./${name}/index.html`, import.meta.url))),
    },
  },
  worker: { format: 'es' },
  resolve: { dedupe: ['@miden-sdk/miden-sdk'] },
  optimizeDeps: {
    exclude: ['@gotty/miden', '@miden-sdk/miden-sdk', '@openzeppelin/miden-multisig-client'],
    include: ['@openzeppelin/guardian-client', 'react/jsx-dev-runtime'],
  },
});

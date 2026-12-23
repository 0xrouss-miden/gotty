import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build, preview } from 'vite';

export async function browserFixture(t, entry, alias = [], define = {}) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const outDir = await mkdtemp(join(tmpdir(), 'gotty-host-test-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const pages = Array.isArray(entry);
  const input = pages ? entry.map(page => join(root, page, 'index.html')) : join(root, 'tests', entry);
  await build({ root, configFile: false, logLevel: 'silent', define, resolve: { alias, dedupe: ['react', 'react-dom'] }, worker: { format: 'es' }, build: { outDir, target: 'esnext',
    rollupOptions: { input, output: pages ? undefined : { entryFileNames: 'fixture.js' } } } });
  if (!pages) await writeFile(join(outDir, 'index.html'), '<main id="root"></main><script type="module" src="/fixture.js"></script>');
  const app = await preview({ root, configFile: false, logLevel: 'silent', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  t.after(() => app.close());
  const executablePath = process.env.GOTTY_CHROME_PATH;
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' });
  t.after(() => browser.close());
  return { browser, origin: app.resolvedUrls.local[0] };
}

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build, preview } from 'vite';

// Match the demo's standards mode and CSS viewport on touch devices.
const fixturePage = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Gotty browser tests</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/fixture.js"></script>
  </body>
</html>`;

export function dynamicSessionFixture(t, define) {
  const replacement = fileURLToPath(new URL('./dynamic/host.mjs', import.meta.url));
  const mocks = [
    /^@gotty\/miden(?:\/dynamic)?$/, /^@dynamic-labs-sdk\/(?:react-hooks|client(?:\/(?:waas|core))?|evm\/(?:core|viem))$/,
    /^\.\/wallet-login\.tsx$/,
  ].map(find => ({ find, replacement }));
  mocks.push({ find: /^@gotty\/bridge$/, replacement: fileURLToPath(new URL('./dynamic/bridge.mjs', import.meta.url)) });
  return browserFixture(t, 'dynamic/session.jsx', mocks, define);
}

export async function browserFixture(t, entry, alias = [], define = {}) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const outDir = await mkdtemp(join(tmpdir(), 'gotty-host-test-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  if (entry === 'checkout') {
    // Exercise the same entry points, lazy alias and tree shaking as the merchant build.
    await build({ root, configFile: join(root, 'vite.checkout.config.ts'), logLevel: 'silent', define, build: { outDir } });
  } else {
    // Match the demo build so wallet errors share their SDK class across the host and fixture.
    await build({ root, configFile: false, logLevel: 'silent', define, resolve: { alias, dedupe: ['react', 'react-dom', '@gotty/miden'] }, worker: { format: 'es' }, build: { outDir, target: 'esnext',
      rollupOptions: { input: join(root, 'tests', entry), output: { entryFileNames: 'fixture.js' } } } });
    await writeFile(join(outDir, 'index.html'), fixturePage);
  }
  const app = await preview({ root, configFile: false, logLevel: 'silent', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  t.after(() => app.close());
  const executablePath = process.env.GOTTY_CHROME_PATH;
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' });
  t.after(() => browser.close());
  return { browser, origin: app.resolvedUrls.local[0] };
}

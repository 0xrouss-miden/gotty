import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright-core';
import { build, loadEnv } from 'vite';

const { values } = parseArgs({ options: { live: { type: 'boolean' }, arc: { type: 'boolean' } } });
const origin = 'http://localhost:5173/';
const environmentId = loadEnv('production', 'demo', 'VITE_DYNAMIC_ENVIRONMENT_ID').VITE_DYNAMIC_ENVIRONMENT_ID;
const otp = values.live && loadEnv('production', 'demo', 'GOTTY_DYNAMIC_TEST_OTP').GOTTY_DYNAMIC_TEST_OTP;
if (!environmentId) {
  console.error('Configure VITE_DYNAMIC_ENVIRONMENT_ID for the demo sandbox.');
  process.exitCode = 1;
} else if (values.live && !/^\d{6}$/.test(otp ?? '')) {
  console.error('The --live run needs GOTTY_DYNAMIC_TEST_OTP from Dynamic sandbox Test Accounts.');
  process.exitCode = 1;
} else {
  let browser, timeout;
  let stage = 'building the isolated test entry';
  try {
    // Serve only the test bundle to this fresh browser. No server, demo build
    // output, real profile, screenshots, traces, or credentials in the bundle.
    const input = fileURLToPath(new URL(values.arc ? './mfa-arc-browser.mjs' : './mfa-browser.mjs', import.meta.url));
    const { output } = await build({ configFile: false, envDir: false, publicDir: false, logLevel: 'error',
      worker: { format: 'es' }, resolve: { dedupe: ['@miden-sdk/miden-sdk', '@gotty/miden'] },
      build: { write: false, target: 'esnext',
        rollupOptions: { input, output: { entryFileNames: 'check.js' } } } });
    const files = new Map(output.map(file => [file.fileName, file.type === 'chunk' ? file.code : file.source]));
    stage = 'starting Chrome';
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.route(origin + '**', async route => {
      const file = new URL(route.request().url()).pathname.slice(1);
      if (!file) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><script type="module" src="/check.js"></script>' });
      const body = files.get(file);
      if (!body) return route.abort();
      return route.fulfill({ contentType: file.endsWith('.wasm') ? 'application/wasm' : 'text/javascript', body });
    });
    timeout = setTimeout(() => void browser.close(), values.arc && values.live ? 45 * 60_000 : 210000);
    const root = await context.newPage();
    await root.goto(origin);
    let page = root;
    if (values.arc) {
      await root.waitForFunction(() => !!window.pair);
      const popup = root.waitForEvent('popup');
      await root.evaluate(() => { window.open('/', '_blank'); });
      page = await popup;
    }
    await page.waitForFunction(() => !!window.checkSandbox);
    stage = 'checking sandbox, TOTP and Wallet Sign settings';
    await page.evaluate(id => window.checkSandbox(id), environmentId);
    console.log('Confirmed a signed-out Dynamic sandbox with TOTP and Wallet Sign protection.');
    if (values.arc && values.live) {
      stage = 'the funded Arc Testnet transfer';
      const { testArc } = await import('./mfa-arc.mjs');
      await testArc({ page, origin, environmentId, otp });
    } else if (values.live) {
      stage = 'sandbox test account login';
      const result = await page.evaluate(async code => {
        try { return await window.runTest(code); }
        catch { return { failure: window.phase ?? 'sandbox test account login' }; }
      }, otp);
      if (result.failure) {
        stage = result.failure;
        throw new Error();
      }
      console.log('Live Dynamic MFA passed.', result);
    } else console.log('Read-only preflight. Pass --live to exercise the sandbox test account.');
  } catch {
    // Provider failures may include email, credentials or pairing material.
    console.error('Dynamic MFA check stopped during ' + stage + '.');
    process.exitCode = 1;
  } finally {
    clearTimeout(timeout);
    await browser?.close();
  }
}
